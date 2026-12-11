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
// collectors already produce (root manifest first, then deeper ones), so two
// scans of the same repository state keep the same entries. It runs behind
// every lookup table and proof that needs the full list (npm narrow override,
// repo-local names, Go local modules, Java managed versions, Rust workspace
// and lock): those read the uncut data, the cut only trims what is queried
// and stored.
import { noteDegraded } from './degraded';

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
