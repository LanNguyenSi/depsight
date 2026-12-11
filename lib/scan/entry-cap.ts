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
// override's additions, then the floors of ranges that one of the two npm
// budgets below left unchecked, and a baseline entry the override proves not
// installed leaves its place and comes back, if at all, among the additions.
// When nested manifests fill the limit, a root entry that sits in that tail can
// fall out. The cut runs behind every
// lookup table and proof that needs the full list (npm narrow override,
// repo-local names, Go local modules, Java managed versions, Rust workspace
// and lock): those read the uncut data, the cut only trims what is queried
// and stored.
import { noteDegraded } from './degraded';

/**
 * Comparators one npm resolution tests in checks that repeat over lockfile
 * content: the declared ranges of a name against the copies the lockfiles record
 * for it, and an `overrides` range against every entry of its name. Ranges times
 * versions times comparators per range is a product of sizes the repository
 * controls that the entry limit does not bound (it cuts the finished list). The
 * unit is the comparator (`^1.2.3` has two), because the cost of one check grows
 * with the length of the range: a single `||` chain can hold tens of thousands.
 * Measured on already parsed ranges and versions: 0.02 to 0.06 microseconds per
 * comparator for ordinary versions, 0.3 for prereleases of a hundred
 * identifiers, so the budget is 0.1 to 0.2 seconds of CPU and about 0.9 in the
 * worst case found; ordinary monorepos measured test under a thousand. Past it a
 * range counts as not satisfied, which queries its floor behind every other
 * entry, and the scan is noted as degraded.
 */
export const MAX_NPM_RANGE_COMPARATORS = 3_000_000;

/**
 * Characters of npm dependency specs one resolution parses, each distinct text
 * counted once per mode (strict, loose). Parsing is linear, 0.3 to 1 microsecond
 * per character measured, so the budget is at most about a second; ordinary
 * monorepos measured parse under a thousand. Past it a range is not read: the
 * recorded copies of its name are queried as for a spec without a range, nothing
 * the narrow override would drop is dropped, and the scan is noted as degraded.
 */
export const MAX_NPM_SPEC_CHARS = 1_000_000;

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
