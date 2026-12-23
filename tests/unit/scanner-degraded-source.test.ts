// Degraded-source marker (task 0f3559ba): drives the REAL scanners and the REAL
// source readers (Dependabot fetch, OSV fetch, manifest discovery, license
// lookup, dependency-age analysis) against an in-memory Repo row. Only the
// GitHub client, the global fetch (OSV, Packagist, registries) and prisma are
// faked.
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
import { fetchPackagistAdvisories } from '@/lib/cve/packagist';
import { trackDegraded } from '@/lib/scan/degraded';
import { MAX_SCAN_WORK_STEPS, scanWork, spendWork } from '@/lib/scan/work-budget';
import { ENTRY_REPOS } from './helpers/entry-cap-repos';

const { store, gh } = vi.hoisted(() => {
  const store = {
    repo: {} as Record<string, unknown>,
    scans: [] as Array<Record<string, unknown>>,
    nextScanId: 1,
    /** Rows handed to createMany per table, summed over the run. */
    rows: { advisory: 0, licenseResult: 0, dependency: 0 },
    /** The advisory rows handed to createMany. */
    advisories: [] as Array<Record<string, unknown>>,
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
    advisory: {
      createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
        store.rows.advisory += data.length;
        store.advisories.push(...data);
        return {};
      }),
    },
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
  gh.getContent.mockImplementation(async ({ path, mediaType }: { path: string; mediaType?: { format: string } }) => {
    const entry = files[path];
    if (entry === undefined) throw httpError(404, 'Not Found');
    if (entry instanceof Error) throw entry;
    if (Array.isArray(entry)) return { data: entry.map((name) => ({ name, type: 'file' })) };
    // A composer.lock is read in the raw media type, the text itself.
    return mediaType?.format === 'raw' ? { data: entry } : b64(entry);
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
  packagist?: Response | Error;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const PACKAGIST_ADVISORIES = 'https://packagist.org/api/security-advisories/';
/** The answer of the advisory endpoint when it has nothing for any name. */
const noAdvisories = () => jsonResponse({ advisories: [] });

function setFetch(fixture: FetchFixture = {}) {
  const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async (input) => {
    const url = String(input);
    const pick = (answer: Response | Error | undefined, fallback: Response) => {
      if (answer instanceof Error) throw answer;
      return answer ? answer.clone() : fallback;
    };
    if (url.includes('api.osv.dev/v1/querybatch')) return pick(fixture.querybatch, jsonResponse({ results: [] }));
    if (url.includes('api.osv.dev/v1/vulns/')) return pick(fixture.vulnDetail, jsonResponse({ id: 'x' }));
    if (url === PACKAGIST_ADVISORIES) return pick(fixture.packagist, noAdvisories());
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
  store.advisories = [];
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

// The Packagist advisory lookup of the CVE scan. Its answer comes from a foreign
// server, so the tables below drive the real scan with one answer each.
describe('Packagist source', () => {
  const composerJson = (require: Record<string, string>) => JSON.stringify({ require });
  const composerLock = (packages: Record<string, string>) =>
    JSON.stringify({ packages: Object.entries(packages).map(([name, version]) => ({ name, version })) });
  const repoOf = (files: Record<string, string>): GitHubFixture => ({ tree: { paths: Object.keys(files) }, files });
  const PHP_REPO = repoOf({
    'composer.json': composerJson({ 'acme/lib': '^1.0' }),
    'composer.lock': composerLock({ 'acme/lib': '1.2.0' }),
  });

  /** A record as the endpoint sends it. */
  const record = (fields: Record<string, unknown> = {}) => ({
    advisoryId: 'PKSA-aaaa-bbbb-cccc',
    packageName: 'acme/lib',
    remoteId: 'acme/lib/CVE-2024-1000.yaml',
    title: 'Injection in acme/lib',
    link: 'https://example.org/advisory',
    cve: 'CVE-2024-1000',
    affectedVersions: '>=1.0.0,<1.4.2',
    source: 'FriendsOfPHP/security-advisories',
    reportedAt: '2024-03-01 23:30:00',
    composerRepository: 'https://packagist.org',
    severity: 'high',
    sources: [
      { name: 'GitHubRepository', remoteId: 'GHSA-repo-repo-repo' },
      { name: 'GitHub', remoteId: 'GHSA-main-main-main' },
      { name: 'FriendsOfPHP/security-advisories', remoteId: 'acme/lib/CVE-2024-1000.yaml' },
    ],
    ...fields,
  });
  /** A second, sound record: whatever happens to the one beside it, its row stays. */
  const SOUND = record({
    advisoryId: 'PKSA-ssss-ssss-ssss',
    cve: 'CVE-2024-2000',
    sources: [{ name: 'GitHub', remoteId: 'GHSA-safe-safe-safe' }],
    remoteId: 'x',
  });
  const OTHER = record({ advisoryId: 'PKSA-oooo-oooo-oooo', cve: null, sources: [], remoteId: 'x' });
  const answer = (advisories: unknown) => jsonResponse({ advisories });

  const ROW = {
    scanId: 'scan-1',
    ghsaId: 'GHSA-main-main-main',
    cveId: 'CVE-2024-1000',
    severity: 'HIGH',
    summary: 'Injection in acme/lib',
    packageName: 'acme/lib',
    ecosystem: 'php',
    vulnerableRange: '>=1.0.0 <1.4.2',
    fixedVersion: '1.4.2',
    publishedAt: new Date('2024-03-01T23:30:00.000Z'),
    url: 'https://example.org/advisory',
    source: 'packagist',
  };
  const PAGE = 'https://packagist.org/security-advisories/PKSA-aaaa-bbbb-cccc';

  const packagistCalls = (fetchMock: ReturnType<typeof setFetch>) =>
    fetchMock.mock.calls.filter(([url]) => String(url) === PACKAGIST_ADVISORIES);
  const namesAsked = (init: unknown) => ((init as RequestInit).body as URLSearchParams).getAll('packages[]');

  // `reportedAt` carries no zone: with a local one away from UTC a reading as
  // local time gives another instant.
  beforeEach(() => vi.stubEnv('TZ', 'America/New_York'));
  afterEach(() => vi.unstubAllEnvs());

  async function scan(fixture: FetchFixture, repo: GitHubFixture = PHP_REPO) {
    seedHealthyAtT1();
    setGitHub(repo);
    const fetchMock = setFetch(fixture);
    await runners.cve();
    expect(store.scans[0].status).toBe('COMPLETED');
    return fetchMock;
  }
  const reasonOf = () => store.scans[0].degradedReason;

  it('a range that holds the locked version becomes an advisory, when OSV has no hit', async () => {
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = await scan({ packagist: answer({ 'acme/lib': [record()] }) });

    expect(store.advisories).toEqual([ROW]);
    expect(store.scans[0]).toMatchObject({ cveCount: 1, highCount: 1, riskScore: 5 });
    expectSuccess('cve');
    // Public names and a generic client name leave, nothing about the repository.
    const calls = packagistCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(namesAsked(calls[0][1])).toEqual(['acme/lib']);
    expect(calls[0][1]).toMatchObject({
      method: 'POST',
      redirect: 'manual',
      headers: { Accept: 'application/json', 'User-Agent': 'depsight/1.0' },
      signal: expect.any(AbortSignal),
    });
    expect(Object.keys(calls[0][1]!.headers!)).toEqual(['Accept', 'User-Agent']);
    // The one deadline of this scan's fetches: OSV sets its own without it.
    expect(deadline.mock.calls).toEqual([[30_000]]);
  });

  const NPM_AND_PHP = repoOf({
    'package.json': NPM_MANIFEST_WITH_DEP,
    'composer.json': composerJson({ 'acme/lib': '1.2.0' }),
  });

  it.each([
    ['OSV answers 500', { querybatch: jsonResponse({}, 500) }, PHP_REPO],
    ['OSV cannot be reached', { querybatch: new Error('fetch failed') }, PHP_REPO],
    // npm is asked first here, and its answer makes the reading of the batch throw.
    ['the OSV answer for an earlier ecosystem cannot be read', { querybatch: jsonResponse({ results: [{ vulns: 5 }] }) }, NPM_AND_PHP],
    [
      'the OSV vulnerability record cannot be read',
      {
        querybatch: jsonResponse({ results: [{ vulns: [{ id: 'GHSA-x' }] }] }),
        vulnDetail: jsonResponse({ id: 'GHSA-x', aliases: 5 }),
      },
      PHP_REPO,
    ],
  ])('Packagist is still asked when %s', async (_name, fixture, repo) => {
    await scan({ ...fixture, packagist: answer({ 'acme/lib': [record()] }) }, repo);

    expect(store.advisories.map((row) => row.source)).toEqual(['packagist']);
    expectDegraded('cve', /OSV/);
    expect(reasonOf()).not.toContain('Packagist');
  });

  it('a repository without PHP dependencies sends Packagist nothing', async () => {
    const fetchMock = await scan({}, repoOf({ 'package.json': NPM_MANIFEST_WITH_DEP }));

    expect(packagistCalls(fetchMock)).toEqual([]);
    expectSuccess('cve');
  });

  it('beside a Dependabot alert and an OSV hit only the advisory neither reports is added', async () => {
    seedHealthyAtT1();
    setGitHub({
      ...PHP_REPO,
      dependabot: [
        {
          security_advisory: { ghsa_id: 'GHSA-main-main-main', severity: 'high', summary: 's' },
          security_vulnerability: { package: { name: 'Acme/Lib', ecosystem: 'composer' } },
        },
      ],
    });
    setFetch({
      querybatch: jsonResponse({ results: [{ vulns: [{ id: 'GHSA-osv' }] }] }),
      vulnDetail: jsonResponse({ id: 'GHSA-osv', aliases: ['CVE-2024-2000'] }),
      packagist: answer({ 'acme/lib': [record(), SOUND, OTHER] }),
    });

    await runners.cve();

    expect(store.advisories.map((row) => [row.source, row.ghsaId])).toEqual([
      ['dependabot', 'GHSA-main-main-main'],
      ['osv', 'GHSA-osv'],
      ['packagist', 'PKSA-oooo-oooo-oooo'],
    ]);
    expectSuccess('cve');
  });

  it.each([
    ['cannot be reached', new TypeError('fetch failed'), 'a request failed'],
    ['times out', new DOMException('aborted due to timeout', 'TimeoutError'), 'a request timed out, the rest was not read'],
    ['answers 500', jsonResponse({ advisories: [] }, 500), 'status that is not ok'],
    ['redirects', new Response(null, { status: 302, headers: { location: 'https://example.org/' } }), 'status that is not ok'],
    ['announces more than 8 MiB', new Response('{}', { headers: { 'content-length': '8388609' } }), 'an answer over 8388608 bytes'],
    ['is no JSON', new Response('<html>secret-of-the-answer'), 'not in the expected form'],
    ['is the JSON null', jsonResponse(null), 'not in the expected form'],
    ['has no advisories field', jsonResponse({ status: 'error' }), 'not in the expected form'],
    ['has a text as its advisories', answer('secret-of-the-answer'), 'not in the expected form'],
    ['has a number as its advisories', answer(1), 'not in the expected form'],
    ['has null as its advisories', answer(null), 'not in the expected form'],
    ['has a filled list as its advisories', answer([record()]), 'not in the expected form'],
    ['has no list for a package', answer({ 'acme/lib': { a: record() } }), 'not in the expected form'],
  ])('an answer that %s degrades the scan and stores no row', async (_name, packagist, reason) => {
    await scan({ packagist });

    expect(store.advisories).toEqual([]);
    expectDegraded('cve', 'Packagist advisories: ');
    expect(reasonOf()).toContain(reason);
    expect(reasonOf()).not.toContain('secret-of-the-answer');
  });

  it('the empty array of an answer without a hit is a success', async () => {
    await scan({ packagist: noAdvisories() });

    expect(store.advisories).toEqual([]);
    expectSuccess('cve');
  });

  it('a package that was not asked for is left out and degrades the scan', async () => {
    await scan({
      packagist: answer({
        'evil/other': [record({ packageName: 'evil/other' })],
        'acme/lib': [SOUND],
      }),
    });

    expect(store.advisories.map((row) => row.packageName)).toEqual(['acme/lib']);
    expectDegraded('cve', 'a package that was not asked for');
  });

  const FIELD = 'Packagist advisories: a record with a missing or wrong field';
  const RANGE = 'Packagist advisories: an affected version range could not be read';

  it.each([
    ['is null', null],
    ['is a text', 'secret-of-the-answer'],
    ['has no advisoryId', record({ advisoryId: undefined })],
    ['has a number as advisoryId', record({ advisoryId: 7 })],
    ['has a path as advisoryId', record({ advisoryId: '../x' })],
    ['has a too long advisoryId', record({ advisoryId: 'a'.repeat(65) })],
    ['names another package', record({ packageName: 'acme/other' })],
    ['has no packageName', record({ packageName: undefined })],
    ['has a list as affectedVersions', record({ affectedVersions: ['<2.0'] })],
  ])('a record that %s is left out and degrades the scan', async (_name, broken) => {
    await scan({ packagist: answer({ 'acme/lib': [broken, SOUND] }) });

    expect(store.advisories.map((row) => row.ghsaId)).toEqual(['GHSA-safe-safe-safe']);
    expectDegraded('cve', FIELD);
    expect(reasonOf()).toBe(FIELD);
  });

  it.each([
    ['in a form that is not read', '^1.0'],
    ['longer than the reader takes', `<2.0|${'<1.0|'.repeat(900)}<2.0`],
    // It costs no more steps than the longest text that is read.
    ['longer than the steps of a scan reach', '<'.repeat(2_000_000)],
  ])('a range %s is left out and degrades the scan', async (_name, affectedVersions) => {
    await scan({ packagist: answer({ 'acme/lib': [record({ affectedVersions }), SOUND] }) });

    expect(store.advisories.map((row) => row.ghsaId)).toEqual(['GHSA-safe-safe-safe']);
    expectDegraded('cve', RANGE);
    expect(reasonOf()).toBe(RANGE);
  });

  const REPOSITORY_PAGE = 'https://github.com/acme/lib/security/advisories/GHSA-link-link-link';
  const GITHUB_ONLY = [{ name: 'GitHub', remoteId: 'GHSA-main-main-main' }];

  // [what the record holds, its fields, the columns that differ from ROW, the reason]
  it.each([
    ['no title', { title: undefined }, { summary: 'PKSA-aaaa-bbbb-cccc' }, FIELD],
    ['an empty title', { title: '' }, { summary: 'PKSA-aaaa-bbbb-cccc' }, FIELD],
    ['a number as title', { title: 5 }, { summary: 'PKSA-aaaa-bbbb-cccc' }, FIELD],
    ['a NUL byte and half a surrogate pair in the title', { title: 'a\u0000b\uD800c \u{1F600}' }, { summary: 'abc \u{1F600}' }, FIELD],
    ['a title cut inside a surrogate pair', { title: `${'t'.repeat(999)}\u{1F600}` }, { summary: 't'.repeat(999) }, null],
    ['a script link', { link: 'javascript:alert(1)' }, { url: PAGE }, null],
    ['a link past 2048 characters', { link: `https://example.org/${'a'.repeat(2048)}` }, { url: PAGE }, null],
    ['an http link', { link: 'http://example.org/a' }, { url: 'http://example.org/a' }, null],
    ['no link', { link: undefined }, { url: PAGE }, FIELD],
    // Without a CVE the two GHSA ids of the record are told apart: the repository's own.
    ['null as cve', { cve: null }, { cveId: null, ghsaId: 'GHSA-repo-repo-repo' }, null],
    ['an empty cve', { cve: '' }, { cveId: null, ghsaId: 'GHSA-repo-repo-repo' }, null],
    ['no cve', { cve: undefined }, { cveId: null, ghsaId: 'GHSA-repo-repo-repo' }, FIELD],
    ['a text that is no CVE id', { cve: 'CVE-2024-1\u0000' }, { cveId: null, ghsaId: 'GHSA-repo-repo-repo' }, FIELD],
    ['only a GitHub id and no CVE', { cve: null, sources: [{ name: 'GitHub', remoteId: 'GHSA-main-main-main' }] }, { cveId: null }, null],
    [
      'only a repository id and a CVE',
      { sources: [{ name: 'GitHubRepository', remoteId: 'GHSA-repo-repo-repo' }] },
      { ghsaId: 'GHSA-repo-repo-repo' },
      null,
    ],
    ['line breaks and bidi controls in the title', { title: 'a\nb\u202Ec\u2028d\u2029e\u0007' }, { summary: 'a b c d e' }, null],
    ['a title of control characters only', { title: '\r\n' }, { summary: 'PKSA-aaaa-bbbb-cccc' }, null],
    ['no reportedAt', { reportedAt: undefined }, { publishedAt: null }, FIELD],
    ['a reportedAt without a time', { reportedAt: '2024-03-01' }, { publishedAt: null }, FIELD],
    ['a month 13', { reportedAt: '2024-13-01 00:00:00' }, { publishedAt: null }, FIELD],
    ['a day past the end of the month', { reportedAt: '2024-02-30 00:00:00' }, { publishedAt: null }, FIELD],
    ['the year 0', { reportedAt: '0000-01-01 00:00:00' }, { publishedAt: null }, FIELD],
    ['critical severity', { severity: 'critical' }, { severity: 'CRITICAL' }, null],
    ['medium severity', { severity: 'medium' }, { severity: 'MEDIUM' }, null],
    ['low severity', { severity: 'low' }, { severity: 'LOW' }, null],
    ['null severity', { severity: null }, { severity: 'UNKNOWN' }, null],
    ['another severity word', { severity: 'moderate' }, { severity: 'UNKNOWN' }, null],
    ['no remoteId', { remoteId: undefined }, {}, FIELD],
    ['no sources', { sources: undefined, remoteId: 'GHSA-only-only-only' }, { ghsaId: 'GHSA-only-only-only' }, FIELD],
    ['a source that is null', { sources: [null] }, { ghsaId: 'PKSA-aaaa-bbbb-cccc' }, FIELD],
    ['a source without a remoteId', { sources: [{ name: 'GitHub' }] }, { ghsaId: 'PKSA-aaaa-bbbb-cccc' }, FIELD],
    ['no GHSA id', { sources: [] }, { ghsaId: 'PKSA-aaaa-bbbb-cccc' }, null],
    ['a GHSA id with a NUL byte', { sources: [{ name: 'GitHub', remoteId: 'GHSA-main-main-main\u0000' }] }, { ghsaId: 'PKSA-aaaa-bbbb-cccc' }, null],
    ['a GHSA id as remoteId only', { sources: [], remoteId: 'GHSA-only-only-only' }, { ghsaId: 'GHSA-only-only-only' }, null],
    // Without a CVE and a repository id, the advisory page the record links says which id is its own.
    ...(
      [
        ['a repository advisory page of another id', REPOSITORY_PAGE, 'GHSA-link-link-link'],
        ['a database advisory page of another id', 'https://github.com/advisories/GHSA-link-link-link', 'GHSA-link-link-link'],
        ['an advisory page over http', 'http://github.com/advisories/GHSA-link-link-link', 'GHSA-main-main-main'],
        ['an advisory page of another host', 'https://example.org/advisories/GHSA-link-link-link', 'GHSA-main-main-main'],
        ['a GitHub page that is no advisory page', 'https://github.com/acme/lib/issues/GHSA-link-link-link', 'GHSA-main-main-main'],
        ['a page below an advisory page', `${REPOSITORY_PAGE}/more`, 'GHSA-main-main-main'],
        ['an advisory page in a query', `https://example.org/?to=${REPOSITORY_PAGE}`, 'GHSA-main-main-main'],
        [
          'an advisory path in the query of a github.com page',
          'https://github.com/login?return_to=/acme/lib/security/advisories/GHSA-link-link-link',
          'GHSA-main-main-main',
        ],
        [
          'an advisory path in a query that starts in the owner part',
          'https://github.com/login?return_to=/lib/security/advisories/GHSA-link-link-link',
          'GHSA-main-main-main',
        ],
        [
          'an advisory path in a query that starts in the repository part',
          'https://github.com/acme/lib?to=/security/advisories/GHSA-link-link-link',
          'GHSA-main-main-main',
        ],
        [
          'an advisory path below a page of the repository',
          'https://github.com/acme/lib/tree/security/advisories/GHSA-link-link-link',
          'GHSA-main-main-main',
        ],
      ] as const
    ).map(([name, link, ghsaId]) => [
      `only a GitHub id, no CVE and ${name}`,
      { cve: null, sources: GITHUB_ONLY, link },
      { cveId: null, ghsaId, url: link },
      null,
    ]),
    [
      'only a GitHub id, no CVE and a space before the advisory link',
      { cve: null, sources: GITHUB_ONLY, link: ` ${REPOSITORY_PAGE}` },
      { cveId: null, ghsaId: 'GHSA-link-link-link', url: REPOSITORY_PAGE },
      null,
    ],
    [
      'only a GitHub id, a CVE that is none and a link to another advisory',
      { cve: 'CVE-x', sources: GITHUB_ONLY, link: REPOSITORY_PAGE },
      { cveId: null, ghsaId: 'GHSA-link-link-link', url: REPOSITORY_PAGE },
      FIELD,
    ],
    [
      'a CVE, only a GitHub id and a link to another advisory',
      { sources: GITHUB_ONLY, link: REPOSITORY_PAGE },
      { url: REPOSITORY_PAGE },
      null,
    ],
    [
      'a repository id, no CVE and a link to another advisory',
      { cve: null, link: REPOSITORY_PAGE },
      { cveId: null, ghsaId: 'GHSA-repo-repo-repo', url: REPOSITORY_PAGE },
      null,
    ],
    [
      'no listed GHSA id and a link to an advisory',
      { cve: null, sources: [], link: REPOSITORY_PAGE },
      { cveId: null, ghsaId: 'PKSA-aaaa-bbbb-cccc', url: REPOSITORY_PAGE },
      null,
    ],
    [
      'a GHSA id as remoteId only and a link to another advisory',
      { cve: null, sources: [], remoteId: 'GHSA-only-only-only', link: REPOSITORY_PAGE },
      { cveId: null, ghsaId: 'GHSA-only-only-only', url: REPOSITORY_PAGE },
      null,
    ],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>, string | null]>)(
    'a record with %s is stored as a row the database takes',
    async (_name, fields, columns, reason) => {
      await scan({ packagist: answer({ 'acme/lib': [record(fields)] }) });

      expect(store.advisories).toEqual([{ ...ROW, ...columns }]);
      expect(reasonOf()).toBe(reason);
    },
  );

  const byId = (id: string, severity: string, github: string | null, repository: string | null) => ({
    ...record({ advisoryId: id, cve: null, severity, remoteId: 'x' }),
    sources: [
      ...(github ? [{ name: 'GitHub', remoteId: github }] : []),
      ...(repository ? [{ name: 'GitHubRepository', remoteId: repository }] : []),
    ],
  });
  const [ONE, TWO, THREE] = ['GHSA-oneo-oneo-oneo', 'GHSA-twot-twot-twot', 'GHSA-thre-thre-thre'];

  // Shapes of the catalogue: advisories that name each other's GHSA ids.
  it.each([
    [
      'two advisories of which one lists the id of the other',
      [byId('PKSA-a', 'high', null, ONE), byId('PKSA-b', 'medium', ONE, TWO)],
      [[ONE, 'HIGH'], [TWO, 'MEDIUM']],
    ],
    [
      'four advisories over three ids',
      [
        byId('PKSA-a', 'medium', TWO, ONE),
        byId('PKSA-b', 'high', ONE, THREE),
        byId('PKSA-c', 'high', TWO, null),
        byId('PKSA-d', 'medium', THREE, TWO),
      ],
      [[THREE, 'HIGH'], [TWO, 'HIGH'], [ONE, 'MEDIUM'], ['PKSA-d', 'MEDIUM']],
    ],
  ])('every one of %s is a row', async (_name, records, rows) => {
    await scan({ packagist: answer({ 'acme/lib': records }) });

    expect(store.advisories.map((row) => [row.ghsaId, row.severity])).toEqual(rows);
    expectSuccess('cve');
  });

  const LINKED = {
    ...byId('PKSA-a', 'high', ONE, null),
    link: `https://github.com/advisories/${THREE}`,
  };

  // [the case, the record, the source that reports an id, that id, the rows]
  it.each([
    ['Dependabot reports the GitHub id another advisory holds', byId('PKSA-a', 'high', ONE, TWO), 'dependabot', ONE, [['dependabot', ONE], ['packagist', TWO]]],
    ['Dependabot reports the listed id of a record that links another', LINKED, 'dependabot', ONE, [['dependabot', ONE], ['packagist', THREE]]],
    ['Dependabot reports the linked id', LINKED, 'dependabot', THREE, [['dependabot', THREE]]],
    ['OSV reports the listed id of a record that links another', LINKED, 'osv', ONE, [['osv', ONE], ['packagist', THREE]]],
    ['OSV reports the linked id', LINKED, 'osv', THREE, [['osv', THREE]]],
  ] as const)('a finding is dropped for its own id alone: %s', async (_name, advisory, source, id, rows) => {
    seedHealthyAtT1();
    const alert = {
      security_advisory: { ghsa_id: id, severity: 'high', summary: 's' },
      security_vulnerability: { package: { name: 'acme/lib', ecosystem: 'composer' } },
    };
    setGitHub({ ...PHP_REPO, ...(source === 'dependabot' ? { dependabot: [alert] } : {}) });
    setFetch({
      ...(source === 'osv'
        ? {
            querybatch: jsonResponse({ results: [{ vulns: [{ id }] }] }),
            vulnDetail: jsonResponse({ id, aliases: [] }),
          }
        : {}),
      packagist: answer({ 'acme/lib': [advisory] }),
    });

    await runners.cve();

    expect(store.advisories.map((row) => [row.source, row.ghsaId])).toEqual(rows);
  });

  it('an answer that writes the name in capitals is read', async () => {
    await scan({ packagist: answer({ 'Acme/Lib': [record({ packageName: 'Acme/Lib' })] }) });

    expect(store.advisories).toEqual([ROW]);
    expectSuccess('cve');
  });

  /** A record no other one shares an id with. */
  const numbered = (i: number, affectedVersions: string) =>
    record({ advisoryId: `PKSA-${i}`, cve: null, sources: [], remoteId: 'x', affectedVersions });
  const numberedAnswer = (count: number, affectedVersions: string) =>
    answer({ 'acme/lib': Array.from({ length: count }, (_, i) => numbered(i, affectedVersions)) });

  it.each([
    [5000, null],
    [5001, 'Packagist advisories: more than 5000 findings, the rest was not kept'],
  ])('of %i findings at most 5000 are kept', async (count, reason) => {
    await scan({ packagist: numberedAnswer(count, '<9') });

    expect(store.advisories).toHaveLength(5000);
    expect(reasonOf()).toBe(reason);
  });

  const SPENT =
    'Packagist advisories work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved';

  it('long ranges use the steps of the scan up, and the findings so far stay', async () => {
    // 400 ranges of 4,000 characters, 8 steps a character.
    await scan({ packagist: numberedAnswer(400, `<9${' '.repeat(3998)}`) });

    expect(store.advisories).toHaveLength(312);
    expect(reasonOf()).toBe(SPENT);
  });

  it('many installed versions use the steps up too', async () => {
    // 600 ranges against 5,000 versions, 4 steps a comparison. A scan reads one
    // locked version per project, so the lookup is called directly.
    const packages = Array.from({ length: 5000 }, (_, i) => ({ name: 'acme/lib', version: `1.0.${i}` }));
    const records = Array.from({ length: 600 }, (_, i) => numbered(i, '>=99'));
    setFetch({ packagist: answer({ 'acme/lib': [...records, numbered(600, '<9')] }) });

    const { value, degraded } = await trackDegraded(() => fetchPackagistAdvisories(packages));

    expect(value).toEqual([]);
    expect(degraded).toBe(SPENT);
  });

  it('steps the scan spent on other matching are gone for the lookup', async () => {
    setFetch({ packagist: answer({ 'acme/lib': [numbered(0, '<9')] }) });

    const { value, degraded } = await trackDegraded(() => {
      spendWork(scanWork(), MAX_SCAN_WORK_STEPS, 'rust');
      return fetchPackagistAdvisories([{ name: 'acme/lib', version: '1.0.0' }]);
    });

    expect(value).toEqual([]);
    expect(degraded).toBe(SPENT);
  });

  // [the case, the time each request takes, the time each is allowed, the reason]
  it.each([
    ['the second gets what is left of it', 45_000, [30_000, 15_000], null],
    ['nothing is left for the second', 60_000, [30_000], 'Packagist advisories: the lookup ran past its deadline, the rest was not read'],
  ])('one deadline for all requests: %s', async (_name, taken, allowed, reason) => {
    const names = Array.from({ length: 501 }, (_, i) => `acme/p${i}`);
    seedHealthyAtT1();
    setGitHub(repoOf({ 'composer.json': composerJson(Object.fromEntries(names.map((n) => [n, '1.2.0']))) }));
    let time = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => time);
    const deadline = vi.spyOn(AbortSignal, 'timeout');
    const other = setFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input !== PACKAGIST_ADVISORIES) return other(input, init);
        time += taken;
        return noAdvisories();
      }),
    );

    await runners.cve();

    expect(deadline.mock.calls.map(([ms]) => ms)).toEqual(allowed);
    expect(reasonOf()).toBe(reason);
  });

  it('asks in lower case and keeps the name the repository declares', async () => {
    const fetchMock = await scan(
      { packagist: answer({ 'acme/lib': [record()] }) },
      repoOf({ 'composer.json': composerJson({ 'Acme/Lib': '1.2.0' }) }),
    );

    expect(namesAsked(packagistCalls(fetchMock)[0][1])).toEqual(['acme/lib']);
    expect(store.advisories).toEqual([{ ...ROW, packageName: 'Acme/Lib' }]);
  });

  // Two projects with their own locks: [the versions, the rows as version range]
  it.each([
    ['the second is in the range', ['2.0.0', '1.2.0'], 1],
    ['both are in the range', ['1.1.0', '1.2.0'], 1],
    ['the first cannot be read', ['1.0.0-custom', '1.2.0'], 1],
    ['neither is in the range', ['2.0.0', '3.0.0'], 0],
    // A version that is not read is no failure of Packagist.
    ['the only readable one is outside', ['1.0.0-custom', '2.0.0'], 0],
  ])('one row per advisory and package over two installed versions: %s', async (_name, versions, count) => {
    const files: Record<string, string> = {};
    versions.forEach((version, i) => {
      files[`p${i}/composer.json`] = composerJson({ 'acme/lib': '*' });
      files[`p${i}/composer.lock`] = composerLock({ 'acme/lib': version });
    });

    await scan({ packagist: answer({ 'acme/lib': [record()] }) }, repoOf(files));

    expect(store.advisories).toHaveLength(count);
    expectSuccess('cve');
  });

  // [the case, what the first request throws, the requests, the rows, the reason]
  it.each([
    ['both requests answer', null, [500, 1], ['acme/p499', 'acme/p500'], null],
    ['the first request fails', new TypeError('fetch failed'), [500, 1], ['acme/p500'], 'a request failed'],
    [
      'no request follows a timeout',
      new DOMException('aborted due to timeout', 'TimeoutError'),
      [500],
      [],
      'a request timed out, the rest was not read',
    ],
  ])('501 packages are asked about in requests of 500 at most: %s', async (_name, thrown, requests, rows, reason) => {
    const names = Array.from({ length: 501 }, (_, i) => `acme/p${i}`);
    seedHealthyAtT1();
    setGitHub(repoOf({ 'composer.json': composerJson(Object.fromEntries(names.map((n) => [n, '1.2.0']))) }));
    const asked: string[][] = [];
    const other = setFetch();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (input !== PACKAGIST_ADVISORIES) return other(input, init);
        asked.push(namesAsked(init));
        if (thrown && asked.length === 1) throw thrown;
        const last = asked[asked.length - 1].at(-1)!;
        return answer({ [last]: [record({ packageName: last })] });
      }),
    );

    await runners.cve();

    expect(asked.map((chunk) => chunk.length)).toEqual(requests);
    expect(asked.flat()).toEqual(names.slice(0, asked.flat().length));
    expect(store.advisories.map((row) => row.packageName)).toEqual(rows);
    if (reason) expectDegraded('cve', `Packagist advisories: ${reason}`);
    else expectSuccess('cve');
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
        if (url === PACKAGIST_ADVISORIES) return noAdvisories();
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
        if (url === PACKAGIST_ADVISORIES) return noAdvisories();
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
