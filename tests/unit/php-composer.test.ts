/**
 * PHP resolution: the version a composer constraint is read as, how a raw
 * composer.lock response is decoded, and which composer.lock files are read.
 * `collectPhpDepsResolved` runs for real against a fake GitHub client that
 * counts every `getContent` call.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Octokit } from '@/lib/manifest-discovery';
import { fetchOsvAdvisories } from '@/lib/cve/osv';
import { trackDegraded } from '@/lib/scan/degraded';
import { collectPhpDepsResolved, composerConstraintFloor } from '@/lib/manifests/php';

describe('composerConstraintFloor', () => {
  const cases: Array<[string, string]> = [
    // documented cases
    ['^1.2.3', '1.2.3'],
    ['~2.0', '2.0'],
    ['>=1.0', '1.0'],
    ['>= 1.0', '1.0'],
    ['1.0.0', '1.0.0'],
    ['6.4.*', '6.4.0'],
    ['2.x', '2.0'],
    ['^5.4|^6.0', '5.4'],
    ['^5.4 || ^6.0', '5.4'],
    ['>=1.0 <2.0', '1.0'],
    ['>=1.0,<2.0', '1.0'],
    ['^1.0@dev', '1.0'],
    // the stability flag is dropped from every term, not only the last one
    ['>=1.0@dev <2.0', '1.0'],
    ['1.0.*@beta', '1.0.0'],
    ['^2.0@stable || ^3.0@dev', '2.0'],
    ['2.5.0@dev as 2.0.0', '2.5.0'],
    ['@dev', ''],
    ['dev-main@dev', ''],
    ['2.5.0 as 2.0.0', '2.5.0'],
    ['*', ''],
    ['dev-main', ''],
    ['dev-main as 1.0', ''],
    ['1.0.x-dev', ''],
    ['', ''],
    // a first term without a lower bound gives no floor
    ['<2.0', ''],
    ['<=2.0', ''],
    ['<= 2.0', ''],
    ['!=2.0', ''],
    ['!= 2.0', ''],
    ['<2.0 >=1.0', ''],
    ['!=1.0 || ^2.0', ''],
    // a strict > excludes the version it names, so it gives no floor either
    ['>1.2', ''],
    ['>v1.2', ''],
    ['>=v1.2', '1.2'],
    ['> 1.2', ''],
    ['>1.2 <2.0', ''],
    ['>1.2-dev', ''],
    ['>=1.2', '1.2'],
    // the first term decides, an upper bound later does not
    ['>=1.0 !=1.5', '1.0'],
    // a -dev suffix after ^, ~ or >= is stability, not a branch
    ['^1.2-dev', '1.2'],
    ['~1.2-dev', '1.2'],
    ['>=1.2-dev', '1.2'],
    ['^1.2.3-dev', '1.2.3'],
    ['^1.2-DEV', '1.2'],
    // a -dev branch alias is not a release
    ['1.2-dev', ''],
    ['=1.2-dev', ''],
    ['==1.2-dev', ''],
    ['^1.x-dev', ''],
    ['^1.X-dev', ''],
    ['~1.2.x-dev', ''],
    ['^1.*-dev', ''],
    ['dev-main-dev', ''],
    // alternatives split at the first `|`, spacing and empty alternatives included
    ['  ^1.0  ', '1.0'],
    ['^1.0 | ^2', '1.0'],
    ['^1.0|||^2', '1.0'],
    ['|^1', ''],
    ['^1.0 |', '1.0'],
    [' | ^1', ''],
    ['^1.0\t||\n^2', '1.0'],
    ['\u00a0^1.0', '1.0'],
    ['^1.0|\u2028^2', '1.0'],
  ];
  it.each(cases)('%j reads as %j', (constraint, floor) => {
    expect(composerConstraintFloor(constraint)).toBe(floor);
  });
});

// The scan test below reads the repository through this client: a git tree over
// `scan.files` (optionally truncated) and a counting getContent.
const scan = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  truncated: false,
  calls: [] as Array<{ path: string; raw: boolean }>,
}));
vi.mock('@/lib/github', () => ({
  createGitHubClient: () => ({
    rest: {
      git: {
        getTree: async () => ({
          data: {
            truncated: scan.truncated,
            tree: Object.keys(scan.files).map((path) => ({ path, type: 'blob' })),
          },
        }),
      },
      repos: {
        getContent: async ({ path, mediaType }: { path: string; mediaType?: { format?: string } }) => {
          const raw = mediaType?.format === 'raw';
          scan.calls.push({ path, raw });
          if (!(path in scan.files)) throw Object.assign(new Error('nf'), { status: 404 });
          if (raw) return { data: scan.files[path] };
          return { data: { content: Buffer.from(scan.files[path]).toString('base64') } };
        },
        get: async () => ({ data: { default_branch: 'main' } }),
      },
    },
  }),
}));

// Lets one scan test hand the OSV channel an observed set without the composer
// list, as a hand-built EcosystemInfo has it (a real tree walk always fills it).
const eco = vi.hoisted(() => ({ dropComposerKey: false }));
vi.mock('@/lib/manifest-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/manifest-discovery')>();
  return {
    ...actual,
    detectEcosystem: async (...args: Parameters<typeof actual.detectEcosystem>) => {
      const info = await actual.detectEcosystem(...args);
      if (eco.dropComposerKey && info.observedLockfilePaths) {
        const { npm, yarn } = info.observedLockfilePaths;
        return { ...info, observedLockfilePaths: { npm, yarn } };
      }
      return info;
    },
  };
});

type Sent = { path: string; raw: boolean };

/** A fake GitHub client over `files`; records every getContent call. */
function fakeOctokit(files: Record<string, string>, rawAs: (text: string) => unknown = (t) => t) {
  const calls: Sent[] = [];
  const octokit = {
    rest: {
      repos: {
        getContent: vi.fn(async ({ path, mediaType }: { path: string; mediaType?: { format?: string } }) => {
          const raw = mediaType?.format === 'raw';
          calls.push({ path, raw });
          if (!(path in files)) throw Object.assign(new Error('nf'), { status: 404 });
          if (raw) return { data: rawAs(files[path]) };
          return { data: { content: Buffer.from(files[path]).toString('base64') } };
        }),
      },
    },
  };
  return { octokit: octokit as unknown as Octokit, calls };
}

const composerJson = (require: Record<string, string>) => JSON.stringify({ require });
const lock = (pkgs: Record<string, string>) =>
  JSON.stringify({ packages: Object.entries(pkgs).map(([name, version]) => ({ name, version })) });
const lockCalls = (calls: Sent[]) => calls.filter((c) => c.raw).map((c) => c.path);

describe('composer.lock raw response decoding', () => {
  const files = {
    'composer.json': composerJson({ 'acme/lib': '^1.0' }),
    // a multi-byte character must survive the decoding
    'composer.lock': lock({ 'acme/lib': '1.4.2', 'acme/café': '2.0.0' }),
  };
  const asBytes = (t: string) => new TextEncoder().encode(t);
  const asBuffer = (t: string) => asBytes(t).buffer.slice(0) as ArrayBuffer;

  const responses: Array<[string, (t: string) => unknown]> = [
    ['a string', (t) => t],
    ['an ArrayBuffer', asBuffer],
    ['a Uint8Array', asBytes],
    ['a Node Buffer', (t) => Buffer.from(t, 'utf-8')],
    ['a DataView', (t) => new DataView(asBuffer(t))],
  ];
  it.each(responses)('reads the lock when GitHub answers with %s', async (_label, rawAs) => {
    const { octokit } = fakeOctokit(files, rawAs);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json']);
    expect(deps).toEqual([
      { name: 'acme/lib', version: '1.4.2' },
      { name: 'acme/café', version: '2.0.0' },
    ]);
  });

  it('strips a UTF-8 byte order mark from a binary response', async () => {
    const withBom = (t: string) => new Uint8Array([0xef, 0xbb, 0xbf, ...asBytes(t)]);
    const { octokit } = fakeOctokit(files, withBom);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json']);
    expect(deps[0]).toEqual({ name: 'acme/lib', version: '1.4.2' });
  });

  it('skips a raw response that is neither text nor bytes (the floor stands)', async () => {
    const { octokit } = fakeOctokit(files, () => ({ unexpected: true }));
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json']);
    expect(deps).toEqual([{ name: 'acme/lib', version: '1.0' }]);
  });
});

// A composer.lock arrives through the raw media type, so its size is the one a
// repository sets (GitHub serves up to 100 MB). The lock limit is 8 MiB and the
// size of a body is its bytes, whichever form the body arrives in; a lock over
// it is not parsed and not cut, the floors of composer.json stand, and the run
// is noted as degraded. Locks of 1 to 8 MiB are the reason the limit is not the
// one of the other manifests.
describe('composer.lock byte limit', () => {
  const MIB = 1_048_576;
  const LOCK_LIMIT = 8 * MIB;
  const padTo = (text: string, bytes: number) => text + ' '.repeat(bytes - Buffer.byteLength(text));
  const files = (lockBytes: number, text = lock({ 'acme/lib': '1.4.2' })) => ({
    'composer.json': composerJson({ 'acme/lib': '^1.0' }),
    'composer.lock': padTo(text, lockBytes),
  });
  const asString = (t: string) => t;
  const asBuffer = (t: string) => Buffer.from(t, 'utf-8');
  const asArrayBuffer = (t: string) => new TextEncoder().encode(t).buffer.slice(0) as ArrayBuffer;
  const asDataView = (t: string) => new DataView(asArrayBuffer(t));

  const FORMS: Array<[string, (t: string) => unknown]> = [
    ['a string', asString],
    ['a Node Buffer', asBuffer],
    ['an ArrayBuffer', asArrayBuffer],
    ['a DataView', asDataView],
  ];
  const ROWS = FORMS.flatMap(([form, rawAs]) => [
    { form, rawAs, bytes: 2 * MIB, read: true },
    { form, rawAs, bytes: LOCK_LIMIT, read: true },
    { form, rawAs, bytes: LOCK_LIMIT + 1, read: false },
  ]);

  it.each(ROWS)('a lock of $bytes bytes as $form is read: $read', async ({ rawAs, bytes, read }) => {
    const { octokit } = fakeOctokit(files(bytes), rawAs);
    const { value: deps, degraded } = await trackDegraded(() => collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json']));

    expect(deps).toEqual([{ name: 'acme/lib', version: read ? '1.4.2' : '1.0' }]);
    expect(degraded).toBe(read ? null : `php files over the size limit: a file over ${LOCK_LIMIT} bytes was not read`);
  });

  it('counts the bytes of a multi-byte lock, not its characters', async () => {
    // 5,000,000 two-byte characters are 10 MB of lock for 5,000,000 characters of text.
    const text = lock({ 'acme/lib': '1.4.2', [`acme/${'é'.repeat(5_000_000)}`]: '2.0.0' });
    expect(text.length).toBeLessThan(LOCK_LIMIT);
    expect(Buffer.byteLength(text)).toBeGreaterThan(LOCK_LIMIT);
    const { octokit } = fakeOctokit({ 'composer.json': composerJson({ 'acme/lib': '^1.0' }), 'composer.lock': text });
    const { value: deps, degraded } = await trackDegraded(() => collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json']));

    expect(deps).toEqual([{ name: 'acme/lib', version: '1.0' }]);
    expect(degraded).toContain('php files over the size limit');
  });
});

// The run-wide content budget (16 MiB) closes the lock reads too, like it
// closes the manifest reads: a run that has taken the budget in, or whose
// budget has refused a file, asks for no composer.lock at all
// (`scanContentHasRoom` before each batch of `fetchComposerLocks`) instead of
// downloading every lock raw, up to 8 MiB each, only to refuse it. The note is
// the one scan-limit note, whether the budget filled exactly or a refusal
// closed it while bytes were still free.
describe('composer.lock and the scan content budget', () => {
  const MIB = 1_048_576;
  const FULL = 'php files over the scan size limit: a file past 16777216 bytes of content in the scan was not read';
  const manifestOf = (bytes: number) => {
    const text = composerJson({ 'acme/lib': '^1.0' });
    return text + ' '.repeat(bytes - Buffer.byteLength(text));
  };

  const rows = [
    { what: 'taken in exactly by 16 manifests of 1 MiB', sizes: Array(16).fill(MIB) },
    { what: 'closed by a refused file with 148,576 bytes still free', sizes: [...Array(15).fill(MIB), 900_000, 200_000] },
  ];
  it.each(rows)('the budget $what: no lock is asked for, the floors stand, the limit is noted once', async ({ sizes }) => {
    const files: Record<string, string> = {};
    const manifestPaths: string[] = [];
    const observedLocks: string[] = [];
    sizes.forEach((size, i) => {
      const dir = `svc-${String(i).padStart(2, '0')}`;
      manifestPaths.push(`${dir}/composer.json`);
      observedLocks.push(`${dir}/composer.lock`);
      files[`${dir}/composer.json`] = manifestOf(size);
      // a real lock beside every manifest: asked for only if the stop is gone
      files[`${dir}/composer.lock`] = lock({ 'acme/lib': '1.4.2' });
    });
    const { octokit, calls } = fakeOctokit(files);
    const { value: deps, degraded } = await trackDegraded(() =>
      collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, observedLocks),
    );

    expect(lockCalls(calls)).toEqual([]);
    expect(deps).toEqual([{ name: 'acme/lib', version: '1.0' }]);
    expect(degraded).toBe(FULL);
  });
});

describe('which composer.lock files are read', () => {
  const N = 4;
  const dirs = Array.from({ length: N }, (_, i) => `svc-${i}`);
  const manifestPaths = dirs.map((d) => `${d}/composer.json`);
  const files: Record<string, string> = {};
  for (const d of dirs) files[`${d}/composer.json`] = composerJson({ 'acme/lib': '^1.0' });
  // only two of the four have a lock
  files['svc-0/composer.lock'] = lock({ 'acme/lib': '1.1.0' });
  files['svc-2/composer.lock'] = lock({ 'acme/lib': '1.2.0' });

  it('reads exactly the observed locks: M of N composer.json', async () => {
    const { octokit, calls } = fakeOctokit(files);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, [
      'svc-0/composer.lock',
      'svc-2/composer.lock',
    ]);
    expect(lockCalls(calls).sort()).toEqual(['svc-0/composer.lock', 'svc-2/composer.lock']);
    // the N manifest reads are untouched
    expect(calls.filter((c) => !c.raw)).toHaveLength(N);
    expect(deps.map((d) => d.version).sort()).toEqual(['1.0', '1.1.0', '1.2.0']);
  });

  it('an observed set with no composer.lock at all reads no lock and queries the floors', async () => {
    const { octokit, calls } = fakeOctokit(files);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, []);
    expect(lockCalls(calls)).toEqual([]);
    expect(deps).toEqual([{ name: 'acme/lib', version: '1.0' }]);
  });

  it('without a lock a > constraint gives no floor and is not queried, the sibling ^ constraint is', async () => {
    const only = {
      'composer.json': composerJson({ 'acme/excluded': '>1.2', 'acme/floored': '^2.0' }),
    };
    const { octokit } = fakeOctokit(only);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', ['composer.json'], []);
    expect(deps).toEqual([{ name: 'acme/floored', version: '2.0' }]);
  });

  it('a null observed set (truncated or fallback walk) probes the sibling of every composer.json: N calls', async () => {
    const { octokit, calls } = fakeOctokit(files);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, null);
    expect(lockCalls(calls).sort()).toEqual(dirs.map((d) => `${d}/composer.lock`));
    expect(deps.map((d) => d.version).sort()).toEqual(['1.0', '1.1.0', '1.2.0']);
  });

  it('an absent observed set behaves like null: N calls', async () => {
    const { octokit, calls } = fakeOctokit(files);
    await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths);
    expect(lockCalls(calls)).toHaveLength(N);
  });

  it('an observed lock beside no listed composer.json is not read', async () => {
    const { octokit, calls } = fakeOctokit(files);
    await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, [
      'svc-0/composer.lock',
      'elsewhere/composer.lock',
    ]);
    expect(lockCalls(calls)).toEqual(['svc-0/composer.lock']);
  });

  it('a mixed-case directory with the same-case observed lock: exactly one lock read, at the locked version', async () => {
    const mixed = {
      'Svc-0/composer.json': composerJson({ 'acme/lib': '^1.0' }),
      'Svc-0/composer.lock': lock({ 'acme/lib': '1.7.0' }),
    };
    const { octokit, calls } = fakeOctokit(mixed);
    const deps = await collectPhpDepsResolved(octokit, 'o', 'r', ['Svc-0/composer.json'], [
      'Svc-0/composer.lock',
    ]);
    expect(lockCalls(calls)).toEqual(['Svc-0/composer.lock']);
    expect(deps).toEqual([{ name: 'acme/lib', version: '1.7.0' }]);
  });

  it('matches observed paths case-insensitively, like the npm lockfile fetchers', async () => {
    const { octokit, calls } = fakeOctokit(files);
    await collectPhpDepsResolved(octokit, 'o', 'r', manifestPaths, ['SVC-0/Composer.lock']);
    expect(lockCalls(calls)).toEqual(['svc-0/composer.lock']);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  eco.dropComposerKey = false;
});

describe('OSV scan of a PHP repository: which composer.lock files are read', () => {
  const dirs = ['a', 'b', 'c'];
  const files: Record<string, string> = {};
  for (const d of dirs) files[`${d}/composer.json`] = composerJson({ 'acme/lib': '^1.0' });
  files['b/composer.lock'] = lock({ 'acme/lib': '1.9.0' });

  const run = async (truncated: boolean, dropComposerKey = false) => {
    eco.dropComposerKey = dropComposerKey;
    scan.files = files;
    scan.truncated = truncated;
    scan.calls = [];
    const queries: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { body?: string }) => {
        const body = JSON.parse(init!.body!) as { queries: Array<{ package: { name: string }; version: string }> };
        for (const q of body.queries) queries.push(`${q.package.name}@${q.version}`);
        return { ok: true, json: async () => ({ results: body.queries.map(() => ({})) }) };
      }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await fetchOsvAdvisories('t', 'o', 'r', 'main');
    } finally {
      warn.mockRestore();
    }
    return { queries, locks: lockCalls(scan.calls).sort() };
  };

  it('a complete tree walk reads only the composer.lock files it saw: 1 of 3', async () => {
    const { locks, queries } = await run(false);
    expect(locks).toEqual(['b/composer.lock']);
    expect(queries.sort()).toEqual(['acme/lib@1.0', 'acme/lib@1.9.0']);
  });

  it('an observed set without a composer key (hand-built info) probes every sibling', async () => {
    const { locks, queries } = await run(false, true);
    expect(locks).toEqual(['a/composer.lock', 'b/composer.lock', 'c/composer.lock']);
    expect(queries.sort()).toEqual(['acme/lib@1.0', 'acme/lib@1.9.0']);
  });

  it('a truncated walk keeps the blind probe: the sibling of every composer.json, 3 of 3', async () => {
    // the root-only fallback finds no manifest in this fixture, so the PHP
    // projects come from the truncated tree itself
    const { locks } = await run(true);
    expect(locks).toEqual(['a/composer.lock', 'b/composer.lock', 'c/composer.lock']);
  });
});
