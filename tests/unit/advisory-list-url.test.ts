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

const triaged = [
  {
    ...base,
    id: 'a-note',
    ghsaId: 'GHSA-note-0000-0000',
    url: null,
    state: { status: 'ACKNOWLEDGED' as const, setBy: 'alice', setAt: '2026-11-02T10:00:00.000Z', note: 'x'.repeat(500) },
  },
  {
    ...base,
    id: 'a-nonote',
    ghsaId: 'GHSA-none-0000-0000',
    url: null,
    state: { status: 'IGNORED' as const, setBy: 'bob', setAt: '2026-11-03T10:00:00.000Z', note: null },
  },
];

const triagedHtml = renderToStaticMarkup(
  createElement(LocaleProvider, { initialLocale: 'en' }, createElement(AdvisoryList, { advisories: triaged, repoId: 'r1' })),
);

describe('AdvisoryList state and names', () => {
  it('exposes each filter chip as a pressed state: the four severities on, hide-ignored off', () => {
    const chips = Object.fromEntries(
      [...triagedHtml.matchAll(/<button\b([^>]*)>(Critical|High|Medium|Low|Hide ignored)<\/button>/g)].map((m) => [
        m[2],
        m[1].match(/aria-pressed="(true|false)"/)?.[1],
      ]),
    );
    expect(chips).toEqual({ Critical: 'true', High: 'true', Medium: 'true', Low: 'true', 'Hide ignored': 'false' });
  });

  it('names the search field apart from its placeholder', () => {
    const input = triagedHtml.match(/<input\b[^>]*>/)![0];
    expect(input).toContain('placeholder="Search packages…"');
    expect(input).toContain('aria-label="Search packages"');
  });

  it('shows user, date and note of a triaged finding as text, not as a title', () => {
    expect(triagedHtml).not.toContain('title=');
    expect(triagedHtml).toContain('by alice · 2026-11-02 · <span class="text-gray-300">' + 'x'.repeat(500) + '</span>');
    expect(triagedHtml).toMatch(/by bob · 2026-11-03<\/p>/);
    // The long note has no spaces: without break-words it widens the page at 390 px.
    expect(triagedHtml).toMatch(/<p class="[^"]*\bbreak-words\b[^"]*">by alice/);
  });
});

describe('AdvisoryList action names', () => {
  const names = (html: string) =>
    [...html.matchAll(/<(a|button)\b[^>]*aria-label="([^"]*)"[^>]*>([^<]*)<\/\1>/g)].map((m) => [m[3], m[2]]);
  const withRepo = renderToStaticMarkup(
    createElement(
      LocaleProvider,
      { initialLocale: 'en' },
      createElement(AdvisoryList, { advisories: [advisories[1], triaged[0]], repoId: 'r1' }),
    ),
  );

  it('names every action after its visible text, the package and the advisory', () => {
    expect(names(withRepo)).toEqual(
      expect.arrayContaining([
        ['Details →', 'Details →: lodash GHSA-clean-0000-0000'],
        ['Acknowledge', 'Acknowledge: lodash GHSA-clean-0000-0000'],
        ['Ignore', 'Ignore: lodash GHSA-clean-0000-0000'],
        ['Ignore', 'Ignore: lodash GHSA-note-0000-0000'],
        ['Reopen', 'Reopen: lodash GHSA-note-0000-0000'],
      ]),
    );
  });
});
