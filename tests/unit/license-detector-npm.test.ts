/**
 * The npm license scan lists the dependencies' licenses and nothing else: the
 * repository's own license is not looked up, never appears as an entry and
 * never counts as a conflict (the other five ecosystems never had such an
 * entry either).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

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
