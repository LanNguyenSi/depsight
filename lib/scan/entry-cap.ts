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
 * counted once per mode (strict, loose). Parsing is linear: 0.3 to 1 microsecond
 * per character for ordinary ranges and about 3.5 for long runs of digits in
 * loose mode, so the budget is about a second in the worst case measured. All
 * distinct specs of thirty real repositories together are under 15000
 * characters. Past it a range is not read: the recorded copies of its name are
 * queried as for a spec without a range, the version the lockfile of its
 * project installs for it is queried whatever the range says, nothing the
 * narrow override would drop is dropped, and the scan is noted as degraded.
 */
export const MAX_NPM_SPEC_CHARS = 300_000;

// Longest text of each kind the npm path takes from a repository file.
//
// V8 hashes a string of more than 16383 characters by its length alone, so
// equally long strings collide in every Map, Set and object. A few thousand of
// them cost a minute or more, for object keys inside `JSON.parse` already (it
// interns every key). The limits below apply where the text of an npm file
// enters: to object keys before the file is parsed, to the strings of a
// lockfile, to a name, a version and a spec where a reader takes one. An array
// or object in the place of a name, a version or a spec is left out there and
// never turned into text, which for nested arrays costs their depth times their
// length. What a limit turns away is missing from the result, and the scan is
// noted as degraded with the limit, never with the text. The other ecosystems
// have limits of their own for names, versions and constraints (`textFits` in
// `work-budget.ts`), not for object keys.

/** A package name: npm publishes none over 214 characters. A longer one is skipped. */
export const MAX_NPM_NAME_CHARS = 214;

/** A version: semver rejects one over 256 characters. A longer one is skipped. */
export const MAX_NPM_VERSION_CHARS = 256;

/**
 * One dependency spec. With a package name and a separator in front it stays
 * under the 16383 characters above; a real spec has a few dozen. A longer one is
 * not read, with the consequences of `MAX_NPM_SPEC_CHARS`.
 */
export const MAX_NPM_SPEC_TEXT_CHARS = 16_000;

/**
 * An object key of a package.json or package-lock.json. The longest keys of a
 * real file are the install locations of a lockfile, paths below the project
 * folder, and Linux takes no path over 4096 bytes. A file with a longer key is
 * not parsed at all (the parser itself would pay for it) and counts as
 * unreadable. So does a package-lock.json that holds any other string over
 * `MAX_NPM_SPEC_TEXT_CHARS`: a real one holds versions, URLs, hashes and short
 * ranges, and with that no reader of a lockfile meets a string it would have
 * to measure.
 */
export const MAX_NPM_JSON_KEY_CHARS = 4096;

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
