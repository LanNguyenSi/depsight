// One harness for the three list components that no other test renders:
// the pagination, the dependency table and the license list.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import { Pagination } from '@/components/Pagination';
import { DependencyTable } from '@/components/DependencyTable';
import { LicenseList } from '@/components/LicenseList';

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
