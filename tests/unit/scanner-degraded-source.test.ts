// Degraded-source marker (task 0f3559ba): drives the REAL scanners and the REAL
// source readers (Dependabot fetch, OSV fetch, manifest discovery, license
// lookup, dependency-age analysis) against an in-memory Repo row. Only the
// GitHub client, the global fetch (OSV, registries) and prisma are faked.
//
// A scanner whose source could not be read must not advance its last-success
// time and must show the failure marker; a source that was read and simply had
// nothing to find (404, no manifest, no license file) is still a success.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scanRepository } from '@/lib/cve/scanner';
import { scanLicenses } from '@/lib/license/scanner';
import { scanDependencies } from '@/lib/deps/scanner';
import { failingScanners, getScannerStatuses } from '@/lib/scan/freshness';
import { runPostScanHooks } from '@/lib/alerts/post-scan';
import { ENTRY_REPOS } from './helpers/entry-cap-repos';

const { store, gh } = vi.hoisted(() => {
  const store = {
    repo: {} as Record<string, unknown>,
    scans: [] as Array<Record<string, unknown>>,
    nextScanId: 1,
    /** Rows handed to createMany per table, summed over the run. */
    rows: { advisory: 0, licenseResult: 0, dependency: 0 },
    /** Package names of the license and dependency rows, in the order handed over. */
    names: { licenseResult: [] as string[], dependency: [] as string[] },
  };
  const gh = {
    getTree: vi.fn(),
    reposGet: vi.fn(),
    getContent: vi.fn(),
    listAlerts: vi.fn(),
    paginate: vi.fn(),
  };
  return { store, gh };
});

vi.mock('@/lib/prisma', () => {
  const repoApi = {
    findUnique: vi.fn(async () => store.repo),
    findFirst: vi.fn(async () => store.repo),
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      Object.assign(store.repo, data);
      return store.repo;
    }),
  };
  const scanApi = {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      const scan = { id: `scan-${store.nextScanId++}`, ...data };
      store.scans.push(scan);
      return scan;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const scan = store.scans.find((s) => s.id === where.id)!;
      Object.assign(scan, data);
      return scan;
    }),
  };
  const tx = {
    repo: repoApi,
    scan: scanApi,
    advisory: { createMany: vi.fn(async ({ data }: { data: unknown[] }) => ((store.rows.advisory += data.length), {})) },
    licenseResult: {
      createMany: vi.fn(async ({ data }: { data: Array<{ packageName: string }> }) => {
        store.rows.licenseResult += data.length;
        store.names.licenseResult.push(...data.map((row) => row.packageName));
        return {};
      }),
    },
    dependency: {
      createMany: vi.fn(async ({ data }: { data: Array<{ name: string }> }) => {
        store.rows.dependency += data.length;
        store.names.dependency.push(...data.map((row) => row.name));
        return {};
      }),
    },
  };
  return {
    prisma: {
      repo: repoApi,
      scan: scanApi,
      advisory: { findMany: vi.fn(async () => []) },
      $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
    },
  };
});

vi.mock('@/lib/github', () => ({
  createGitHubClient: () => ({
    paginate: gh.paginate,
    rest: {
      git: { getTree: gh.getTree },
      repos: { get: gh.reposGet, getContent: gh.getContent },
      dependabot: { listAlertsForRepo: gh.listAlerts },
    },
  }),
}));
vi.mock('@/lib/alerts/notifier', () => ({ notifyForScan: vi.fn(async () => undefined) }));
vi.mock('@/lib/alerts/post-scan', () => ({ runPostScanHooks: vi.fn(async () => undefined) }));

const T1 = new Date('2026-07-01T12:00:00.000Z');
const T2 = new Date('2026-07-01T14:00:00.000Z');

type Scanner = 'cve' | 'license' | 'deps';

const runners: Record<Scanner, () => Promise<unknown>> = {
  cve: () => scanRepository('user-1', 'repo-1', 'tok'),
  license: () => scanLicenses('user-1', 'repo-1', 'tok'),
  deps: () => scanDependencies('user-1', 'repo-1', 'tok'),
};
const SCANNERS: Scanner[] = ['cve', 'license', 'deps'];
const errorField = (s: Scanner) => `${s}ScanError`;
const stampField = (s: Scanner) => `${s}ScannedAt`;

function httpError(status: number, message: string, headers?: Record<string, string>) {
  return Object.assign(new Error(message), { status, response: headers ? { headers } : undefined });
}

function b64(text: string) {
  return { data: { content: Buffer.from(text).toString('base64') } };
}

interface GitHubFixture {
  /** Answer for the recursive git tree read. */
  tree?: { paths: string[] } | Error;
  /** Answer per repo-relative file path; a missing key answers 404. The '' key is the root listing. */
  files?: Record<string, string | string[] | Error>;
  dependabot?: Error | unknown[];
}

function setGitHub(fixture: GitHubFixture) {
  const { tree = { paths: [] }, files = {}, dependabot = [] } = fixture;
  gh.reposGet.mockResolvedValue({ data: { default_branch: 'main' } });
  gh.getTree.mockImplementation(async () => {
    if (tree instanceof Error) throw tree;
    return { data: { tree: tree.paths.map((path) => ({ path, type: 'blob' })), truncated: false } };
  });
  gh.getContent.mockImplementation(async ({ path }: { path: string }) => {
    const entry = files[path];
    if (entry === undefined) throw httpError(404, 'Not Found');
    if (entry instanceof Error) throw entry;
    if (Array.isArray(entry)) return { data: entry.map((name) => ({ name, type: 'file' })) };
    return b64(entry);
  });
  gh.paginate.mockImplementation(async () => {
    if (dependabot instanceof Error) throw dependabot;
    return dependabot;
  });
}

/** Every call the GitHub client offers rejects with the same HTTP error. */
function setGitHubRejectingEverything(status: number, message: string) {
  const err = () => httpError(status, message);
  gh.reposGet.mockRejectedValue(err());
  gh.getTree.mockRejectedValue(err());
  gh.getContent.mockRejectedValue(err());
  gh.paginate.mockRejectedValue(err());
}

interface FetchFixture {
  querybatch?: Response | Error;
  vulnDetail?: Response | Error;
  registry?: Response | Error;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function setFetch(fixture: FetchFixture = {}) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const pick = (answer: Response | Error | undefined, fallback: Response) => {
      if (answer instanceof Error) throw answer;
      return answer ? answer.clone() : fallback;
    };
    if (url.includes('api.osv.dev/v1/querybatch')) return pick(fixture.querybatch, jsonResponse({ results: [] }));
    if (url.includes('api.osv.dev/v1/vulns/')) return pick(fixture.vulnDetail, jsonResponse({ id: 'x' }));
    if (url.includes('registry.npmjs.org')) return pick(fixture.registry, jsonResponse({ license: 'MIT', 'dist-tags': { latest: '1.0.0' } }));
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const NPM_MANIFEST_NO_DEPS = JSON.stringify({ name: 'app', version: '1.0.0' });
const NPM_MANIFEST_WITH_DEP = JSON.stringify({ name: 'app', dependencies: { lodash: '4.17.15' } });
const NPM_REPO: GitHubFixture = {
  tree: { paths: ['package.json'] },
  files: { 'package.json': NPM_MANIFEST_NO_DEPS },
};

function markerOf(scanner: Scanner): string | null {
  return getScannerStatuses(store.repo as never)[scanner].error;
}

/** Repo whose every scanner succeeded at T1; the run under test happens at T2. */
function seedHealthyAtT1() {
  store.repo = {
    ...store.repo,
    lastScannedAt: T1,
    cveScannedAt: T1,
    licenseScannedAt: T1,
    depsScannedAt: T1,
    cveScanError: null,
    licenseScanError: null,
    depsScanError: null,
  };
}

function expectDegraded(scanner: Scanner, pattern: RegExp | string) {
  expect(store.repo[stampField(scanner)]).toEqual(T1); // last success did not advance
  expect(store.repo.lastScannedAt).toEqual(T1);
  expect(markerOf(scanner)).toMatch(pattern);
  expect(failingScanners(getScannerStatuses(store.repo as never))).toContain(scanner);
}

function expectSuccess(scanner: Scanner) {
  expect(store.repo[stampField(scanner)]).toEqual(T2);
  expect(store.repo.lastScannedAt).toEqual(T2);
  expect(store.repo[errorField(scanner)]).toBeNull();
}

beforeEach(() => {
  store.repo = {
    id: 'repo-1',
    userId: 'user-1',
    tracked: true,
    owner: 'acme',
    name: 'repo-1',
    fullName: 'acme/repo-1',
    defaultBranch: 'main',
  };
  store.scans = [];
  store.nextScanId = 1;
  store.rows = { advisory: 0, licenseResult: 0, dependency: 0 };
  store.names = { licenseResult: [], dependency: [] };
  for (const fn of Object.values(gh)) fn.mockReset();
  setGitHub({});
  setFetch();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T2);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GitHub client rejecting 401 on every call', () => {
  it.each(SCANNERS)('the %s scanner ends degraded and its last success does not advance', async (scanner) => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(401, 'Bad credentials');

    await runners[scanner]();

    expectDegraded(scanner, /401/);
    expect(markerOf(scanner)).toContain('Bad credentials');
  });

  it('each scanner still completes its scan row: the degraded run stores what it found', async () => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(401, 'Bad credentials');

    for (const scanner of SCANNERS) await runners[scanner]();

    expect(store.scans).toHaveLength(3);
    expect(store.scans.map((s) => s.status)).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
  });

  it('a later run that can read the sources again clears the marker and advances the success time', async () => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(401, 'Bad credentials');
    for (const scanner of SCANNERS) await runners[scanner]();
    for (const scanner of SCANNERS) expect(markerOf(scanner)).not.toBeNull();

    const T3 = new Date('2026-07-01T16:00:00.000Z');
    vi.setSystemTime(T3);
    setGitHub(NPM_REPO);
    for (const scanner of SCANNERS) await runners[scanner]();

    for (const scanner of SCANNERS) {
      expect(store.repo[errorField(scanner)]).toBeNull();
      expect(store.repo[stampField(scanner)]).toEqual(T3);
    }
  });
});

describe('a repository the token can no longer read', () => {
  it.each(SCANNERS)('every call answering 404, the repository lookup included, degrades the %s scanner', async (scanner) => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(404, 'Not Found');

    await runners[scanner]();

    expectDegraded(scanner, /repository not readable/);
  });

  it.each(SCANNERS)('the repository lookup runs at most once per %s scan', async (scanner) => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(404, 'Not Found');

    await runners[scanner]();

    expect(gh.reposGet.mock.calls.length).toBeLessThanOrEqual(1);
    expect(gh.getTree).toHaveBeenCalled();
    expect(gh.getContent).toHaveBeenCalled();
  });

  it.each(SCANNERS)('a repository that exists but has no manifests stays a success for %s (lookup 200, tree and listing 404)', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({ tree: httpError(404, 'Not Found') });

    await runners[scanner]();

    expectSuccess(scanner);
  });

  it.each(SCANNERS)('a repository lookup failing with 500 degrades the %s scanner under its own classification', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({ tree: httpError(404, 'Not Found') });
    gh.reposGet.mockRejectedValue(httpError(500, 'Server Error'));

    await runners[scanner]();

    expectDegraded(scanner, /GitHub repository check: HTTP 500/);
    expect(markerOf(scanner)).not.toMatch(/repository not readable/);
  });

  it.each(SCANNERS)('a tree 404 alone confirms the repository: root listing 500, lookup 404 degrades %s as not readable', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({ tree: httpError(404, 'Not Found'), files: { '': httpError(500, 'Server Error') } });
    gh.reposGet.mockRejectedValue(httpError(404, 'Not Found'));

    await runners[scanner]();

    expectDegraded(scanner, /repository not readable/);
  });

  it.each(SCANNERS)('a root listing 404 alone confirms the repository: tree 500, lookup 404 degrades %s as not readable', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({ tree: httpError(500, 'Server Error') });
    gh.reposGet.mockRejectedValue(httpError(404, 'Not Found'));

    await runners[scanner]();

    expectDegraded(scanner, /repository not readable/);
  });
});

describe('a source that was read and had nothing to find is a success', () => {
  const emptyRepoFixtures: Array<[string, () => void]> = [
    [
      'no manifests, no license file (git tree empty, root listing empty)',
      () => setGitHub({ tree: { paths: [] }, files: { '': [] } }),
    ],
    [
      'the git tree and the root listing both answer 404',
      () => setGitHub({ tree: httpError(404, 'Not Found') }),
    ],
    [
      'a brand-new repository whose git tree answers 409 empty',
      () => setGitHub({ tree: httpError(409, 'Git Repository is empty.') }),
    ],
    [
      'a package.json without dependencies and no license file',
      () => setGitHub(NPM_REPO),
    ],
    [
      'Dependabot alerts are not enabled (404)',
      () => setGitHub({ ...NPM_REPO, dependabot: httpError(404, 'Not Found') }),
    ],
    [
      'Dependabot alerts are not enabled (403, no rate limit)',
      () => setGitHub({ ...NPM_REPO, dependabot: httpError(403, 'Dependabot alerts are disabled for this repository.') }),
    ],
    [
      'a malformed package.json (repository content, not an unreadable source)',
      () => setGitHub({ tree: { paths: ['package.json'] }, files: { 'package.json': '{ not json' } }),
    ],
  ];

  it.each(emptyRepoFixtures)('%s: all three scanners succeed', async (_name, arrange) => {
    seedHealthyAtT1();
    arrange();

    for (const scanner of SCANNERS) await runners[scanner]();

    for (const scanner of SCANNERS) expectSuccess(scanner);
    expect(failingScanners(getScannerStatuses(store.repo as never))).toEqual([]);
  });

  it('a per-package registry failure stays a per-row result, not a scanner failure', async () => {
    seedHealthyAtT1();
    setGitHub({
      tree: { paths: ['package.json'] },
      files: { 'package.json': NPM_MANIFEST_WITH_DEP },
    });
    setFetch({ registry: jsonResponse({}, 500) });

    await runners.license();
    await runners.deps();

    expectSuccess('license');
    expectSuccess('deps');
  });
});

describe('Dependabot source', () => {
  it('a 401 on the Dependabot read alone degrades the CVE scanner while OSV is readable', async () => {
    seedHealthyAtT1();
    setGitHub({ ...NPM_REPO, dependabot: httpError(401, 'Bad credentials') });

    await runners.cve();

    expectDegraded('cve', /Dependabot.*401/s);
  });

  it('a rate-limited Dependabot read (403 with a rate-limit header) degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub({
      ...NPM_REPO,
      dependabot: httpError(403, 'API rate limit exceeded', { 'x-ratelimit-remaining': '0' }),
    });

    await runners.cve();

    expectDegraded('cve', /Dependabot.*403/s);
  });

  it('a Dependabot server error (500) degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub({ ...NPM_REPO, dependabot: httpError(500, 'Server Error') });

    await runners.cve();

    expectDegraded('cve', /Dependabot.*500/s);
  });
});

describe('OSV source', () => {
  const withDependency: GitHubFixture = {
    tree: { paths: ['package.json'] },
    files: { 'package.json': NPM_MANIFEST_WITH_DEP },
  };

  it('a healthy OSV read that finds nothing is a success and does reach the OSV endpoint', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    const fetchMock = setFetch({ querybatch: jsonResponse({ results: [{}] }) });

    await runners.cve();

    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('api.osv.dev/v1/querybatch'))).toBe(true);
    expectSuccess('cve');
  });

  it('an OSV querybatch answering 500 degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    const fetchMock = setFetch({ querybatch: jsonResponse({}, 500) });

    await runners.cve();

    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('api.osv.dev/v1/querybatch'))).toBe(true);
    expectDegraded('cve', /OSV.*500/s);
  });

  it('an OSV querybatch that cannot be reached (network error or timeout) degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    setFetch({ querybatch: new Error('fetch failed') });

    await runners.cve();

    expectDegraded('cve', /OSV.*fetch failed/s);
  });

  it('an OSV query that keeps answering a page token degrades the CVE scanner and gives no success stamp', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    setFetch({ querybatch: jsonResponse({ results: [{ next_page_token: 'more' }] }) });

    await runners.cve();

    expectDegraded('cve', /OSV querybatch pages.*follow-up pages/s);
  });

  it('a vulnerability whose OSV detail cannot be read degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    setFetch({
      querybatch: jsonResponse({ results: [{ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] }] }),
      vulnDetail: jsonResponse({}, 503),
    });

    await runners.cve();

    expectDegraded('cve', /OSV.*503/s);
  });

  it('a vulnerability whose OSV detail request fails outright (network error or timeout) degrades the CVE scanner', async () => {
    seedHealthyAtT1();
    setGitHub(withDependency);
    setFetch({
      querybatch: jsonResponse({ results: [{ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] }] }),
      vulnDetail: new Error('The operation was aborted'),
    });

    await runners.cve();

    expectDegraded('cve', /OSV vulnerability detail.*aborted/s);
  });
});

describe('manifest discovery source', () => {
  it.each(SCANNERS)('a manifest file that cannot be read (500) degrades the %s scanner', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({
      tree: { paths: ['package.json'] },
      files: { 'package.json': httpError(500, 'Server Error') },
    });

    await runners[scanner]();

    expectDegraded(scanner, /500/);
  });

  it.each(SCANNERS)('a git tree that cannot be read (500) while the root probe works degrades the %s scanner', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({
      tree: httpError(500, 'Server Error'),
      files: { '': ['package.json'], 'package.json': NPM_MANIFEST_NO_DEPS },
    });

    await runners[scanner]();

    expectDegraded(scanner, /tree.*500/is);
  });

  it.each(SCANNERS)('a root listing that cannot be read (403) after a missing git tree degrades the %s scanner', async (scanner) => {
    seedHealthyAtT1();
    setGitHub({
      tree: httpError(404, 'Not Found'),
      files: { '': httpError(403, 'Forbidden') },
    });

    await runners[scanner]();

    expectDegraded(scanner, /403/);
  });
});

describe('degraded reason on the completed scan row and the scan.completed hook', () => {
  const hooks = vi.mocked(runPostScanHooks);

  it.each(SCANNERS)('a degraded %s run stores the reason on its scan row and hands it to the hook', async (scanner) => {
    hooks.mockClear();
    seedHealthyAtT1();
    setGitHubRejectingEverything(401, 'Bad credentials');

    await runners[scanner]();

    expect(store.scans).toHaveLength(1);
    expect(store.scans[0].status).toBe('COMPLETED');
    expect(store.scans[0].degradedReason).toMatch(/401/);
    expect(store.scans[0].degradedReason).toContain('Bad credentials');
    // the hook's last argument is the same reason the row carries
    expect(hooks).toHaveBeenCalledTimes(1);
    expect(hooks.mock.calls[0][6]).toBe(store.scans[0].degradedReason);
  });

  it.each(SCANNERS)('a healthy %s run leaves the reason null on the row and in the hook', async (scanner) => {
    hooks.mockClear();
    seedHealthyAtT1();
    setGitHub(NPM_REPO);

    await runners[scanner]();

    expect(store.scans).toHaveLength(1);
    expect(store.scans[0].status).toBe('COMPLETED');
    expect(store.scans[0].degradedReason).toBeNull();
    expect(hooks).toHaveBeenCalledTimes(1);
    expect(hooks.mock.calls[0][6]).toBeNull();
  });

  it('the CVE scanner returns the reason to its caller, and null when healthy', async () => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(401, 'Bad credentials');
    const degraded = (await runners.cve()) as { degradedReason: string | null };
    expect(degraded.degradedReason).toBe(store.scans[0].degradedReason);
    expect(degraded.degradedReason).toMatch(/401/);

    store.scans = [];
    setGitHub(NPM_REPO);
    const healthy = (await runners.cve()) as { degradedReason: string | null };
    expect(healthy.degradedReason).toBeNull();
  });

  it('bounds a long reason to 500 characters', async () => {
    seedHealthyAtT1();
    setGitHubRejectingEverything(500, 'x'.repeat(2000));

    await runners.license();

    const reason = store.scans[0].degradedReason as string;
    expect(reason.length).toBeGreaterThan(0);
    expect(reason.length).toBeLessThanOrEqual(500);
  });
});

// The per-scan limit is 5000 entries per ecosystem, pinned as a literal (a
// documented contract). Above it the scan keeps the first entries in manifest
// order, stores them, and counts as degraded: no success time, a reason with
// ecosystem and counts but no package names.
describe('dependency entry limit', () => {
  /** OSV answers "nothing"; every other host answers 404, so each entry becomes one unknown row. */
  function setCountingFetch() {
    const registryUrls: string[] = [];
    let osvQueries = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: { body?: string }) => {
        const url = String(input);
        if (url.includes('api.osv.dev/v1/querybatch')) {
          const { queries } = JSON.parse(init!.body!) as { queries: unknown[] };
          osvQueries += queries.length;
          return jsonResponse({ results: queries.map(() => ({})) });
        }
        registryUrls.push(url);
        return new Response('{}', { status: 404 });
      }),
    );
    // The per-batch pause of the registry scanners is not what is under test.
    vi.stubGlobal('setTimeout', (fn: () => void) => {
      queueMicrotask(fn);
      return 0;
    });
    return { registryUrls, osvQueries: () => osvQueries };
  }

  const rowsOf = (scanner: Scanner) =>
    scanner === 'license' ? store.rows.licenseResult : scanner === 'deps' ? store.rows.dependency : 0;

  const OVER = ENTRY_REPOS.flatMap((repo) => SCANNERS.map((scanner) => ({ repo, scanner })));

  it.each(OVER)(
    '$repo.eco with 5001 entries: the $scanner scanner keeps 5000, stores them and is degraded',
    async ({ repo, scanner }) => {
      seedHealthyAtT1();
      const files = repo.files(5001);
      setGitHub({ tree: { paths: Object.keys(files) }, files });
      const fetched = setCountingFetch();

      await runners[scanner]();

      const reason = `${repo.eco} dependency entries capped: kept 5000 of 5001`;
      expectDegraded(scanner, reason);
      expect(store.scans).toHaveLength(1);
      expect(store.scans[0].status).toBe('COMPLETED');
      expect(store.scans[0].degradedReason).toBe(reason);
      if (scanner === 'cve') expect(fetched.osvQueries()).toBe(5000);
      else {
        expect(rowsOf(scanner)).toBe(5000);
        // The kept rows are the first 5000 entries of the manifest, not any 5000.
        const stored = scanner === 'license' ? store.names.licenseResult : store.names.dependency;
        expect([...stored].sort()).toEqual(repo.names(5000).sort());
        // Go module licenses are not looked up anywhere; every other entry is one registry request.
        expect(fetched.registryUrls).toHaveLength(scanner === 'license' && repo.eco === 'go' ? 0 : 5000);
      }
    },
    60_000,
  );

  it.each(SCANNERS)('npm with exactly 5000 entries: the %s scanner is not degraded', async (scanner) => {
    seedHealthyAtT1();
    const files = ENTRY_REPOS[0].files(5000);
    setGitHub({ tree: { paths: Object.keys(files) }, files });
    const fetched = setCountingFetch();

    await runners[scanner]();

    expectSuccess(scanner);
    expect(store.scans[0].degradedReason).toBeNull();
    if (scanner === 'cve') expect(fetched.osvQueries()).toBe(5000);
    else expect(rowsOf(scanner)).toBe(5000);
  }, 60_000);

  // The length limits of npm text, pinned as literals like the entry limit. All
  // three scanners read package.json through the same reader, so each of them
  // leaves the entry or the file out and counts as degraded, with the limit
  // but no repository text in the reason.
  const PAST_A_LIMIT = [
    {
      what: 'a package name of 215 characters',
      manifest: { name: 'app', dependencies: { dep: '1.0.0', ['n'.repeat(215)]: '1.0.0' } },
      reason: 'npm package names: over 214 characters, skipped',
      kept: ['dep'],
    },
    {
      what: 'an object key of 4097 characters',
      manifest: { name: 'app', dependencies: { dep: '1.0.0' }, scripts: { ['k'.repeat(4097)]: 'true' } },
      reason: 'npm files: an object key over 4096 characters, file not read',
      kept: [],
    },
    {
      what: 'a dependency spec that is an object without a text',
      manifest: { name: 'app', dependencies: { dep: '1.0.0', odd: { toString: 1 } } },
      reason: 'npm dependency specs: an array or object in place of a spec, left out',
      kept: ['dep'],
    },
    {
      what: 'a dependency map that is an array',
      manifest: { name: 'app', dependencies: ['npm:real@^1.0.0'], devDependencies: { dep: '1.0.0' } },
      reason: 'npm dependency maps: a value that is no object, left out',
      kept: ['dep'],
    },
  ].flatMap((row) => SCANNERS.map((scanner) => ({ ...row, scanner })));

  it.each(PAST_A_LIMIT)('npm with $what: the $scanner scanner leaves it out and is degraded', async ({ manifest, reason, kept, scanner }) => {
    seedHealthyAtT1();
    const files = { 'package.json': JSON.stringify(manifest) };
    setGitHub({ tree: { paths: Object.keys(files) }, files });
    const fetched = setCountingFetch();

    await runners[scanner]();

    expectDegraded(scanner, reason);
    expect(store.scans[0].degradedReason).toBe(reason);
    if (scanner === 'cve') expect(fetched.osvQueries()).toBe(kept.length);
    else expect(scanner === 'license' ? store.names.licenseResult : store.names.dependency).toEqual(kept);
  });
});

// The input budgets of one scan (lib/scan/work-budget.ts): a file over its byte
// limit is not parsed, and a file with more than 20,000 declarations is read up
// to the 20,000th. Both leave entries out of the result, so the scanner must not
// look fixed: no success time, a stored scan that says so, and a reason with the
// ecosystem and the limit but no repository text.
describe('input budgets', () => {
  function setQuietFetch() {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: { body?: string }) => {
        const url = String(input);
        if (url.includes('api.osv.dev/v1/querybatch')) {
          const { queries } = JSON.parse(init!.body!) as { queries: unknown[] };
          return jsonResponse({ results: queries.map(() => ({})) });
        }
        return new Response('{}', { status: 404 });
      }),
    );
    vi.stubGlobal('setTimeout', (fn: () => void) => {
      queueMicrotask(fn);
      return 0;
    });
  }
  const MIB = 1_048_576;

  const OVER_BYTES = ENTRY_REPOS.flatMap((repo) => SCANNERS.map((scanner) => ({ repo, scanner })));

  it.each(OVER_BYTES)('$repo.eco file of 1 MiB + 1 byte: the $scanner scanner reads nothing from it and is degraded', async ({ repo, scanner }) => {
    seedHealthyAtT1();
    const [path, text] = Object.entries(repo.files(3))[0];
    const files = { [path]: text + ' '.repeat(MIB + 1 - Buffer.byteLength(text)) };
    setGitHub({ tree: { paths: Object.keys(files) }, files });
    setQuietFetch();

    await runners[scanner]();

    const reason = `${repo.eco} files over the size limit: a file over ${MIB} bytes was not read`;
    expectDegraded(scanner, reason);
    expect(store.scans).toHaveLength(1);
    expect(store.scans[0].status).toBe('COMPLETED');
    expect(store.scans[0].degradedReason).toBe(reason);
    expect(store.rows.advisory + store.rows.licenseResult + store.rows.dependency).toBe(0);
  });

  // The license and dependency-age scanners read composer.json through their own
  // collector (`collectPhpDeps`), the CVE scan through the one that resolves
  // locks; each applies the limit to its own read of the file.
  const OVER_DECLARATIONS = [ENTRY_REPOS[0], ENTRY_REPOS[5]].flatMap((repo) => SCANNERS.map((scanner) => ({ repo, scanner })));

  it.each(OVER_DECLARATIONS)('$repo.eco with 20,001 declarations: the $scanner scanner is degraded and stores the entries it kept', async ({ repo, scanner }) => {
    seedHealthyAtT1();
    const files = repo.files(20_001);
    setGitHub({ tree: { paths: Object.keys(files) }, files });
    setQuietFetch();

    await runners[scanner]();

    const reason = `${repo.eco} declarations over the file limit: the first 20000 declarations of a file were read, the rest was not`;
    expectDegraded(scanner, reason);
    expect(store.scans[0].degradedReason).toContain(reason);
    if (scanner !== 'cve') {
      const stored = scanner === 'license' ? store.names.licenseResult : store.names.dependency;
      expect(stored).toHaveLength(5000);
    }
  }, 60_000);
});
