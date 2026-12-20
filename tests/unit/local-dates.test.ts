// The dates of the dashboard header, the comparison table and the policy list
// are written by the server and rendered again by the browser. The first render
// must be the same text in every time zone, or React discards the server markup.
// The switch to the user's local time after mount needs a DOM and is checked in
// a browser, not here.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@/app/actions', () => ({ logout: vi.fn() }));

import { LocaleProvider } from '@/lib/i18n';
import { DashboardClient } from '@/app/dashboard/DashboardClient';
import { RepoComparisonTable } from '@/components/overview/RepoComparisonTable';
import { PolicyList } from '@/components/PolicyList';
import { formatDate } from '@/components/LocalDate';

// 23:30 UTC on the 19th is already the 20th in Tokyo.
const NEAR_MIDNIGHT = '2026-12-19T23:30:00.000Z';
const ZONES = ['UTC', 'Asia/Tokyo', 'America/Los_Angeles'];
const originalTz = process.env.TZ;

function inZone<T>(zone: string, run: () => T): T {
  process.env.TZ = zone;
  return run();
}

function wrap(child: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: 'de' }, child));
}

const failingStatus = {
  cve: { lastSuccessAt: NEAR_MIDNIGHT, error: 'boom' },
  license: { lastSuccessAt: null, error: null },
  deps: { lastSuccessAt: null, error: 'down' },
};

const pages: Record<string, () => string> = {
  dashboard: () =>
    wrap(
      createElement(DashboardClient, {
        repos: [
          {
            id: 'r1',
            fullName: 'acme/api',
            owner: 'acme',
            name: 'api',
            private: false,
            language: 'TypeScript',
            lastScannedAt: NEAR_MIDNIGHT,
            scannerStatus: failingStatus,
            latestScan: null,
          },
        ],
        initialRepoId: 'r1',
        ciEnabledRepoIds: [],
      }),
    ),
  comparisonTable: () =>
    wrap(
      createElement(RepoComparisonTable, {
        repos: [NEAR_MIDNIGHT, null].map((lastScannedAt, i) => ({
          repoId: `r${i}`,
          fullName: `acme/repo${i}`,
          language: null,
          lastScannedAt,
          riskScore: 1,
          cveCount: 0,
          criticalCount: 0,
          highCount: 0,
          licenseIssues: 0,
          outdatedDeps: 0,
          totalDeps: 0,
          healthScore: 90,
        })),
      }),
    ),
  policyList: () =>
    wrap(
      createElement(PolicyList, {
        initialPolicies: [
          {
            id: 'p1',
            name: 'No GPL',
            type: 'LICENSE_DENY',
            severity: 'HIGH',
            rule: {},
            enabled: true,
            createdAt: NEAR_MIDNIGHT,
          },
        ],
      }),
    ),
};

describe('dates on the first render', () => {
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each(Object.keys(pages))('%s is the same markup in every process time zone', (name) => {
    const [first, ...rest] = ZONES.map((zone) => inZone(zone, pages[name]));
    for (const html of rest) expect(html).toBe(first);
  });

  it.each([
    ['dashboard', '19.12.2026, 23:30:00'],
    ['comparisonTable', '19.12.2026'],
    ['policyList', '19.12.2026'],
  ])('%s shows the stored instant in UTC', (name, text) => {
    expect(inZone('Asia/Tokyo', pages[name])).toContain(text);
  });

  it('shows the en dash for a missing scan date', () => {
    expect(inZone('Asia/Tokyo', pages.comparisonTable)).toMatch(/tabular-nums">\u2013</);
  });
});

describe('formatDate in the zone of the process', () => {
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each([
    ['UTC', 'date', '19.12.2026'],
    ['Asia/Tokyo', 'date', '20.12.2026'],
    ['Asia/Tokyo', 'dateTime', '20.12.2026, 08:30:00'],
    ['America/Los_Angeles', 'dateTime', '19.12.2026, 15:30:00'],
  ] as const)('%s, %s: local text', (zone, kind, expected) => {
    expect(inZone(zone, () => formatDate(NEAR_MIDNIGHT, kind))).toBe(expected);
  });

  it.each([null, undefined, ''])('%j is the en dash', (value) => {
    expect(formatDate(value, 'date')).toBe('\u2013');
  });
});
