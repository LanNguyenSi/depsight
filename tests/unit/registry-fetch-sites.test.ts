/**
 * Every non-npm registry lookup of the dependency age scan and of the license
 * scan runs through `fetchRegistryBody`: the site's declared byte cap and the
 * shared deadline apply, and a lookup that is refused, cancelled, timed out or
 * answered with a non-ok status gives exactly the result the site already gave
 * for a failed lookup (an unknown dependency row, an unknown license, or for
 * the optional version-info lookups a row whose timestamp stays absent).
 *
 * The manifest readers are stubbed to a fixed dependency list so each case
 * exercises one registry fetch and its outcome.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const registry = vi.hoisted(() => ({
  go: [] as Array<{ name: string; version: string }>,
  java: [] as Array<{ groupId: string; artifactId: string; version: string }>,
  php: [] as Array<{ name: string; version: string }>,
  python: [] as Array<{ name: string; version: string }>,
  rust: [] as Array<{ name: string; version: string }>,
  npmDeps: [] as Array<{ name: string; versionSpec: string }>,
}));

vi.mock('@/lib/github', () => ({
  createGitHubClient: () => ({
    rest: {},
  }),
}));

vi.mock('@/lib/manifests/go', () => ({
  collectGoDeps: async () => registry.go,
}));
vi.mock('@/lib/manifests/java', () => ({
  collectJavaDeps: async () => registry.java,
}));
vi.mock('@/lib/manifests/php', () => ({
  collectPhpDeps: async () => registry.php,
}));
vi.mock('@/lib/manifests/python', () => ({
  collectPythonDeps: async () => registry.python,
}));
vi.mock('@/lib/manifests/rust', () => ({
  collectRustDeps: async () => registry.rust,
}));
vi.mock('@/lib/manifest-discovery', () => ({
  detectEcosystem: async () => ({
    ecosystem: 'npm',
    manifestFile: 'package.json',
    supported: true,
    manifestPaths: [],
  }),
  fetchNpmManifests: async () => [{ name: 'app' }],
  unionNpmDeps: () => registry.npmDeps,
}));

import { scanGoDeps } from '@/lib/deps/go';
import { scanJavaDeps } from '@/lib/deps/java';
import { scanPhpDeps } from '@/lib/deps/php';
import { scanPythonDeps } from '@/lib/deps/python';
import { scanRustDeps } from '@/lib/deps/rust';
import { detectLicenses, type LicenseEntry } from '@/lib/license/detector';
import { scanJavaLicenses } from '@/lib/license/java';
import { scanPhpLicenses } from '@/lib/license/php';
import { scanPythonLicenses } from '@/lib/license/python';
import { scanRustLicenses } from '@/lib/license/rust';
import type { DependencyInfo } from '@/lib/deps/age-checker';
import { trackDegraded } from '@/lib/scan/degraded';
import { boundedLicenseText } from '@/lib/scan/work-budget';
import {
  CRATES_IO_CRATE_MAX_BYTES,
  GO_PROXY_MAX_BYTES,
  MAVEN_CENTRAL_MAX_BYTES,
  NPM_LATEST_MAX_BYTES,
  PACKAGIST_P2_MAX_BYTES,
  PYPI_PACKAGE_JSON_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';

/** A streamed response; `pulled` counts chunks read, `cancelled` the reader cancel. */
function streamed(chunks: Uint8Array[], headers: Record<string, string> = {}, status = 200) {
  const state = { pulled: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) return controller.close();
      state.pulled += 1;
      controller.enqueue(chunks[i++]);
    },
    cancel() {
      state.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { state, response: new Response(body, { status, headers }) };
}

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function stubFetch(respond: (url: string) => Response): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return respond(url);
  }));
  return calls;
}

const json = (o: unknown) => JSON.stringify(o);

const GO_MODULE = 'example.com/m';
const POM = '<project><licenses><license><name>MIT License</name></license></licenses></project>';

/** One registry lookup of one site, with the result a failed lookup must give. */
interface SiteSpec {
  label: string;
  /** The cap constant this site must pass to the helper. */
  cap: number;
  /** The registry host the oversize warning names. */
  host: string;
  seed: () => void;
  run: () => Promise<unknown[]>;
  /** True for the fetch this case fails; every other fetch answers normally. */
  target: (url: string) => boolean;
  ok: (url: string) => Response;
  expectNormal: (rows: unknown[]) => void;
  expectFailed: (rows: unknown[]) => void;
}

const deps = (rows: unknown[]) => rows as DependencyInfo[];
const licenses = (rows: unknown[]) => rows as LicenseEntry[];

const expectUnknownDep = (rows: unknown[]) => {
  const [dep] = deps(rows);
  expect(dep).toMatchObject({ status: 'UNKNOWN', latestVersion: '', ageInDays: -1, publishedAt: null });
};

const expectUnknownLicense = (rows: unknown[]) => {
  const [entry] = licenses(rows);
  expect(entry).toMatchObject({ license: 'UNKNOWN', needsReview: true });
};

const goSeed = () => {
  registry.go = [{ name: GO_MODULE, version: 'v1.0.0' }];
};
const goOk = (url: string): Response => {
  if (url.endsWith('/@v/list')) return new Response('v1.0.0\nv2.0.0\n');
  if (url.endsWith('/@v/v1.0.0.info')) {
    return new Response(json({ Version: 'v1.0.0', Time: '2020-01-01T00:00:00Z' }));
  }
  return new Response(json({ Version: 'v2.0.0', Time: '2021-01-01T00:00:00Z' }));
};
const goNormal = (rows: unknown[]) => {
  const [dep] = deps(rows);
  expect(dep).toMatchObject({
    installedVersion: 'v1.0.0',
    latestVersion: 'v2.0.0',
    status: 'MAJOR_BEHIND',
    updateAvailable: true,
  });
  expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
  expect(dep.latestPublishedAt?.toISOString()).toBe('2021-01-01T00:00:00.000Z');
};

const javaSeed = () => {
  registry.java = [{ groupId: 'com.example', artifactId: 'lib', version: '1.0.0' }];
};
const INSTALLED_TS = Date.parse('2020-01-01T00:00:00Z');
const javaOk = (url: string): Response => {
  if (url.includes('core=gav')) return new Response(json({ response: { docs: [{ timestamp: INSTALLED_TS }] } }));
  return new Response(json({ response: { docs: [{ latestVersion: '2.0.0', timestamp: Date.parse('2021-01-01T00:00:00Z') }] } }));
};
const javaNormal = (rows: unknown[]) => {
  const [dep] = deps(rows);
  expect(dep).toMatchObject({ latestVersion: '2.0.0', status: 'MAJOR_BEHIND' });
  expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
};

const npmLicense = (rows: unknown[]) => {
  const [entry] = licenses(rows);
  expect(entry).toMatchObject({ license: 'MIT', needsReview: false });
};

const SITES: SiteSpec[] = [
  {
    label: 'deps/go.ts: the @v/list lookup',
    cap: GO_PROXY_MAX_BYTES,
    host: 'proxy.golang.org',
    seed: goSeed,
    run: () => scanGoDeps('t', 'o', 'r', ['go.mod']),
    target: (url) => url.endsWith('/@v/list'),
    ok: goOk,
    expectNormal: goNormal,
    expectFailed: expectUnknownDep,
  },
  {
    label: 'deps/go.ts: the installed .info lookup',
    cap: GO_PROXY_MAX_BYTES,
    host: 'proxy.golang.org',
    seed: goSeed,
    run: () => scanGoDeps('t', 'o', 'r', ['go.mod']),
    target: (url) => url.endsWith(`/@v/v1.0.0.info`),
    ok: goOk,
    expectNormal: goNormal,
    // Graceful degradation: the row stays, its installed timestamp stays absent.
    expectFailed: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: 'v2.0.0', status: 'MAJOR_BEHIND', publishedAt: null, ageInDays: -1 });
      expect(dep.latestPublishedAt?.toISOString()).toBe('2021-01-01T00:00:00.000Z');
    },
  },
  {
    label: 'deps/go.ts: the latest .info lookup',
    cap: GO_PROXY_MAX_BYTES,
    host: 'proxy.golang.org',
    seed: goSeed,
    run: () => scanGoDeps('t', 'o', 'r', ['go.mod']),
    target: (url) => url.endsWith('/@v/v2.0.0.info'),
    ok: goOk,
    expectNormal: goNormal,
    expectFailed: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: 'v2.0.0', status: 'MAJOR_BEHIND' });
      expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
      expect(dep.latestPublishedAt).toBeNull();
    },
  },
  {
    label: 'deps/java.ts: the search lookup',
    cap: MAVEN_CENTRAL_MAX_BYTES,
    host: 'search.maven.org',
    seed: javaSeed,
    run: () => scanJavaDeps('t', 'o', 'r', ['pom.xml']),
    target: (url) => url.includes('solrsearch') && !url.includes('core=gav'),
    ok: javaOk,
    expectNormal: javaNormal,
    expectFailed: expectUnknownDep,
  },
  {
    label: 'deps/java.ts: the core=gav lookup',
    cap: MAVEN_CENTRAL_MAX_BYTES,
    host: 'search.maven.org',
    seed: javaSeed,
    run: () => scanJavaDeps('t', 'o', 'r', ['pom.xml']),
    target: (url) => url.includes('core=gav'),
    ok: javaOk,
    expectNormal: javaNormal,
    expectFailed: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: '2.0.0', status: 'MAJOR_BEHIND', publishedAt: null, ageInDays: -1 });
      expect(dep.latestPublishedAt?.toISOString()).toBe('2021-01-01T00:00:00.000Z');
    },
  },
  {
    label: 'deps/php.ts: the Packagist p2 lookup',
    cap: PACKAGIST_P2_MAX_BYTES,
    host: 'repo.packagist.org',
    seed: () => {
      registry.php = [{ name: 'vendor/pkg', version: '1.0.0' }];
    },
    run: () => scanPhpDeps('t', 'o', 'r', ['composer.json']),
    target: () => true,
    ok: () =>
      new Response(json({
        packages: {
          'vendor/pkg': [
            { version: '2.0.0', version_normalized: '2.0.0.0', time: '2021-01-01T00:00:00Z' },
            { version: '1.0.0', version_normalized: '1.0.0.0', time: '2020-01-01T00:00:00Z' },
          ],
        },
      })),
    expectNormal: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: '2.0.0', status: 'MAJOR_BEHIND' });
      expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
    },
    expectFailed: expectUnknownDep,
  },
  {
    label: 'deps/python.ts: the PyPI JSON lookup',
    cap: PYPI_PACKAGE_JSON_MAX_BYTES,
    host: 'pypi.org',
    seed: () => {
      registry.python = [{ name: 'example', version: '1.0.0' }];
    },
    run: () => scanPythonDeps('t', 'o', 'r', ['requirements.txt']),
    target: () => true,
    ok: () =>
      new Response(json({
        info: { version: '2.0.0' },
        releases: {
          '1.0.0': [{ upload_time_iso_8601: '2020-01-01T00:00:00Z' }],
          '2.0.0': [{ upload_time_iso_8601: '2021-01-01T00:00:00Z' }],
        },
      })),
    expectNormal: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: '2.0.0', status: 'MAJOR_BEHIND' });
      expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
    },
    expectFailed: expectUnknownDep,
  },
  {
    label: 'deps/rust.ts: the crates.io lookup',
    cap: CRATES_IO_CRATE_MAX_BYTES,
    host: 'crates.io',
    seed: () => {
      registry.rust = [{ name: 'example', version: '1.0.0' }];
    },
    run: () => scanRustDeps('t', 'o', 'r', ['Cargo.toml']),
    target: () => true,
    ok: () =>
      new Response(json({
        crate: { max_stable_version: '2.0.0' },
        versions: [
          { num: '2.0.0', created_at: '2021-01-01T00:00:00Z', yanked: false },
          { num: '1.0.0', created_at: '2020-01-01T00:00:00Z', yanked: false },
        ],
      })),
    expectNormal: (rows) => {
      const [dep] = deps(rows);
      expect(dep).toMatchObject({ latestVersion: '2.0.0', status: 'MAJOR_BEHIND' });
      expect(dep.publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
    },
    expectFailed: expectUnknownDep,
  },
  {
    label: 'license/detector.ts: the npm /latest lookup',
    cap: NPM_LATEST_MAX_BYTES,
    host: 'registry.npmjs.org',
    seed: () => {
      registry.npmDeps = [{ name: 'left-pad', versionSpec: '1.0.0' }];
    },
    run: async () => (await detectLicenses('t', 'o', 'r', 'main')).licenses,
    target: () => true,
    ok: () => new Response(json({ license: 'MIT' })),
    expectNormal: npmLicense,
    expectFailed: expectUnknownLicense,
  },
  {
    label: 'license/java.ts: the POM lookup',
    cap: MAVEN_CENTRAL_MAX_BYTES,
    host: 'repo1.maven.org',
    seed: javaSeed,
    run: () => scanJavaLicenses('t', 'o', 'r', ['pom.xml']),
    target: () => true,
    ok: () => new Response(POM),
    expectNormal: (rows) => {
      const [entry] = licenses(rows);
      expect(entry).toMatchObject({ license: 'MIT License', needsReview: false });
    },
    expectFailed: expectUnknownLicense,
  },
  {
    label: 'license/php.ts: the Packagist p2 lookup',
    cap: PACKAGIST_P2_MAX_BYTES,
    host: 'repo.packagist.org',
    seed: () => {
      registry.php = [{ name: 'vendor/pkg', version: '1.0.0' }];
    },
    run: () => scanPhpLicenses('t', 'o', 'r', ['composer.json']),
    target: () => true,
    ok: () => new Response(json({ packages: { 'vendor/pkg': [{ version: '2.0.0', license: ['MIT'] }] } })),
    expectNormal: npmLicense,
    expectFailed: expectUnknownLicense,
  },
  {
    label: 'license/python.ts: the PyPI JSON lookup',
    cap: PYPI_PACKAGE_JSON_MAX_BYTES,
    host: 'pypi.org',
    seed: () => {
      registry.python = [{ name: 'example', version: '1.0.0' }];
    },
    run: () => scanPythonLicenses('t', 'o', 'r', ['requirements.txt']),
    target: () => true,
    ok: () => new Response(json({ info: { version: '1.0.0', license: 'MIT License' } })),
    expectNormal: npmLicense,
    expectFailed: expectUnknownLicense,
  },
  {
    label: 'license/rust.ts: the crates.io lookup',
    cap: CRATES_IO_CRATE_MAX_BYTES,
    host: 'crates.io',
    seed: () => {
      registry.rust = [{ name: 'example', version: '1.0.0' }];
    },
    run: () => scanRustLicenses('t', 'o', 'r', ['Cargo.toml']),
    target: () => true,
    ok: () => new Response(json({ versions: [{ num: '2.0.0', license: 'MIT OR Apache-2.0', yanked: false }] })),
    expectNormal: npmLicense,
    expectFailed: expectUnknownLicense,
  },
];

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

for (const site of SITES) {
  describe(site.label, () => {
    it('reads a normal registry answer', async () => {
      site.seed();
      stubFetch((url) => site.ok(url));
      site.expectNormal(await site.run());
      expect(warn).not.toHaveBeenCalled();
    });

    it('refuses a declared length above the cap without reading the body', async () => {
      site.seed();
      const over = streamed([], { 'content-length': String(site.cap + 1) });
      stubFetch((url) => (site.target(url) ? over.response : site.ok(url)));
      site.expectFailed(await site.run());
      expect(over.state.pulled).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(site.host));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`exceeds ${site.cap} bytes`));
    });

    it('cancels a body that streams past the cap without a content-length', async () => {
      site.seed();
      const over = streamed([new Uint8Array(site.cap + 1)]);
      stubFetch((url) => (site.target(url) ? over.response : site.ok(url)));
      site.expectFailed(await site.run());
      expect(over.state.cancelled).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('gives the failed-lookup result when the lookup times out', async () => {
      site.seed();
      stubFetch((url) => {
        if (site.target(url)) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return site.ok(url);
      });
      site.expectFailed(await site.run());
    });

    it('gives the failed-lookup result for a non-ok status without reading the body', async () => {
      site.seed();
      const failure = streamed([new TextEncoder().encode('boom')], {}, 500);
      stubFetch((url) => (site.target(url) ? failure.response : site.ok(url)));
      site.expectFailed(await site.run());
      expect(failure.state.pulled).toBe(0);
    });

    it('passes the deadline signal on every registry fetch', async () => {
      site.seed();
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const calls = stubFetch((url) => site.ok(url));
      await site.run();
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.init?.signal).toBeInstanceOf(AbortSignal);
      }
      // One deadline per fetch, each the shared one (the secondary lookups of
      // the Go and Maven sites included).
      expect(timeout).toHaveBeenCalledTimes(calls.length);
      for (const [ms] of timeout.mock.calls) {
        expect(ms).toBe(REGISTRY_TIMEOUT_MS);
      }
    });
  });
}

// The licence name `scanJavaLicenses` reads out of the pom Maven Central
// answers with: of the first `<licenses>` block, the first `<name>` after the
// first `<license>` whose text holds no line break, when a `</license>` follows.
describe('license/java.ts: the licence name of a pom', () => {
  const inLicenses = (body: string) => `<project><licenses>${body}</licenses></project>`;
  const POMS: Array<{ what: string; pom: string; license: string }> = [
    { what: 'a name with whitespace and line breaks around it', pom: inLicenses('<license>\n  <name>\n    Apache-2.0  \n  </name>\n</license>'), license: 'Apache-2.0' },
    { what: 'the first of two licenses', pom: inLicenses('<license><name>MIT</name></license><license><name>BSD-3-Clause</name></license>'), license: 'MIT' },
    { what: 'a name broken over two lines, then a whole one', pom: inLicenses('<license><name>The\nLicense</name></license><license><name>ISC</name></license>'), license: 'ISC' },
    { what: 'a name before the first license tag', pom: inLicenses('<name>project</name><license><name>MIT</name></license>'), license: 'MIT' },
    { what: 'a name with no closing license tag after it', pom: inLicenses('<license><name>MIT</name>'), license: 'UNKNOWN' },
    { what: 'a license without a name', pom: inLicenses('<license><url>https://example.org</url></license>'), license: 'UNKNOWN' },
    { what: 'a license after the first licenses block only', pom: `${inLicenses('')}${inLicenses('<license><name>MIT</name></license>')}`, license: 'UNKNOWN' },
    { what: 'no licenses block', pom: '<project><name>lib</name></project>', license: 'UNKNOWN' },
    { what: 'an empty name', pom: inLicenses('<license><name> </name></license>'), license: '' },
    // A regular expression took seconds for 4,000 of these spaces and for
    // 30,000 characters of these tags; the cap of a pom is 1 MiB.
    { what: 'a name followed by 500,000 spaces and no closing tag', pom: inLicenses(`<license><name>${' '.repeat(500_000)}`), license: 'UNKNOWN' },
    { what: '60,000 opening license and name tags', pom: inLicenses('<license><name>'.repeat(60_000)), license: 'UNKNOWN' },
    { what: '30,000 names broken over two lines', pom: inLicenses(`<license>${'<name>a\nb</name>'.repeat(30_000)}</license>`), license: 'UNKNOWN' },
  ];

  it.each(POMS)('$what: $license', async ({ pom, license }) => {
    javaSeed();
    stubFetch(() => new Response(pom));
    const started = performance.now();
    const [entry] = licenses(await scanJavaLicenses('t', 'o', 'r', ['pom.xml']));
    const took = performance.now() - started;

    expect(entry.license).toBe(license);
    expect(took).toBeLessThan(2_000);
  });
});

// The length limits the scans apply to what a registry answer carries, where
// that answer enters the scanner (lib/scan/work-budget.ts): a Go version over
// MAX_VERSION_CHARS is left out of the pick (so neither the pick nor the age
// comparison ever parses it), and a license text over MAX_LICENSE_TEXT_CHARS
// is stored truncated before the classifier and the entry, with no degraded
// note (the scan counts as successful: PyPI carries whole license texts, so a
// note would keep the success time of every repository using them from
// advancing). A text of exactly the limit is stored byte-identical.
describe('registry answers past the text limits', () => {
  const LICENSE_LIMIT = 256;
  const atLimit = 'x'.repeat(LICENSE_LIMIT);
  const over = 'x'.repeat(LICENSE_LIMIT + 1);
  // 255 characters and an emoji (a surrogate pair): a cut at 256 would end on
  // the lone high surrogate, which Postgres rejects (the whole scan write).
  const splitPair = `${'x'.repeat(LICENSE_LIMIT - 1)}\u{1F600}${'x'.repeat(10)}`;
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const padded = `${' '.repeat(300)}GPL-3.0`;
  // Blanks the cut leaves at its end: the stored text is the identifier alone.
  const cutAfterBlanks = `GPL-3.0${' '.repeat(300)}zzz`;

  const licenseRows = [
    {
      label: 'npm: the license field of /latest',
      seed: () => {
        registry.npmDeps = [{ name: 'left-pad', versionSpec: '1.0.0' }];
      },
      run: async () => (await detectLicenses('t', 'o', 'r', 'main')).licenses,
      ok: (text: string | string[]) => new Response(json({ license: text })),
    },
    {
      label: 'python: info.license of the PyPI JSON',
      seed: () => {
        registry.python = [{ name: 'example', version: '1.0.0' }];
      },
      run: () => scanPythonLicenses('t', 'o', 'r', ['requirements.txt']),
      ok: (text: string | string[]) => new Response(json({ info: { version: '1.0.0', license: text } })),
    },
    {
      label: 'java: the first name of the POM licenses block',
      seed: javaSeed,
      run: () => scanJavaLicenses('t', 'o', 'r', ['pom.xml']),
      ok: (text: string | string[]) => new Response(`<project><licenses><license><name>${text}</name></license></licenses></project>`),
    },
    {
      label: 'rust: the license of the first crates.io version',
      seed: () => {
        registry.rust = [{ name: 'example', version: '1.0.0' }];
      },
      run: () => scanRustLicenses('t', 'o', 'r', ['Cargo.toml']),
      ok: (text: string | string[]) => new Response(json({ versions: [{ num: '2.0.0', license: text, yanked: false }] })),
    },
    {
      label: 'php: the first entry of the Packagist license array',
      seed: () => {
        registry.php = [{ name: 'vendor/pkg', version: '1.0.0' }];
      },
      run: () => scanPhpLicenses('t', 'o', 'r', ['composer.json']),
      ok: (text: string | string[]) => new Response(json({ packages: { 'vendor/pkg': [{ version: '2.0.0', license: [text] }] } })),
    },
  ];

  for (const row of licenseRows) {
    it(`${row.label}: a text over ${LICENSE_LIMIT} characters is stored truncated, the scan is not degraded`, async () => {
      row.seed();
      stubFetch(() => row.ok(over));
      const { value, degraded } = await trackDegraded(row.run);

      expect(licenses(value)[0].license).toBe(atLimit);
      expect(degraded).toBeNull();
    });

    it(`${row.label}: a text of exactly ${LICENSE_LIMIT} characters is unchanged and not degraded`, async () => {
      row.seed();
      stubFetch(() => row.ok(atLimit));
      const { value, degraded } = await trackDegraded(row.run);

      expect(licenses(value)[0].license).toBe(atLimit);
      expect(degraded).toBeNull();
    });

    it(`${row.label}: a cut through a surrogate pair stores a well-formed text`, async () => {
      row.seed();
      stubFetch(() => row.ok(splitPair));
      const { value } = await trackDegraded(row.run);

      const stored = licenses(value)[0].license;
      expect(stored).toBe('x'.repeat(LICENSE_LIMIT - 1));
      expect(loneSurrogate.test(stored)).toBe(false);
    });

    it.each([
      { what: 'padding before the identifier', text: padded },
      // Java classifies the full name (row below), so the cut cannot reach its classification.
      ...(row.label.startsWith('java') ? [] : [{ what: 'blanks after the identifier up to the cut', text: cutAfterBlanks }]),
    ])(`${row.label}: $what past the limit does not change the classification`, async ({ text }) => {
      row.seed();
      stubFetch(() => row.ok(text));
      const { value, degraded } = await trackDegraded(row.run);

      expect(licenses(value)[0]).toMatchObject({ license: 'GPL-3.0', policyViolation: true });
      expect(degraded).toBeNull();
    });
  }

  it('java: a copyleft full name that starts past the limit is still copyleft, the stored name is bounded', async () => {
    javaSeed();
    const name = `${'Acme '.repeat(60)}GNU General Public License`;
    stubFetch(() => new Response(`<project><licenses><license><name>${name}</name></license></licenses></project>`));
    const { value, degraded } = await trackDegraded(() => scanJavaLicenses('t', 'o', 'r', ['pom.xml']));

    expect(licenses(value)[0]).toMatchObject({ license: name.slice(0, LICENSE_LIMIT), policyViolation: true });
    expect(degraded).toBeNull();
  });

  // A value of another shape (an array, an object) is the caller's to reject,
  // and a text of exactly the limit is kept as sent (blanks included):
  // no site's own handling of it differs between a cut and an uncut value, so
  // this is the only place the pass-through is observable.
  it.each([
    { what: 'an array of 300 entries', value: Array.from({ length: 300 }, () => 'MIT') },
    { what: 'a text of exactly the limit with trailing blanks', value: `${'x'.repeat(LICENSE_LIMIT - 2)}  ` },
    { what: 'an object', value: { type: 'MIT', url: 'x'.repeat(400) } },
  ])('boundedLicenseText passes $what through unchanged', async ({ value }) => {
    const { value: out, degraded } = await trackDegraded(async () => boundedLicenseText(value as never));

    expect(out).toBe(value);
    expect(degraded).toBeNull();
  });

  it('go: a list of nothing but over-long versions gives an unknown row, not a parse', async () => {
    goSeed();
    const long = `v1.0.${'9'.repeat(300)}`;
    stubFetch((url) => (url.endsWith('/@v/list') ? new Response(`${long}\n${long}9\n`) : goOk(url)));
    const { value, degraded } = await trackDegraded(() => scanGoDeps('t', 'o', 'r', ['go.mod']));

    const [dep] = deps(value);
    expect(dep).toMatchObject({ installedVersion: 'v1.0.0', latestVersion: '', status: 'UNKNOWN' });
    expect(degraded).toBe('go versions: over 256 characters, skipped');
  });
});
