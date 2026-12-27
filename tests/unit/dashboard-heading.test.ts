// /dashboard must expose exactly one level-one heading with the page title, so
// the page passes the axe page-has-heading-one rule.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock('@/app/actions', () => ({ logout: vi.fn() }));

import { LocaleProvider } from '@/lib/i18n';
import { DashboardClient } from '@/app/dashboard/DashboardClient';

describe('DashboardClient page heading', () => {
  it('renders exactly one h1 with the page title', () => {
    const html = renderToStaticMarkup(
      createElement(
        LocaleProvider,
        { initialLocale: 'de' },
        createElement(DashboardClient, { repos: [], initialRepoId: null, ciEnabledRepoIds: [] }),
      ),
    );
    expect(html.match(/<h1[\s>]/g) ?? []).toHaveLength(1);
    expect(html).toContain('<h1 class="text-lg font-semibold text-white mb-4">Dashboard</h1>');
  });
});

describe('DashboardClient main area without a selected repository', () => {
  const repo = {
    id: 'r1',
    fullName: 'acme/api',
    name: 'api',
    owner: 'acme',
    language: null,
    private: false,
    latestScan: null,
    lastScannedAt: null,
    scannerStatus: null,
  };
  const render = (repos: unknown[]) =>
    renderToStaticMarkup(
      createElement(
        LocaleProvider,
        { initialLocale: 'en' },
        createElement(DashboardClient, { repos: repos as never, initialRepoId: null, ciEnabledRepoIds: [] }),
      ),
    );
  const section = (html: string) => html.slice(html.indexOf('<section'), html.indexOf('</section>'));

  it.each([
    ['no repository', [], true],
    ['one repository', [repo], false],
  ])('%s: empty state shown=%s', (_label, repos, empty) => {
    const main = section(render(repos));
    expect(main.includes('No repositories yet.')).toBe(empty);
    expect(/<button[^>]*>Sync<\/button>/.test(main)).toBe(empty);
    expect(main.includes('Select a repository')).toBe(!empty);
    // the sidebar has no hint of its own beside the main area's message
    const html = render(repos);
    const sidebar = html.slice(html.indexOf('<aside'), html.indexOf('</aside>'));
    expect(sidebar).toContain('Sync');
    expect(sidebar).not.toContain('<p');
    // without repositories the area is not hidden on small screens
    expect(/^<section class="[^"]*\bhidden\b/.test(main)).toBe(!empty);
  });
});
