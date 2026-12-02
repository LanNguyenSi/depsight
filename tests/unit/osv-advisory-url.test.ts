// Ingestion guard for the OSV channel: the url of a built advisory comes from
// the ADVISORY reference of the OSV vulnerability detail, and only when that
// reference is an http(s) URL. A rejected reference falls back to the
// https://osv.dev/vulnerability/<id> link, exactly as when no ADVISORY
// reference exists at all, so the stored row always carries a linkable URL.
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('@/lib/github', async () => (await import('./helpers/npm-repo-fixture')).githubMockModule());

import { fetchOsvAdvisories } from '@/lib/cve/osv';
import { loadRepo } from './helpers/npm-repo-fixture';
import { SCENARIOS } from './helpers/npm-scenarios';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// One vulnerable vite entry per vuln id: the scenario installs vite@7.3.7,
// which the OSV detail stub below reports as affected by every id it knows.
const REFERENCES: Record<string, Array<{ type: string; url: string }>> = {
  'GHSA-clean': [{ type: 'ADVISORY', url: 'https://nx.example.test/advisory/clean' }],
  'GHSA-js': [{ type: 'ADVISORY', url: 'javascript:alert(1)' }],
  'GHSA-js-padded': [{ type: 'ADVISORY', url: '  JAVASCRIPT:alert(1)' }],
  'GHSA-relative': [{ type: 'ADVISORY', url: '//evil.example.test/x' }],
  'GHSA-data': [{ type: 'ADVISORY', url: 'data:text/html,<script>alert(1)</script>' }],
  'GHSA-no-adv': [{ type: 'WEB', url: 'https://blog.example.test/post' }],
};

function stubOsv() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (String(url).includes('querybatch')) {
        const { queries } = JSON.parse(init!.body!) as { queries: Array<{ package: { name: string } }> };
        return {
          ok: true,
          json: async () => ({
            results: queries.map(() => ({
              vulns: Object.keys(REFERENCES).map((id) => ({ id })),
            })),
          }),
        };
      }
      const id = decodeURIComponent(String(url).split('/vulns/')[1]);
      return {
        ok: true,
        json: async () => ({
          id,
          summary: `advisory ${id}`,
          affected: [
            {
              package: { name: 'vite', ecosystem: 'npm' },
              ranges: [
                { type: 'ECOSYSTEM', events: [{ introduced: '7.0.0' }, { fixed: '9.9.9' }] },
              ],
            },
          ],
          references: REFERENCES[id],
        }),
      };
    }),
  );
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

describe('OSV ingestion keeps only http(s) ADVISORY references', () => {
  it('keeps an https ADVISORY reference and falls back for every rejected or missing one', async () => {
    stubOsv();
    loadRepo(SCENARIOS.viteTwoProjects);
    const { advisories } = await fetchOsvAdvisories('t', 'o', 'r', 'main');

    // The scenario installs two vite versions; every url below is asserted on
    // the distinct set, since one vuln maps to one advisory per version.
    const urlOf = (ghsaId: string) =>
      [...new Set(advisories.filter((a) => a.ghsaId === ghsaId).map((a) => a.url))];

    expect(urlOf('GHSA-clean')).toEqual(['https://nx.example.test/advisory/clean']);
    // Rejected schemes and the missing ADVISORY reference all take the osv.dev fallback.
    expect(urlOf('GHSA-js')).toEqual(['https://osv.dev/vulnerability/GHSA-js']);
    expect(urlOf('GHSA-js-padded')).toEqual(['https://osv.dev/vulnerability/GHSA-js-padded']);
    expect(urlOf('GHSA-relative')).toEqual(['https://osv.dev/vulnerability/GHSA-relative']);
    expect(urlOf('GHSA-data')).toEqual(['https://osv.dev/vulnerability/GHSA-data']);
    expect(urlOf('GHSA-no-adv')).toEqual(['https://osv.dev/vulnerability/GHSA-no-adv']);
    // Nothing anywhere carries a non-http(s) scheme.
    expect(advisories.every((a) => /^https?:\/\//.test(a.url ?? ''))).toBe(true);
  });
});
