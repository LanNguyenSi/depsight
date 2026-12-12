/**
 * The npm license scan lists the dependencies' licenses and nothing else: the
 * repository's own license is not looked up, never appears as an entry and
 * never counts as a conflict (the other five ecosystems never had such an
 * entry either).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { trackDegraded } from '@/lib/scan/degraded';

const gh = vi.hoisted(() => ({
  getForRepo: vi.fn(),
  deps: [] as Array<{ name: string; versionSpec: string }>,
}));

vi.mock('@/lib/github', () => ({
  createGitHubClient: () => ({
    rest: { licenses: { getForRepo: gh.getForRepo } },
  }),
}));

vi.mock('@/lib/manifest-discovery', () => ({
  detectEcosystem: async () => ({
    ecosystem: 'npm',
    manifestFile: 'package.json',
    supported: true,
    manifestPaths: [],
  }),
  fetchNpmManifests: async () => [{ name: 'app' }],
  unionNpmDeps: () => gh.deps,
}));

import { detectLicenses } from '@/lib/license/detector';

function stubRegistry(licenseByPackage: Record<string, string>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const name = decodeURIComponent(new URL(String(url)).pathname.split('/')[1]);
    return new Response(JSON.stringify({ license: licenseByPackage[name] }), { status: 200 });
  }));
}

beforeEach(() => {
  gh.getForRepo.mockReset();
  // Were the lookup still made, the repository would answer with a copyleft license.
  gh.getForRepo.mockResolvedValue({ data: { license: { spdx_id: 'AGPL-3.0' } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('npm license scan: the repository own license', () => {
  it('a repository with only MIT dependencies has no entry for itself and no conflict', async () => {
    gh.deps = [
      { name: 'left-pad', versionSpec: '1.0.0' },
      { name: 'right-pad', versionSpec: '2.0.0' },
    ];
    stubRegistry({ 'left-pad': 'MIT', 'right-pad': 'MIT' });

    const result = await detectLicenses('tok', 'acme', 'widget', 'main');

    expect(result.licenses.map((l) => l.packageName).sort()).toEqual(['left-pad', 'right-pad']);
    expect(result.licenses.some((l) => l.packageName === 'acme/widget')).toBe(false);
    expect(result.conflictCount).toBe(0);
    expect(result.hasConflicts).toBe(false);
    expect(result.summary).toEqual({ MIT: 2 });
    expect(gh.getForRepo).not.toHaveBeenCalled();
  });

  it('a GPL-3.0 dependency is still a conflict', async () => {
    gh.deps = [
      { name: 'left-pad', versionSpec: '1.0.0' },
      { name: 'copyleft-lib', versionSpec: '3.0.0' },
    ];
    stubRegistry({ 'left-pad': 'MIT', 'copyleft-lib': 'GPL-3.0' });

    const result = await detectLicenses('tok', 'acme', 'widget', 'main');

    expect(result.conflictCount).toBe(1);
    expect(result.hasConflicts).toBe(true);
    expect(result.licenses.find((l) => l.policyViolation)?.packageName).toBe('copyleft-lib');
    expect(gh.getForRepo).not.toHaveBeenCalled();
  });
});

// A published license field is arbitrary text, and the scan keys its summary
// by it and stores it per entry (and once more in the scan's JSON payload),
// so an unbounded text multiplies into the key hashing and the payload of
// every entry (V8 hashes a string of more than 16383 characters by its
// length alone, so equally long texts collide in every object). The license
// scan now stores what the registry sent truncated to MAX_LICENSE_TEXT_CHARS
// (256), before the classifier and the entry, and notes the run degraded.
describe('npm license scan: license texts past the limit', () => {
  const textFor = (name: string) => `${name}${'q'.repeat(20_000 - name.length)}`;

  // 4000 packages (under the 5000-entry cap) of a 20,000-character license
  // text each, every one a distinct text so the summary keys are distinct.
  // The bound is 8000 ms: about forty times what the bounded scan takes on
  // a desktop core here, so even a runner slowed by coverage stays under it.
  // Without the bound the scan classifies and keys a 20,000-character text
  // per entry (trim and upper-case of 80 MB, a summary key whose hash V8
  // takes by length alone above 16383 characters), and everything downstream
  // of detectLicenses stores that text three times per entry.
  const LIMIT_MS = 8_000;

  it('4000 packages with a 20,000-character license: under the bound, stored truncated', async () => {
    const names = Array.from({ length: 4000 }, (_, i) => `p${i}`);
    gh.deps = names.map((name) => ({ name, versionSpec: '1.0.0' }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const name = decodeURIComponent(new URL(String(url)).pathname.split('/')[1]);
      return new Response(JSON.stringify({ license: textFor(name) }), { status: 200 });
    }));

    const before = process.cpuUsage();
    const { value, degraded } = await trackDegraded(() => detectLicenses('tok', 'acme', 'widget', 'main'));
    const used = process.cpuUsage(before);

    expect(value.licenses.length).toBe(4000);
    for (const entry of value.licenses) {
      expect(entry.license).toBe(`${entry.packageName}${'q'.repeat(256 - entry.packageName.length)}`);
    }
    expect(Object.keys(value.summary).length).toBe(4000);
    expect(Object.keys(value.summary).every((k) => k.length === 256)).toBe(true);
    expect(value.summary[textFor('p0').slice(0, 256)]).toBe(1);
    expect(degraded).toBe('npm license texts: over 256 characters, stored truncated');
    expect((used.user + used.system) / 1000).toBeLessThan(LIMIT_MS);
  }, 120_000);
});
