// Upper bound on the dependency entries one scan processes per ecosystem.
//
// The manifest cap bounds how many files are read, not how many entries they
// hold. A tracked repository whose manifests carry tens of thousands of
// entries (or a composer.lock or package-lock.json with that many packages)
// would otherwise trigger as many registry and OSV lookups, database rows and
// JSON payload entries in one scan. The three scanners (CVE, dependency age,
// license) share this one limit.
//
// The cut is by position on the finished entry list, in the order the
// collectors already produce, so two scans of the same repository state keep
// the same entries. That order is not "root manifest first" everywhere: the
// age and license lists and the non-npm lists follow the manifests (root, then
// deeper ones), but the npm CVE list is the unioned declarations first, then
// the lockfile copies and range floors added per declaration, then the narrow
// override's additions at the end, and a baseline entry the override proves
// not installed leaves its place and comes back, if at all, among the
// additions. When nested manifests fill the limit, a root entry that sits in
// that tail can fall out. The cut runs behind every
// lookup table and proof that needs the full list (npm narrow override,
// repo-local names, Go local modules, Java managed versions, Rust workspace
// and lock): those read the uncut data, the cut only trims what is queried
// and stored.
import { noteDegraded } from './degraded';

/**
 * Range checks (`semver.satisfies` of a lockfile version against a declared
 * range) one npm resolution makes against the lockfile copies of a name, summed
 * over the call. Declarations of one name times the copies the lockfiles record
 * is a product of two repository-controlled sizes that the entry limit does not
 * bound (it cuts the finished list), so this budget does. Sized from a local
 * measurement of `semver.satisfies` (0.4 microseconds per call for a caret range
 * that fails early, 4 to 5 microseconds for a comparator range such as
 * `>=1.2.3` that is checked against 2000 versions, so the budget is about one
 * second of work in the worst case); the largest honest repository needs a few
 * thousand. Past it a range counts as not satisfied, which queries its
 * floor (more is reported, never less), and the scan is noted as degraded.
 */
export const MAX_NPM_RANGE_CHECKS = 250_000;

/** Dependency entries one scan processes per ecosystem; more are dropped and the scan counts as degraded. */
export const MAX_DEPENDENCY_ENTRIES = 5000;

/**
 * The first `MAX_DEPENDENCY_ENTRIES` entries of `entries`. A longer list is
 * reported through `noteDegraded` (the scan stores what it has but records no
 * success) with the ecosystem and the kept and found counts, never a package
 * name: dependency names are repository content. Returns `entries` itself when
 * it is within the limit.
 */
export function capDependencyEntries<T>(entries: T[], ecosystem: string): T[] {
  if (entries.length <= MAX_DEPENDENCY_ENTRIES) return entries;
  console.warn(
    `[scan] ${ecosystem} dependency entries capped at ${MAX_DEPENDENCY_ENTRIES} (found ${entries.length})`,
  );
  noteDegraded(
    `${ecosystem} dependency entries capped`,
    `kept ${MAX_DEPENDENCY_ENTRIES} of ${entries.length}`,
  );
  return entries.slice(0, MAX_DEPENDENCY_ENTRIES);
}
