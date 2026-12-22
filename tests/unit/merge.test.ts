import { describe, it, expect } from 'vitest';
import { mergeCveAdvisories } from '@/lib/cve/merge';
import type { GitHubAdvisory } from '@/lib/cve/github-advisories';

function makeAdvisory(
  overrides: Partial<GitHubAdvisory> & { ghsaId: string; packageName: string },
): GitHubAdvisory {
  return {
    cveId: null,
    severity: 'HIGH',
    summary: 'Test advisory',
    ecosystem: 'npm',
    vulnerableRange: null,
    fixedVersion: null,
    publishedAt: null,
    url: null,
    source: 'dependabot',
    ...overrides,
  };
}

describe('mergeCveAdvisories()', () => {
  it('(a) drops OSV advisory when it shares ghsaId+packageName with Dependabot', () => {
    const dep = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash', source: 'dependabot' });
    const osv = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash', source: 'osv' });
    const result = mergeCveAdvisories([dep], [osv]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('dependabot');
  });

  it('(b) drops OSV advisory when it shares cveId+packageName with Dependabot', () => {
    const dep = makeAdvisory({
      ghsaId: 'GHSA-aaaa-bbbb-1111',
      cveId: 'CVE-2023-12345',
      packageName: 'express',
      source: 'dependabot',
    });
    // OSV has a different ghsaId (alias) but same cveId+package
    const osv = makeAdvisory({
      ghsaId: 'GHSA-aaaa-bbbb-2222',
      cveId: 'CVE-2023-12345',
      packageName: 'express',
      source: 'osv',
    });
    const result = mergeCveAdvisories([dep], [osv]);
    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('dependabot');
  });

  it('(c) KEEPS OSV advisory when ghsaId matches Dependabot but package is DIFFERENT', () => {
    const dep = makeAdvisory({
      ghsaId: 'GHSA-aaaa-bbbb-cccc',
      packageName: 'lodash',
      source: 'dependabot',
    });
    // Same GHSA ID, different package — independent finding, must be kept
    const osv = makeAdvisory({
      ghsaId: 'GHSA-aaaa-bbbb-cccc',
      packageName: 'lodash-es',
      source: 'osv',
    });
    const result = mergeCveAdvisories([dep], [osv]);
    expect(result).toHaveLength(2);
    expect(result.map((a) => a.packageName)).toContain('lodash-es');
  });

  it('(d) intra-OSV alias pair collapses to the GHSA-bearing record', () => {
    // Two OSV advisories for the same CVE + package: one GHSA-bearing, one PYSEC alias
    const ghsaRecord = makeAdvisory({
      ghsaId: 'GHSA-xxxx-yyyy-zzzz',
      cveId: 'CVE-2023-99999',
      packageName: 'requests',
      source: 'osv',
    });
    const aliasRecord = makeAdvisory({
      ghsaId: 'PYSEC-2023-100',
      cveId: 'CVE-2023-99999',
      packageName: 'requests',
      source: 'osv',
    });
    const result = mergeCveAdvisories([], [aliasRecord, ghsaRecord]);
    // Only one should survive; it must be the GHSA-bearing one
    expect(result).toHaveLength(1);
    expect(result[0].ghsaId).toBe('GHSA-xxxx-yyyy-zzzz');
  });

  it('(e) null cveId does not create spurious matches between different advisories', () => {
    const dep = makeAdvisory({ ghsaId: 'GHSA-1111-2222-3333', cveId: null, packageName: 'axios', source: 'dependabot' });
    const osv = makeAdvisory({ ghsaId: 'GHSA-4444-5555-6666', cveId: null, packageName: 'axios', source: 'osv' });
    const result = mergeCveAdvisories([dep], [osv]);
    // Different GHSA, both cveId null — no spurious match, OSV should be kept
    expect(result).toHaveLength(2);
  });

  it('(f) OSV-only (no overlap with Dependabot) advisories are all kept', () => {
    const osv1 = makeAdvisory({ ghsaId: 'GHSA-aaaa-0001-0001', packageName: 'pkg-a', source: 'osv' });
    const osv2 = makeAdvisory({ ghsaId: 'GHSA-aaaa-0002-0002', packageName: 'pkg-b', source: 'osv' });
    const result = mergeCveAdvisories([], [osv1, osv2]);
    expect(result).toHaveLength(2);
  });

  it('returns all dependabot advisories even when no OSV advisories are provided', () => {
    const dep1 = makeAdvisory({ ghsaId: 'GHSA-aaaa-1111-aaaa', packageName: 'react', source: 'dependabot' });
    const dep2 = makeAdvisory({ ghsaId: 'GHSA-bbbb-2222-bbbb', packageName: 'react-dom', source: 'dependabot' });
    const result = mergeCveAdvisories([dep1, dep2], []);
    expect(result).toHaveLength(2);
    expect(result.every((a) => a.source === 'dependabot')).toBe(true);
  });

  it('preserves dependabot advisory ordering: dependabot rows come first', () => {
    const dep = makeAdvisory({ ghsaId: 'GHSA-dep-0000-0000', packageName: 'dep-pkg', source: 'dependabot' });
    const osv = makeAdvisory({ ghsaId: 'GHSA-osv-1111-1111', packageName: 'osv-pkg', source: 'osv' });
    const result = mergeCveAdvisories([dep], [osv]);
    expect(result[0].source).toBe('dependabot');
    expect(result[1].source).toBe('osv');
  });

  it('collapses repeated Dependabot alerts for one advisory and package (one per manifest) to the first', () => {
    const first = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash', vulnerableRange: '< 4.17.21' });
    const second = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash', vulnerableRange: '< 4.17.20' });
    const result = mergeCveAdvisories([first, second], []);
    expect(result).toEqual([first]);
  });

  it('keeps the same advisory for two different packages, and the same package for two advisories', () => {
    const a = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash' });
    const b = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash-es' });
    const c = makeAdvisory({ ghsaId: 'GHSA-dddd-eeee-ffff', packageName: 'lodash' });
    expect(mergeCveAdvisories([a, b, c], [])).toEqual([a, b, c]);
  });

  it('still drops an OSV twin of a collapsed Dependabot alert', () => {
    const dep1 = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash' });
    const dep2 = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash' });
    const osv = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'lodash', source: 'osv' });
    expect(mergeCveAdvisories([dep1, dep2], [osv])).toEqual([dep1]);
  });

  it('collapses the same advisory and package across two ecosystems to the first (the Advisory key has no ecosystem)', () => {
    const npm = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'shared', ecosystem: 'npm' });
    const pip = makeAdvisory({ ghsaId: 'GHSA-aaaa-bbbb-cccc', packageName: 'shared', ecosystem: 'pip' });
    expect(mergeCveAdvisories([npm, pip], [])).toEqual([npm]);
    expect(mergeCveAdvisories([pip, npm], [])).toEqual([pip]);
  });

  it('never yields two rows with the same (ghsaId, packageName), the key the Advisory table enforces', () => {
    const rows = [
      makeAdvisory({ ghsaId: 'GHSA-1', packageName: 'a' }),
      makeAdvisory({ ghsaId: 'GHSA-1', packageName: 'a' }),
      makeAdvisory({ ghsaId: 'GHSA-1', packageName: 'b', cveId: 'CVE-1' }),
    ];
    const osv = [
      makeAdvisory({ ghsaId: 'PYSEC-1', cveId: 'CVE-1', packageName: 'b', source: 'osv' }),
      makeAdvisory({ ghsaId: 'GHSA-2', packageName: 'c', source: 'osv' }),
      makeAdvisory({ ghsaId: 'GHSA-2', packageName: 'c', source: 'osv' }),
    ];
    const keys = mergeCveAdvisories(rows, osv).map((x) => `${x.ghsaId} ${x.packageName}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(['GHSA-1 a', 'GHSA-1 b', 'GHSA-2 c']);
  });
});

describe('mergeCveAdvisories(): Packagist findings', () => {
  const php = (overrides: Partial<GitHubAdvisory> = {}) =>
    makeAdvisory({
      ghsaId: 'GHSA-pack-pack-pack',
      packageName: 'acme/lib',
      ecosystem: 'php',
      source: 'packagist',
      ...overrides,
    });
  const finding = (overrides: Partial<GitHubAdvisory> = {}, advisoryId = 'PKSA-a') => ({
    advisory: php(overrides),
    advisoryId,
  });
  const sources = (rows: GitHubAdvisory[]) => rows.map((row) => `${row.source} ${row.ghsaId}`);
  const dependabot = (overrides: Partial<GitHubAdvisory>) =>
    php({ source: 'dependabot', ecosystem: 'composer', ...overrides });
  const osv = (overrides: Partial<GitHubAdvisory>) => php({ source: 'osv', ...overrides });

  it.each([
    ['its GHSA id, Dependabot', [dependabot({})], [], finding()],
    ['its GHSA id, OSV', [], [osv({})], finding()],
    ['its CVE, Dependabot', [dependabot({ ghsaId: 'GHSA-two', cveId: 'CVE-2024-1' })], [], finding({ cveId: 'CVE-2024-1' })],
    ['its CVE, OSV', [], [osv({ ghsaId: 'GHSA-two', cveId: 'CVE-2024-1' })], finding({ cveId: 'CVE-2024-1' })],
    ['a name in other letters, Dependabot', [dependabot({ packageName: 'Acme/Lib' })], [], finding()],
    ['a name in other letters, the finding', [dependabot({})], [], finding({ packageName: 'Acme/Lib' })],
  ])('drops a finding already reported under %s', (_name, fromDependabot, fromOsv, fromPackagist) => {
    const result = mergeCveAdvisories(fromDependabot, fromOsv, [fromPackagist]);

    expect(result).toEqual([...fromDependabot, ...fromOsv]);
  });

  it('keeps the finding for another package, and the rows carry no extra field', () => {
    const result = mergeCveAdvisories([dependabot({ packageName: 'acme/other' })], [], [finding()]);

    expect(result).toHaveLength(2);
    expect(result[1]).toEqual(php());
  });

  it('Dependabot wins over OSV and Packagist', () => {
    const result = mergeCveAdvisories([dependabot({})], [osv({})], [finding()]);

    expect(sources(result)).toEqual(['dependabot GHSA-pack-pack-pack']);
  });

  it('npm names differing in letter case stay two packages', () => {
    const upper = makeAdvisory({ ghsaId: 'GHSA-a', packageName: 'JSONStream' });
    const lower = makeAdvisory({ ghsaId: 'GHSA-a', packageName: 'jsonstream', source: 'osv' });

    expect(mergeCveAdvisories([upper], [lower])).toEqual([upper, lower]);
  });

  // [the case, the findings, the rows as `severity id`]
  it.each([
    [
      'records sharing the GHSA id alone both stay, the more severe one under it',
      [finding({ severity: 'MEDIUM' }, 'PKSA-a'), finding({ severity: 'HIGH' }, 'PKSA-b')],
      ['HIGH GHSA-pack-pack-pack', 'MEDIUM PKSA-a'],
    ],
    [
      'of two with one rating the lower Packagist id keeps the GHSA id',
      [finding({}, 'PKSA-b'), finding({}, 'PKSA-a')],
      ['HIGH GHSA-pack-pack-pack', 'HIGH PKSA-b'],
    ],
    [
      'records with one Packagist id are one',
      [finding({ severity: 'LOW' }), finding({ ghsaId: 'GHSA-two' })],
      ['HIGH GHSA-two'],
    ],
    [
      'records with one CVE are one, the more severe',
      [finding({ cveId: 'CVE-2024-1', severity: 'LOW' }, 'PKSA-a'), finding({ cveId: 'CVE-2024-1' }, 'PKSA-b')],
      ['HIGH GHSA-pack-pack-pack'],
    ],
    [
      'with one CVE a record with a GHSA id stays over one without, whatever its rating',
      [
        finding({ ghsaId: 'PKSA-a', cveId: 'CVE-2024-1', severity: 'CRITICAL' }, 'PKSA-a'),
        finding({ cveId: 'CVE-2024-1', severity: 'LOW' }, 'PKSA-b'),
      ],
      ['LOW GHSA-pack-pack-pack'],
    ],
  ])('%s', (_name, findings, expected) => {
    for (const order of [findings, [...findings].reverse()]) {
      const rows = mergeCveAdvisories([], [], order).map((row) => `${row.severity} ${row.ghsaId}`);
      expect(rows.sort()).toEqual([...expected].sort());
    }
  });

  it('no answer can give two rows one id', () => {
    // A Packagist id that spells the GHSA id of a Dependabot alert.
    const result = mergeCveAdvisories(
      [dependabot({ ghsaId: 'GHSA-held' })],
      [],
      [finding({}, 'PKSA-a'), finding({ severity: 'LOW' }, 'GHSA-held')],
    );

    expect(sources(result)).toEqual(['dependabot GHSA-held', 'packagist GHSA-pack-pack-pack']);
  });
});
