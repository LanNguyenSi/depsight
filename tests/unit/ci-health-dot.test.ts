// New file: the CI tab loads its rows in an effect, so no existing test renders the dot.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HealthDot, HealthLegend } from '@/components/dashboard/HealthDot';

const labels = { low: 'LOW', elevated: 'ELEVATED', high: 'HIGH' };

describe('HealthDot', () => {
  it.each([
    [0, 'bg-green-500', 'LOW'],
    [10, 'bg-green-500', 'LOW'],
    [10.1, 'bg-yellow-500', 'ELEVATED'],
    [20, 'bg-yellow-500', 'ELEVATED'],
    [20.1, 'bg-red-500', 'HIGH'],
    [100, 'bg-red-500', 'HIGH'],
  ])('a failure rate of %s gives %s and the text %s', (failRatePct, color, text) => {
    const html = renderToStaticMarkup(createElement(HealthDot, { failRatePct, labels }));
    expect(html).toMatch(new RegExp(`^<span aria-hidden="true" class="[^"]*${color}"></span>`));
    expect(html).toContain(`<span class="sr-only">${text}</span>`);
  });

  it('explains all three colours in the legend with hidden dots', () => {
    const html = renderToStaticMarkup(createElement(HealthLegend, { labels }));
    const items = [...html.matchAll(/<li[^>]*><span aria-hidden="true" class="[^"]*(bg-\w+-500)"><\/span>(\w+)<\/li>/g)];
    expect(items.map((m) => [m[1], m[2]])).toEqual([
      ['bg-green-500', 'LOW'],
      ['bg-yellow-500', 'ELEVATED'],
      ['bg-red-500', 'HIGH'],
    ]);
  });
});
