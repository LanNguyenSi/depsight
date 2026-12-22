// SBOM guard: generateSBOM reads stored Advisory rows, which can predate the
// ingestion guard. A non-http(s) url must never enter the CycloneDX output;
// the source entry simply omits it. The osv-sourced branch (its own
// osv.dev link) is unchanged by the guard.
import { describe, it, expect, vi } from 'vitest';

const { prismaMock } = vi.hoisted(() => ({ prismaMock: { repo: {}, scan: {} } }));

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { generateSBOM } from '@/lib/sbom/cyclonedx';

function scanWith(advisories: Array<Record<string, unknown>>) {
  return {
    repo: { findFirst: vi.fn().mockResolvedValue({ id: 'repo-1', userId: 'user-1', tracked: true }) },
    scan: {
      findFirst: vi.fn(async (args: { where: Record<string, unknown> }) => {
        if ('cvePayload' in args.where) return { ecosystem: 'npm', advisories };
        return null;
      }),
    },
  };
}

async function generate(advisories: Array<Record<string, unknown>>) {
  Object.assign(prismaMock, scanWith(advisories));
  return generateSBOM('user-1', 'repo-1');
}

const base = {
  id: 'adv-1',
  ghsaId: 'GHSA-aaaa-bbbb-cccc',
  cveId: null,
  severity: 'HIGH',
  summary: 'Prototype pollution',
  packageName: 'lodash',
  ecosystem: 'npm',
  vulnerableRange: '<4.17.21',
  fixedVersion: '4.17.21',
  publishedAt: null,
};

describe('SBOM advisory url guard', () => {
  it('omits a stored javascript: url from the GitHub-sourced entry', async () => {
    const bom = await generate([
      { ...base, source: 'dependabot', url: 'javascript:alert(1)' },
    ]);

    expect(bom.vulnerabilities).toHaveLength(1);
    const vuln = bom.vulnerabilities![0];
    expect(vuln.source?.name).toBe('GitHub Advisory Database');
    expect(vuln.source?.url).toBeUndefined();
    expect(JSON.stringify(bom)).not.toContain('javascript:');
  });

  it('keeps an ordinary https url, and the osv branch keeps its osv.dev link', async () => {
    const bom = await generate([
      { ...base, id: 'adv-2', source: 'dependabot', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' },
      { ...base, id: 'adv-3', ghsaId: 'GHSA-osv-0000-0000', source: 'osv', url: null },
    ]);

    const [dependabotVuln, osvVuln] = bom.vulnerabilities!;
    expect(dependabotVuln.source?.url).toBe(
      'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
    );
    expect(osvVuln.source?.name).toBe('OSV');
    expect(osvVuln.source?.url).toBe('https://osv.dev/vulnerability/GHSA-osv-0000-0000');
  });

  it('names Packagist and its advisory page for a packagist finding', async () => {
    const bom = await generate([
      { ...base, source: 'packagist', cveId: 'CVE-2024-1000', url: 'https://example.org/advisory' },
    ]);

    const [vuln] = bom.vulnerabilities!;
    expect(vuln.source).toEqual({
      name: 'Packagist',
      url: 'https://packagist.org/security-advisories/GHSA-aaaa-bbbb-cccc',
    });
    expect(vuln.ratings?.[0].source).toEqual({ name: 'Packagist' });
  });
});
