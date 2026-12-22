import type { GitHubAdvisory, Severity } from './github-advisories';
import type { PackagistFinding } from './packagist';

const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'UNKNOWN'];

/** The package name as the keys compare it: Composer names ignore letter case. */
function keyName({ ecosystem, packageName }: GitHubAdvisory): string {
  // `composer` is Dependabot's name for the ecosystem the other sources call `php`.
  return ecosystem === 'php' || ecosystem === 'composer' ? packageName.toLowerCase() : packageName;
}

/** The (identifier, packageName) pairs a finding stands for. */
function keysOf(advisory: GitHubAdvisory): string[] {
  const ids = [advisory.ghsaId, ...(advisory.cveId ? [advisory.cveId] : [])];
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
 * - Packagist advisories come last and are dropped where Dependabot or OSV hold
 *   their one GHSA id or their CVE for the package.
 * - Two Packagist records are one row only when they share the Packagist id or
 *   the CVE. Where they share the GHSA id alone, both stay: the more severe one
 *   keeps it, the other one is stored under its Packagist id.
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

  const kept: GitHubAdvisory[] = [];
  for (const advisory of sortedOsv) {
    const candidateKeys = keysOf(advisory);

    // Skip if any candidate key is already covered (duplicates a dependabot entry or earlier OSV entry)
    if (candidateKeys.some((k) => covered.has(k))) continue;

    // Keep this advisory and mark all its candidate keys as covered so alias twins are skipped
    kept.push(advisory);
    for (const k of candidateKeys) covered.add(k);
  }

  // The Packagist id decides between records of one rating, so that a later
  // scan stores each under the same id.
  const sortedPackagist = [...packagist].sort(
    (a, b) =>
      ghsaRank(a.advisory) - ghsaRank(b.advisory) ||
      SEVERITY_ORDER.indexOf(a.advisory.severity) - SEVERITY_ORDER.indexOf(b.advisory.severity) ||
      a.advisoryId.localeCompare(b.advisoryId),
  );
  // The Packagist ids and CVEs of the Packagist rows kept so far
  const records = new Set<string>();
  // The ids rows are stored under: the table holds one row per id and package
  const stored = new Set<string>(covered);
  for (const { advisory, advisoryId } of sortedPackagist) {
    if (keysOf(advisory).some((k) => covered.has(k))) continue;

    const name = keyName(advisory);
    const identity = [advisoryId, ...(advisory.cveId ? [advisory.cveId] : [])].map((id) => `${id} ${name}`);
    if (identity.some((k) => records.has(k))) continue;

    const ghsaId = [advisory.ghsaId, advisoryId].find((id) => !stored.has(`${id} ${name}`));
    if (ghsaId === undefined) continue;

    kept.push({ ...advisory, ghsaId });
    for (const k of identity) records.add(k);
    stored.add(`${ghsaId} ${name}`);
  }

  return [...uniqueDependabot, ...kept];
}
