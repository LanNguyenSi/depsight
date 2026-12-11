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
import { loadRepo, v1, v3, yarn, type Scenario } from './helpers/npm-repo-fixture';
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

/**
 * Stub `fetch`: records every querybatch query and vuln-detail request.
 * `hits` maps `ecosystem:name` to the vuln id OSV reports for it;
 * `failEcosystem` makes the querybatch for that OSV ecosystem answer 503.
 */
function stubOsv(hits: Record<string, string> = {}, failEcosystem?: string) {
  const queries: Query[] = [];
  const batches: number[] = [];
  const detailIds: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      const u = String(url);
      if (u.includes('querybatch')) {
        const body = JSON.parse(init!.body!) as {
          queries: Array<{ package: { name: string; ecosystem: string }; version: string }>;
        };
        batches.push(body.queries.length);
        for (const q of body.queries) {
          queries.push({ ecosystem: q.package.ecosystem, name: q.package.name, version: q.version });
        }
        if (failEcosystem && body.queries.some((q) => q.package.ecosystem === failEcosystem)) {
          return { ok: false, status: 503, json: async () => ({}) };
        }
        return {
          ok: true,
          json: async () => ({
            results: body.queries.map((q) => {
              const key = `${q.package.ecosystem}:${q.package.name}`;
              const id = hits[`${key}@${q.version}`] ?? hits[key];
              return id ? { vulns: [{ id }] } : {};
            }),
          }),
        };
      }
      const id = decodeURIComponent(u.split('/vulns/')[1]);
      detailIds.push(id);
      const [ecosystem, name] = Object.entries(hits)
        .find(([, v]) => v === id)![0]
        .replace(/@[^@/]*$/, '')
        .split(/:(.*)/s)
        .slice(0, 2);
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
  return { queries, batches, detailIds };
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
      site: 'a Composer constraint of 100,000 spaces (floor split)',
      files: { 'composer.json': composer({ 'a/b': `1.0${sp(100_000)}` }) },
      queried: ['a/b@1.0'],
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

  it.each(LINEAR)('$site', async ({ files, queried }) => {
    const osv = stubOsv();
    const started = performance.now();
    const { degraded } = await scan({ files });
    const took = performance.now() - started;

    expect(osv.queries.map((q) => `${q.name}@${q.version}`).sort()).toEqual(queried);
    expect(degraded).toBeNull();
    expect(took).toBeLessThan(WORK_LIMIT_MS);
  }, 120_000);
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

    it('reads 16 MiB of manifests and turns the file past it away, naming the ecosystem and the limit', async () => {
      const osv = stubOsv();
      const files = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`p${String(i).padStart(2, '0')}/package.json`, manifestOf(i)]));
      const { degraded } = await scan({ files });

      // Manifests are read in path order, so the 17th is the one that does not fit.
      expect(queried(osv)).toEqual(Array.from({ length: 16 }, (_, i) => `dep${String(i).padStart(2, '0')}@1.0.0`));
      expect(degraded).toBe('npm files over the scan size limit: a file past 16777216 bytes of content in the scan was not read');
    }, 60_000);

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

  describe('Cargo workspace member matching', () => {
    // A member pattern of a star, 500 `a` and a `b`, tested against a directory
    // of 1,000 `a`, takes about 250,000 comparisons; 3 of them fit the
    // 1,000,000 a workspace gets over a scan and 20 do not. The real member
    // pattern comes last. Within the budget it is a member and resolves against
    // the root lock, past it the directory counts as no member of the workspace
    // and keeps its own lock, and the scan says so.
    const HEAVY = `*${'a'.repeat(500)}b`;
    const DIR = 'a'.repeat(1000);
    const lockOf = (version: string) =>
      `[[package]]\nname = "serde"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
    const workspace = (heavy: number) => ({
      'Cargo.toml': `[workspace]\nmembers = [${[...Array.from({ length: heavy }, () => `"${HEAVY}/c*"`), `"${DIR}/c*"`].join(', ')}]\n`,
      'Cargo.lock': lockOf('1.5.0'),
      [`${DIR}/c1/Cargo.toml`]: '[dependencies]\nserde = "1"\n',
      [`${DIR}/c1/Cargo.lock`]: lockOf('1.0.0'),
    });

    it.each([
      { heavy: 3, version: '1.5.0', degraded: null },
      {
        heavy: 20,
        version: '1.0.0',
        degraded: 'rust workspace members: glob matching over its budget of 1000000 steps, rest not matched',
      },
    ])('$heavy heavy patterns before the real one: serde is queried at $version', async ({ heavy, version, degraded }) => {
      const osv = stubOsv();
      const result = await scan({ files: workspace(heavy) });

      expect(queried(osv)).toEqual([`serde@${version}`]);
      expect(result.degraded).toBe(degraded);
    });
  });

  describe('Cargo requirements', () => {
    const RUST_LOCK_FOR = (names: string[]) =>
      names
        .map((n) => `[[package]]\nname = "${n}"\nversion = "1.0.5"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`)
        .join('\n');
    const NOTE =
      'rust requirements over the limit: a requirement over 1024 characters, or past 300000 in all, was not resolved against Cargo.lock';

    it.each([
      { what: 'of 1,024 characters', requirement: '1.0,'.repeat(256), resolved: true },
      { what: 'of 1,025 characters', requirement: `${'1.0,'.repeat(256)}1`, resolved: false },
    ])('a requirement $what is resolved against the lock: $resolved', async ({ requirement, resolved }) => {
      const osv = stubOsv();
      const { degraded } = await scan({
        files: { 'Cargo.toml': `[dependencies]\nfoo = "${requirement}"\n`, 'Cargo.lock': RUST_LOCK_FOR(['foo']) },
      });

      expect(queried(osv)).toEqual([resolved ? 'foo@1.0.5' : `foo@${requirement}`]);
      expect(degraded).toBe(resolved ? null : NOTE);
    });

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
