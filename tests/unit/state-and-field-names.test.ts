// One harness for the three list components that no other test renders:
// the pagination, the dependency table and the license list.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import { Pagination } from '@/components/Pagination';
import { DependencyTable } from '@/components/DependencyTable';
import { LicenseList } from '@/components/LicenseList';
import { PolicyList } from '@/components/PolicyList';
import { RepoComparisonTable } from '@/components/overview/RepoComparisonTable';
import { OverviewClient } from '@/app/overview/OverviewClient';
import { DashboardClient } from '@/app/dashboard/DashboardClient';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/overview',
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@/app/actions', () => ({ logout: vi.fn() }));

function render(locale: 'de' | 'en', node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, node));
}

const tags = (html: string, name: string) => [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'g'))].map((m) => m[0]);

describe('Pagination page numbers', () => {
  it('marks only the current page number with aria-current="page"', () => {
    const html = render('en', createElement(Pagination, { page: 2, pageSize: 10, total: 35, onPageChange: () => undefined }));
    const numbered = [...html.matchAll(/<button\b([^>]*)>(\d)<\/button>/g)];
    expect(numbered.map((m) => m[2])).toEqual(['1', '2', '3', '4']);
    const current = numbered.filter((m) => m[1].includes('aria-current'));
    expect(current.map((m) => m[2])).toEqual(['2']);
    expect(current[0][1]).toContain('aria-current="page"');
  });
});

describe('Dependency table and license list', () => {
  const summary = { total: 1, upToDate: 1, outdated: 0, majorBehind: 0, deprecated: 0, unknown: 0 };
  const dependencies = [
    { id: 'd1', name: 'react', installedVersion: '19.0.0', latestVersion: '19.0.0', ageInDays: 3, status: 'UP_TO_DATE' as const, isDeprecated: false, updateAvailable: false },
  ];

  it.each([
    ['de', 'Pakete durchsuchen'],
    ['en', 'Search packages'],
  ] as const)('names both package searches apart from the placeholder (%s)', (locale, name) => {
    const deps = render(locale, createElement(DependencyTable, { dependencies, summary }));
    const lic = render(locale, createElement(LicenseList, { licenses: [], summary: { MIT: 1 }, conflictCount: 0 }));
    for (const html of [deps, lic]) {
      const input = tags(html, 'input')[0];
      expect(input).toContain('placeholder=');
      expect(input).toContain(`aria-label="${name}"`);
    }
  });

  it('shows every status chip as pressed while no status is filtered out', () => {
    const html = render('en', createElement(DependencyTable, { dependencies, summary }));
    const chips = tags(html, 'button').filter((b) => b.includes('text-[10px]'));
    expect(chips).toHaveLength(5);
    for (const chip of chips) expect(chip).toContain('aria-pressed="true"');
  });
});

// Every chip starts active and nothing but a click makes one inactive, which this
// harness cannot do, so the binding to the state is read from the source.
describe('Filter chips', () => {
  it.each(['AdvisoryList', 'DependencyTable'])('takes aria-pressed from the filter state in %s', (component) => {
    const src = readFileSync(resolve(__dirname, `../../components/${component}.tsx`), 'utf8');
    expect(src).toContain('aria-pressed={active}');
  });
});

// Sites whose rows load in an effect cannot be rendered here.
describe('Cut names', () => {
  const name = 'acme/a-very-long-repository-name';
  const repo = {
    repoId: 'r1', fullName: name, language: null, lastScannedAt: null,
    riskScore: 50, cveCount: 1, criticalCount: 0, highCount: 1, licenseIssues: 0, outdatedDeps: 1, totalDeps: 2, healthScore: 50,
  };
  const aggregate = {
    totalRepos: 1, scannedRepos: 1, avgRiskScore: 50, totalCVEs: 1, totalCritical: 0, totalHigh: 1,
    totalLicenseIssues: 0, highRiskRepos: 0, mediumRiskRepos: 1, lowRiskRepos: 0, overallHealthScore: 50,
  };
  const overview = (lists: { topRiskyRepos?: unknown[]; mostOutdated?: unknown[] }) =>
    createElement(OverviewClient, {
      data: { repos: [], aggregate, topRiskyRepos: [], mostOutdated: [], ...lists } as never,
    });
  const dashboard = (initialRepoId: string | null) =>
    createElement(DashboardClient, {
      repos: [
        {
          id: 'r1', fullName: name, name: 'api', owner: 'acme', language: null, private: false,
          latestScan: null, lastScannedAt: null, scannerStatus: null,
        },
      ] as never,
      initialRepoId,
      ciEnabledRepoIds: [],
    });
  const policy = {
    id: 'p1', name, type: 'LICENSE_DENY' as const, severity: 'HIGH' as const,
    rule: { deniedLicenses: ['GPL-3.0'] }, createdAt: '2026-01-01T00:00:00.000Z', enabled: true,
  };
  const dependency = {
    id: 'd1', name, installedVersion: '1.0.0', latestVersion: '1.0.0', ageInDays: 1,
    status: 'UP_TO_DATE' as const, isDeprecated: false, updateAvailable: false,
  };
  const depSummary = { total: 1, upToDate: 1, outdated: 0, majorBehind: 0, deprecated: 0, unknown: 0 };

  it.each([
    ['policy name', 'span', () => createElement(PolicyList, { initialPolicies: [policy] })],
    ['comparison table button', 'button', () => createElement(RepoComparisonTable, { repos: [repo], onSelectRepo: () => undefined })],
    ['comparison table cell', 'div', () => createElement(RepoComparisonTable, { repos: [repo] })],
    ['overview risky repositories', 'span', () => overview({ topRiskyRepos: [repo] })],
    ['overview outdated repositories', 'span', () => overview({ topRiskyRepos: [{ ...repo, repoId: 'r2', fullName: 'acme/other' }], mostOutdated: [repo] })],
    ['dependency name', 'td', () => createElement(DependencyTable, { dependencies: [dependency], summary: depSummary })],
    ['dashboard sidebar', 'div', () => dashboard(null)],
    ['dashboard heading', 'h2', () => dashboard('r1')],
  ])('%s wraps below sm and carries the full text as title', (_site, tag, node) => {
    const html = render('en', node());
    const found = [...html.matchAll(new RegExp(`<${tag}\\b([^>]*)>\\s*${name}\\s*</${tag}>`, 'g'))].map((m) => m[1]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`title="${name}"`);
    const cls = found[0].match(/class="([^"]*)"/)![1].split(/\s+/);
    expect(cls).toEqual(expect.arrayContaining(['break-words', 'sm:break-normal', 'sm:truncate']));
  });
});
