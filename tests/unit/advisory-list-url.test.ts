// Render guard: AdvisoryList draws the details link only for a stored url that
// is an http(s) URL. A row written before the ingestion guard existed (a
// javascript: url in the Advisory.url column) must render no anchor at all,
// while an ordinary https row keeps its link.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '@/lib/i18n';
import { AdvisoryList } from '@/components/AdvisoryList';

const base = {
  cveId: null,
  source: 'osv' as const,
  severity: 'HIGH' as const,
  summary: 'Prototype pollution',
  packageName: 'lodash',
  ecosystem: 'npm',
  vulnerableRange: '<4.17.21',
  fixedVersion: '4.17.21',
  publishedAt: null,
  state: null,
};

const advisories = [
  { ...base, id: 'a-evil', ghsaId: 'GHSA-evil-0000-0000', url: 'javascript:alert(1)' },
  { ...base, id: 'a-clean', ghsaId: 'GHSA-clean-0000-0000', url: 'https://example.test/advisory/clean' },
];

const html = renderToStaticMarkup(
  createElement(LocaleProvider, null, createElement(AdvisoryList, { advisories })),
);

// A stored url whose raw spelling differs from its normalized href: the anchor
// must carry the normalized href (safeHttpUrl's output), not the stored value,
// so a reader cannot tell the two apart only when they differ.
const storedVsNormalized = [
  { ...base, id: 'a-mixed', ghsaId: 'GHSA-mixed-0000-0000', url: 'HTTPS://Example.Test/Adv' },
];

const mixedHtml = renderToStaticMarkup(
  createElement(LocaleProvider, null, createElement(AdvisoryList, { advisories: storedVsNormalized })),
);

describe('AdvisoryList url guard', () => {
  it('renders no anchor for a stored javascript: url', () => {
    expect(html).not.toContain('javascript:');
    const evilHref = [...html.matchAll(/<a\b[^>]*href="javascript:[^"]*"/g)];
    expect(evilHref).toHaveLength(0);
  });

  it('keeps the details anchor for the https url', () => {
    const anchors = [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toContain('href="https://example.test/advisory/clean"');
    expect(anchors[0]).toContain('rel="noopener noreferrer"');
  });

  it('draws the href from the normalized url, not the stored spelling', () => {
    const anchors = [...mixedHtml.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toContain('href="https://example.test/Adv"');
    expect(anchors[0]).not.toContain('HTTPS://Example.Test/Adv');
  });
});
