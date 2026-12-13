/**
 * The OSV channel queries every supported ecosystem a repo contains, each with
 * its own OSV ecosystem name, not only the primary one. The REAL pipeline
 * (detectEcosystem -> collectDeps -> OSV querybatch) runs on a synthetic
 * repository; only the GitHub client and `fetch` are mocked.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@/lib/github', async () => (await import('./helpers/npm-repo-fixture')).githubMockModule());

// Lets one test make the PHP dependency collection throw (a real read failure
// is swallowed per file by fetchManifestContents, so it cannot be provoked
// through the GitHub mock).
const phpCollect = vi.hoisted(() => ({ fail: false, observedLocks: [] as unknown[] }));
vi.mock('@/lib/manifests/php', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/manifests/php')>();
  return {
    ...actual,
    collectPhpDepsResolved: (...args: Parameters<typeof actual.collectPhpDepsResolved>) => {
      if (phpCollect.fail) throw new Error('php collect boom');
      phpCollect.observedLocks.push(args[4]);
      return actual.collectPhpDepsResolved(...args);
    },
  };
});

// Counts how often the OSV channel asks for the recorded versions of a name and
// how many elements of the answers it reads; the real function runs.
const versionReads = vi.hoisted(() => ({ calls: 0, elements: 0 }));
vi.mock('@/lib/manifest-discovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/manifest-discovery')>();
  return {
    ...actual,
    lockfileVersionsOf: (...args: Parameters<typeof actual.lockfileVersionsOf>) => {
      versionReads.calls += 1;
      return new Proxy(actual.lockfileVersionsOf(...args), {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) versionReads.elements += 1;
          return Reflect.get(target, key, receiver);
        },
      });
    },
  };
});

import { fetchOsvAdvisories, osvScanTargets } from '@/lib/cve/osv';
import type { EcosystemInfo } from '@/lib/ecosystem';
import { detectEcosystem } from '@/lib/manifest-discovery';
import { trackDegraded } from '@/lib/scan/degraded';
import {
  MAX_NPM_JSON_KEY_CHARS,
  MAX_NPM_NAME_CHARS,
  MAX_NPM_RANGE_COMPARATORS,
  MAX_NPM_SPEC_CHARS,
  MAX_NPM_SPEC_TEXT_CHARS,
  MAX_NPM_VERSION_CHARS,
} from '@/lib/scan/entry-cap';
import { contentReads, loadRepo, v1, v3, yarn, type Scenario } from './helpers/npm-repo-fixture';
import { ENTRY_REPOS } from './helpers/entry-cap-repos';
import { countLongKeyOps } from './helpers/long-key-ops';
import { countSemverWork } from './helpers/semver-work';
import { WORKSPACE_SCENARIOS } from './helpers/npm-workspace-scenarios';

const pkg = (deps: Record<string, string>) => JSON.stringify({ name: 'p', dependencies: deps });
const composer = (require: Record<string, string>) => JSON.stringify({ require });

/** Eight root-level npm sub-projects, as in the repo that exposed the gap. */
const NPM_PROJECTS: Record<string, string> = Object.fromEntries(
  Array.from({ length: 8 }, (_, i) => [`app-${i}/package.json`, pkg({ lodash: '4.17.20' })]),
);
const COMPOSER_JSON = composer({
  php: '>=8.1',
  'symfony/http-kernel': '^6.4.1',
  'monolog/monolog': '^3.5',
});
// A realistic lock: a direct dependency resolved above its floor (with the `v`
// prefix composer writes), a direct one at its floor, a transitive package and
// a dev package the composer.json does not list.
const lockEntry = (name: string, version: string) => ({ name, version, type: 'library' });
const COMPOSER_LOCK = JSON.stringify({
  packages: [
    lockEntry('symfony/http-kernel', 'v6.4.13'),
    lockEntry('monolog/monolog', '3.5.0'),
    lockEntry('psr/log', '3.0.0'),
    lockEntry('some/branch', 'dev-main'),
    lockEntry('some/branch-range', '1.0.x-dev'),
    lockEntry('some/branch-named', 'dev-release-2'),
  ],
  'packages-dev': [lockEntry('phpunit/phpunit', '10.5.1')],
});
const PHP_PROJECT: Record<string, string> = {
  'notification-service/composer.json': COMPOSER_JSON,
  'notification-service/composer.lock': COMPOSER_LOCK,
};
/** The same project without its lock. */
const PHP_PROJECT_NO_LOCK: Record<string, string> = {
  'notification-service/composer.json': COMPOSER_JSON,
};

interface Query {
  ecosystem: string;
  name: string;
  version: string;
}

interface PagingOptions {
  /**
   * `ecosystem:name` -> the vuln ids of each page of that query. A query with
   * more than one page answers `next_page_token` on every page but the last,
   * and a request with `page_token` gets the page the token names.
   */
  pages?: Record<string, string[][]>;
  /** A follow-up request (one with a `page_token`) answers this HTTP status. */
  followUpStatus?: number;
  /** Each page of a `pages` query names a next page, however many were asked for. */
  endless?: boolean;
  /** The `next_page_token` of a `pages` query, as the stub sends it; `null` is sent as an explicit null. */
  token?: unknown;
  /** A follow-up request answers 200 with this body instead of its pages. */
  followUpBody?: unknown;
  /** A follow-up request answers fewer results than queries were sent (none). */
  shortFollowUp?: boolean;
}

/**
 * Stub `fetch`: records every querybatch query and vuln-detail request.
 * `hits` maps `ecosystem:name` to the vuln id OSV reports for it;
 * `failEcosystem` makes the querybatch for that OSV ecosystem answer 503;
 * `paging` adds queries whose results arrive over several pages.
 */
function stubOsv(hits: Record<string, string> = {}, failEcosystem?: string, paging: PagingOptions = {}) {
  const queries: Query[] = [];
  const batches: number[] = [];
  const detailIds: string[] = [];
  const requests: Array<{ queries: Array<{ package: { name: string; ecosystem: string }; version: string; page_token?: string }> }> = [];
  const pages = paging.pages ?? {};
  const ownerOf = (id: string): string => {
    const paged = Object.entries(pages).find(([, list]) => list.some((ids) => ids.includes(id)));
    if (paged) return paged[0];
    return Object.entries(hits)
      .find(([, v]) => v === id)![0]
      .replace(/@[^@/]*$/, '');
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes('querybatch')) {
        const body = JSON.parse(init!.body!) as (typeof requests)[number];
        requests.push(body);
        batches.push(body.queries.length);
        for (const q of body.queries) {
          queries.push({ ecosystem: q.package.ecosystem, name: q.package.name, version: q.version });
        }
        if (failEcosystem && body.queries.some((q) => q.package.ecosystem === failEcosystem)) {
          return { ok: false, status: 503, json: async () => ({}) };
        }
        const isFollowUp = body.queries.some((q) => q.page_token !== undefined);
        if (paging.followUpStatus && isFollowUp) {
          return { ok: false, status: paging.followUpStatus, json: async () => ({}) };
        }
        if (paging.followUpBody !== undefined && isFollowUp) {
          return { ok: true, json: async () => paging.followUpBody };
        }
        if (paging.shortFollowUp && isFollowUp) {
          return { ok: true, json: async () => ({ results: [] }) };
        }
        return {
          ok: true,
          json: async () => ({
            results: body.queries.map((q) => {
              const key = `${q.package.ecosystem}:${q.package.name}`;
              const list = pages[key];
              if (list) {
                const n = q.page_token === undefined ? 0 : Number(q.page_token.replace('page-', ''));
                const ids = list[Math.min(n, list.length - 1)];
                const more = paging.endless || n < list.length - 1;
                return {
                  vulns: ids.map((id) => ({ id })),
                  ...(more ? { next_page_token: 'token' in paging ? paging.token : `page-${n + 1}` } : {}),
                };
              }
              const id = hits[`${key}@${q.version}`] ?? hits[key];
              return id ? { vulns: [{ id }] } : {};
            }),
          }),
        };
      }
      const id = decodeURIComponent(u.split('/vulns/')[1]);
      detailIds.push(id);
      const [ecosystem, name] = ownerOf(id).split(/:(.*)/s).slice(0, 2);
      return {
        ok: true,
        json: async () => ({
          id,
          summary: `advisory ${id}`,
          database_specific: { severity: 'HIGH' },
          affected: [
            {
              package: { ecosystem, name },
              ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '9.9.9' }] }],
            },
          ],
        }),
      };
    }),
  );
  return { queries, batches, detailIds, requests };
}

async function scan(scenario: Scenario) {
  loadRepo(scenario);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    return await trackDegraded(() => fetchOsvAdvisories('t', 'o', 'r', 'main'));
  } finally {
    warn.mockRestore();
  }
}

const manyComposer = (n: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `svc-${String(i).padStart(3, '0')}/composer.json`,
      composer({ 'acme/lib': '1.0.0' }),
    ]),
  );

afterEach(() => {
  vi.unstubAllGlobals();
  phpCollect.fail = false;
  phpCollect.observedLocks = [];
  versionReads.calls = 0;
  versionReads.elements = 0;
});

describe('OSV channel covers every supported ecosystem of a repo', () => {
  it('queries Packagist for a nested composer project beside root-level npm projects, at the locked versions', async () => {
    const osv = stubOsv();
    await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    const packagist = osv.queries.filter((q) => q.ecosystem === 'Packagist');
    expect(packagist.map((q) => `${q.name}@${q.version}`).sort()).toEqual([
      'monolog/monolog@3.5.0',
      'phpunit/phpunit@10.5.1',
      'psr/log@3.0.0',
      'symfony/http-kernel@6.4.13',
    ]);
    expect(osv.queries.filter((q) => q.ecosystem === 'npm').map((q) => q.name)).toEqual(['lodash']);
  });

  it('without a composer.lock the composer.json constraint floors are queried', async () => {
    const osv = stubOsv();
    const { degraded } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT_NO_LOCK } });

    expect(
      osv.queries.filter((q) => q.ecosystem === 'Packagist').map((q) => `${q.name}@${q.version}`).sort(),
    ).toEqual(['monolog/monolog@3.5', 'symfony/http-kernel@6.4.1']);
    // A missing lock (404) is normal repository content, never a degraded source.
    expect(degraded).toBeNull();
  });

  it('a locked version above the floor clears an advisory that only affects the floor', async () => {
    stubOsv({ 'Packagist:symfony/http-kernel@6.4.1': 'GHSA-floor' });
    const withLock = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });
    expect(withLock.value.advisories).toEqual([]);

    stubOsv({ 'Packagist:symfony/http-kernel@6.4.1': 'GHSA-floor' });
    const noLock = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT_NO_LOCK } });
    expect(noLock.value.advisories.map((a) => a.packageName)).toEqual(['symfony/http-kernel']);
  });

  it('a lock-only (transitive) package is queried and its advisory reported', async () => {
    stubOsv({ 'Packagist:psr/log@3.0.0': 'GHSA-transitive' });
    const { value } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(value.advisories.map((a) => [a.packageName, a.ecosystem])).toEqual([['psr/log', 'php']]);
  });

  const FLOORS = ['monolog/monolog@3.5', 'symfony/http-kernel@6.4.1'];
  const packagistQueries = (osv: ReturnType<typeof stubOsv>) =>
    osv.queries.filter((q) => q.ecosystem === 'Packagist').map((q) => `${q.name}@${q.version}`).sort();

  it('a malformed composer.lock falls back to the floors without a degraded marker', async () => {
    const osv = stubOsv();
    const { degraded } = await scan({
      files: { ...NPM_PROJECTS, ...PHP_PROJECT_NO_LOCK, 'notification-service/composer.lock': '{not json' },
    });

    expect(degraded).toBeNull();
    expect(packagistQueries(osv)).toEqual(FLOORS);
  });

  it('an empty composer.lock (the shape of an unreadable large file) falls back to the floors without a degraded marker', async () => {
    const osv = stubOsv();
    const { degraded } = await scan({
      files: { ...NPM_PROJECTS, ...PHP_PROJECT_NO_LOCK, 'notification-service/composer.lock': '' },
    });

    expect(degraded).toBeNull();
    expect(packagistQueries(osv)).toEqual(FLOORS);
  });

  it('a composer.lock served empty by the default contents type is read through the raw type', async () => {
    const osv = stubOsv();
    const { degraded } = await scan({
      files: { ...NPM_PROJECTS, ...PHP_PROJECT },
      oversize: ['notification-service/composer.lock'],
    });

    expect(degraded).toBeNull();
    expect(packagistQueries(osv)).toContain('symfony/http-kernel@6.4.13');
    expect(packagistQueries(osv)).toContain('psr/log@3.0.0');
  });

  it('hands the composer.lock files of a complete tree walk to the PHP collection', async () => {
    stubOsv();
    await scan({
      files: {
        ...NPM_PROJECTS,
        ...PHP_PROJECT,
        'other-service/composer.json': composer({ 'acme/lib': '1.0.0' }),
      },
    });

    expect(phpCollect.observedLocks).toEqual([['notification-service/composer.lock']]);
  });

  it('a composer.lock whose read fails is a degraded source and the floors are queried', async () => {
    const osv = stubOsv();
    const { degraded } = await scan({
      files: { ...NPM_PROJECTS, ...PHP_PROJECT },
      fail: ['notification-service/composer.lock'],
    });

    expect(degraded).toContain('GitHub file read');
    expect(packagistQueries(osv)).toEqual(FLOORS);
  });

  it('constraints without a lock are queried at a plain version (wildcard and alternatives)', async () => {
    const osv = stubOsv();
    await scan({
      files: {
        'composer.json': composer({
          'symfony/console': '6.4.*',
          'symfony/yaml': '^5.4|^6.0',
          'acme/range': '>=2.1 <3.0',
          'acme/any': '*',
          'acme/dev': 'dev-main',
          'acme/spaced': '>= 2.3 < 3.0',
          'acme/stability': '^1.4@beta',
          'acme/aliased': '2.5.0 as 2.0.0',
          'acme/branch-alias': '1.0.x-dev',
          'acme/branch': 'dev-release-2.x',
        }),
      },
    });

    expect(osv.queries.map((q) => `${q.name}@${q.version}`).sort()).toEqual([
      'acme/aliased@2.5.0',
      'acme/range@2.1',
      'acme/spaced@2.3',
      'acme/stability@1.4',
      'symfony/console@6.4.0',
      'symfony/yaml@5.4',
    ]);
  });

  it('negative control: without a composer project there is no Packagist query', async () => {
    const osv = stubOsv();
    await scan({ files: { ...NPM_PROJECTS } });

    expect(osv.queries.filter((q) => q.ecosystem === 'Packagist')).toEqual([]);
    expect(osv.queries.map((q) => q.ecosystem)).toEqual(['npm']);
  });

  it('a repo with one ecosystem sends the same single querybatch as before', async () => {
    const osv = stubOsv();
    const result = await scan({ files: { ...NPM_PROJECTS } });

    expect(osv.batches).toEqual([1]);
    expect(osv.queries).toEqual([{ ecosystem: 'npm', name: 'lodash', version: '4.17.20' }]);
    expect(result.degraded).toBeNull();
    expect(result.value.ecosystem).toBe('npm');
  });

  it('advisories carry the real ecosystem, the primary stays the returned label', async () => {
    stubOsv({ 'npm:lodash': 'GHSA-npm', 'Packagist:symfony/http-kernel': 'GHSA-php' });
    const { value } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(value.ecosystem).toBe('npm');
    const byPackage = Object.fromEntries(
      value.advisories.map((a) => [a.packageName, a.ecosystem]),
    );
    expect(byPackage).toEqual({ lodash: 'npm', 'symfony/http-kernel': 'php' });
    expect(value.advisories.find((a) => a.ecosystem === 'php')?.fixedVersion).toBe('9.9.9');
  });

  it('fetches the details of a vuln id shared by two ecosystems once', async () => {
    const osv = stubOsv({ 'npm:lodash': 'GHSA-shared', 'Packagist:monolog/monolog': 'GHSA-shared' });
    // hits maps by id for detail lookup, so the shared id resolves to the first entry
    const { value } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(osv.detailIds).toEqual(['GHSA-shared']);
    expect(value.advisories.map((a) => a.ecosystem).sort()).toEqual(['npm', 'php']);
  });

  it('a primary ecosystem OSV cannot query does not hide a supported secondary one', async () => {
    const osv = stubOsv();
    await scan({ files: { Gemfile: 'source "https://rubygems.org"', ...PHP_PROJECT } });

    expect(osv.queries.every((q) => q.ecosystem === 'Packagist')).toBe(true);
    expect(osv.queries).toHaveLength(4);
  });

  it('a failing secondary ecosystem is reported under its name and keeps the primary result', async () => {
    stubOsv({ 'npm:lodash': 'GHSA-npm' }, 'Packagist');
    const { value, degraded } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(degraded).toContain('OSV querybatch (php): HTTP 503');
    expect(value.advisories.map((a) => a.packageName)).toEqual(['lodash']);
  });

  it('a secondary ecosystem whose dependency collection throws does not drop the primary result', async () => {
    phpCollect.fail = true;
    stubOsv({ 'npm:lodash': 'GHSA-npm' });
    const { value, degraded } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(degraded).toContain('OSV dependency collection (php): php collect boom');
    expect(value.advisories.map((a) => a.packageName)).toEqual(['lodash']);
  });

  it('a primary ecosystem whose dependency collection throws does not drop the secondary result', async () => {
    phpCollect.fail = true;
    stubOsv({ 'npm:lodash': 'GHSA-npm' });
    // composer.json at the root makes php the primary ecosystem
    const { value, degraded } = await scan({
      files: { 'composer.json': composer({}), 'web/package.json': pkg({ lodash: '4.17.20' }) },
    });

    expect(value.ecosystem).toBe('php');
    expect(degraded).toContain('OSV dependency collection: php collect boom');
    expect(value.advisories.map((a) => a.packageName)).toEqual(['lodash']);
  });

  it('a failing primary ecosystem keeps the plain label and the secondary result', async () => {
    stubOsv({ 'Packagist:symfony/http-kernel': 'GHSA-php' }, 'npm');
    const { value, degraded } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(degraded).toContain('OSV querybatch: HTTP 503');
    expect(degraded).not.toContain('(npm)');
    expect(value.advisories.map((a) => a.packageName)).toEqual(['symfony/http-kernel']);
  });
});

describe('OSV querybatch pages', () => {
  const NPM_ONE = { files: { 'package.json': pkg({ lodash: '4.17.20' }) } };
  const NPM_TWO = { files: { 'package.json': pkg({ lodash: '4.17.20', express: '4.18.0' }) } };

  it.each([
    {
      name: 'a second page is read and both pages are reported',
      pages: [['GHSA-page-1'], ['GHSA-page-2']],
      ids: ['GHSA-page-1', 'GHSA-page-2'],
      requestCount: 2,
    },
    {
      name: 'a chain of three pages is followed to its end',
      pages: [['GHSA-page-1'], ['GHSA-page-2'], ['GHSA-page-3']],
      ids: ['GHSA-page-1', 'GHSA-page-2', 'GHSA-page-3'],
      requestCount: 3,
    },
  ])('$name', async ({ pages, ids, requestCount }) => {
    const osv = stubOsv({}, undefined, { pages: { 'npm:lodash': pages } });
    const { value, degraded } = await scan(NPM_ONE);

    expect(value.advisories.map((a) => a.ghsaId).sort()).toEqual([...ids].sort());
    expect(value.advisories.every((a) => a.packageName === 'lodash')).toBe(true);
    expect(osv.requests).toHaveLength(requestCount);
    expect(degraded).toBeNull();
  });

  it.each([
    { paged: 'lodash', pages: [['GHSA-paged-1'], ['GHSA-paged-2']] },
    { paged: 'express', pages: [['GHSA-paged-1'], ['GHSA-paged-2']] },
    // Only the second dep of the chunk is paged, over three pages: the third
    // request must still name that dep, not the first of the chunk.
    { paged: 'express', pages: [['GHSA-paged-1'], ['GHSA-paged-2'], ['GHSA-paged-3']] },
  ])(
    'asks again for the paged query only ($paged, $pages.length pages), with its package, version and the page token, and the pages land on that dep',
    async ({ paged, pages }) => {
      const other = paged === 'lodash' ? 'express' : 'lodash';
      const osv = stubOsv({ [`npm:${other}`]: 'GHSA-other' }, undefined, {
        pages: { [`npm:${paged}`]: pages },
      });
      const { value } = await scan(NPM_TWO);

      expect(osv.requests).toHaveLength(pages.length);
      expect(osv.requests[0].queries.every((q) => q.page_token === undefined)).toBe(true);
      expect(osv.requests[0].queries).toHaveLength(2);
      for (let k = 1; k < pages.length; k++) {
        expect(osv.requests[k].queries).toEqual([
          {
            version: paged === 'lodash' ? '4.17.20' : '4.18.0',
            package: { name: paged, ecosystem: 'npm' },
            page_token: `page-${k}`,
          },
        ]);
      }
      const byPackage = (name: string) =>
        value.advisories.filter((a) => a.packageName === name).map((a) => a.ghsaId).sort();
      expect(byPackage(paged)).toEqual(pages.flat().sort());
      expect(byPackage(other)).toEqual(['GHSA-other']);
    },
  );

  it.each([
    {
      name: 'a query still paged at the limit is cut and the scan is degraded',
      paging: { endless: true },
      requestCount: 11,
      degradedLine:
        'OSV querybatch pages: a query still had more results after 10 follow-up pages, the rest was not read',
    },
    {
      name: 'a follow-up page that answers 503 keeps the first page and degrades the scan',
      paging: { followUpStatus: 503 },
      requestCount: 2,
      degradedLine: 'OSV querybatch pages: HTTP 503',
    },
    {
      name: 'a page token that is no string degrades the scan and stops that query',
      paging: { token: 42 },
      requestCount: 1,
      degradedLine:
        'OSV querybatch pages: a page or page token in an unexpected form, the rest of a query was not read',
    },
    {
      name: 'an empty page token degrades the scan and stops that query',
      paging: { token: '' },
      requestCount: 1,
      degradedLine:
        'OSV querybatch pages: a page or page token in an unexpected form, the rest of a query was not read',
    },
    {
      name: 'a follow-up page with fewer results than queries sent degrades the scan',
      paging: { shortFollowUp: true },
      requestCount: 2,
      degradedLine:
        'OSV querybatch pages: a page or page token in an unexpected form, the rest of a query was not read',
    },
    {
      name: 'a follow-up body whose results is an object degrades the scan',
      paging: { followUpBody: { results: {} } },
      requestCount: 2,
      degradedLine: 'OSV querybatch pages: a response in an unexpected form',
    },
    {
      name: 'a follow-up body whose results is a long string degrades the scan',
      paging: { followUpBody: { results: 'x'.repeat(50) } },
      requestCount: 2,
      degradedLine: 'OSV querybatch pages: a response in an unexpected form',
    },
    {
      name: 'a null page token ends the query without degrading the scan',
      paging: { token: null },
      requestCount: 1,
      degradedLine: null,
    },
  ])('$name', async ({ paging, requestCount, degradedLine }) => {
    const osv = stubOsv({}, undefined, {
      pages: { 'npm:lodash': [['GHSA-page-1'], ['GHSA-page-2']] },
      ...paging,
    });
    const { value, degraded } = await scan(NPM_ONE);

    expect(degraded).toBe(degradedLine);
    expect(osv.requests).toHaveLength(requestCount);
    expect(value.advisories.map((a) => a.ghsaId)).toContain('GHSA-page-1');
  });

  it('a secondary ecosystem names itself in the degraded line of its pages', async () => {
    stubOsv({ 'npm:lodash': 'GHSA-npm' }, undefined, {
      pages: { 'Packagist:symfony/http-kernel': [['GHSA-php-1'], ['GHSA-php-2']] },
      followUpStatus: 503,
    });
    const { degraded } = await scan({ files: { ...NPM_PROJECTS, ...PHP_PROJECT } });

    expect(degraded).toBe('OSV querybatch pages (php): HTTP 503');
  });
});

describe('detectEcosystem manifestPathsByEcosystem', () => {
  it('lists the supported ecosystems, with the primary one equal to manifestPaths', async () => {
    loadRepo({
      files: {
        'package.json': pkg({}),
        'svc/composer.json': composer({}),
        'tool/go.mod': 'module x\n',
        'Gemfile': '',
      },
    });
    const info = await detectEcosystem('t', 'o', 'r', 'main');

    expect(info.ecosystem).toBe('npm');
    expect(info.manifestPaths).toEqual(['package.json']);
    expect(info.manifestPathsByEcosystem).toEqual({
      npm: ['package.json'],
      php: ['svc/composer.json'],
      go: ['tool/go.mod'],
    });
  });

  it('a single-ecosystem repo has one entry', async () => {
    loadRepo({ files: { ...NPM_PROJECTS } });
    const info = await detectEcosystem('t', 'o', 'r', 'main');

    expect(Object.keys(info.manifestPathsByEcosystem ?? {})).toEqual(['npm']);
    expect(info.manifestPathsByEcosystem?.npm).toEqual(info.manifestPaths);
  });

  it('a large npm monorepo does not push a nested composer project past the manifest cap', async () => {
    loadRepo({ files: { 'package.json': pkg({}), ...PHP_PROJECT }, extraManifests: 120 });
    const info = await detectEcosystem('t', 'o', 'r', 'main');

    expect(info.manifestPaths).toHaveLength(100);
    expect(info.manifestPathsByEcosystem?.php).toEqual(['notification-service/composer.json']);
    expect(info.observedTreeFacts?.manifestsCapped).toBe(true);
  });

  it('more than 100 manifests in total is not capped while no single ecosystem exceeds the cap', async () => {
    loadRepo({ files: { 'package.json': pkg({}), ...manyComposer(50) }, extraManifests: 60 });
    const info = await detectEcosystem('t', 'o', 'r', 'main');

    expect(info.manifestPathsByEcosystem?.npm).toHaveLength(61);
    expect(info.manifestPathsByEcosystem?.php).toHaveLength(50);
    expect(info.observedTreeFacts?.manifestsCapped).toBe(false);
  });

  it('that uncapped mixed repo still gets the npm narrow override (the floor no lockfile installs is not queried)', async () => {
    const osv = stubOsv();
    // 3 workspace manifests + 99 composer.json = 102 in total, none above 100 per ecosystem
    await scan({ files: { ...WORKSPACE_SCENARIOS.wsGoal.files, ...manyComposer(99) } });

    expect(
      osv.queries.filter((q) => q.ecosystem === 'npm').map((q) => `${q.name}@${q.version}`).sort(),
    ).toEqual(['vite@6.4.0', 'vite@7.3.7', 'vitest@3.2.4']);
  });

  it('a repo below the cap is not reported as capped', async () => {
    loadRepo({ files: { 'package.json': pkg({}), ...PHP_PROJECT }, extraManifests: 10 });
    const info = await detectEcosystem('t', 'o', 'r', 'main');

    expect(info.observedTreeFacts?.manifestsCapped).toBe(false);
  });
});

describe('osvScanTargets', () => {
  const info = (over: Partial<EcosystemInfo>): EcosystemInfo => ({
    ecosystem: 'npm',
    manifestFile: 'package.json',
    supported: true,
    manifestPaths: ['package.json'],
    observedLockfilePaths: null,
    ...over,
  });

  it('without a per-ecosystem map it is the primary ecosystem alone', () => {
    expect(osvScanTargets(info({}))).toEqual([
      { eco: 'npm', osvEco: 'npm', manifestPaths: ['package.json'] },
    ]);
  });

  it('without a per-ecosystem map an unsupported primary yields nothing, whatever its paths', () => {
    expect(
      osvScanTargets(info({ ecosystem: 'ruby', supported: false, manifestPaths: ['Gemfile'] })),
    ).toEqual([]);
  });

  it('without a per-ecosystem map an info flagged unsupported is not scanned, as before', () => {
    expect(osvScanTargets(info({ supported: false }))).toEqual([]);
  });

  it('the per-ecosystem map wins over manifestPaths, and unsupported keys are dropped', () => {
    const targets = osvScanTargets(
      info({
        manifestPathsByEcosystem: { php: ['a/composer.json'], ruby: ['Gemfile'] },
      }),
    );
    expect(targets.map((t) => [t.eco, t.osvEco])).toEqual([['php', 'Packagist']]);
  });

  it('the primary ecosystem comes first, the rest by manifest precedence', () => {
    const byEco = { php: ['c.json'], npm: ['package.json'], python: ['pyproject.toml'] };
    expect(
      osvScanTargets(info({ ecosystem: 'php', manifestPathsByEcosystem: byEco })).map((t) => t.eco),
    ).toEqual(['php', 'npm', 'python']);
    expect(
      osvScanTargets(info({ ecosystem: 'python', manifestPathsByEcosystem: byEco })).map((t) => t.eco),
    ).toEqual(['python', 'npm', 'php']);
  });
});

// The per-scan limit is 5000 entries per ecosystem. It is pinned as a literal:
// the number is a documented contract (docs/features.md), not an incidental
// detail of the constant.
describe('dependency entry limit (5000 per ecosystem)', () => {
  const queriedNames = (osv: ReturnType<typeof stubOsv>) => osv.queries.map((q) => q.name).sort();

  const CASES = ENTRY_REPOS.flatMap((repo) => [
    { repo, found: 5000, kept: 5000 },
    { repo, found: 5001, kept: 5000 },
  ]);

  it.each(CASES)(
    '$repo.eco with $found entries queries $kept and degrades only above the limit',
    async ({ repo, found, kept }) => {
      const osv = stubOsv();
      const { degraded } = await scan({ files: repo.files(found) });

      // The first entries in manifest order survive, the tail is cut.
      expect(queriedNames(osv)).toEqual(repo.names(kept).sort());
      expect(degraded).toBe(
        found > kept ? `${repo.eco} dependency entries capped: kept ${kept} of ${found}` : null,
      );
    },
    60_000,
  );

  it('two scans of the same repository state keep the same entries in the same order', async () => {
    const files = ENTRY_REPOS.find((r) => r.eco === 'npm')!.files(5200);
    const first = stubOsv();
    await scan({ files });
    const second = stubOsv();
    await scan({ files });

    expect(first.queries).toHaveLength(5000);
    expect(second.queries).toEqual(first.queries);
  }, 60_000);

  it('the transitive packages of a composer.lock count toward the limit', async () => {
    const osv = stubOsv();
    const packages = Array.from({ length: 5100 }, (_, i) =>
      lockEntry(`acme/lock${String(i).padStart(5, '0')}`, '1.0.0'),
    );
    const { degraded } = await scan({
      files: {
        'composer.json': composer({ 'acme/lock00000': '^1.0', 'acme/lock00001': '^1.0' }),
        'composer.lock': JSON.stringify({ packages, 'packages-dev': [] }),
      },
    });

    expect(osv.queries).toHaveLength(5000);
    expect(degraded).toBe('php dependency entries capped: kept 5000 of 5100');
  }, 60_000);

  it('every version a lockfile records for one name counts toward the limit', async () => {
    const osv = stubOsv();
    // `*` has no range to compare, so every copy the lockfile holds is queried.
    const copies = Object.fromEntries(
      Array.from({ length: 5100 }, (_, i) => [`node_modules/h${i}/node_modules/dup`, `1.${i}.0`]),
    );
    const { degraded } = await scan({
      files: {
        'package.json': JSON.stringify({ name: 'app', dependencies: { dup: '*' } }),
        'package-lock.json': v3(copies),
      },
    });

    expect(osv.queries).toHaveLength(5000);
    expect(new Set(osv.queries.map((q) => q.name))).toEqual(new Set(['dup']));
    expect(degraded).toBe('npm dependency entries capped: kept 5000 of 5100');
  }, 60_000);

  it('the narrow override sees the full list: dropped floors stay dropped and its additions are cut like any entry', async () => {
    const osv = stubOsv();
    const names = Array.from({ length: 3000 }, (_, i) => `dep-${String(i).padStart(5, '0')}`);
    const project = (version: string) => ({
      manifest: JSON.stringify({ name: 'p', dependencies: Object.fromEntries(names.map((n) => [n, '^1.0.0'])) }),
      lock: v3(Object.fromEntries(names.map((n) => [`node_modules/${n}`, version]))),
    });
    const a = project('1.5.0');
    const b = project('1.6.0');
    const { degraded } = await scan({
      files: {
        'a/package.json': a.manifest,
        'a/package-lock.json': a.lock,
        'b/package.json': b.manifest,
        'b/package-lock.json': b.lock,
      },
    });

    // 3000 names x two installed versions = 6000 additions; the 1.0.0 floors are
    // proven not installed anywhere (from the uncut data) and never come back.
    expect(degraded).toBe('npm dependency entries capped: kept 5000 of 6000');
    expect(osv.queries).toHaveLength(5000);
    expect(new Set(osv.queries.map((q) => q.version))).toEqual(new Set(['1.5.0', '1.6.0']));
  }, 60_000);
});

describe('dependency entry limit: the ecosystem of the cut is named by the list that was cut', () => {
  it('a small npm root beside a nested python manifest over the limit names python, not the primary ecosystem', async () => {
    const osv = stubOsv();
    const python = ENTRY_REPOS.find((r) => r.eco === 'python')!;
    const { degraded } = await scan({
      files: {
        'package.json': pkg({ lodash: '4.17.20' }),
        'svc/requirements.txt': python.files(5001)['requirements.txt'],
      },
    });

    expect(degraded).toBe('python dependency entries capped: kept 5000 of 5001');
    expect(osv.queries.filter((q) => q.ecosystem === 'npm').map((q) => q.name)).toEqual(['lodash']);
    expect(osv.queries.filter((q) => q.ecosystem === 'PyPI')).toHaveLength(5000);
  }, 60_000);
});

describe('npm resolution: the work of reading declared ranges', () => {
  // Declarations of one name (`aN: npm:dup@<spec>`), the copies a lockfile holds
  // of it and the length of a spec are three sizes the repository controls. Work
  // is counted (characters parsed, comparators tested, recorded versions read),
  // never timed.
  const COPIES = 2000;
  // Every copy is 1.<j>.0 except the last, 1.1999.100000: the only one the
  // ranges below (`>=1.1999.<k>`) accept, so each check walks the whole list.
  const copies = {
    ...Object.fromEntries(
      Array.from({ length: COPIES - 1 }, (_, j) => [`node_modules/h${j}/node_modules/dup`, `1.${j}.0`]),
    ),
    [`node_modules/h${COPIES}/node_modules/dup`]: '1.1999.100000',
  };
  const aliases = (specs: string[]) => Object.fromEntries(specs.map((spec, i) => [`a${i}`, `npm:dup@${spec}`]));
  const ranges = (n: number) => Array.from({ length: n }, (_, i) => `>=1.1999.${i + 1}`);
  /** `n` alternatives of two comparators each that no copy satisfies; the lowest admits 20.1.1. 1500 of them stay under the length limit of one spec. */
  const chain = (n: number) => Array.from({ length: n }, (_, i) => `^${i + 20}.1.1`).join('||');
  const app = (dependencies: Record<string, string>, extra: object = {}) =>
    JSON.stringify({ name: 'app', version: '1.0.0', dependencies, ...extra });
  const RANGES_NOTE = 'npm range checks: comparator budget used up, remaining ranges counted as not satisfied';
  const SPECS_NOTE = 'npm dependency specs: character budget used up, remaining ranges not read';
  const SPEC_LENGTH_NOTE = `npm dependency specs: over ${MAX_NPM_SPEC_TEXT_CHARS} characters, not read`;

  async function scanCounting(files: Record<string, string>) {
    const osv = stubOsv();
    const { result, ...work } = await countSemverWork(() => scan({ files }));
    return { queried: osv.queries.map((q) => `${q.name}@${q.version}`), degraded: result.degraded, ...work };
  }

  it.each([
    {
      name: 'one range declared by 3000 aliases is checked once per copy',
      files: { 'package.json': app(aliases(Array(3000).fill('>=1.1999.1'))), 'package-lock.json': v3(copies) },
      degraded: null,
      maxComparators: 20_000,
      maxParsedChars: 1_000,
      // The floor comes from the unioned chain: the range itself is satisfied.
      queries: COPIES + 1,
    },
    {
      name: 'one long range is parsed once, not once per copy',
      files: { 'package.json': app({ dup: chain(500) }), 'package-lock.json': v3(copies) },
      degraded: null,
      maxComparators: 2 * 500 * COPIES,
      maxParsedChars: 2 * chain(500).length,
      queries: COPIES + 1,
    },
    {
      name: 'a check is charged the comparators of its range: one range can use up the budget',
      files: { 'package.json': app({ dup: chain(1500) }), 'package-lock.json': v3(copies) },
      degraded: RANGES_NOTE,
      maxComparators: MAX_NPM_RANGE_COMPARATORS,
      maxParsedChars: 2 * chain(1500).length,
      queries: COPIES + 1,
    },
    {
      name: 'a long range kept against 1000 further declarations of the name is parsed once, without a lockfile',
      files: { 'package.json': app({ dup: chain(1500), ...aliases(Array(1000).fill('^90000.0.0')) }) },
      degraded: null,
      maxComparators: 50_000,
      maxParsedChars: 2 * chain(1500).length,
      queries: 2,
    },
    {
      name: 'a long override is checked against the entries of its name within the same budget',
      files: {
        'package.json': app({ dup: '^1.0.0' }, { overrides: { dup: `${chain(1500)}||^1.0.0` } }),
        'package-lock.json': v3({ 'node_modules/dup': '1.0.0', ...copies }),
      },
      degraded: RANGES_NOTE,
      maxComparators: MAX_NPM_RANGE_COMPARATORS,
      maxParsedChars: 3 * chain(1500).length,
      queries: COPIES,
    },
    {
      name: 'a long range repeated in 50 lockfile entries of a workspace is parsed once per mode',
      files: {
        'package.json': app({ dup: `${chain(500)}||^1.0.0` }, { workspaces: ['p/*'] }),
        'p/a/package.json': JSON.stringify({ name: 'a', version: '1.0.0' }),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { name: 'app', workspaces: ['p/*'] },
            'p/a': { name: 'a', version: '1.0.0' },
            'node_modules/a': { link: true, resolved: 'p/a' },
            'node_modules/dup': { version: '1.5.0' },
            ...Object.fromEntries(
              Array.from({ length: 50 }, (_, i) => [
                `node_modules/e${i}`,
                { version: '1.0.0', dependencies: { dup: `${chain(500)}||^1.0.0` } },
              ]),
            ),
          },
        }),
      },
      degraded: null,
      maxComparators: 50_000,
      maxParsedChars: 2 * chain(500).length + 100,
      queries: 1,
    },
  ])('$name', async ({ files, degraded, maxComparators, maxParsedChars, queries }) => {
    const scanned = await scanCounting(files);

    expect(scanned.degraded).toBe(degraded);
    expect(scanned.queried).toHaveLength(queries);
    // The slack covers the fixed number of checks per declaration.
    expect(scanned.comparators).toBeLessThanOrEqual(maxComparators + 50_000);
    expect(scanned.parsedChars).toBeLessThanOrEqual(maxParsedChars);
    expect(versionReads.calls).toBeLessThanOrEqual(1);
  }, 60_000);

  it('3000 distinct tags read the recorded copies of the name once, not once per tag', async () => {
    const tags = Array.from({ length: 3000 }, (_, i) => `tag-${i}`);
    const { queried, degraded } = await scanCounting({
      'package.json': app(aliases(tags)),
      'package-lock.json': v3(copies),
    });

    expect(degraded).toBeNull();
    expect(queried).toHaveLength(COPIES);
    // Two passes (parse, query); once per tag it would be 6 million.
    expect(versionReads.elements).toBeLessThanOrEqual(3 * COPIES);
  }, 60_000);

  it('below the budget a satisfied range adds no floor of its own', async () => {
    const { queried, degraded } = await scanCounting({
      'package.json': app(aliases(ranges(50))),
      'package-lock.json': v3(copies),
    });

    expect(degraded).toBeNull();
    expect(queried).toContain('dup@1.1999.1'); // the unioned chain's floor
    expect(queried).not.toContain('dup@1.1999.50');
  }, 60_000);

  it('past the budget the floors of unchecked ranges are queried behind everything a lockfile installs', async () => {
    const checkable = MAX_NPM_RANGE_COMPARATORS / COPIES;
    const real = Object.fromEntries(
      Array.from({ length: 2950 }, (_, j) => [`node_modules/g${j}/node_modules/real`, `2.${j}.0`]),
    );
    const { queried, degraded, comparators } = await scanCounting({
      // `peer` is no dependency of the repo-wide chain: only the narrow override adds it.
      'package.json': app({ ...aliases(ranges(checkable + 100)), real: '*' }, { peerDependencies: { peer: '^1.0.0' } }),
      'package-lock.json': v3({ ...copies, ...real, 'node_modules/peer': '1.4.0' }),
    });

    expect(comparators).toBeLessThanOrEqual(MAX_NPM_RANGE_COMPARATORS + 50_000);
    // 2000 copies of dup, 2950 of real, peer, the chain's floor and 100 unchecked floors.
    expect(degraded).toBe(`${RANGES_NOTE}; npm dependency entries capped: kept 5000 of 5052`);
    expect(queried.filter((q) => q.startsWith('real@'))).toHaveLength(2950);
    expect(queried).toContain('dup@1.1999.100000');
    expect(queried).toContain('peer@1.4.0');
    // The first unchecked range: satisfied in truth, counted as not.
    expect(queried.indexOf(`dup@1.1999.${checkable + 1}`)).toBeGreaterThan(queried.indexOf('peer@1.4.0'));
    expect(queried).not.toContain(`dup@1.1999.${checkable}`);
  }, 60_000);

  // Two projects whose lockfiles install vite 7.5.0 and 7.6.0: the floor 7.3.5 of
  // the declared range is a baseline entry that both lockfiles prove is installed
  // nowhere, so it is dropped unless a row gives a reason to keep it. `a` takes
  // the row's further declarations, manifest fields and lockfile entries.
  const viteRepo = (a: { deps?: Record<string, string>; extra?: object; lock?: Record<string, string> } = {}) => ({
    'a/package.json': app({ ...a.deps, vite: '^7.3.5' }, a.extra),
    'a/package-lock.json': v3({ ...a.lock, 'node_modules/vite': '7.5.0' }),
    'b/package.json': app({ vite: '^7.3.5' }),
    'b/package-lock.json': v3({ 'node_modules/vite': '7.6.0' }),
  });
  /** A range of exactly `length` characters that admits 0.0.<i> and up. */
  const padded = (i: number, length: number) => `>=0.0.${i}`.padEnd(length);
  /** Declarations `f<i>` whose distinct range texts add up to exactly `chars` characters, none over the limit of one spec. */
  const filling = (chars: number) => {
    const lengths = Array<number>(Math.floor(chars / MAX_NPM_SPEC_TEXT_CHARS)).fill(MAX_NPM_SPEC_TEXT_CHARS);
    if (chars % MAX_NPM_SPEC_TEXT_CHARS > 0) lengths.push(chars % MAX_NPM_SPEC_TEXT_CHARS);
    return Object.fromEntries(lengths.map((length, i) => [`f${i}`, padded(i, length)]));
  };
  /** The lockfile entries that install every one of `deps` at 1.0.0. */
  const installing = (deps: Record<string, string>) =>
    Object.fromEntries(Object.keys(deps).map((key) => [`node_modules/${key}`, '1.0.0']));
  // 2999 comparators that only the last recorded copy of `dup` satisfies, here
  // the one the project itself installs: the 1999 checks before it use up the
  // comparator budget.
  const lastCopyOnly = `${chain(1499)}||>=1.1999.1`;
  const copiesTopLast = {
    ...Object.fromEntries(Object.entries(copies).slice(0, -1)),
    'node_modules/dup': '1.1999.100000',
  };
  // The longest key the resolution may build: a name, a separator and a spec, each at its limit.
  const LONGEST_KEY = MAX_NPM_NAME_CHARS + 1 + MAX_NPM_SPEC_TEXT_CHARS;
  // 3000 comparators that vite 7.5.0 satisfies: more than a used-up budget has left.
  const viteOverride = { overrides: { vite: `${chain(1499)}||^7.0.0` } };

  it.each([
    { name: 'the floor both lockfiles prove uninstalled is dropped', a: {}, floorKept: false, degraded: null, queried: [] },
    {
      name: 'a range only loose mode reads (1.2.3beta), satisfied by the lockfile, leaves the floor droppable',
      a: { deps: { early: '1.2.3beta' }, lock: { 'node_modules/early': '1.2.3-beta' } },
      floorKept: false,
      degraded: null,
      queried: ['early@1.2.3-beta'],
    },
    {
      name: 'a range only loose mode reads, not satisfied by the lockfile, keeps the floor',
      a: { deps: { early: '1.2.3beta' }, lock: { 'node_modules/early': '1.2.4' } },
      floorKept: true,
      degraded: null,
      queried: ['early@1.2.4'],
    },
    {
      name: 'an override checked within the comparator budget leaves the floor droppable',
      a: { deps: { dup: '>=1.1999.1' }, extra: viteOverride, lock: copiesTopLast },
      floorKept: false,
      degraded: null,
      queried: ['dup@1.1999.100000'],
    },
    {
      name: 'an override reached after the comparator budget is used up keeps the floor',
      a: { deps: { dup: lastCopyOnly }, extra: viteOverride, lock: copiesTopLast },
      floorKept: true,
      degraded: RANGES_NOTE,
      queried: ['dup@1.1999.100000'],
    },
    {
      name: 'past the character budget no floor is dropped, and what the lockfile installs for an optional and a peer dependency is still queried',
      a: {
        deps: filling(MAX_NPM_SPEC_CHARS),
        extra: { optionalDependencies: { opt: '^1.0.0' }, peerDependencies: { peer: '^2.0.0' } },
        // The lockfile lists every declaration, so only the unread specs keep the floor.
        lock: { ...installing(filling(MAX_NPM_SPEC_CHARS)), 'node_modules/opt': '1.4.0', 'node_modules/peer': '2.3.0' },
      },
      floorKept: true,
      degraded: SPECS_NOTE,
      queried: ['f0@1.0.0', 'opt@1.4.0', 'peer@2.3.0'],
    },
    {
      name: 'a spec of exactly the length limit is read: its range is satisfied, the floor is dropped',
      a: { deps: { big: padded(1, MAX_NPM_SPEC_TEXT_CHARS) }, lock: { 'node_modules/big': '1.5.0' } },
      floorKept: false,
      degraded: null,
      queried: ['big@1.5.0'],
    },
    {
      name: 'a spec one character over the length limit is not read: the installed version is queried, no floor is dropped',
      a: {
        deps: { big: padded(1, MAX_NPM_SPEC_TEXT_CHARS + 1) },
        extra: { optionalDependencies: { opt: padded(2, LONGEST_KEY + 1) } },
        lock: { 'node_modules/big': '1.5.0', 'node_modules/opt': '1.4.0' },
      },
      floorKept: true,
      degraded: SPEC_LENGTH_NOTE,
      queried: ['big@1.5.0', 'opt@1.4.0'],
    },
    {
      name: 'a declaration left out for its over-long name keeps the floor: the lockfile is not checked against it',
      a: { deps: { ['n'.repeat(MAX_NPM_NAME_CHARS + 1)]: '^1.0.0' } },
      floorKept: true,
      degraded: `npm package names: over ${MAX_NPM_NAME_CHARS} characters, skipped`,
      queried: [],
    },
    {
      name: 'an override left out for its over-long key keeps the floor',
      a: { extra: { overrides: { ['n'.repeat(MAX_NPM_NAME_CHARS + 1)]: '^1.0.0' } } },
      floorKept: true,
      degraded: `npm package names: over ${MAX_NPM_NAME_CHARS} characters, skipped`,
      queried: [],
    },
    {
      name: 'a dependency field left out for being an array keeps the manifest unread: the floor is kept and nothing is added from it',
      a: { extra: { optionalDependencies: { opt: '^1.0.0' }, peerDependencies: ['^1.0.0'] }, lock: { 'node_modules/opt': '1.4.0' } },
      floorKept: true,
      degraded: null,
      queried: [],
      notQueried: 'opt@1.4.0',
    },
    {
      name: 'a bundled name left out for being an array keeps the manifest unread: the floor is kept and nothing is added from it',
      a: { extra: { optionalDependencies: { opt: '^1.0.0' }, bundleDependencies: [['x']] }, lock: { 'node_modules/opt': '1.4.0' } },
      floorKept: true,
      degraded: 'npm package names: an array or object in place of a name, skipped',
      queried: [],
      notQueried: 'opt@1.4.0',
    },
    {
      // vite and 19,999 bundled names: the 20,000 declarations a file may hold
      name: 'bundled names up to the declaration limit of a file are all read: the floor is dropped',
      a: { extra: { bundleDependencies: Array.from({ length: 19_999 }, (_, i) => `b${i}`) } },
      floorKept: false,
      degraded: null,
      queried: [],
    },
    {
      name: 'a bundled name past the declaration limit of a file is left out: no floor is dropped on what is left',
      a: { extra: { bundleDependencies: Array.from({ length: 20_000 }, (_, i) => `b${i}`) } },
      floorKept: true,
      degraded: 'npm declarations over the file limit: the first 20000 declarations of a file were read, the rest was not',
      queried: [],
    },
    {
      name: 'a lockfile entry whose version is an array leaves the lockfile unread: the floor is kept',
      a: { lock: { 'node_modules/zzz': { version: ['a', 'b'] } } as unknown as Record<string, string> },
      floorKept: true,
      degraded: 'npm versions: an array or object in place of a version, skipped',
      queried: [],
    },
    {
      name: 'a spec left out for being an array keeps the manifest unread: the floor is kept',
      a: { deps: { odd: ['^1.0.0'] as unknown as string }, lock: { 'node_modules/odd': '1.0.0' } },
      floorKept: true,
      degraded: 'npm dependency specs: an array or object in place of a spec, left out',
      queried: [],
    },
  ])('$name', async ({ a, floorKept, degraded, queried, notQueried }) => {
    const scanned = await countLongKeyOps(LONGEST_KEY, () => scanCounting(viteRepo(a)));

    if (notQueried !== undefined) expect(scanned.result.queried).not.toContain(notQueried);
    expect(scanned.result.degraded).toBe(degraded);
    expect(scanned.result.queried).toEqual(expect.arrayContaining(['vite@7.5.0', 'vite@7.6.0', ...queried]));
    expect(scanned.result.queried.includes('vite@7.3.5')).toBe(floorKept);
    expect(scanned.result.parsedChars).toBeLessThanOrEqual(MAX_NPM_SPEC_CHARS);
    // An unread spec is no Map or Set key, asked for or stored.
    expect(scanned.longKeyOps).toBe(0);
  }, 60_000);
});

describe('npm resolution: the length limits of names, versions, object keys and lockfile text', () => {
  // A name, version or key of exactly `length` characters. One character over a
  // limit is skipped (a name, a version) or makes its file unreadable (an object
  // key, any text of a lockfile); exactly at the limit it is read like any other.
  const name = (length: number) => 'n'.repeat(length);
  const version = (length: number) => '1.5.0+'.padEnd(length, 'a');
  // Longer than any key the resolution may build (a name, a separator and a spec at their limits).
  const FAR_OVER = MAX_NPM_NAME_CHARS + 1 + MAX_NPM_SPEC_TEXT_CHARS + 1;
  const location = (length: number) => `${'d/'.repeat(length)}node_modules/dep`.slice(-length);
  const app = (o: object) => JSON.stringify({ name: 'app', version: '1.0.0', ...o });
  const dep = { dependencies: { dep: '^1.0.0' } };
  const NAMES_NOTE = `npm package names: over ${MAX_NPM_NAME_CHARS} characters, skipped`;
  const VERSIONS_NOTE = `npm versions: over ${MAX_NPM_VERSION_CHARS} characters, skipped`;
  const KEYS_NOTE = `npm files: an object key over ${MAX_NPM_JSON_KEY_CHARS} characters, file not read`;
  const LOCK_TEXT_NOTE = `npm lockfiles: a text over ${MAX_NPM_SPEC_TEXT_CHARS} characters, file not read`;

  it.each([
    {
      kind: 'a declared package name',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({ 'package.json': app({ dependencies: { [name(n)]: '^1.0.0', dep: '^1.0.0' } }) }),
      atLimit: [`${name(MAX_NPM_NAME_CHARS)}@1.0.0`, 'dep@1.0.0'],
      over: ['dep@1.0.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'the target of an npm: alias',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({ 'package.json': app({ dependencies: { a: `npm:${name(n)}@^1.0.0`, dep: '^1.0.0' } }) }),
      atLimit: [`${name(MAX_NPM_NAME_CHARS)}@1.0.0`, 'dep@1.0.0'],
      over: ['dep@1.0.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'the name of the manifest itself',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({ 'package.json': JSON.stringify({ name: name(n), ...dep }) }),
      atLimit: ['dep@1.0.0'],
      over: ['dep@1.0.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a bundled name',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({ 'package.json': app({ ...dep, bundleDependencies: [name(n)] }) }),
      atLimit: ['dep@1.0.0'],
      over: ['dep@1.0.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'an overridden name',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({ 'package.json': app({ ...dep, overrides: { [name(n)]: '^1.0.0' } }) }),
      atLimit: ['dep@1.0.0'],
      over: ['dep@1.0.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a package-lock.json entry named by its key',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'package-lock.json': v3({ 'node_modules/dep': '1.5.0', [`node_modules/${name(n)}`]: '1.0.0' }),
      }),
      atLimit: ['dep@1.5.0'],
      over: ['dep@1.5.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a package-lock.json entry named by its name field',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'package-lock.json': v3({ 'node_modules/dep': '1.5.0', 'node_modules/a': { name: name(n), version: '1.0.0' } }),
      }),
      atLimit: ['dep@1.5.0'],
      over: ['dep@1.5.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a lockfileVersion 1 entry',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'package-lock.json': v1({ dep: '1.5.0', [name(n)]: '1.0.0' }),
      }),
      atLimit: ['dep@1.5.0'],
      over: ['dep@1.5.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a yarn.lock entry',
      limit: MAX_NPM_NAME_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'yarn.lock': yarn([['dep@^1.0.0', '1.5.0'], [`${name(n)}@^1.0.0`, '1.0.0']]),
      }),
      atLimit: ['dep@1.5.0'],
      over: ['dep@1.5.0'],
      note: NAMES_NOTE,
    },
    {
      kind: 'a package-lock.json version',
      limit: MAX_NPM_VERSION_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'package-lock.json': v3({ 'node_modules/dep': version(n) }),
      }),
      atLimit: [`dep@${version(MAX_NPM_VERSION_CHARS)}`],
      // The entry is skipped, so the declared floor stands in for it.
      over: ['dep@1.0.0'],
      note: VERSIONS_NOTE,
    },
    {
      kind: 'a yarn.lock version',
      limit: MAX_NPM_VERSION_CHARS,
      files: (n: number) => ({ 'package.json': app(dep), 'yarn.lock': yarn([['dep@^1.0.0', version(n)]]) }),
      atLimit: [`dep@${version(MAX_NPM_VERSION_CHARS)}`],
      over: ['dep@1.0.0'],
      note: VERSIONS_NOTE,
    },
    {
      kind: 'an object key of a package.json',
      limit: MAX_NPM_JSON_KEY_CHARS,
      files: (n: number) => ({ 'package.json': app({ ...dep, scripts: { [name(n)]: 'true' } }) }),
      atLimit: ['dep@1.0.0'],
      // The manifest is unreadable: nothing it declares is queried.
      over: [],
      note: KEYS_NOTE,
    },
    {
      kind: 'an install location of a package-lock.json',
      limit: MAX_NPM_JSON_KEY_CHARS,
      files: (n: number) => ({ 'package.json': app(dep), 'package-lock.json': v3({ [location(n)]: '1.5.0' }) }),
      atLimit: ['dep@1.5.0'],
      // The lockfile is unreadable: the declared floor stands in for it.
      over: ['dep@1.0.0'],
      note: KEYS_NOTE,
    },
    {
      kind: 'a text of a package-lock.json that is no key',
      limit: MAX_NPM_SPEC_TEXT_CHARS,
      files: (n: number) => ({
        'package.json': app(dep),
        'package-lock.json': v3({ 'node_modules/dep': { version: '1.5.0', resolved: name(n) } }),
      }),
      atLimit: ['dep@1.5.0'],
      over: ['dep@1.0.0'],
      note: LOCK_TEXT_NOTE,
    },
  ])('$kind: read at the limit, turned away one character over it', async ({ limit, files, atLimit, over, note }) => {
    const osv = stubOsv();
    const queried = () => osv.queries.splice(0).map((q) => `${q.name}@${q.version}`).sort();

    const read = await scan({ files: files(limit) });
    expect(read.degraded).toBeNull();
    expect(queried()).toEqual([...atLimit].sort());

    const turnedAway = await scan({ files: files(limit + 1) });
    expect(turnedAway.degraded).toBe(note);
    expect(queried()).toEqual([...over].sort());

    // Far over every limit the text is no Map or Set key anywhere, asked for or stored.
    const farOver = await countLongKeyOps(FAR_OVER - 1, () => scan({ files: files(FAR_OVER) }));
    expect(farOver.result.degraded).not.toBeNull();
    expect(farOver.longKeyOps).toBe(0);
  });

  // The same limits for values that are no text and for the spellings of a key
  // the raw pass has to follow. `long` is far over every limit.
  const long = name(FAR_OVER);
  // Two strings that a lockfile may hold, and whose joined text is over the hash limit.
  const longPair = [name(8200), name(8200)];
  const longAlias = `npm:${long}@^1.0.0`;
  const MAPS_NOTE = 'npm dependency maps: a value that is no object, left out';
  const SPEC_SHAPE_NOTE = 'npm dependency specs: an array or object in place of a spec, left out';
  const VERSION_TEXT_NOTE = 'npm versions: an array or object in place of a version, skipped';
  const lockOfDep = { 'package-lock.json': v3({ 'node_modules/dep': '1.5.0' }) };

  it.each([
    {
      kind: 'a spec that is an array is left out, however short its text would be',
      files: { 'package.json': app({ dependencies: { a: ['npm:real@^1.0.0'], dep: '^1.0.0' } }) },
      note: SPEC_SHAPE_NOTE,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'an optional and a peer spec that are arrays lose nothing the scan reads: not degraded',
      files: { 'package.json': app({ ...dep, optionalDependencies: { a: ['^1.0.0'] }, peerDependencies: { b: ['^1.0.0'] } }) },
      note: null,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'dependencies, optionalDependencies and peerDependencies that are arrays of alias strings are left out',
      files: {
        'package.json': app({ dependencies: [longAlias], optionalDependencies: [longAlias], peerDependencies: [longAlias], devDependencies: dep.dependencies }),
      },
      note: MAPS_NOTE,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'dependencies that are null are read as absent',
      files: { 'package.json': app({ dependencies: null, devDependencies: dep.dependencies }) },
      note: null,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'dependencies that are an empty array lose nothing: not degraded',
      files: { 'package.json': app({ dependencies: [], devDependencies: dep.dependencies }) },
      note: null,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'dependencies that are one string are left out',
      files: { 'package.json': app({ dependencies: 'abc', devDependencies: dep.dependencies }), ...lockOfDep },
      note: MAPS_NOTE,
      queried: ['dep@1.5.0'],
    },
    {
      kind: 'a version that is an array in a lockfileVersion 1 entry is skipped',
      files: {
        'package.json': app(dep),
        'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: { dep: { version: longPair } } }),
      },
      note: VERSION_TEXT_NOTE,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'a version that is an array in a packages entry is skipped',
      files: {
        'package.json': app(dep),
        'package-lock.json': JSON.stringify({ lockfileVersion: 2, packages: { '': {}, 'node_modules/dep': { version: longPair } } }),
      },
      note: VERSION_TEXT_NOTE,
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'a version that is an array in the lockfileVersion 2 mirror leaves the lockfile unread for the override',
      files: {
        'package.json': app(dep),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 2,
          packages: { '': {}, 'node_modules/dep': { version: '1.5.0' } },
          // As text an alias of a long name: the mirror reads the name out of the version.
          dependencies: { other: { version: [`npm:${longPair[0]}`, `${longPair[1]}@1.0.0`] } },
        }),
      },
      note: VERSION_TEXT_NOTE,
      queried: ['dep@1.5.0'],
    },
    {
      kind: 'a name that is an array in a packages entry is skipped',
      files: {
        'package.json': app(dep),
        'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/dep': { name: longPair, version: '1.5.0' } } }),
      },
      note: 'npm package names: an array or object in place of a name, skipped',
      queried: ['dep@1.0.0'],
    },
    {
      kind: 'an over-long key that starts with an escaped quote makes the file unreadable',
      files: { 'package.json': `{"name":"app","dependencies":{"dep":"^1.0.0"},"scripts":{"\\"${name(MAX_NPM_JSON_KEY_CHARS)}":"true"}}` },
      note: KEYS_NOTE,
      queried: [],
    },
    {
      kind: 'an over-long key with whitespace before its colon makes the file unreadable',
      files: { 'package.json': `{"name":"app","dependencies":{"dep":"^1.0.0"},"scripts":{"${name(MAX_NPM_JSON_KEY_CHARS + 1)}" \n\t: "true"}}` },
      note: KEYS_NOTE,
      queried: [],
    },
  ])('$kind', async ({ files, note, queried }) => {
    const osv = stubOsv();
    const scanned = await countLongKeyOps(FAR_OVER - 1, () => scan({ files }));

    expect(scanned.result.degraded).toBe(note);
    expect(osv.queries.map((q) => `${q.name}@${q.version}`).sort()).toEqual([...queried].sort());
    expect(scanned.longKeyOps).toBe(0);
  });

  it('a spec that is an array is never turned into text, in no dependency field and in no scan of the file', async () => {
    // Text of nested arrays is copied once per level, so even one conversion is a product of two sizes.
    const nested = ['marker', ['marker', ['marker']]];
    const fields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
    const manifest = app(Object.fromEntries(fields.map((field) => [field, { a: nested }])));
    stubOsv();
    const real = Array.prototype.toString;
    let conversions = 0;
    Array.prototype.toString = function (this: unknown[]) {
      if (this[0] === 'marker') conversions += 1;
      return real.call(this);
    };
    try {
      await scan({ files: { 'package.json': manifest } });
    } finally {
      Array.prototype.toString = real;
    }
    expect(conversions).toBe(0);
  });
});

// Parsers that read repository text must take time proportional to its size.
// Each row is text one parser took quadratic or worse time on, at a size a
// manifest may have, and the answer the parser gives for it. The time limit is
// far above what the linear parsers take (milliseconds) and far below what the
// earlier ones took (seconds up to minutes at these sizes), so a regression to
// the old cost fails the row without a loaded host failing it.
describe('input work limits: text that made a parser take more than linear time', () => {
  const WORK_LIMIT_MS = 2_000;
  const sp = (n: number) => ' '.repeat(n);
  const javaPom = (body: string) => ({ 'pom.xml': body });
  const RUST_LOCK = (version: string) =>
    `[[package]]\nname = "serde"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  const crateOf = (dir: string) => ({ [`${dir}/Cargo.toml`]: '[dependencies]\nserde = "1"\n' });

  const LINEAR = [
    {
      // over the constraint length limit: the entry is left out and the scan says so
      site: 'a Composer constraint of 100,000 spaces (floor split)',
      files: { 'composer.json': composer({ 'a/b': `1.0${sp(100_000)}` }) },
      queried: [],
      degraded: 'php version constraints: over 1024 characters, skipped',
    },
    {
      site: 'a pyproject.toml of unclosed dependency arrays',
      files: { 'pyproject.toml': 'dependencies=['.repeat(30_000) },
      queried: [],
    },
    {
      site: 'a requirements.txt line of 100,000 opening brackets, then a real line',
      files: { 'requirements.txt': `${'['.repeat(100_000)}\na==1.0\n` },
      queried: ['a@1.0'],
      degraded: 'python package names: over 1024 characters, skipped',
    },
    {
      site: 'a pom.xml of unclosed dependency tags',
      files: javaPom('<dependency>'.repeat(40_000)),
      queried: [],
    },
    {
      site: 'a pom.xml of unclosed dependencyManagement tags',
      files: javaPom('<dependencyManagement>'.repeat(20_000)),
      queried: [],
    },
    {
      site: 'a pom.xml dependency of unclosed groupId tags',
      files: javaPom(`<dependency>${'<groupId>'.repeat(30_000)}</dependency>`),
      queried: [],
    },
    {
      site: 'a pom.xml groupId of 80,000 spaces',
      files: javaPom(`<dependency><groupId>${sp(80_000)}</dependency>`),
      queried: [],
    },
    {
      site: 'a pom.xml artifactId of 80,000 spaces',
      files: javaPom(`<dependency><groupId>g</groupId><artifactId>${sp(80_000)}</dependency>`),
      queried: [],
    },
    {
      site: 'a pom.xml version of 80,000 spaces',
      files: javaPom(`<dependency><groupId>g</groupId><artifactId>a</artifactId><version>${sp(80_000)}</dependency>`),
      queried: [],
    },
    {
      site: 'a pom.xml dependency of unclosed version tags',
      files: javaPom(`<dependency><groupId>g</groupId><artifactId>a</artifactId>${'<version>'.repeat(40_000)}</dependency>`),
      queried: [],
    },
    {
      site: 'a pom.xml dependencyManagement of unclosed dependency tags',
      files: javaPom(`<dependencyManagement>${'<dependency>'.repeat(40_000)}`),
      queried: [],
    },
    {
      site: 'a build.gradle configuration name followed by 60,000 spaces, then a real dependency',
      files: { 'build.gradle': `implementation${sp(60_000)}\nimplementation 'g:a:1.0'\n` },
      queried: ['g:a@1.0'],
    },
    {
      site: 'a Cargo.toml workspace member list with a 100,000 character comment line ended by a carriage return',
      files: {
        'Cargo.toml': `[workspace]\nmembers = [\n"crates/a",\n${'#'.repeat(100_000)}\r\n]\n`,
        'Cargo.lock': RUST_LOCK('1.5.0'),
        ...crateOf('crates/a'),
        'crates/a/Cargo.lock': RUST_LOCK('1.0.0'),
      },
      // a member resolves against the lock of its workspace root
      queried: ['serde@1.5.0'],
    },
    {
      site: 'a workspace member pattern of 1,023 stars',
      files: {
        'Cargo.toml': `[workspace]\nmembers = ["${'*'.repeat(1023)}x"]\n`,
        ...crateOf('a'.repeat(40)),
        [`${'a'.repeat(40)}/Cargo.lock`]: RUST_LOCK('1.0.0'),
      },
      // the pattern matches no directory here, so the crate keeps its own lock
      queried: ['serde@1.0.0'],
    },
    {
      site: 'a workspace of 999 member patterns of 1,023 slashes and 100 member crates',
      files: {
        'Cargo.toml': `[workspace]\nmembers = ["crates/*",${Array.from({ length: 999 }, () => `"${'/'.repeat(1023)}x"`).join(',')}]\n`,
        'Cargo.lock': RUST_LOCK('1.5.0'),
        ...Object.assign({}, ...Array.from({ length: 100 }, (_, i) => crateOf(`crates/c${String(i).padStart(3, '0')}`))),
      },
      queried: ['serde@1.5.0'],
    },
  ];

  it.each(LINEAR)('$site', async ({ files, queried, degraded: note }) => {
    const osv = stubOsv();
    const started = performance.now();
    const { degraded } = await scan({ files });
    const took = performance.now() - started;

    expect(osv.queries.map((q) => `${q.name}@${q.version}`).sort()).toEqual(queried);
    expect(degraded).toBe(note ?? null);
    expect(took).toBeLessThan(WORK_LIMIT_MS);
  }, 120_000);

  // Inputs whose cost grew with the product of two lists, each at the largest
  // size the byte and declaration limits admit (the 16 MiB of one scan, or one
  // file of 1 MiB). The bound is at least two and a half times what the scan
  // takes now on the CI runner with coverage, which is roughly two to five
  // times slower than a current desktop core, and under what each took before
  // the limits on text length and steps there. The shape with about 13,000
  // versions of one crate took 1.4 s before on a desktop core: only a runner
  // as slow as the CI one is expected to fail it on the old cost. The bound
  // is on the CPU time of this process, which other test files running beside
  // this one do not add to (each runs in a process of its own).
  const MIB = 1_048_576;
  const SOURCE = 'registry+https://github.com/rust-lang/crates.io-index';
  const range = (n: number) => Array.from({ length: n }, (_, i) => i);
  const dirs = (n: number) => range(n).map((i) => (i === 0 ? '' : `d${String(i).padStart(2, '0')}/`));
  // As many lines as fit into `bytes`.
  const fill = (line: (i: number) => string, bytes: number) => {
    const out: string[] = [];
    for (let i = 0, size = 0; ; i++) {
      const next = line(i);
      if (size + next.length > bytes) break;
      out.push(next);
      size += next.length;
    }
    return out.join('');
  };
  const spellings = (n: number) =>
    range(n).map((v) => [...'composer.json'].map((ch, at) => ((v >> at) & 1 ? ch.toUpperCase() : ch)).join(''));
  const negated = [...range(900).map(() => 'x'), ...range(100).map(() => `!x${'*'.repeat(1020)}y`)];
  // 62 two-character JSON keys, 7 bytes per member: 1600 blocks of them make a
  // file of 99,200 members in 694 KB, so 21 such files (14.6 MB) stay inside
  // the 16 MiB of content one run takes and it is the member count that closes
  // it. The keys repeat; only their count counts here.
  const JUNK_KEYS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'].map((c) => `"k${c}":1`).join(',');
  /** `blocks` blocks of those keys, joined so the whole object is valid JSON. */
  const junkMembers = (blocks: number) => Array.from({ length: blocks }, () => JUNK_KEYS).join(',');
  /** A `package-lock.json` of `blocks` x 62 junk members beside one entry installing `name` at `version`. */
  const membersLock = (blocks: number, name: string, version: string) =>
    `{"lockfileVersion":3,"packages":{"":{},"z":{${junkMembers(blocks)}},"node_modules/${name}":{"version":"${version}"}}}`;
  /** A `package-lock.json` whose only entry installs `name` at `version` (5 members). */
  const oneEntryLock = (name: string, version: string) =>
    `{"lockfileVersion":3,"packages":{"":{},"node_modules/${name}":{"version":"${version}"}}}`;
  /** A `package.json` declaring `name` with `range`, so the scan reads the locked version from its lockfile and the floor without it. */
  const declares = (name: string, range: string) => JSON.stringify({ name: 'p', dependencies: { [name]: range } });

  interface Shape {
    shape: string;
    files: () => Record<string, string>;
    limitMs: number;
    degraded: string | null;
    /** npm `name@version` queries the scan must have made. */
    queried?: string[];
    /** npm `name@version` queries the scan must not have made. */
    notQueried?: string[];
  }

  const SHAPES: Shape[] = [
    {
      shape: 'a uv.lock that names one package 15,000 times, the first time with a version of 400,000 digits',
      files: () => ({
        'requirements.txt': 'a>=1.0\n',
        'uv.lock': `[[package]]\nname = "a"\nversion = "0.0.${'0'.repeat(400_000)}"\n${'[[package]]\nname = "a"\nversion = "1"\n'.repeat(15_000)}`,
      }),
      limitMs: 2_000,
      degraded: 'python versions: over 256 characters, skipped',
    },
    {
      shape: 'four yarn.lock of six blocks, each block header with 21,000 descriptors and a version of 120 prerelease identifiers',
      files: () =>
        Object.fromEntries(
          dirs(4).flatMap((d) => [
            [`${d}package.json`, pkg({ 'left-pad': '1.3.0' })],
            [
              `${d}yarn.lock`,
              range(6)
                .map((j) => `${range(21_000).map((i) => `${i.toString(36)}@*`).join(',')}:\n  version "1.0.0-${'a.'.repeat(120)}${j}"\n`)
                .join(''),
            ],
          ]),
        ),
      limitMs: 2_000,
      degraded: 'npm declarations over the file limit: the first 20000 declarations of a file were read, the rest was not',
    },
    {
      shape: 'one composer.lock of 7.8 MiB with names of 16,400 characters beside 100 spellings of composer.json',
      files: () => ({
        ...Object.fromEntries(spellings(100).map((name) => [name, composer({ 'a/a': '1' })])),
        'composer.lock': `{"packages":[${fill((i) => `{"name":"${'a'.repeat(16_400)}${i}","version":"1"},`, 7.8 * MIB)}{"name":"z/z","version":"1.0"}]}`,
      }),
      limitMs: 2_000,
      degraded: 'php package names: over 1024 characters, skipped',
    },
    {
      // versions of 120 prerelease identifiers: sorting them with a parse per comparison took 3.9 s
      shape: '15 Cargo.lock of 1 MiB, one crate each at shuffled versions of 120 identifiers, for a requirement that is no range',
      files: () =>
        Object.fromEntries(
          dirs(15).flatMap((d, f) => [
            [`${d}Cargo.toml`, `[dependencies]\nc${f} = "foo"\n`],
            [`${d}Cargo.lock`, fill((i) => `[[package]]\nname = "c${f}"\nversion = "1.0.${(i * 7919) % 100_003}-${'a.'.repeat(119)}a"\nsource = "${SOURCE}"\n`, MIB - 100)],
          ]),
        ),
      limitMs: 4_000,
      degraded: null,
    },
    {
      shape: '15 Cargo.lock of 1 MiB, each with about 13,000 versions of one crate',
      files: () =>
        Object.fromEntries(
          dirs(15).flatMap((d, f) => [
            [`${d}Cargo.toml`, `[dependencies]\nc${f}="1"\n`],
            [`${d}Cargo.lock`, fill((i) => `[[package]]\nname="c${f}"\nversion="1.0.${100_000 + i}"\nsource="${SOURCE}"\n`, MIB - 100)],
          ]),
        ),
      limitMs: 3_000,
      degraded: null,
    },
    {
      // 15 * 19 requirements of 1,023 characters: just under the 300,000 characters resolved in one scan
      shape: '15 Cargo.toml of 19 requirements with 341 alternatives each, against 15 Cargo.lock of 1 MiB',
      files: () =>
        Object.fromEntries(
          dirs(15).flatMap((d, f) => [
            [`${d}Cargo.toml`, `[dependencies]\n${range(19).map((c) => `c${f}-${c} = "${'2||'.repeat(340)}2"\n`).join('')}`],
            [`${d}Cargo.lock`, fill((i) => `[[package]]\nname = "c${f}-${i % 19}"\nversion = "3.0.${i}"\nsource = "${SOURCE}"\n`, MIB - 100)],
          ]),
        ),
      limitMs: 3_000,
      degraded: 'rust requirements over the limit: a requirement of more than 32 comparators was not resolved against Cargo.lock',
    },
    {
      // depth just under the nesting pre-pass limit, so the file is still
      // parsed and the constraint skip is still what this row measures
      shape: '16 composer.json of 1 MiB whose one constraint is a string nested in 250 arrays',
      files: () =>
        Object.fromEntries(
          dirs(16).map((d, f) => [`${d}composer.json`, `{"require":{"a${f}/b":${'['.repeat(250)}"${'1'.repeat(MIB - 20_000)}"${',1]'.repeat(250)}}}`]),
        ),
      limitMs: 2_000,
      degraded: 'php version constraints: an array or object in place of a version constraint, skipped',
    },
    {
      shape: '70 npm workspace roots with 100 negated patterns of 1,020 stars each',
      files: () =>
        Object.fromEntries(
          range(70).flatMap((r) => [
            [`r${r}/package.json`, JSON.stringify({ name: `r${r}`, workspaces: negated, dependencies: { 'left-pad': '1.3.0' } })],
            [`r${r}/package-lock.json`, JSON.stringify({ lockfileVersion: 3, packages: { '': { workspaces: negated }, 'node_modules/left-pad': { version: '1.3.0' } } })],
          ]),
        ),
      limitMs: 6_000,
      degraded: 'npm work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved',
    },
    {
      // The pre-pass stops at depth 257 without reading the rest of the file.
      shape: 'a package-lock.json of 500,000 nested arrays',
      files: () => ({
        'package.json': pkg({ 'left-pad': '1.3.0' }),
        'package-lock.json': `${'['.repeat(500_000)}${']'.repeat(500_000)}`,
      }),
      limitMs: 2_000,
      degraded: 'npm nesting over the file limit: a file nested deeper than 256 levels was not read',
    },
    {
      shape: 'a package.json whose one field holds an array of 300,000 empty objects',
      files: () => ({
        'package.json': `{"name":"app","dependencies":{"left-pad":"1.3.0"},"junk":[${'{},'.repeat(300_000)}0]}`,
      }),
      limitMs: 2_000,
      degraded: 'npm JSON containers over the file limit: a file with more than 100000 JSON containers was not read',
    },
    {
      shape: 'a composer.lock of 3 MiB whose packages array holds a million empty objects',
      files: () => ({
        'composer.json': composer({ 'a/b': '1.0' }),
        'composer.lock': `{"packages":[${'{},'.repeat(1_000_000)}{}]}`,
      }),
      limitMs: 2_000,
      degraded: 'php JSON containers over the file limit: a file with more than 800000 JSON containers was not read',
    },
    {
      // Every lockfile stays under the file limit; the count only passes the
      // scan limit because each lockfile is parsed (and counted) twice, once
      // for the repo-wide resolution and once for the narrow override.
      shape: '16 projects with 16 lockfiles of 40,000 empty arrays each, below the file limit and past the scan limit',
      files: () =>
        Object.fromEntries(
          dirs(16).flatMap((d) => [
            [`${d}package.json`, pkg({ 'left-pad': '1.3.0' })],
            [`${d}package-lock.json`, `{"lockfileVersion":3,"packages":{"":{},"z":[${'[],'.repeat(40_000)}[]],"node_modules/left-pad":{"version":"1.3.0"}}}`],
          ]),
        ),
      limitMs: 2_000,
      degraded: 'npm JSON containers over the scan limit: a file past 1000000 JSON containers of the scan was not read',
    },
    {
      // A backslash escapes the next character: the quote of `"\""` does not
      // end its string, so the containers after it are still counted.
      shape: 'a package.json with an escaped quote in a string before an array of 300,000 empty objects',
      files: () => ({
        'package.json': `{"name":"app","dependencies":{"left-pad":"1.3.0"},"a":"\\"","b":[${'{},'.repeat(300_000)}0]}`,
      }),
      limitMs: 2_000,
      degraded: 'npm JSON containers over the file limit: a file with more than 100000 JSON containers was not read',
    },
    {
      shape: 'a composer.json of 900 KB whose one field holds an array of 300,000 empty objects',
      files: () => ({
        'composer.json': `{"require":{"a/b":"1.0"},"extra":[${'{},'.repeat(300_000)}0]}`,
      }),
      limitMs: 2_000,
      degraded: 'php JSON containers over the file limit: a file with more than 100000 JSON containers was not read',
    },
    {
      // One object of many distinct keys: one container, so the container
      // count passes it while its parse would hold 8.7 times its bytes; the
      // member count turns it away before the parse.
      shape: 'a package.json of 1 MiB that is one object of 104,000 distinct keys',
      files: () => ({
        'package.json': `{"name":"app","dependencies":{"left-pad":"1.3.0"},"junk":{${range(104_000).map((i) => `"${String(i).padStart(5, '0')}":1`).join(',')}}}`,
      }),
      limitMs: 2_000,
      degraded: 'npm JSON members over the file limit: a file with more than 100000 JSON members was not read',
    },
    {
      shape: 'a composer.json of 1 MiB that is one object of 104,000 distinct keys',
      files: () => ({
        'composer.json': `{"require":{"a/b":"1.0"},"junk":{${range(104_000).map((i) => `"${String(i).padStart(5, '0')}":1`).join(',')}}}`,
      }),
      limitMs: 2_000,
      degraded: 'php JSON members over the file limit: a file with more than 100000 JSON members was not read',
    },
    {
      // Every lockfile stays under the member limit of a file; the count only
      // passes the scan limit because each lockfile is parsed (and counted)
      // twice, once for the repo-wide resolution and once for the narrow
      // override, as in the 16-lockfile container row above.
      shape: '16 projects with 16 lockfiles of 70,000 members each, below the file limit and past the scan limit',
      files: () =>
        Object.fromEntries(
          dirs(16).flatMap((d) => [
            [`${d}package.json`, pkg({ 'left-pad': '1.3.0' })],
            [`${d}package-lock.json`, `{"lockfileVersion":3,"packages":{"":{},"z":{${range(70_000).map((i) => `"k${String(i).padStart(5, '0')}":1`).join(',')}},"node_modules/left-pad":{"version":"1.3.0"}}}`],
          ]),
        ),
      limitMs: 3_000,
      degraded: 'npm JSON members over the scan limit: a file past 2000000 JSON members of the scan was not read',
    },
    {
      // The first 20 lockfiles fit the run's 2,000,000 members (66 of them in
      // the 22 manifests) and the 21st would pass the limit, so it is refused
      // and takes the rest of the run's room with it. The small lockfile that
      // comes after it in the read order is refused too: late-dep is queried at
      // the floor its manifest declares and not at the version its own lockfile
      // installs. That early-dep is queried at the version the lockfiles before
      // the refusal install is what pins this to the closing of the run and not
      // to a run that read no lockfile at all.
      shape: '21 projects of 99,206-member lockfiles past the scan member limit, then a small lockfile the closed run refuses',
      files: () => ({
        ...Object.fromEntries(
          dirs(21).flatMap((d) => [
            [`${d}package.json`, declares('early-dep', '^9.0.0')],
            [`${d}package-lock.json`, membersLock(1600, 'early-dep', '9.9.9')],
          ]),
        ),
        'zz/package.json': declares('late-dep', '^9.0.0'),
        'zz/package-lock.json': oneEntryLock('late-dep', '9.9.9'),
      }),
      limitMs: 8_000,
      degraded: 'npm JSON members over the scan limit: a file past 2000000 JSON members of the scan was not read',
      queried: ['early-dep@9.9.9', 'late-dep@9.0.0'],
      notQueried: ['late-dep@9.9.9'],
    },
    {
      // The same closing for the container count, on files of 282 KB instead of
      // 694 KB: the 10 lockfiles before the 11th fit the run's 1,000,000
      // containers, the 11th is refused and closes the run, and the small
      // lockfile after it is refused too.
      shape: '11 projects of 99,006-container lockfiles past the scan container limit, then a small lockfile the closed run refuses',
      files: () => ({
        ...Object.fromEntries(
          dirs(11).flatMap((d) => [
            [`${d}package.json`, declares('early-dep', '^9.0.0')],
            [`${d}package-lock.json`, `{"lockfileVersion":3,"packages":{"":{},"z":[${'{},'.repeat(94_000)}{}],"node_modules/early-dep":{"version":"9.9.9"}}}`],
          ]),
        ),
        'zz/package.json': declares('late-dep', '^9.0.0'),
        'zz/package-lock.json': oneEntryLock('late-dep', '9.9.9'),
      }),
      limitMs: 4_000,
      degraded: 'npm JSON containers over the scan limit: a file past 1000000 JSON containers of the scan was not read',
      queried: ['early-dep@9.9.9', 'late-dep@9.0.0'],
      notQueried: ['late-dep@9.9.9'],
    },
    {
      // control: the member count skips string literals, so 500,000 colons
      // quoted inside one description do not add a member
      shape: 'control: a package.json whose description field quotes 500,000 colons',
      files: () => ({
        'package.json': `{"name":"app","version":"1.0.0","description":"${':'.repeat(500_000)}","dependencies":{"left-pad":"1.3.0"}}`,
      }),
      limitMs: 2_000,
      degraded: null,
    },
    {
      // control: the count skips string literals, so a field that quotes a
      // template with braces is read like any other text
      shape: 'control: a package.json whose description field quotes a template with braces',
      files: () => ({
        'package.json': `{"name":"app","version":"1.0.0","description":"${'{{name}}-'.repeat(110_000)}","dependencies":{"left-pad":"1.3.0"}}`,
      }),
      limitMs: 2_000,
      degraded: null,
    },
    {
      // control: a realistic 1 MiB package-lock.json, read like any other
      shape: 'control: a realistic 1 MiB package-lock.json of 8,000 entries',
      files: () => ({
        'package.json': pkg({ 'left-pad': '1.3.0' }),
        'package-lock.json': `{"lockfileVersion":3,"packages":{"":{},${fill((i) => `"node_modules/p${String(i).padStart(5, '0')}":{"version":"1.${i % 97}.${i % 11}","resolved":"https://registry.npmjs.org/p/-/p-1.${i % 97}.${i % 11}.tgz","integrity":"sha512-${'a'.repeat(40)}-${'b'.repeat(40)}=="},`, MIB - 200)}"node_modules/left-pad":{"version":"1.3.0"}}}`,
      }),
      limitMs: 2_000,
      degraded: null,
    },
    {
      // control: the largest legitimate composer.lock, at the 8 MiB byte limit,
      // read like any other (3,600 real-shaped entries, under the 5,000-entry
      // limit and under every limit of this change)
      shape: 'control: an 8 MiB composer.lock of 3,600 realistic packages',
      files: () => ({
        'composer.json': composer({ 'acme/app': '1.0' }),
        'composer.lock': `{"packages":[${fill((i) => `{"name":"vendor/package-${i}","version":"1.${i % 97}.${i % 11}","description":"A library that does the things vendor/package-${i} does, for a large application, and keeps doing them across releases.","keywords":["library","package","vendor","utility"],"type":"library","time":"2024-06-15T10:20:30+00:00","source":{"type":"git","url":"https://github.com/vendor/package-${i}","reference":"${'f'.repeat(40)}"},"dist":{"type":"zip","url":"https://api.github.com/repos/vendor/package-${i}/zipball/v1.${i % 97}.${i % 11}","reference":"${'f'.repeat(40)}","shasum":"${'0'.repeat(40)}"},"autoload":{"psr-4":{"Vendor\\\\Package${i}\\\\":"src/"}},"require":{"php":">=8.1","ext-json":"*",${range(70).map((k) => `"vendor/dep-${k}":"^1.0"`).join(',')}}},`, 8 * MIB - 1000)}{"name":"acme/app","version":"1.0.0"}]}`,
      }),
      limitMs: 3_000,
      degraded: null,
    },
  ];

  it.each(SHAPES)('$shape: under $limitMs ms of CPU time', async ({ files, limitMs, degraded: note, queried, notQueried }) => {
    const osv = stubOsv();
    const repo = files();
    const before = process.cpuUsage();
    const { degraded } = await scan({ files: repo });
    const used = process.cpuUsage(before);

    expect(degraded).toBe(note);
    if (queried || notQueried) {
      const npm = osv.queries.filter((q) => q.ecosystem === 'npm').map((q) => `${q.name}@${q.version}`);
      for (const q of queried ?? []) expect(npm).toContain(q);
      for (const q of notQueried ?? []) expect(npm).not.toContain(q);
    }
    expect((used.user + used.system) / 1000).toBeLessThan(limitMs);
  }, 120_000);
});

// The length limits of the text a parser hands on (lib/scan/work-budget.ts):
// a name or a version constraint of 1,024 characters and a locked version of
// 256 are read, one character more is left out and the scan says so. The
// numbers are pinned as literals: they are documented limits (docs/features.md).
describe('input work limits: the length of names, constraints and locked versions', () => {
  const RUST_SOURCE = 'source = "registry+https://github.com/rust-lang/crates.io-index"';
  const pad = (head: string, n: number, ch = 'a') => head + ch.repeat(n - head.length);
  const TEXTS = [
    {
      eco: 'php', what: 'a package name in composer.json', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a/', n),
      files: (t: string) => ({ 'composer.json': composer({ [t]: '1.0' }) }),
      within: (t: string) => [`${t}@1.0`], over: [],
    },
    {
      eco: 'php', what: 'a constraint in composer.json', limit: 1024, kind: 'version constraints',
      text: (n: number) => pad('1.0', n, ' '),
      files: (t: string) => ({ 'composer.json': composer({ 'a/b': t }) }),
      within: () => ['a/b@1.0'], over: [],
    },
    {
      eco: 'php', what: 'a package name in composer.lock', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a/', n),
      files: (t: string) => ({ 'composer.json': composer({}), 'composer.lock': JSON.stringify({ packages: [{ name: t, version: '1.5.0' }] }) }),
      within: (t: string) => [`${t}@1.5.0`], over: [],
    },
    {
      eco: 'php', what: 'a version in composer.lock', limit: 256, kind: 'versions',
      text: (n: number) => pad('1.5.', n, '0'),
      files: (t: string) => ({ 'composer.json': composer({ 'a/b': '^1.0' }), 'composer.lock': JSON.stringify({ packages: [{ name: 'a/b', version: t }] }) }),
      within: (t: string) => [`a/b@${t}`], over: ['a/b@1.0'],
    },
    {
      eco: 'python', what: 'a package name in requirements.txt', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'requirements.txt': `${t}==1.0\n` }),
      within: (t: string) => [`${t}@1.0`], over: [],
    },
    {
      eco: 'python', what: 'a version in requirements.txt', limit: 1024, kind: 'version constraints',
      text: (n: number) => pad('1.', n, '0'),
      files: (t: string) => ({ 'requirements.txt': `dep==${t}\n` }),
      within: (t: string) => [`dep@${t}`], over: [],
    },
    {
      eco: 'python', what: 'a package name in pyproject.toml', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'pyproject.toml': `[project]\ndependencies = [\n  "${t}==1.0",\n]\n` }),
      within: (t: string) => [`${t}@1.0`], over: [],
    },
    {
      eco: 'python', what: 'a version in uv.lock', limit: 256, kind: 'versions',
      text: (n: number) => pad('1.5.', n, '0'),
      files: (t: string) => ({ 'requirements.txt': 'dep>=1.0\n', 'uv.lock': `[[package]]\nname = "dep"\nversion = "${t}"\n` }),
      within: (t: string) => [`dep@${t}`], over: ['dep@1.0'],
    },
    {
      eco: 'go', what: 'a module path in go.mod', limit: 1024, kind: 'package names',
      text: (n: number) => pad('example.org/', n),
      files: (t: string) => ({ 'go.mod': `module example.com/app\n\nrequire ${t} v1.0.0\n` }),
      within: (t: string) => [`${t}@v1.0.0`], over: [],
    },
    {
      eco: 'go', what: 'a version in go.mod', limit: 256, kind: 'versions',
      text: (n: number) => pad('v1.0.0-', n),
      files: (t: string) => ({ 'go.mod': `module example.com/app\n\nrequire (\n\texample.org/dep ${t}\n)\n` }),
      within: (t: string) => [`example.org/dep@${t}`], over: [],
    },
    {
      eco: 'java', what: 'an artifactId in pom.xml', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'pom.xml': `<project><dependencies><dependency><groupId>g</groupId><artifactId>${t}</artifactId><version>1.0</version></dependency></dependencies></project>` }),
      within: (t: string) => [`g:${t}@1.0`], over: [],
    },
    {
      eco: 'java', what: 'a groupId in pom.xml', limit: 1024, kind: 'package names',
      text: (n: number) => pad('g', n),
      files: (t: string) => ({ 'pom.xml': `<project><dependencies><dependency><groupId>${t}</groupId><artifactId>a</artifactId><version>1.0</version></dependency></dependencies></project>` }),
      within: (t: string) => [`${t}:a@1.0`], over: [],
    },
    {
      eco: 'java', what: 'a version in pom.xml', limit: 1024, kind: 'version constraints',
      text: (n: number) => pad('1.', n, '0'),
      files: (t: string) => ({ 'pom.xml': `<project><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>${t}</version></dependency></dependencies></project>` }),
      within: (t: string) => [`g:a@${t}`], over: [],
    },
    {
      eco: 'java', what: 'an artifact name in build.gradle', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'build.gradle': `implementation 'g:${t}:1.0'\n` }),
      within: (t: string) => [`g:${t}@1.0`], over: [],
    },
    {
      eco: 'java', what: 'a version in the map form of build.gradle', limit: 1024, kind: 'version constraints',
      text: (n: number) => pad('1.', n, '0'),
      files: (t: string) => ({ 'build.gradle': `api group:'g',name:'a',version:'${t}'\n` }),
      within: (t: string) => [`g:a@${t}`], over: [],
    },
    {
      eco: 'rust', what: 'a crate name in Cargo.toml', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'Cargo.toml': `[dependencies]\n${t} = "1"\n` }),
      within: (t: string) => [`${t}@1`], over: [],
    },
    {
      eco: 'rust', what: 'a crate name in Cargo.lock', limit: 1024, kind: 'package names',
      text: (n: number) => pad('a', n),
      files: (t: string) => ({ 'Cargo.toml': `[dependencies]\ndep = "1"\n`, 'Cargo.lock': `[[package]]\nname = "${t}"\nversion = "1.5.0"\n${RUST_SOURCE}\n` }),
      within: () => ['dep@1'], over: ['dep@1'],
    },
    {
      eco: 'rust', what: 'a version in Cargo.lock', limit: 256, kind: 'versions',
      text: (n: number) => pad('1.5.0+', n),
      files: (t: string) => ({ 'Cargo.toml': `[dependencies]\ndep = "1"\n`, 'Cargo.lock': `[[package]]\nname = "dep"\nversion = "${t}"\n${RUST_SOURCE}\n` }),
      within: (t: string) => [`dep@${t}`], over: ['dep@1'],
    },
  ];
  const ROWS = TEXTS.flatMap((row) => [
    { ...row, chars: row.limit, fits: true },
    { ...row, chars: row.limit + 1, fits: false },
  ]);

  it.each(ROWS)('$eco, $what of $chars characters is read: $fits', async ({ eco, kind, limit, text, files, within, over, chars, fits }) => {
    const osv = stubOsv();
    const value = text(chars);
    const { degraded } = await scan({ files: files(value) });

    expect(osv.queries.map((q) => `${q.name}@${q.version}`).sort()).toEqual(fits ? within(value) : over);
    expect(degraded).toBe(fits ? null : `${eco} ${kind}: over ${limit} characters, skipped`);
  });

  it.each([
    { what: 'an array', constraint: ['1.0'] },
    { what: 'an object', constraint: { version: '1.0' } },
  ])('a Composer constraint that is $what is left out, not turned into text', async ({ constraint }) => {
    const osv = stubOsv();
    const { degraded } = await scan({ files: { 'composer.json': JSON.stringify({ require: { 'a/b': constraint, 'c/d': '2.0' } }) } });

    expect(osv.queries.map((q) => `${q.name}@${q.version}`)).toEqual(['c/d@2.0']);
    expect(degraded).toBe('php version constraints: an array or object in place of a version constraint, skipped');
  });
});

// The byte and declaration budgets of one scan (lib/scan/work-budget.ts). The
// numbers are pinned as literals: they are documented limits (docs/features.md),
// not incidental values of the constants.
describe('input work limits: byte and declaration budgets', () => {
  const MIB = 1_048_576;
  const padTo = (text: string, bytes: number) => text + ' '.repeat(Math.max(0, bytes - Buffer.byteLength(text)));
  const queried = (osv: ReturnType<typeof stubOsv>) => osv.queries.map((q) => `${q.name}@${q.version}`).sort();

  describe('one file of a manifest', () => {
    const SIZES = ENTRY_REPOS.flatMap((repo) => [
      { repo, bytes: MIB, kept: true },
      { repo, bytes: MIB + 1, kept: false },
    ]);

    it.each(SIZES)('$repo.eco file of $bytes bytes is read: $kept', async ({ repo, bytes, kept }) => {
      const osv = stubOsv();
      const small = repo.files(3);
      const [path, text] = Object.entries(small)[0];
      const { degraded } = await scan({ files: { [path]: padTo(text, bytes) } });

      expect(osv.queries.map((q) => q.name).sort()).toEqual(kept ? repo.names(3).sort() : []);
      expect(degraded).toBe(kept ? null : `${repo.eco} files over the size limit: a file over ${MIB} bytes was not read`);
    });
  });

  describe('a lockfile over the limit counts like a lockfile that could not be read', () => {
    const NPM_MANIFEST = pkg({ dep: '^1.0.0' });
    const LOCKS = [
      {
        eco: 'npm',
        manifest: { 'package.json': NPM_MANIFEST },
        lock: ['package-lock.json', v3({ 'node_modules/dep': '1.5.0' })],
        resolved: ['dep@1.5.0'],
        floor: ['dep@1.0.0'],
      },
      {
        eco: 'npm',
        manifest: { 'package.json': NPM_MANIFEST },
        lock: ['yarn.lock', yarn([['dep@^1.0.0', '1.5.0']])],
        resolved: ['dep@1.5.0'],
        floor: ['dep@1.0.0'],
      },
      {
        eco: 'python',
        manifest: { 'requirements.txt': 'dep>=1.0\n' },
        lock: ['uv.lock', '[[package]]\nname = "dep"\nversion = "1.5.0"\n'],
        resolved: ['dep@1.5.0'],
        floor: ['dep@1.0'],
      },
      {
        eco: 'rust',
        manifest: { 'Cargo.toml': '[dependencies]\ndep = "1"\n' },
        lock: [
          'Cargo.lock',
          '[[package]]\nname = "dep"\nversion = "1.5.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
        ],
        resolved: ['dep@1.5.0'],
        floor: ['dep@1'],
      },
    ];

    it.each(LOCKS)('$eco: $lock.0 over the file limit leaves the declared version, within it resolves', async ({ eco, manifest, lock, resolved, floor }) => {
      const [lockPath, lockText] = lock;
      let osv = stubOsv();
      const within = await scan({ files: { ...manifest, [lockPath]: padTo(lockText, MIB) } });
      expect(queried(osv)).toEqual(resolved);
      expect(within.degraded).toBeNull();

      osv = stubOsv();
      const over = await scan({ files: { ...manifest, [lockPath]: padTo(lockText, MIB + 1) } });
      expect(queried(osv)).toEqual(floor);
      expect(over.degraded).toBe(`${eco} files over the size limit: a file over ${MIB} bytes was not read`);

      // What GitHub answers for a file over 1 MB: no content, `encoding: "none"`.
      osv = stubOsv();
      const unserved = await scan({ files: { ...manifest, [lockPath]: lockText }, oversize: [lockPath] });
      expect(queried(osv)).toEqual(floor);
      expect(unserved.degraded).toBe(`${eco} files over the size limit: a file over ${MIB} bytes was not read`);
    });

    it.each([
      { how: 'with the encoding "none"', served: { oversize: ['svc/package.json'] }, over: true },
      { how: 'empty with a size of 2 MiB', served: { emptyWithSize: { 'svc/package.json': 2 * MIB } }, over: true },
      // an empty file of a size within the limit is an empty file
      { how: 'empty with a size of 1 MiB', served: { emptyWithSize: { 'svc/package.json': MIB } }, over: false },
    ])('a manifest GitHub serves $how is a file over the limit, not an empty file: $over', async ({ served, over }) => {
      const osv = stubOsv();
      const { degraded } = await scan({
        files: { 'package.json': NPM_MANIFEST, 'svc/package.json': pkg({ other: '2.0.0' }) },
        ...served,
      });

      expect(queried(osv)).toEqual(['dep@1.0.0']);
      expect(degraded).toBe(over ? `npm files over the size limit: a file over ${MIB} bytes was not read` : null);
    });
  });

  describe('declarations of one file', () => {
    const LIMIT = 20_000;
    const nameOf = (i: number) => `d${String(i).padStart(5, '0')}`;
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);
    const cargoLock = (n: number) =>
      range(n)
        .map((i) => `[[package]]\nname = "${nameOf(i)}"\nversion = "1.0.0"\n`)
        .join('\n');
    // A dependency or lock file of `n` declarations, under the byte limit for n = 20,001.
    const FILES = [
      { eco: 'npm', what: 'dependencies of a package.json', files: (n: number) => ENTRY_REPOS[0].files(n) },
      // a bundled name counts like a key of the dependency maps, in either spelling of the list
      { eco: 'npm', what: 'declarations of a package.json, half of them names in its two bundled lists', files: (n: number) => ({ 'package.json': JSON.stringify({ name: 'app', dependencies: Object.fromEntries(range(10_000).map((i) => [nameOf(i), '1.0.0'])), bundleDependencies: range(5_000).map(nameOf), bundledDependencies: range(n - 15_000).map(nameOf) }) }) },
      { eco: 'python', what: 'lines of a requirements.txt', files: (n: number) => ENTRY_REPOS[1].files(n) },
      { eco: 'go', what: 'requires of a go.mod', files: (n: number) => ENTRY_REPOS[2].files(n) },
      { eco: 'go', what: 'single-line requires of a go.mod', files: (n: number) => ({ 'go.mod': `module example.com/app\n\n${range(n).map((i) => `require example.org/${nameOf(i)} v1.0.0`).join('\n')}\n` }) },
      { eco: 'python', what: 'entries of a pyproject.toml', files: (n: number) => ({ 'pyproject.toml': `[project]\ndependencies = [\n${range(n).map((i) => `  "${nameOf(i)}==1.0",`).join('\n')}\n]\n` }) },
      { eco: 'rust', what: 'entries of a workspace dependency table', files: (n: number) => ({ 'Cargo.toml': `[workspace.dependencies]\n${range(n).map((i) => `${nameOf(i)} = "1"`).join('\n')}\n` }) },
      { eco: 'npm', what: 'entries of a lockfileVersion 1 package-lock.json', files: (n: number) => ({ 'package.json': pkg({ d00000: '*' }), 'package-lock.json': v1(Object.fromEntries(range(n).map((i) => [nameOf(i), '1.0.0']))) }) },
      { eco: 'java', what: 'dependency blocks of a pom.xml', files: (n: number) => ({ 'pom.xml': `<project><dependencies>${'<dependency></dependency>'.repeat(n)}</dependencies></project>` }) },
      { eco: 'java', what: 'dependencies of a build.gradle', files: (n: number) => ({ 'build.gradle': range(n).map((i) => `implementation 'g:${nameOf(i)}:1.0'`).join('\n') }) },
      { eco: 'java', what: 'map-form dependencies of a build.gradle', files: (n: number) => ({ 'build.gradle': range(n).map((i) => `api group:'g',name:'${nameOf(i)}',version:'1'`).join('\n') }) },
      { eco: 'rust', what: 'dependencies of a Cargo.toml', files: (n: number) => ENTRY_REPOS[4].files(n) },
      { eco: 'rust', what: 'workspace-inherited dependencies of a Cargo.toml', files: (n: number) => ({ 'Cargo.toml': `[dependencies]\n${range(n).map((i) => `${nameOf(i)}.workspace = true`).join('\n')}\n` }) },
      { eco: 'rust', what: 'packages of a Cargo.lock', files: (n: number) => ({ 'Cargo.toml': '[dependencies]\nd00000 = "1"\n', 'Cargo.lock': cargoLock(n) }) },
      { eco: 'php', what: 'entries of a composer.json', files: (n: number) => ENTRY_REPOS[5].files(n) },
      { eco: 'php', what: 'packages of a composer.lock', files: (n: number) => ({ 'composer.json': composer({}), 'composer.lock': JSON.stringify({ packages: range(n).map((i) => ({ name: `a/${nameOf(i)}`, version: '1.0.0' })) }) }) },
      { eco: 'python', what: 'packages of a uv.lock', files: (n: number) => ({ 'requirements.txt': 'd00000>=1.0\n', 'uv.lock': cargoLock(n) }) },
      // the root entry of a lockfile (`""`) is a declaration too
      { eco: 'npm', what: 'entries of a package-lock.json', files: (n: number) => ({ 'package.json': pkg({ d00000: '*' }), 'package-lock.json': v3(Object.fromEntries(range(n - 1).map((i) => [`node_modules/${nameOf(i)}`, '1.0.0']))) }) },
      { eco: 'npm', what: 'package blocks of a yarn.lock', files: (n: number) => ({ 'package.json': pkg({ d00000: '*' }), 'yarn.lock': `# yarn lockfile v1\n\n${range(n).map((i) => `${nameOf(i)}@*:\n  version "1.0.0"\n`).join('\n')}` }) },
      // every descriptor of a block header is a declaration, however few blocks there are
      { eco: 'npm', what: 'descriptors in one block header of a yarn.lock', files: (n: number) => ({ 'package.json': pkg({ d00000: '*' }), 'yarn.lock': `# yarn lockfile v1\n\n${range(n).map((i) => `${nameOf(i)}@*`).join(', ')}:\n  version "1.0.0"\n` }) },
      // One budget per file, whatever its parts: the two lists of a
      // composer.lock, the two passes over a pom.xml, the two notations of a
      // build.gradle. And one per file, not per scan: two full locks are no overrun.
      { eco: 'php', what: 'packages of a composer.lock, half of them under packages-dev', files: (n: number) => ({ 'composer.json': composer({}), 'composer.lock': JSON.stringify({ packages: range(10_000).map((i) => ({ name: `a/${nameOf(i)}`, version: '1.0.0' })), 'packages-dev': range(n - 10_000).map((i) => ({ name: `b/${nameOf(i)}`, version: '1.0.0' })) }) }) },
      { eco: 'java', what: 'dependency blocks of a pom.xml, half of them managed', files: (n: number) => ({ 'pom.xml': `<project><dependencyManagement><dependencies>${'<dependency></dependency>'.repeat(10_000)}</dependencies></dependencyManagement><dependencies>${'<dependency></dependency>'.repeat(n - 10_000)}</dependencies></project>` }) },
      { eco: 'java', what: 'dependencies of a build.gradle, half of them in map form', files: (n: number) => ({ 'build.gradle': [...range(10_000).map((i) => `implementation 'g:${nameOf(i)}:1.0'`), ...range(n - 10_000).map((i) => `api group:'h',name:'${nameOf(i)}',version:'1'`)].join('\n') }) },
      { eco: 'python', what: 'packages in each of two uv.lock files', files: (n: number) => ({ 'requirements.txt': 'd00000>=1.0\n', 'uv.lock': cargoLock(n), 'svc/requirements.txt': 'd00001>=1.0\n', 'svc/uv.lock': cargoLock(n) }) },
    ];
    const ROWS = FILES.flatMap((row) => [
      { ...row, n: LIMIT, over: false },
      { ...row, n: LIMIT + 1, over: true },
    ]);

    it.each(ROWS)('$n $what: the limit is noted only above $n', async ({ eco, files, n, over }) => {
      stubOsv();
      const { degraded } = await scan({ files: files(n) });

      const note = `${eco} declarations over the file limit: the first ${LIMIT} declarations of a file were read, the rest was not`;
      if (over) expect(degraded).toContain(note);
      else expect(degraded ?? '').not.toContain('declarations over the file limit');
      // No file here is near the byte limit, so the limit that stopped it is the declaration limit.
      expect(degraded ?? '').not.toContain('size limit');
    }, 60_000);
  });

  describe('the content of one scan', () => {
    const manifestOf = (i: number) => padTo(pkg({ [`dep${String(i).padStart(2, '0')}`]: '1.0.0' }), MIB);

    const SCAN_LIMIT_NOTE = (eco: string) =>
      `${eco} files over the scan size limit: a file past 16777216 bytes of content in the scan was not read`;
    const dirOf = (i: number) => `p${String(i).padStart(2, '0')}`;
    const range = (n: number) => Array.from({ length: n }, (_, i) => i);

    it.each([
      { answers: 'in path order', delayOf: () => 0 },
      // The later a file is in path order, the sooner its read answers.
      { answers: 'in reverse path order', delayOf: (i: number) => (16 - i) * 3 },
    ])('reads 16 MiB of manifests and turns the file past it away, with the reads answering $answers', async ({ delayOf }) => {
      const osv = stubOsv();
      const files = Object.fromEntries(range(17).map((i) => [`${dirOf(i)}/package.json`, manifestOf(i)]));
      const delays = Object.fromEntries(range(17).map((i) => [`${dirOf(i)}/package.json`, delayOf(i)]));
      const { degraded } = await scan({ files, delays });

      // Manifests are admitted in path order, so the 17th is the one that does not fit.
      expect(queried(osv)).toEqual(range(16).map((i) => `dep${String(i).padStart(2, '0')}@1.0.0`));
      expect(degraded).toBe(SCAN_LIMIT_NOTE('npm'));
    }, 60_000);

    it('admits composer.lock files in path order too, whichever read answers first', async () => {
      const osv = stubOsv();
      const files: Record<string, string> = {};
      for (const dir of ['a', 'b', 'c']) {
        files[`${dir}/composer.json`] = composer({ [`acme/${dir}`]: '^1.0' });
        files[`${dir}/composer.lock`] = padTo(JSON.stringify({ packages: [{ name: `acme/${dir}`, version: '1.5.0' }] }), 6 * MIB);
      }
      const { degraded } = await scan({ files, delays: { 'a/composer.lock': 60, 'b/composer.lock': 30 } });

      // 6 + 6 MiB fit, the third lock does not: its project keeps the floor of its constraint.
      expect(queried(osv)).toEqual(['acme/a@1.5.0', 'acme/b@1.5.0', 'acme/c@1.0']);
      expect(degraded).toBe(SCAN_LIMIT_NOTE('php'));
    }, 60_000);

    // Nine manifests and nine locks of 1 MiB each: every manifest is read, and
    // the two locks past the 16 MiB are the ones turned away.
    const ORDER = [
      {
        eco: 'npm',
        lock: 'package-lock.json',
        manifest: ['package.json', (i: number) => pkg({ [`dep${i}`]: '^1.0.0' })] as const,
        lockText: (i: number) => v3({ [`node_modules/dep${i}`]: '1.5.0' }),
        floor: '1.0.0',
      },
      {
        eco: 'npm',
        lock: 'yarn.lock',
        manifest: ['package.json', (i: number) => pkg({ [`dep${i}`]: '^1.0.0' })] as const,
        lockText: (i: number) => yarn([[`dep${i}@^1.0.0`, '1.5.0']]),
        floor: '1.0.0',
      },
      {
        eco: 'python',
        lock: 'uv.lock',
        manifest: ['requirements.txt', (i: number) => `dep${i}>=1.0\n`] as const,
        lockText: (i: number) => `[[package]]\nname = "dep${i}"\nversion = "1.5.0"\n`,
        floor: '1.0',
      },
      {
        eco: 'rust',
        lock: 'Cargo.lock',
        manifest: ['Cargo.toml', (i: number) => `[dependencies]\ndep${i} = "1"\n`] as const,
        lockText: (i: number) =>
          `[[package]]\nname = "dep${i}"\nversion = "1.5.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`,
        floor: '1',
      },
      {
        eco: 'php',
        lock: 'composer.lock',
        manifest: ['composer.json', (i: number) => composer({ [`acme/dep${i}`]: '^1.0' })] as const,
        lockText: (i: number) => JSON.stringify({ packages: [{ name: `acme/dep${i}`, version: '1.5.0' }] }),
        floor: '1.0',
        prefix: 'acme/',
      },
    ];

    it.each(ORDER)('$eco with $lock: manifests are admitted before locks', async ({ eco, lock, manifest, lockText, floor, prefix = '' }) => {
      const osv = stubOsv();
      const files: Record<string, string> = {};
      for (const i of range(9)) {
        files[`${dirOf(i)}/${manifest[0]}`] = padTo(manifest[1](i), MIB);
        files[`${dirOf(i)}/${lock}`] = padTo(lockText(i), MIB);
      }
      const { degraded } = await scan({ files });

      expect(queried(osv)).toEqual(range(9).map((i) => `${prefix}dep${i}@${i < 7 ? '1.5.0' : floor}`));
      expect(degraded).toBe(SCAN_LIMIT_NOTE(eco));
    }, 60_000);

    it('a file over the file limit that arrives when the scan budget is used up is named by the file limit', async () => {
      const osv = stubOsv();
      const files = Object.fromEntries(range(16).map((i) => [`${dirOf(i)}/package.json`, manifestOf(i)]));
      files[`${dirOf(16)}/package.json`] = padTo(pkg({ dep16: '1.0.0' }), MIB + 1);
      const { degraded } = await scan({ files });

      expect(queried(osv)).toHaveLength(16);
      expect(degraded).toBe(`npm files over the size limit: a file over ${MIB} bytes was not read`);
    }, 60_000);

    it('a composer.lock beside several spellings of composer.json is read, parsed and counted once', async () => {
      const osv = stubOsv();
      const packages = [{ name: 'acme/a', version: '1.5.0' }, ...range(4_998).map((i) => ({ name: `v/p${i}`, version: '1.0.0' }))];
      const files: Record<string, string> = {
        'composer.lock': padTo(JSON.stringify({ packages }), MIB),
      };
      for (const i of range(50)) {
        const name = [...'composer.json'].map((ch, at) => ((i >> at) & 1 ? ch.toUpperCase() : ch)).join('');
        files[name] = composer({ 'acme/a': '^1.0' });
      }
      const { degraded } = await scan({ files });

      expect(queried(osv)).toHaveLength(4_999);
      expect(queried(osv)).toContain('acme/a@1.5.0');
      // 50 manifests of one directory share the lock: 50 MiB and 249,950
      // declarations if it were counted per manifest, both over a scan limit.
      expect(degraded).toBeNull();
      expect(contentReads().filter((path) => path === 'composer.lock')).toHaveLength(1);
    }, 60_000);

    it('python files no parser reads are not requested and use none of the limits', async () => {
      const osv = stubOsv();
      const { degraded } = await scan({
        files: {
          'pyproject.toml': '[project]\ndependencies = [\n  "dep==1.0",\n]\n',
          // beside a pyproject.toml with dependencies the requirements.txt is not the source
          'requirements.txt': padTo('other==2.0\n', MIB + 1),
          'setup.py': padTo('', MIB + 1),
          'Pipfile': padTo('', MIB + 1),
          // without one it is
          'svc/requirements.txt': 'svc-dep==3.0\n',
        },
      });

      expect(queried(osv)).toEqual(['dep@1.0', 'svc-dep@3.0']);
      expect(degraded).toBeNull();
      expect(contentReads().filter((path) => !path.endsWith('.lock')).sort()).toEqual(['pyproject.toml', 'svc/requirements.txt']);
    });

    it.each([
      { tree: 'complete', truncated: false, probes: ['Cargo.lock'] },
      // without the whole tree every directory at or above the manifest is asked
      { tree: 'truncated', truncated: true, probes: ['Cargo.lock', 'a/Cargo.lock', 'a/b/Cargo.lock', 'a/b/c/Cargo.lock'] },
    ])('with a $tree git tree the Cargo.lock requests are $probes', async ({ truncated, probes }) => {
      const osv = stubOsv();
      await scan({
        files: {
          'Cargo.lock': '[[package]]\nname = "dep"\nversion = "1.5.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n',
          'a/b/c/Cargo.toml': '[dependencies]\ndep = "1"\n',
        },
        truncated,
      });

      expect(queried(osv)).toEqual(['dep@1.5.0']);
      expect(contentReads().filter((path) => path.endsWith('Cargo.lock')).sort()).toEqual(probes);
    });

    it('counts the files of every ecosystem against one budget', async () => {
      const osv = stubOsv();
      const files: Record<string, string> = {};
      for (let i = 0; i < 10; i++) files[`n${i}/package.json`] = padTo(pkg({ [`dep${i}`]: '1.0.0' }), MIB);
      for (let i = 0; i < 10; i++) files[`p${i}/requirements.txt`] = padTo(`py${i}==1.0\n`, MIB);
      const { degraded } = await scan({ files });

      const names = queried(osv).map((q) => q.split('@')[0]);
      // 16 of the 20 files fit, whichever ecosystem is read first; the rest are turned away.
      expect(names).toHaveLength(16);
      expect(degraded).toMatch(/files over the scan size limit: a file past 16777216 bytes of content in the scan was not read/);
    }, 60_000);
  });

  describe('declarations of one scan', () => {
    const NOTE = 'npm declarations over the scan limit: the first 200000 declarations of the scan were read, the rest was not';
    const full = ENTRY_REPOS[0].files(20_000)['package.json'];
    // A bundled name is a declaration too.
    const bundling = JSON.stringify({ name: 'b', bundleDependencies: Array.from({ length: 20_000 }, (_, i) => `b${i}`) });

    it.each([
      { what: 'exactly 200,000', full, last: pkg({}), over: false },
      { what: '200,001', full, last: pkg({ one: '1.0.0' }), over: true },
      { what: 'exactly 200,000 bundled names as', full: bundling, last: pkg({}), over: false },
      { what: '200,001 bundled names as', full: bundling, last: JSON.stringify({ bundledDependencies: ['one'] }), over: true },
    ])('$what declarations in ten full manifests and one more file: noted $over', async ({ full, last, over }) => {
      stubOsv();
      const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p${i}/package.json`, full]));
      const { degraded } = await scan({ files: { ...files, 'p99/package.json': last } });

      // Each package.json is read twice in a scan (for its declarations and for
      // the narrow override) and counted once.
      if (over) expect(degraded).toContain(NOTE);
      else expect(degraded ?? '').not.toContain('declarations over the scan limit');
    }, 60_000);
  });

  describe('the steps of one scan', () => {
    const WORK_NOTE = (eco: string) =>
      `${eco} work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved`;
    // 50 crates, each locked at 50 versions of 124 prerelease identifiers, and
    // a requirement of 31 comparators for each: a comparator costs one step per
    // version and identifier, and the search for the highest as much again, so
    // a crate takes 32 * 50 * 125 = 200,000 steps and the 50 of them exactly
    // the 10,000,000 of a scan. A crate declared after them has none left.
    const PRE = Array.from({ length: 124 }, () => 'a').join('.');
    const crates = Array.from({ length: 50 }, (_, c) => `c${String(c).padStart(2, '0')}`);
    const lockEntry = (name: string, version: string) =>
      `[[package]]\nname = "${name}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
    const LOCK = [
      ...crates.flatMap((name) => Array.from({ length: 50 }, (_, v) => lockEntry(name, `1.0.${v}-${PRE}`))),
      lockEntry('zz', '1.5.0'),
    ].join('');
    // Admits the prerelease versions of 1.0.7 only.
    const REQUIREMENT = ['>=1.0.7-a', '<1.0.8', ...Array.from({ length: 29 }, (_, i) => `>=0.${i + 1}.0`)].join(', ');
    const manifest = (heavy: number) =>
      `[dependencies]\n${crates.slice(0, heavy).map((name) => `${name} = "${REQUIREMENT}"`).join('\n')}\n`;
    // One comparator more: 33 * 50 * 125 = 206,250 steps, over the 200,000 that 49 crates leave.
    const WIDER = `${REQUIREMENT}, >=0.30.0`;

    it.each([
      { what: 'exactly the 10,000,000 steps', heavy: 50, last: '', lastQuery: [] as string[], degraded: null },
      { what: 'three steps more', heavy: 50, last: 'zz = "1"\n', lastQuery: ['zz@1'], degraded: WORK_NOTE('rust') },
      {
        // a refused requirement ends the resolving: the cheap one after it would still fit in what is left
        what: 'more than is left for one requirement, with a cheap one after it',
        heavy: 49,
        last: `c49 = "${WIDER}"\nzz = "1"\n`,
        lastQuery: [`c49@${WIDER}`, 'zz@1'],
        degraded: WORK_NOTE('rust'),
      },
    ])('a scan that needs $what: degraded $degraded', async ({ heavy, last, lastQuery, degraded }) => {
      const osv = stubOsv();
      const result = await scan({ files: { 'Cargo.toml': manifest(heavy) + last, 'Cargo.lock': LOCK } });

      // The requirement the budget did not reach stays as declared: no lock, no wrong version.
      expect(queried(osv)).toEqual([...crates.slice(0, heavy).map((name) => `${name}@1.0.7-${PRE}`), ...lastQuery]);
      expect(result.degraded).toBe(degraded);
    }, 60_000);

    it('one budget for the whole scan: what npm workspace matching spends is not there for Cargo', async () => {
      const osv = stubOsv();
      // 100 negated patterns of 1,020 stars against a member folder spend the scan's steps in npm.
      const workspaces = [...Array.from({ length: 900 }, () => 'x'), ...Array.from({ length: 100 }, () => `!x${'*'.repeat(1020)}y`)];
      // npm is the primary ecosystem (root manifest), so it is read first.
      const files: Record<string, string> = { 'package.json': pkg({}), 'm/Cargo.lock': lockEntry('zz', '1.5.0') };
      for (let r = 0; r < 70; r++) {
        files[`r${r}/package.json`] = JSON.stringify({ name: `r${r}`, workspaces, dependencies: { 'left-pad': '1.3.0' } });
        files[`r${r}/package-lock.json`] = JSON.stringify({
          lockfileVersion: 3,
          packages: { '': { workspaces }, 'node_modules/left-pad': { version: '1.3.0' } },
        });
      }
      files['m/Cargo.toml'] = '[dependencies]\nzz = "1"\n';
      const result = await scan({ files });

      expect(queried(osv)).toContain('zz@1');
      expect(result.degraded).toContain(WORK_NOTE('npm'));
      expect(result.degraded).toContain(WORK_NOTE('rust'));
    }, 60_000);
  });

  describe('Cargo workspace member matching', () => {
    // A member pattern of a star, 500 `a` and a `b`, tested against a directory
    // of 1,000 `a`, takes about 250,000 comparisons; 3 of them fit the
    // 10,000,000 steps of a scan and 60 do not. The real member pattern comes
    // last. Within the budget the crate is a member and resolves against the
    // root lock. Past it nobody knows whether it is one, so it resolves against
    // no lock at all (its own could be the wrong one), and the scan says so,
    // also when its own lock does not hold the crate and so nothing else would.
    const HEAVY = `*${'a'.repeat(500)}b`;
    const DIR = 'a'.repeat(1000);
    const lockOf = (version: string, crate = 'serde') =>
      `[[package]]\nname = "${crate}"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
    const WORK_NOTE =
      'rust work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved';
    const workspace = (heavy: number, own = 'serde') => ({
      'Cargo.toml': `[workspace]\nmembers = [${[...Array.from({ length: heavy }, () => `"${HEAVY}/c*"`), `"${DIR}/c*"`].join(', ')}]\n`,
      'Cargo.lock': lockOf('1.5.0'),
      [`${DIR}/c1/Cargo.toml`]: '[dependencies]\nserde = "1"\n',
      [`${DIR}/c1/Cargo.lock`]: lockOf('1.0.0', own),
    });

    it.each([
      { heavy: 3, own: 'serde', version: '1.5.0', degraded: null },
      { heavy: 60, own: 'serde', version: '1', degraded: WORK_NOTE },
      { heavy: 60, own: 'log', version: '1', degraded: WORK_NOTE },
    ])('$heavy heavy patterns before the real one, own lock holds $own: serde is queried at $version', async ({ heavy, own, version, degraded }) => {
      const osv = stubOsv();
      const result = await scan({ files: workspace(heavy, own) });

      expect(queried(osv)).toEqual([`serde@${version}`]);
      expect(result.degraded).toBe(degraded);
    });

    // A manifest more than 16 directories below the root is resolved without a
    // lock: the walk up to one is not made.
    it.each([
      { depth: 16, version: '1.5.0', degraded: null },
      {
        depth: 17,
        version: '1',
        degraded:
          'rust lockfiles over the limit: a manifest more than 16 directories deep, or with a Cargo.lock past the first 256, was resolved without one',
      },
    ])('a manifest $depth directories deep: serde is queried at $version', async ({ depth, version, degraded }) => {
      const osv = stubOsv();
      const dir = Array.from({ length: depth }, () => 'd').join('/');
      const result = await scan({
        files: { 'Cargo.lock': lockOf('1.5.0'), [`${dir}/Cargo.toml`]: '[dependencies]\nserde = "1"\n' },
      });

      expect(queried(osv)).toEqual([`serde@${version}`]);
      expect(result.degraded).toBe(degraded);
    });

    // 85 crates with a Cargo.lock in each of their three directories, and
    // `extra` crates with one: the first 256 locks are read, in the order of
    // the manifests they belong to (the shallow `x` crates come first).
    it.each([
      { extra: 1, locks: 256, unresolved: 0 },
      { extra: 2, locks: 257, unresolved: 1 },
    ])('$locks Cargo.lock files that could govern a manifest: $unresolved crate without one', async ({ extra, unresolved }) => {
      const osv = stubOsv();
      const files: Record<string, string> = {};
      const crateLock = (name: string) =>
        `[[package]]\nname = "${name}"\nversion = "1.5.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
      for (let i = 0; i < 85; i++) {
        const name = `w${String(i).padStart(2, '0')}`;
        files[`${name}/a/b/Cargo.toml`] = `[dependencies]\n${name} = "1"\n`;
        for (const dir of [name, `${name}/a`, `${name}/a/b`]) files[`${dir}/Cargo.lock`] = crateLock(name);
      }
      for (let i = 0; i < extra; i++) {
        files[`x${i}/Cargo.toml`] = `[dependencies]\nx${i} = "1"\n`;
        files[`x${i}/Cargo.lock`] = crateLock(`x${i}`);
      }
      const result = await scan({ files });

      expect(queried(osv).filter((q) => q.endsWith('@1.5.0'))).toHaveLength(85 + extra - unresolved);
      expect(queried(osv).filter((q) => q.endsWith('@1'))).toEqual(unresolved ? ['w84@1'] : []);
      expect(result.degraded === null).toBe(unresolved === 0);
    });
  });

  describe('Cargo requirements', () => {
    const RUST_LOCK_FOR = (names: string[]) =>
      names
        .map((n) => `[[package]]\nname = "${n}"\nversion = "1.0.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`)
        .join('\n');
    const NOTE =
      'rust requirements over the limit: requirements past 300000 characters in all were not resolved against Cargo.lock';
    const lowerBounds = (n: number) => Array.from({ length: n }, (_, i) => `>=0.${i + 1}.0`).join(', ');

    it.each([
      { what: 'of 1,024 characters', requirement: '1.0,'.repeat(256), queried: ['foo@1.0.5'], degraded: null },
      {
        // over the constraint length limit the declaration is left out
        what: 'of 1,025 characters',
        requirement: `${'1.0,'.repeat(256)}1`,
        queried: [],
        degraded: 'rust version constraints: over 1024 characters, skipped',
      },
      { what: 'of 32 comparators', requirement: `<2, ${lowerBounds(31)}`, queried: ['foo@1.0.5'], degraded: null },
      {
        what: 'of 33 comparators',
        requirement: `<2, ${lowerBounds(32)}`,
        queried: [`foo@<2, ${lowerBounds(32)}`],
        degraded: 'rust requirements over the limit: a requirement of more than 32 comparators was not resolved against Cargo.lock',
      },
      // With no range to test, the highest locked version is taken, and build
      // metadata decides between versions that are equal otherwise: not their order in the lock.
      { what: 'that is no range, locked at +1 then +2', requirement: 'stable', locked: ['1.0.0+1', '1.0.0+2'], queried: ['foo@1.0.0+2'], degraded: null },
      { what: 'that is no range, locked at +2 then +1', requirement: 'stable', locked: ['1.0.0+2', '1.0.0+1'], queried: ['foo@1.0.0+2'], degraded: null },
    ])('a requirement $what is queried as $queried', async ({ requirement, locked, queried: expected, degraded: note }) => {
      const osv = stubOsv();
      const lock = locked
        ? locked.map((v) => `[[package]]\nname = "foo"\nversion = "${v}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`).join('\n')
        : RUST_LOCK_FOR(['foo']);
      const { degraded } = await scan({
        files: { 'Cargo.toml': `[dependencies]\nfoo = "${requirement}"\n`, 'Cargo.lock': lock },
      });

      expect(queried(osv)).toEqual(expected);
      expect(degraded).toBe(note);
    });

    it('requirements of crates the lock does not hold take nothing from the 300,000 characters', async () => {
      const osv = stubOsv();
      const names = Array.from({ length: 600 }, (_, i) => `c${String(i).padStart(3, '0')}`);
      const requirement = '1.0,'.repeat(250);
      const toml = `[dependencies]\n${names.map((n) => `${n} = "${requirement}"`).join('\n')}\n`;
      // Only every second crate is locked: 300 requirements of 1,000 characters are resolved.
      const locked = names.filter((_, i) => i % 2 === 1);
      const { degraded } = await scan({ files: { 'Cargo.toml': toml, 'Cargo.lock': RUST_LOCK_FOR(locked) } });

      const versions = Object.fromEntries(osv.queries.map((q) => [q.name, q.version]));
      expect(locked.every((n) => versions[n] === '1.0.5')).toBe(true);
      expect(versions.c000).toBe(requirement);
      expect(degraded).toBeNull();
    }, 60_000);

    it('resolves requirements up to 300,000 characters in all, and leaves the crate past it at its requirement', async () => {
      const osv = stubOsv();
      const names = Array.from({ length: 301 }, (_, i) => `c${String(i).padStart(3, '0')}`);
      const requirement = '1.0,'.repeat(250);
      const toml = `[dependencies]\n${names.map((n) => `${n} = "${requirement}"`).join('\n')}\n`;
      const { degraded } = await scan({ files: { 'Cargo.toml': toml, 'Cargo.lock': RUST_LOCK_FOR(names) } });

      const versions = Object.fromEntries(osv.queries.map((q) => [q.name, q.version]));
      expect(names.slice(0, 300).every((n) => versions[n] === '1.0.5')).toBe(true);
      expect(versions.c300).toBe(requirement);
      expect(degraded).toBe(NOTE);
    }, 60_000);
  });
});
