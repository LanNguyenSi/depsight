// New file: Pagination and RiskTimeline had no component test. Both must
// expose text to assistive technology that sighted users get from glyphs
// (the compact arrows) or from a canvas-like chart (the risk timeline).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import { Pagination } from '@/components/Pagination';
import { RiskTimeline } from '@/components/RiskTimeline';

function render(locale: 'de' | 'en', child: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale }, child));
}

describe('Pagination buttons', () => {
  const props = { page: 2, pageSize: 20, total: 100, onPageChange: () => {} };

  it.each([
    ['en', 'Previous', 'Next'],
    ['de', 'Zurück', 'Weiter'],
  ] as const)('names the compact arrow buttons in %s', (locale, prev, next) => {
    const html = render(locale, createElement(Pagination, { ...props, compact: true }));
    expect(html).toMatch(new RegExp(`<button[^>]*aria-label="${prev}"[^>]*>‹</button>`));
    expect(html).toMatch(new RegExp(`<button[^>]*aria-label="${next}"[^>]*>›</button>`));
    expect(html.match(/min-w-6/g)).toHaveLength(2);
  });
});

describe('RiskTimeline text alternative', () => {
  const history = [
    { scannedAt: '2026-01-02T03:04:05.000Z', riskScore: 12, cveCount: 3, criticalCount: 1, highCount: 2 },
    { scannedAt: '2026-01-09T03:04:05.000Z', riskScore: 55, cveCount: 7, criticalCount: 2, highCount: 4 },
  ];

  it.each([
    ['en', 'Risk timeline over 2 scans, latest risk score 55'],
    ['de', 'Risiko-Verlauf über 2 Scans, zuletzt Risk Score 55'],
  ] as const)('labels the chart and lists every data point in %s', (locale, label) => {
    const html = render(locale, createElement(RiskTimeline, { history }));
    expect(html).toMatch(new RegExp(`<div role="img" aria-label="${label}`));
    // A table ignores width: 1px, so the sr-only box must be a div around it.
    expect(html).toMatch(/<div class="sr-only"><table>/);
    const table = html.match(/<table>[\s\S]*<\/table>/)![0];
    expect(table.match(/<tr>/g)).toHaveLength(3);
    expect(table).toMatch(/<td>12<\/td><td>3<\/td><td>1<\/td><td>2<\/td>/);
    expect(table).toMatch(/<td>55<\/td><td>7<\/td><td>2<\/td><td>4<\/td>/);
    // The table is a sibling of the image, so it is not hidden as image content.
    expect(html.slice(html.indexOf('role="img"'), html.indexOf('<table'))).toContain('</div>');
  });

  it('renders no chart and no table without history', () => {
    const html = render('en', createElement(RiskTimeline, { history: [] }));
    expect(html).not.toContain('role="img"');
    expect(html).not.toContain('<table');
  });
});
