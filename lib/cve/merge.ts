import type { GitHubAdvisory, Severity } from './github-advisories';
import type { PackagistFinding } from './packagist';

const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

/** The package name as the keys compare it: Composer names ignore letter case. */
function keyName({ ecosystem, packageName }: GitHubAdvisory): string {
  // `composer` is Dependabot's name for the ecosystem the other sources call `php`.
  return ecosystem === 'php' || ecosystem === 'composer' ? packageName.toLowerCase() : packageName;
}

/** The (identifier, packageName) pairs a finding stands for. */
function keysOf(advisory: GitHubAdvisory, otherGhsaIds: string[] = []): string[] {
  const ids = [advisory.ghsaId, ...otherGhsaIds, ...(advisory.cveId ? [advisory.cveId] : [])];
  return ids.map((id) => `${id} ${keyName(advisory)}`);
}

const ghsaRank = (advisory: GitHubAdvisory) => (advisory.ghsaId.startsWith('GHSA-') ? 0 : 1);

/**
 * Merge Dependabot, OSV and Packagist advisories, deduplicating by (identifier, packageName).
 *
 * Rules:
 * - Dependabot advisories are kept, except that a second alert for the same
 *   (ghsaId, packageName) collapses into the first: Dependabot raises one alert
 *   per manifest, so a monorepo reports the same advisory and package several
 *   times, and the Advisory table holds one row per (scan, ghsaId, packageName).
 * - OSV advisories are kept only if neither their (ghsaId, packageName) nor
 *   (cveId, packageName) pair is already covered by a dependabot advisory or
 *   a previously-kept OSV advisory.
 * - GHSA-bearing OSV advisories are processed first so the canonical record
 *   wins over alias twins (e.g. PYSEC-/GO-/RUSTSEC- with the same CVE and package).
 * - Packagist advisories come last, under any of their GHSA ids or their CVE.
 *   Among them GHSA-bearing ones come first, then the more severe, so that two
 *   records that share an id keep the higher rating.
 * - Composer package names match without regard to letter case.
 */
export function mergeCveAdvisories(
  dependabot: GitHubAdvisory[],
  osv: GitHubAdvisory[],
  packagist: PackagistFinding[] = [],
): GitHubAdvisory[] {
  // Collapse repeated Dependabot alerts for one advisory and package (first wins)
  const seenDependabot = new Set<string>();
  const uniqueDependabot = dependabot.filter((a) => {
    const key = `${a.ghsaId} ${a.packageName}`;
    if (seenDependabot.has(key)) return false;
    seenDependabot.add(key);
    return true;
  });

  // Seed covered keys from all Dependabot advisories keyed by (identifier, packageName)
  const covered = new Set<string>(uniqueDependabot.flatMap((a) => keysOf(a)));

  // Sort OSV so GHSA-bearing records come first (canonical record wins over alias twin)
  const sortedOsv = [...osv].sort((a, b) => ghsaRank(a) - ghsaRank(b));
  const sortedPackagist = [...packagist].sort(
    (a, b) =>
      ghsaRank(a.advisory) - ghsaRank(b.advisory) ||
      SEVERITY_ORDER.indexOf(a.advisory.severity) - SEVERITY_ORDER.indexOf(b.advisory.severity),
  );

  const kept: GitHubAdvisory[] = [];
  for (const { advisory, otherGhsaIds } of [
    ...sortedOsv.map((advisory) => ({ advisory, otherGhsaIds: [] })),
    ...sortedPackagist,
  ]) {
    const candidateKeys = keysOf(advisory, otherGhsaIds);

    // Skip if any candidate key is already covered (duplicates an earlier source or a kept row)
    if (candidateKeys.some((k) => covered.has(k))) continue;

    // Keep this advisory and mark all its candidate keys as covered so alias twins are skipped
    kept.push(advisory);
    for (const k of candidateKeys) covered.add(k);
  }

  return [...uniqueDependabot, ...kept];
}
