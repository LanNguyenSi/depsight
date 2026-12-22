import semver from 'semver';
import { createGitHubClient } from '@/lib/github';
import {
  SUPPORTED_ECOSYSTEMS,
  ecosystemPrecedence,
  type Ecosystem,
  type EcosystemInfo,
  type ObservedLockfilePaths,
} from '@/lib/ecosystem';
import {
  type FetchedManifest,
  type LockfileResolutions,
  type NarrowNpmInputs,
  type NarrowNpmResolution,
  type ObservedTreeFacts,
  type ParsedNpmManifest,
  detectEcosystem,
  fetchNpmLockfileResolutions,
  fetchNpmManifests,
  fetchYarnLockfileResolutions,
  lockfileVersionsOf,
  mergeLockfileResolutions,
  npmDeclarations,
  parseNpmAlias,
  resolveNarrowNpm,
  unionNpmDeps,
} from '@/lib/manifest-discovery';
import {
  collectPythonDeps,
  fetchPythonLockfileResolutions,
  normalizePythonPackageName,
} from '@/lib/manifests/python';
import { collectGoDeps } from '@/lib/manifests/go';
import { collectJavaDeps } from '@/lib/manifests/java';
import { collectRustDeps } from '@/lib/manifests/rust';
import { collectPhpDepsResolved } from '@/lib/manifests/php';
import { NpmSpecReader, isWildcardRange } from '@/lib/manifests/npm-spec-reader';
import type { GitHubAdvisory, Severity } from '@/lib/cve/github-advisories';
import { noteDegraded } from '@/lib/scan/degraded';
import { capDependencyEntries } from '@/lib/scan/entry-cap';
import { safeHttpUrl } from '@/lib/url/safe-http-url';

// ---- Pure helpers ----------------------------------------------------------

/** Map a depsight ecosystem string to its OSV ecosystem name, or null if unsupported. */
export function osvEcosystem(eco: string): string | null {
  switch (eco) {
    case 'npm': return 'npm';
    case 'python': return 'PyPI';
    case 'go': return 'Go';
    case 'java': return 'Maven';
    case 'rust': return 'crates.io';
    case 'php': return 'Packagist';
    default: return null;
  }
}

// CVSS v3.1 metric numeric value tables
const AV_MAP: Record<string, number> = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 };
const AC_MAP: Record<string, number> = { L: 0.77, H: 0.44 };
const PR_UNCHANGED: Record<string, number> = { N: 0.85, L: 0.62, H: 0.27 };
const PR_CHANGED: Record<string, number> = { N: 0.85, L: 0.68, H: 0.50 };
const UI_MAP: Record<string, number> = { N: 0.85, R: 0.62 };
const CIA_MAP: Record<string, number> = { H: 0.56, L: 0.22, N: 0.0 };

/**
 * Compute the CVSS v3.1 base score from a full vector string (e.g.
 * "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"). Returns 0 on parse
 * error or when all impact metrics are None. Implements the standard
 * ISCBase / ISC / Exploitability / Roundup formula from the CVSS 3.1 spec.
 */
export function cvssV3BaseScore(vector: string): number {
  // Accept both CVSS:3.0 and CVSS:3.1 prefixes
  const metricsStr = vector.replace(/^CVSS:3\.\d\//, '');
  const m: Record<string, string> = {};
  for (const part of metricsStr.split('/')) {
    const colon = part.indexOf(':');
    if (colon === -1) continue;
    m[part.slice(0, colon)] = part.slice(colon + 1);
  }

  const AV = AV_MAP[m['AV'] ?? ''];
  const AC = AC_MAP[m['AC'] ?? ''];
  const UI = UI_MAP[m['UI'] ?? ''];
  const S = m['S'];
  const C = CIA_MAP[m['C'] ?? ''];
  const I = CIA_MAP[m['I'] ?? ''];
  const A = CIA_MAP[m['A'] ?? ''];

  if (
    AV === undefined || AC === undefined || UI === undefined ||
    !S || C === undefined || I === undefined || A === undefined
  ) {
    return 0;
  }

  const scopeChanged = S === 'C';
  const PR = scopeChanged
    ? (PR_CHANGED[m['PR'] ?? ''] ?? 0)
    : (PR_UNCHANGED[m['PR'] ?? ''] ?? 0);

  // ISCBase: combined impact sub-score base
  const ISCBase = 1 - (1 - C) * (1 - I) * (1 - A);

  // Impact sub-score, scope-dependent.
  // Scope-changed uses the CVSS 3.1 formula (ISCBase*0.9731, exponent 13),
  // not the CVSS 3.0 form (ISCBase-0.02, exponent 15).
  const ISC = scopeChanged
    ? 7.52 * (ISCBase - 0.029) - 3.25 * Math.pow(ISCBase * 0.9731 - 0.02, 13)
    : 6.42 * ISCBase;

  if (ISC <= 0) return 0;

  const Exploitability = 8.22 * AV * AC * PR * UI;

  const raw = scopeChanged
    ? Math.min(1.08 * (ISC + Exploitability), 10)
    : Math.min(ISC + Exploitability, 10);

  // Roundup: smallest value to 1 decimal place >= raw
  return Math.ceil(raw * 10) / 10;
}

// ---- OSV API types ---------------------------------------------------------

interface OsvVulnRef {
  type: string;
  url: string;
}

interface OsvVulnRange {
  type: string;
  events: Array<{ introduced?: string; fixed?: string; last_affected?: string }>;
}

interface OsvVulnAffected {
  package?: { ecosystem: string; name: string };
  ranges?: OsvVulnRange[];
}

export interface OsvVuln {
  id: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type: string; score: string }>;
  database_specific?: { severity?: string };
  affected?: OsvVulnAffected[];
  references?: OsvVulnRef[];
  published?: string;
}

// ---- Severity mapping ------------------------------------------------------

/**
 * Derive a depsight Severity from an OSV vuln record.
 * Preference order: database_specific.severity > CVSS_V3 score > UNKNOWN.
 * CVSS_V4 vectors are not scored; fall through to UNKNOWN.
 * NOTE: CVSS_V4-only records without database_specific.severity resolve to UNKNOWN (follow-up).
 */
export function mapOsvSeverity(vuln: OsvVuln): Severity {
  const ds = vuln.database_specific?.severity;
  if (ds) {
    const u = ds.toUpperCase();
    if (u === 'CRITICAL') return 'CRITICAL';
    if (u === 'HIGH') return 'HIGH';
    if (u === 'MODERATE' || u === 'MEDIUM') return 'MEDIUM';
    if (u === 'LOW') return 'LOW';
  }

  const cvssV3Entry = vuln.severity?.find((s) => s.type === 'CVSS_V3');
  if (cvssV3Entry) {
    const score = cvssV3BaseScore(cvssV3Entry.score);
    if (score >= 9.0) return 'CRITICAL';
    if (score >= 7.0) return 'HIGH';
    if (score >= 4.0) return 'MEDIUM';
    if (score > 0) return 'LOW';
  }

  return 'UNKNOWN';
}

// ---- Alias extraction ------------------------------------------------------

/**
 * Extract ghsaId and cveId from an OSV vuln's id and aliases array.
 *   ghsaId: first GHSA- alias, or id if it starts with GHSA-, else the OSV id itself.
 *   cveId:  first CVE- alias, or id if it starts with CVE-, else null.
 */
export function extractAliases(vuln: Pick<OsvVuln, 'id' | 'aliases'>): {
  ghsaId: string;
  cveId: string | null;
} {
  const aliases = vuln.aliases ?? [];
  const ghsaAlias = aliases.find((a) => a.startsWith('GHSA-'));
  const cveAlias = aliases.find((a) => a.startsWith('CVE-'));

  const ghsaId = ghsaAlias ?? vuln.id;
  const cveId = cveAlias ?? (vuln.id.startsWith('CVE-') ? vuln.id : null);

  return { ghsaId, cveId };
}

// ---- Vulnerable range extraction -------------------------------------------

export function extractVulnRangeInfo(
  vuln: OsvVuln,
  depName: string,
  osvEco: string,
  version: string,
): { vulnerableRange: string | null; fixedVersion: string | null } {
  if (!vuln.affected?.length) return { vulnerableRange: null, fixedVersion: null };

  // Collect ALL affected entries matching name+ecosystem; fall back to all
  // ecosystem-only matches.  Using filter (not find) is critical: real advisories
  // (e.g. GHSA-5j98-mcp5-4vw2) split their version ranges across multiple separate
  // affected entries, each with a single range, rather than one entry with multiple
  // ranges[].  A single .find() would silently discard every entry after the first.
  // Do NOT fall back to the full affected list (that could include other ecosystems).
  const entriesByNameAndEco = vuln.affected.filter(
    (a) => a.package?.name === depName && a.package?.ecosystem === osvEco,
  );
  const matchedEntries =
    entriesByNameAndEco.length > 0
      ? entriesByNameAndEco
      : vuln.affected.filter((a) => a.package?.ecosystem === osvEco);

  if (matchedEntries.length === 0) return { vulnerableRange: null, fixedVersion: null };

  // Build candidate list: all [introduced, upperBound) intervals across EVERY
  // matched entry / range that yield a representable range string. A single
  // range's `events` array can carry MULTIPLE introduced/fixed (or
  // introduced/last_affected) pairs — e.g. a package vulnerable again in a
  // later interval within the SAME range object — so events are walked IN
  // ORDER, pairing each `introduced` with the next terminating event, rather
  // than picking only the first `introduced` and first `fixed` overall.
  // `last_affected` is an INCLUSIVE upper bound (<=X), unlike `fixed` which is
  // EXCLUSIVE (<X); when present (and `fixed` is absent for that interval) it
  // is used for containment but never surfaced as fixedVersion, since there is
  // no known fixed version for a last_affected-bounded interval.
  type Candidate = {
    rangeStr: string;
    introduced: string | null;
    fixed: string | null;
    lastAffected: string | null;
  };
  const candidates: Candidate[] = [];

  const pushCandidate = (
    introduced: string | null,
    fixed: string | null,
    lastAffected: string | null,
  ) => {
    const parts: string[] = [];
    if (introduced) parts.push(`>=${introduced}`);
    if (fixed) parts.push(`<${fixed}`);
    else if (lastAffected) parts.push(`<=${lastAffected}`);
    const rangeStr = parts.length > 0 ? parts.join(' ') : null;
    if (rangeStr) {
      candidates.push({ rangeStr, introduced, fixed, lastAffected: fixed ? null : lastAffected });
    }
  };

  for (const entry of matchedEntries) {
    for (const range of (entry.ranges ?? [])) {
      const events = range.events ?? [];
      let pendingIntroduced: string | null = null;
      let inInterval = false;

      for (const evt of events) {
        if (evt.introduced !== undefined) {
          // A new `introduced` while one is already open means the previous
          // interval had no terminating event: emit it as open-ended.
          if (inInterval) pushCandidate(pendingIntroduced, null, null);
          pendingIntroduced = evt.introduced;
          inInterval = true;
        } else if (evt.fixed !== undefined) {
          pushCandidate(pendingIntroduced, evt.fixed, null);
          pendingIntroduced = null;
          inInterval = false;
        } else if (evt.last_affected !== undefined) {
          pushCandidate(pendingIntroduced, null, evt.last_affected);
          pendingIntroduced = null;
          inInterval = false;
        }
      }
      // Trailing `introduced` with no terminating event: open-ended range.
      if (inInterval) pushCandidate(pendingIntroduced, null, null);
    }
  }

  if (candidates.length === 0) return { vulnerableRange: null, fixedVersion: null };

  // Try to find exactly one candidate whose interval contains the queried
  // version. semver.coerce() is used for robustness with version strings
  // that include extra labels (e.g. "1.2.3.4" or "v1.2.3"). `fixed` bounds are
  // exclusive (<X); `lastAffected` bounds are inclusive (<=X).
  const coercedVersion = semver.coerce(version);

  const matching: Candidate[] = [];
  if (coercedVersion !== null) {
    for (const candidate of candidates) {
      const coercedIntroduced = candidate.introduced
        ? semver.coerce(candidate.introduced)
        : null;
      const coercedFixed = candidate.fixed ? semver.coerce(candidate.fixed) : null;
      const coercedLastAffected = candidate.lastAffected
        ? semver.coerce(candidate.lastAffected)
        : null;

      // Skip candidate if a required boundary cannot be coerced — treat as "not determinable".
      if (candidate.introduced && coercedIntroduced === null) continue;
      if (candidate.fixed && coercedFixed === null) continue;
      if (candidate.lastAffected && coercedLastAffected === null) continue;

      const afterIntroduced =
        !candidate.introduced || semver.gte(coercedVersion, coercedIntroduced!);
      const beforeFixed = !candidate.fixed || semver.lt(coercedVersion, coercedFixed!);
      const atOrBeforeLastAffected =
        !candidate.lastAffected || semver.lte(coercedVersion, coercedLastAffected!);

      if (afterIntroduced && beforeFixed && atOrBeforeLastAffected) {
        matching.push(candidate);
      }
    }
  }

  // Exactly one candidate contains the version: return it.
  if (matching.length === 1) {
    return {
      vulnerableRange: matching[0].rangeStr,
      fixedVersion: matching[0].fixed,
    };
  }

  // Fallback (version not coercible, no candidate matches, or ambiguous 2+):
  // return all candidate range strings joined by ", " and a single fixedVersion
  // only when all candidates share the same fixed value.
  const allRanges = candidates.map((c) => c.rangeStr).join(', ');
  const fixedValues = [...new Set(candidates.map((c) => c.fixed))];
  const sharedFixed = fixedValues.length === 1 ? fixedValues[0] : null;

  return {
    vulnerableRange: allRanges,
    fixedVersion: sharedFixed,
  };
}

// ---- Bounded concurrency helper --------------------------------------------

async function withConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const queue = [...items];
  const runWorker = async () => {
    while (queue.length > 0) {
      const item = queue.shift()!;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
}

// ---- Dep collection --------------------------------------------------------

interface DepEntry {
  name: string;
  version: string;
}

/**
 * The usable manifest floor of a dependency spec, or null when there is none.
 * The floor is a version the spec admits, for any valid range.
 *
 * Fast path: a spec that opens with `^`, `~`, `=`, `>=` or nothing (an optional
 * `v` before the digits) keeps its stripped form when that parses as an exact
 * semver version (`^1.2.3` gives `1.2.3`, `v1.2.3` gives `1.2.3`). Every other
 * valid range (`<2.0.0`, `<=1.5.0`, `>1.0.0`, `>1 <3`, hyphen ranges, `||`
 * unions, `1.x`) takes `semver.minVersion` of the raw spec; stripping a `<`, `<=`
 * or `>` would name a bound the range excludes. A satisfiable range always has
 * a minVersion; an unsatisfiable one (`>=2 <1`) yields null, because the
 * stripped bound is outside the range (null falls back to the lockfile or the
 * ambiguous map in the caller). An invalid spec has no range to be outside of,
 * so it keeps the previous behaviour: the stripped form when that parses as an
 * exact version, else null. A digit-free spec (`*`, `x`, `latest`,
 * `workspace:*`) is excluded on purpose: `semver.validRange` would accept `*`
 * and `minVersion` would wrongly resolve it to `0.0.0`. `specs` is the scan's
 * spec reader, so the text is parsed once per scan (in strict mode, as here).
 */
export function manifestFloor(versionSpec: string, specs: NpmSpecReader = new NpmSpecReader()): string | null {
  const floor = versionSpec.replace(/^[^0-9]*/, '');
  if (floor === '') return null;
  // The stripped form starts with a digit, so it is an exact version only when
  // it starts like one. Asked first: `semver.valid` answers no by raising and
  // catching an error, which for 640,000 alias declarations was two of the
  // five seconds a scan of them took.
  const floorIsExact = /^\d+\.\d+\.\d/.test(floor) && semver.valid(floor) !== null;
  const keepsStrippedForm = /^(?:\^|~|>=|=)?\s*v?\d/.test(versionSpec.trim());
  if (keepsStrippedForm && floorIsExact) return floor;
  if (specs.read(versionSpec).range === null) {
    return floorIsExact ? floor : null;
  }
  return specs.lowest(versionSpec)?.version ?? null;
}

/**
 * The versions to query OSV for under one dependency spec: its `manifestFloor`
 * and, for a `<=x` spec whose bound `x` is an exact version (always admitted by
 * `<=x`), `x` too. OSV queries are single-version lookups, and with no lockfile a
 * `<=x` range installs a version at or near `x`, which the lowest admitted
 * version (`0.0.0`) does not stand in for. `<x` excludes `x`, so it gets no
 * extra query. Empty when the spec has no floor. Only the query callers use
 * this; the dependency-age proof floor stays on `manifestFloor`.
 */
function manifestQueryVersions(versionSpec: string, specs: NpmSpecReader): string[] {
  const floor = manifestFloor(versionSpec, specs);
  if (floor === null) return [];
  const bound = /^<=\s*(v?\d\S*)$/.exec(versionSpec.trim())?.[1];
  const exact = bound !== undefined ? semver.valid(bound) : null;
  return exact === null ? [floor] : [floor, exact];
}

/**
 * The repo-wide npm chain: the entries `collectDeps` produced for npm before
 * the narrow override existed, plus the declarer floors below. One chain entry
 * per declared dependency name (`unionNpmDeps` dedupes by name); resolution
 * order: merged lockfile `resolved` > usable manifest floor (exact or
 * range-derived) > `ambiguous` > dropped. See the `collectDeps` doc comment
 * for the rationale of each step.
 *
 * The chain answers with one version per name, taken for the repo as a whole,
 * so it can stand in for a declarer that installs something else. Three cases
 * are covered by additional entries (nothing the chain returns is
 * ever removed; the result is the chain plus these):
 *
 * - A declarer with a plain semver range that the merged `resolved` version
 *   does not satisfy (a root `^8.3.0` locked at 8.3.5 beside a `docs/` project
 *   with `^6.0.0` and no lockfile): that project installs a version inside its
 *   own range, so the range's floor is queried as well.
 * - A declarer with no range to compare (`latest`, another tag, a git or
 *   `file:` spec, or the wildcard `*`): it installs whatever its lockfile
 *   holds, which the merged map cannot attribute to it, so every version any
 *   lockfile records for the name is queried.
 *
 * - A name with no single resolution (the lockfiles record several versions
 *   and disagree, or no lockfile records it): no resolved version exists to
 *   test a range against, and the chain answer is only the floor of the
 *   lowest declared range. Every version any lockfile records for the name is
 *   queried (nested transitive copies in a single package-lock.json included:
 *   another package installs them, and one such copy is enough to leave the
 *   name without a single resolution). A plain-range declarer's own floor is
 *   queried only when no recorded version satisfies its range, the same
 *   trade-off as the single-resolution branch above; for a name no lockfile
 *   records, every plain-range declarer's floor is queried. A yarn.lock with
 *   vite 8.3.5 and 7.3.7, root `^8.3.0`, `docs/` `^6.0.0` queries vite@6.0.0
 *   (the chain answer, unsatisfied), vite@7.3.7 and vite@8.3.5; the `^8.3.0`
 *   floor is left out because 8.3.5 satisfies it.
 *
 * A plain range is a spec that `semver.validRange` accepts and that is not
 * the wildcard (`*`, `x`, the empty string): `^`, `~`, `>=`/`<` comparator
 * sets, x-ranges (`7.x`), hyphen ranges, `||` unions and exact pins. Its floor
 * is `manifestFloor`: the exact version after stripping the operator, else the
 * `minVersion` of the whole range (for a `||` union that is the lowest
 * alternative; a higher alternative gets no floor of its own). A range that
 * admits no version has no floor and adds nothing. Wildcards, tags, git and
 * `file:` specs are the no-range kind above.
 *
 * Not covered: declarations outside `dependencies` and `devDependencies` (see
 * `declaredOutsideDeps`; the narrow override handles those per project), the
 * per-workspace provenance of a copy (which workspace member installs which
 * version; the merged map cannot attribute it). The narrow override's drop proof
 * is separate and untouched. The widening applies to workspace repositories
 * like any other.
 *
 * `specs` is the scan's spec reader. The floors of ranges its budgets left
 * unchecked go to `uncheckedFloors` instead of the result: they may name versions
 * nothing installs, so the caller puts them behind every other entry.
 */
export function repoWideNpmEntries(
  manifests: ParsedNpmManifest[],
  npmLockfileResolutions: LockfileResolutions,
  yarnLockfileResolutions: LockfileResolutions,
  specs: NpmSpecReader = new NpmSpecReader(),
  uncheckedFloors: DepEntry[] = [],
): DepEntry[] {
  const merged = mergeLockfileResolutions([npmLockfileResolutions, yarnLockfileResolutions]);
  const { resolved: lockfileResolutions, ambiguous: ambiguousLockfileResolutions } = merged;
  const chain = unionNpmDeps(manifests, specs)
    .flatMap(({ name, versionSpec }): DepEntry[] => {
      // Prefer the lockfile-resolved version (exact installed version) to
      // avoid false positives from the manifest floor. Fall back to the
      // floor-strip when neither lockfile is present or lists this dep;
      // full rationale for what counts as a "usable" floor (exact vs.
      // range-derived), the ambiguous last-resort, and the one documented
      // drop case is in the doc comment above `collectDeps`. Mechanics: the
      // usable floor is `manifestFloor` (above, plus the `<=x` bound from
      // `manifestQueryVersions`); only when it yields nothing does the
      // `ambiguous` map (or, failing that, an empty string that drops the dep)
      // apply. The precedence is fixed: resolved > usable floor (exact or
      // range-derived) > ambiguous.
      const resolvedVersion = lockfileResolutions.get(name);
      if (resolvedVersion !== undefined) return [{ name, version: resolvedVersion }];
      const floors = manifestQueryVersions(versionSpec, specs);
      if (floors.length > 0) return floors.map((version) => ({ name, version }));
      return [{ name, version: ambiguousLockfileResolutions.get(name) ?? '' }];
    })
    .filter(({ version }) => /\d/.test(version));

  const out: DepEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: DepEntry) => {
    const id = `${entry.name}\u0000${entry.version}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push(entry);
  };
  for (const entry of chain) push(entry);

  // Declarations of one name times the versions the lockfiles record for that
  // name is a product of two sizes the repository controls (aliases of one
  // package against a lockfile listing many copies), and each check costs as
  // much as its range is long. So a spec is parsed once per mode (`specs`), each name's
  // versions are read and parsed once, a (name, range) pair is handled once (its
  // pushes are deduped by `push`, so a repeat adds nothing), a name's observed
  // copies are pushed once, and the checks that remain share the reader's
  // comparator budget. Below the budget the entries are exactly what a check per
  // declaration would give.
  const versionsByName = new Map<string, { recorded: string[]; parsed: semver.SemVer[] }>();
  const versionsOf = (name: string) => {
    let versions = versionsByName.get(name);
    if (versions === undefined) {
      const recorded = lockfileVersionsOf(merged, name);
      // A recorded string that is no version satisfies no range.
      const parsed = recorded.map((version) => semver.parse(version)).filter((version) => version !== null);
      versions = { recorded, parsed };
      versionsByName.set(name, versions);
    }
    return versions;
  };
  const handledPairs = new Set<string>();
  const copiesPushed = new Set<string>();
  for (const { name, versionSpec } of npmDeclarations(manifests)) {
    const { range, unread } = specs.read(versionSpec);
    if (unread) {
      // Nothing is known about the range: query what is installed, like for a
      // declarer without a range, and the floor the text alone gives.
      for (const version of manifestQueryVersions(versionSpec, specs)) uncheckedFloors.push({ name, version });
    } else if (range !== null && !isWildcardRange(range)) {
      const pair = `${name}\u0000${versionSpec}`;
      if (handledPairs.has(pair)) continue;
      handledPairs.add(pair);
      // A plain range needs its own floor only when nothing the lockfiles
      // installed for the name is a version this range accepts. With one merged
      // resolution that is the resolution; with observed versions but no single
      // resolution (ambiguous across lockfiles) it is any observed version; a
      // name no lockfile records has nothing to test against, so the floor is
      // always queried. Observed copies of a name without a single resolution
      // are queried below either way.
      const resolvedVersion = lockfileResolutions.get(name);
      const satisfied =
        resolvedVersion !== undefined
          ? specs.satisfies(resolvedVersion, versionSpec)
          : specs.satisfiedByAny(versionsOf(name).parsed, versionSpec);
      if (satisfied !== true) {
        for (const version of manifestQueryVersions(versionSpec, specs)) {
          if (satisfied === null) uncheckedFloors.push({ name, version });
          else push({ name, version });
        }
      }
      if (resolvedVersion !== undefined) continue;
    }
    if (copiesPushed.has(name)) continue;
    copiesPushed.add(name);
    for (const version of versionsOf(name).recorded) push({ name, version });
  }
  return out;
}

/**
 * The narrow override on top of `repoWideNpmEntries` (see the banner above
 * `resolveNarrowNpm` in manifest-discovery.ts): every narrow-resolved
 * (name, version) is added, and a baseline entry is removed only when
 * `narrowDropSafe` (`narrow.dropSafe`) proves that no package-lock.json the
 * scan reads installs its version. Nothing else removes or replaces an entry, so the result is the
 * baseline plus additions, minus the provably safe drops. May hold several
 * entries for one name (one per installed version); consumers key by
 * (name, version) pair, not by name. `uncheckedFloors` (see `repoWideNpmEntries`)
 * come last, so that the entry limit cuts them before anything a lockfile installs.
 */
function applyNarrowOverride(
  baseEntries: DepEntry[],
  narrow: NarrowNpmResolution,
  uncheckedFloors: DepEntry[],
): DepEntry[] {
  const out: DepEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: DepEntry) => {
    const id = `${entry.name}\u0000${entry.version}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push(entry);
  };
  for (const entry of baseEntries) {
    if (!narrow.dropSafe(entry.name, entry.version)) push(entry);
  }
  for (const addition of narrow.additions) push(addition);
  for (const entry of uncheckedFloors) {
    if (!narrow.dropSafe(entry.name, entry.version)) push(entry);
  }
  return out;
}

/** Manifests a caller already fetched, so the npm resolution does not read them again. */
export interface PrefetchedNpmManifests {
  manifests: ParsedNpmManifest[];
  manifestFiles: FetchedManifest[];
  /** The scan's spec reader, when the caller already read specs with one. */
  specs?: NpmSpecReader;
}

/**
 * What the npm resolution reads: the manifests, the two lockfile resolutions and
 * the inputs of the narrow override. Shared by the CVE scan (`collectNpmEntries`)
 * and the dependency-age report (`collectNpmReportVersions`), which needs no
 * repo-wide entry list. `prefetched` skips the manifest reads (same files
 * `fetchNpmManifests` would read for `manifestPaths`); the lockfile reads still
 * happen here.
 */
async function readNpmInputs(
  octokit: ReturnType<typeof createGitHubClient>,
  owner: string,
  repo: string,
  manifestPaths: string[],
  observedLockfilePaths?: { npm: string[]; yarn: string[] } | null,
  observedTreeFacts?: ObservedTreeFacts | null,
  prefetched?: PrefetchedNpmManifests,
): Promise<{
  manifests: ParsedNpmManifest[];
  npmLockfileResolutions: LockfileResolutions;
  yarnLockfileResolutions: LockfileResolutions;
  narrowInputs: NarrowNpmInputs;
}> {
  const paths = manifestPaths.length > 0 ? manifestPaths : ['package.json'];
  // The raw files the two fetchers below read, for the narrow override.
  const manifestFiles: FetchedManifest[] = prefetched ? [...prefetched.manifestFiles] : [];
  const lockfileFiles: FetchedManifest[] = [];
  const emptyLockfileResolutions = () => ({
    resolved: new Map<string, string>(),
    ambiguous: new Map<string, string>(),
  });
  // One kind of file after the other (the files of a kind are still read in
  // parallel batches): the manifests, then package-lock.json, then yarn.lock.
  // Read side by side, which file the content budget of the scan turned away
  // depended on which request GitHub answered first.
  const manifests = prefetched
    ? prefetched.manifests
    : await fetchNpmManifests(octokit, owner, repo, paths, manifestFiles);
  // Best-effort: a lockfile-resolution failure must only ever degrade to
  // the manifest floor (per-dep fallback below), never reject and abort the
  // whole npm scan, which would return zero advisories and hide every
  // vuln for the repo.
  const npmLockfileResolutions = await fetchNpmLockfileResolutions(
    octokit,
    owner,
    repo,
    paths,
    observedLockfilePaths?.npm ?? null,
    lockfileFiles,
  ).catch((err) => {
    noteDegraded('npm lockfile resolution', err);
    return emptyLockfileResolutions();
  });
  const yarnLockfileResolutions = await fetchYarnLockfileResolutions(
    octokit,
    owner,
    repo,
    paths,
    observedLockfilePaths?.yarn ?? null,
  ).catch((err) => {
    noteDegraded('yarn lockfile resolution', err);
    return emptyLockfileResolutions();
  });
  return {
    manifests,
    npmLockfileResolutions,
    yarnLockfileResolutions,
    narrowInputs: { manifestPaths: paths, manifestFiles, lockfileFiles, observedLockfilePaths, observedTreeFacts },
  };
}

/** The npm part of `collectDeps`: the repo-wide chain plus the narrow override. */
async function collectNpmEntries(...source: Parameters<typeof readNpmInputs>): Promise<DepEntry[]> {
  const { manifests, npmLockfileResolutions, yarnLockfileResolutions, narrowInputs } = await readNpmInputs(...source);
  const specs = new NpmSpecReader();
  const uncheckedFloors: DepEntry[] = [];
  const baseEntries = repoWideNpmEntries(
    manifests,
    npmLockfileResolutions,
    yarnLockfileResolutions,
    specs,
    uncheckedFloors,
  );
  return applyNarrowOverride(baseEntries, resolveNarrowNpm(narrowInputs, specs), uncheckedFloors);
}

/** One row of the dependency-age report for an npm package name. */
export interface NpmReportVersion {
  name: string;
  /** Today's row: the manifest spec with its leading range operator stripped. */
  strip: string;
  /**
   * The version the row shows instead of `strip`, or null to keep `strip`. Set
   * only where every project declaring the package is proven by the
   * package-lock.json that installs it (its own, or for an npm workspace member
   * its root's) to hold a higher version (the CVE scan's narrow proof).
   */
  raisedTo: string | null;
}

/** How `collectNpmReportVersions` reads the narrow proof. */
export interface NpmReportOptions {
  /**
   * Use the age report's reading of the proof (`dropSafeForReport`), for which a
   * manifest's `overrides` do not count as not locked, instead of the CVE scan's
   * (`dropSafe`), which they block. Unset: the CVE scan's reading.
   */
  overridesDoNotBlock?: boolean;
}

/**
 * Per npm package name the dependency-age report would list (one row per name,
 * as `unionNpmDeps` dedupes), the row it shows: today's floor strip, raised to
 * the lowest version the CVE scan's narrow per-lockfile resolution adds for the
 * name only when every declaration of the name is in `dependencies` or
 * `devDependencies` and that scan's proof holds for the name's manifest floor
 * (`narrow.dropSafe`: every manifest declaring the name is individually proven
 * by the lockfile that installs it, its own or for a workspace member the
 * root's, and no lockfile installs the floor). With
 * `options.overridesDoNotBlock` the report asks `narrow.dropSafeForReport`
 * instead, the same proof except that `overrides` do not block it (a plain
 * string override that the lockfile does not honour still does). In every other case
 * (a declaration outside those two fields, no proof, no addition, a floor that
 * is not a usable version, a lowest addition below the floor) `raisedTo` is
 * null and the row stays the floor strip, so the row is never lower than the
 * floor and rises above it only where each declarer's lockfile proves the
 * higher version and that version is among the additions.
 *
 * The row is raised only from declarations in `dependencies` and
 * `devDependencies`. A declaration in `optionalDependencies`,
 * `peerDependencies` (optional or not) or `bundleDependencies` /
 * `bundledDependencies` keeps the floor (`declaredOutsideDeps`), even where the
 * narrow override adds its version as a CVE query, so the row never skips the
 * version such a project installs. Pass
 * `prefetched` when the manifests were already fetched for `manifestPaths`,
 * to avoid reading them twice.
 */
export async function collectNpmReportVersions(
  octokit: ReturnType<typeof createGitHubClient>,
  owner: string,
  repo: string,
  manifestPaths: string[],
  observedLockfilePaths?: { npm: string[]; yarn: string[] } | null,
  observedTreeFacts?: ObservedTreeFacts | null,
  prefetched?: PrefetchedNpmManifests,
  options?: NpmReportOptions,
): Promise<NpmReportVersion[]> {
  const { manifests, narrowInputs } = await readNpmInputs(
    octokit,
    owner,
    repo,
    manifestPaths,
    observedLockfilePaths,
    observedTreeFacts,
    prefetched,
  );
  const specs = prefetched?.specs ?? new NpmSpecReader();
  const narrow = resolveNarrowNpm(narrowInputs, specs);
  const index = npmReportIndex(manifests, narrow, options);
  return unionNpmDeps(manifests, specs).map(({ name, versionSpec }) => ({
    name,
    strip: versionSpec.replace(/^[^0-9]*/, ''),
    raisedTo: raisedNpmVersion(name, versionSpec, narrow, index, specs, options),
  }));
}

/**
 * The names a manifest the scan read declares outside `dependencies` and
 * `devDependencies`: in `optionalDependencies`, `peerDependencies` (whether or
 * not `peerDependenciesMeta` marks it optional) or `bundleDependencies` /
 * `bundledDependencies`. An `npm:` alias declares its target. The row is
 * raised only from `dependencies` and `devDependencies` declarations, so a row
 * raised beside such a declaration could skip the version its project installs. A map or list of another
 * shape is skipped here: the narrow proof counts that manifest as unread and
 * refuses to prove any name, so the row keeps the floor anyway. A boolean
 * `bundleDependencies` bundles the `dependencies`, which are declared there.
 * Built once per report over all manifests together, so a name is looked up
 * instead of every manifest being walked per name.
 */
function declaredOutsideDeps(manifests: ParsedNpmManifest[]): Set<unknown> {
  const names = new Set<unknown>();
  for (const manifest of manifests) {
    const raw = manifest as Record<string, unknown>;
    for (const field of ['optionalDependencies', 'peerDependencies'] as const) {
      const map = raw[field];
      if (typeof map !== 'object' || map === null) continue;
      for (const [key, spec] of Object.entries(map)) {
        const alias = typeof spec === 'string' ? parseNpmAlias(spec) : null;
        names.add(alias ? alias.realName : key);
      }
    }
    for (const field of ['bundleDependencies', 'bundledDependencies'] as const) {
      const list = raw[field];
      if (Array.isArray(list)) for (const entry of list) names.add(entry);
    }
  }
  return names;
}

/**
 * What `raisedNpmVersion` looks up per name, each built on first use and once
 * per report: the names declared outside `dependencies` / `devDependencies`,
 * and the narrow additions of the selected list grouped by name (in list
 * order). Lazy so a report that never reaches a lookup builds nothing.
 */
interface NpmReportIndex {
  declaredOutside(name: string): boolean;
  additionVersions(name: string): string[];
}

function npmReportIndex(
  manifests: ParsedNpmManifest[],
  narrow: NarrowNpmResolution,
  options?: NpmReportOptions,
): NpmReportIndex {
  let outside: Set<unknown> | undefined;
  let additions: Map<string, string[]> | undefined;
  return {
    declaredOutside: (name) => (outside ??= declaredOutsideDeps(manifests)).has(name),
    additionVersions: (name) => {
      if (additions === undefined) {
        additions = new Map();
        // The age report's additions also hold the versions of nested standalone manifests.
        for (const addition of options?.overridesDoNotBlock ? narrow.additionsForReport : narrow.additions) {
          const versions = additions.get(addition.name);
          if (versions) versions.push(addition.version);
          else additions.set(addition.name, [addition.version]);
        }
      }
      return additions.get(name) ?? [];
    },
  };
}

function raisedNpmVersion(
  name: string,
  versionSpec: string,
  narrow: NarrowNpmResolution,
  index: NpmReportIndex,
  specs: NpmSpecReader,
  options?: NpmReportOptions,
): string | null {
  const proofFloor = manifestFloor(versionSpec, specs);
  if (proofFloor === null) return null;
  if (index.declaredOutside(name)) return null;
  // Default: the CVE scan's proof (`dropSafe`), which `overrides` block. The
  // age report asks for its own reading (`dropSafeForReport`), which they do not.
  const proven = options?.overridesDoNotBlock
    ? narrow.dropSafeForReport(name, proofFloor)
    : narrow.dropSafe(name, proofFloor);
  if (!proven) return null;
  let lowest: string | null = null;
  for (const version of index.additionVersions(name)) {
    if (lowest === null || semver.lt(version, lowest)) lowest = version;
  }
  // Never below the floor: a lowest addition under it (a `*` declarer locked at
  // an older major beside a ranged one) is no raise, so the floor strip stays.
  if (lowest === null) return null;
  if (semver.lt(lowest, proofFloor)) return null;
  return lowest;
}

/**
 * Collect the raw dep list for the given ecosystem. Returns name/version
 * pairs suitable for OSV querybatch. Deps with no usable concrete version
 * (no digit) are skipped.
 *
 * For npm: the resolved version from `package-lock.json` or `yarn.lock` (v1
 * classic) is used when available (eliminating false positives where the
 * lockfile has upgraded past the advisory range); the two formats are merged
 * agreement-or-floor (see `mergeLockfileResolutions`): a name present in
 * only one lockfile uses that version, a name in both is kept only when they
 * agree, and on disagreement the name is dropped so the manifest floor is
 * used for it (the ambiguous-map lowest is only a last resort, see below).
 * It falls back to stripping the leading range operator from the manifest
 * spec (the previous floor behaviour) when no lockfile entry is found, so
 * existing repos without lockfiles do not regress. That floor is usable as an
 * exact version only when `semver.valid(floor) !== null`:
 * a non-semver spec whose text happens to contain a digit (e.g. a git spec
 * `github:acme/widget2#main`) strips down to a non-empty but meaningless
 * value (`2#main`) that must NOT count as a usable exact version. Measured
 * against api.osv.dev/v1/querybatch: such a value is NOT silently unmatchable
 * — OSV returns an ARBITRARY, unfiltered result set for a version string it
 * cannot interpret (one package's unparseable version returned advisories
 * that a version above every affected range did not, while the real version
 * returned the right set), because `fetchOsvAdvisories` maps every vuln
 * OSV returns for a query with no further local version filtering. So a garbage floor
 * risks arbitrary OVER-reporting for that dep, not silence — a real observed
 * version is preferred whenever one is available. When the floor doesn't
 * parse as an exact version, a declared RANGE still gets its own precise
 * query: when `semver.validRange(versionSpec)` succeeds (`^19`, `~1.2`,
 * `2.x`, `>=1.2` — ordinary ranges whose floor-strip merely isn't a full
 * x.y.z), `semver.minVersion(versionSpec)` supplies the range's lowest
 * version (`^19` -> `19.0.0`) as the query version; a spec that opens with
 * `<`, `<=` or `>` always takes this path, never the stripped bound
 * (`manifestFloor`). The range's own lowest version is more precise than the
 * floor-strip of the same spec would have been. Only when
 * NEITHER the exact-floor nor the range path yields anything (a git ref, a
 * malformed/unsupported `npm:` alias, or a genuinely version-free spec like
 * `*`/`latest`/`workspace:*`) does collection fall back to the dep's
 * `ambiguous`-map entry as a final, last-resort fallback: the lowest version
 * observed among the lockfile's conflicting resolutions for that name, if any
 * — see the shared-helpers banner above
 * `LockfileResolutions` in manifest-discovery.ts for the full
 * ambiguous-fallback rationale and the ordering invariant (the same here:
 * resolved > usable floor (exact or range-derived) > ambiguous). The
 * resulting invariant: a declared dependency for which ANY USABLE version
 * information exists anywhere (lockfile, an exact or range-parseable
 * manifest spec, or an ambiguous lockfile entry) always produces an OSV
 * query. The one documented exception: a digit-bearing spec that is neither
 * a real semver version nor a parseable range (a git ref, an unsupported
 * alias form) with no `ambiguous` entry to fall back to is dropped from the
 * scan, same as any other dep with no usable version anywhere. pnpm-lock.yaml
 * is not resolved (deferred, see the comment above
 * `discoverYarnLockfilePaths` in manifest-discovery.ts) so pnpm repos still
 * get the manifest floor (or the `ambiguous` fallback, if even that is
 * unusable).
 *
 * Declarer floors (npm only): the chain above gives one version per name for the
 * repository as a whole, so `repoWideNpmEntries` adds, without removing
 * anything, the floor of a declared plain range that the merged lockfile
 * version does not satisfy, and every lockfile version of a name that a
 * declaration with no range to compare (`latest`, a tag, a git or `file:` spec,
 * `*`) declares; see its doc comment.
 *
 * Narrow override (npm only): the chain above is computed first and unchanged
 * (`repoWideNpmEntries`, one chain entry per name plus those additions).
 * `applyNarrowOverride` then
 * adds, for repos of separate projects each with its own package-lock.json,
 * the version each manifest's own lockfile installs (for a dependency, dev, optional or
 * peer declaration; a bundled name never adds), and for an npm workspace the
 * top-level version the root's package-lock.json installs for a root or
 * member `dependencies` / `devDependencies` declaration, and removes a chain
 * entry only when `resolveNarrowNpm` proves its version is installed by no
 * package-lock.json the scan reads. Workspace membership comes from the root's
 * lockfile: the lockfile (version 2 or 3) records the root's `workspaces`
 * value unchanged, has an entry for the member's folder and a
 * `node_modules/<member name>` `link: true` entry that resolves to exactly
 * that folder, and every link entry it has resolves to such a linked folder.
 * The `workspaces` patterns only demote: a linked folder they do not match (as
 * npm matches them; a pattern of a syntax the matcher does not support demotes
 * nothing) is no member, as when the folder left the patterns, or a `file:`
 * spec became a registry range, and npm kept its link; `npm ci` at the root
 * installs it from the root lockfile, but `npm install` inside that folder
 * installs it on its own without a lockfile, so it keeps every chain entry. A
 * workspace is narrowed only when every dependency spec of every read manifest
 * and of every entry of a workspace root's lockfile is a registry range,
 * version, dist-tag or `npm:` alias: any other spec (`file:`, `link:`,
 * `workspace:`, a path, git, a URL, a tarball) can install a folder as a
 * project of its own with the lockfile shape of a member, so one anywhere
 * leaves every workspace root unproven. The proof needs everything to be
 * positively accounted for (conditions in manifest-discovery.ts): a complete
 * tree; no other package manager's lockfile (yarn.lock, pnpm-lock.yaml,
 * bun.lock, bun.lockb, npm-shrinkwrap.json, deno.lock), no `.npmrc`, no
 * pnpm-workspace.yaml, .yarnrc.yml or .pnpmfile.cjs, no `packageManager` or
 * `devEngines.packageManager` field; every manifest locked (an own lockfile
 * of lockfileVersion 2 or 3 that lists each declared dependency, dev, optional
 * and non-optional peer dependency in range, judged as npm does, and reflects
 * every plain string `overrides` entry; for a workspace member the root's
 * lockfile at the entry the member resolves each one from, a member without
 * `overrides`, and a `link` to another member only where that member's
 * version satisfies the range); every declaring manifest narrow (in a
 * workspace: a `dependencies` or `devDependencies` declaration that resolves
 * the root's top-level entry, so a copy under a member's own folder, an
 * optional, peer or bundled declaration, or an alias keeps the entry); and
 * every lockfile entry that names a package readable as a semver version (an
 * unreadable one makes the name unknown, so it is never removed). A
 * lockfileVersion 1 lockfile anywhere keeps every entry (npm takes each
 * package's dependency edges from the registry, not from the lockfile, so the
 * lockfile does not show everything that is installed). So does an edge of a `packages`
 * entry (`dependencies`, `optionalDependencies`, and `peerDependencies` unless
 * the entry marks the peer optional) to a name the same lockfile has no entry
 * for, since `npm install` resolves it from the registry; entries marked
 * `inBundle` and names an entry lists in its own `bundleDependencies` are
 * exempt, and an edge's range is not compared with the held version.
 *
 * What a removal guarantees: no under-reporting for an install that honours
 * the lockfiles, that is `npm ci`, or `npm install` on a lockfile with no
 * missing or invalid edge. Not covered: `npm install` on a lockfile whose
 * transitive edges are inconsistent, a git or `file:` dependency changed
 * without updating the lockfile, the contents of a bundling optional package
 * that the lockfile was written without unpacking (on another platform),
 * command line flags, a user or global npmrc, the environment and the state of the registry.
 *
 * Vendored, build and fixture directories are not read. A workspace member in
 * one of them leaves a link in the root lockfile that no read manifest proves,
 * so that root proves nothing and the whole workspace keeps every chain entry.
 * The result can
 * therefore hold several entries for one name, one per installed version.
 * A workspace manifest the root lockfile does not prove (a lockfileVersion 1,
 * missing or unreadable root lockfile, a `workspaces` value the lockfile does
 * not record, a member it does not list, a member that is a workspace root
 * itself, a dependency spec other than a registry spec anywhere the scan reads
 * for it, a member folder nested deeper than 16 folders or longer
 * than 256 characters) adds nothing, and one below the root keeps every chain
 * entry of the repository. Repos with another package
 * manager's lockfile, and trees or manifest lists that could not be read
 * completely keep the chain result as it was.
 */
async function collectDeps(
  eco: string,
  octokit: ReturnType<typeof createGitHubClient>,
  owner: string,
  repo: string,
  manifestPaths: string[],
  // Lockfile paths OBSERVED during detectEcosystem's git-tree walk, threaded
  // through from EcosystemInfo.observedLockfilePaths so the npm/yarn lockfile
  // fetchers below probe only paths known to exist instead of blindly guessing
  // every co-located candidate. `undefined`/null (e.g. when the tree walk fell
  // back to a root-only probe) keeps the blind probe of every co-located
  // candidate, which costs extra requests.
  observedLockfilePaths?: ObservedLockfilePaths | null,
  // Further facts of the same tree walk (foreign lockfile kinds, manifest cap),
  // used only by the narrow npm override. `undefined`/null means the walk was
  // incomplete: the narrow override then does nothing.
  observedTreeFacts?: ObservedTreeFacts | null,
): Promise<DepEntry[]> {
  switch (eco) {
    case 'npm':
      return collectNpmEntries(octokit, owner, repo, manifestPaths, observedLockfilePaths, observedTreeFacts);

    case 'python': {
      // The manifests first, then the locks: see `readNpmInputs`.
      const pyDeps = await collectPythonDeps(octokit, owner, repo, manifestPaths);
      // Best-effort: a lockfile-resolution failure must only ever degrade to
      // the manifest floor (per-dep fallback below), never reject and abort
      // the whole python scan, which would return zero advisories and hide
      // every vuln for the repo.
      const lockfileResolutions = await fetchPythonLockfileResolutions(octokit, owner, repo, manifestPaths).catch(
        (err) => {
          noteDegraded('python lockfile resolution', err);
          return new Map<string, string>();
        },
      );
      return pyDeps
        .map(({ name, version }) => {
          const canonicalName = normalizePythonPackageName(name);
          // Prefer the lockfile-resolved version (exact installed version) to
          // avoid false positives from the pyproject floor. Fall back to the
          // manifest floor when the lockfile is absent or doesn't list this dep.
          const resolvedVersion = lockfileResolutions.get(canonicalName) ?? version;
          return { name: canonicalName, version: resolvedVersion };
        })
        .filter(({ version }) => /\d/.test(version));
    }

    case 'go': {
      const goDeps = await collectGoDeps(octokit, owner, repo, manifestPaths);
      return goDeps.filter((d) => /\d/.test(d.version));
    }

    case 'java': {
      const javaDeps = await collectJavaDeps(octokit, owner, repo, manifestPaths);
      return javaDeps
        .map((d) => ({ name: `${d.groupId}:${d.artifactId}`, version: d.version }))
        .filter(({ version }) => /\d/.test(version));
    }

    case 'rust': {
      const rustDeps = await collectRustDeps(octokit, owner, repo, manifestPaths);
      return rustDeps.filter((d) => /\d/.test(d.version));
    }

    case 'php': {
      const phpDeps = await collectPhpDepsResolved(
        octokit,
        owner,
        repo,
        manifestPaths,
        observedLockfilePaths?.composer ?? null,
      );
      return phpDeps.filter(({ version }) => /\d/.test(version));
    }

    default:
      return [];
  }
}

// ---- Main export -----------------------------------------------------------

// OSV querybatch accepts at most 1000 queries per request; each request gets a
// 12s timeout. A failed/timeout chunk degrades to empty for that chunk only.
const CHUNK_SIZE = 1000;
const TIMEOUT_MS = 12_000;
// Parallel vuln-detail requests.
const CONCURRENCY = 8;
// OSV pages a query whose result is large (more than 1000 vulnerabilities for a
// query, more than 3000 for a batch in all): the result carries a
// `next_page_token` and the rest is read by asking again with `page_token`. A
// page is not always 1000 vulnerabilities: OSV also cuts a page by time (after
// about 20 seconds) and can answer a page that holds only a token. The limit
// bounds the follow-up requests per chunk; a query still paged past it is cut
// and the scan is noted as degraded.
const MAX_FOLLOW_UP_PAGES = 10;

interface OsvQueryResult {
  vulns?: Array<{ id: string }>;
  next_page_token?: unknown;
}

export interface OsvScanTarget {
  eco: string;
  osvEco: string;
  manifestPaths: string[];
}

/**
 * The supported ecosystems of the repo that OSV can be asked about, primary
 * first, then by manifest precedence. A hand-built info without
 * `manifestPathsByEcosystem` is the primary ecosystem alone, as before.
 */
export function osvScanTargets(info: EcosystemInfo): OsvScanTarget[] {
  const byEco: Partial<Record<Ecosystem, string[]>> =
    info.manifestPathsByEcosystem ??
    (info.supported ? { [info.ecosystem]: info.manifestPaths } : {});
  const targets: OsvScanTarget[] = [];
  for (const [eco, manifestPaths] of Object.entries(byEco) as Array<[Ecosystem, string[]]>) {
    const osvEco = osvEcosystem(eco);
    if (!SUPPORTED_ECOSYSTEMS.has(eco) || !osvEco) continue;
    targets.push({ eco, osvEco, manifestPaths });
  }
  const rank = (t: OsvScanTarget) =>
    t.eco === info.ecosystem ? -1 : ecosystemPrecedence(t.eco as Ecosystem);
  return targets.sort((a, b) => rank(a) - rank(b));
}

/**
 * The queries of a result list that carry a page token, with the index of their
 * dep in the chunk. A missing token (absent or null) ends the query. A token
 * that is not a non-empty string, or a page that answers fewer results than
 * queries were sent, cannot be followed: the rest of that query is not read and
 * the scan is noted as degraded.
 */
function pageTokens(
  results: OsvQueryResult[],
  indexes: number[],
  tag: string,
  sent = results.length,
): Array<{ index: number; token: string }> {
  const out: Array<{ index: number; token: string }> = [];
  let malformed = results.length < sent;
  for (let j = 0; j < results.length && j < indexes.length; j++) {
    const token = results[j]?.next_page_token;
    if (token === undefined || token === null) continue;
    if (typeof token === 'string' && token.length > 0) out.push({ index: indexes[j], token });
    else malformed = true;
  }
  if (malformed) {
    console.warn('[osv] querybatch page in an unexpected form, the rest of a query was not read');
    noteDegraded(
      `OSV querybatch pages${tag}`,
      'a page or page token in an unexpected form, the rest of a query was not read',
    );
  }
  return out;
}

/** One follow-up request of a batch: only the queries that came back with a token, each repeated with its `page_token`. */
async function postFollowUpPage(queries: unknown[]): Promise<OsvQueryResult[]> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch('https://api.osv.dev/v1/querybatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries }),
      signal: controller.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const parsed = (await resp.json()) as { results?: unknown };
    if (!Array.isArray(parsed.results)) throw new Error('a response in an unexpected form');
    return parsed.results as OsvQueryResult[];
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Batch-query OSV for one ecosystem's deps and return vuln id -> affected deps.
 * `tag` suffixes the degraded-source labels so a failure names its ecosystem
 * when it is not the primary one.
 */
async function queryOsvBatches(
  deps: DepEntry[],
  osvEco: string,
  tag: string,
): Promise<Map<string, DepEntry[]>> {
  const vulnToDeps = new Map<string, DepEntry[]>();

  for (let chunkStart = 0; chunkStart < deps.length; chunkStart += CHUNK_SIZE) {
    const chunkDeps = deps.slice(chunkStart, chunkStart + CHUNK_SIZE);
    const chunkQueries = chunkDeps.map(({ name, version }) => ({
      version,
      package: { name, ecosystem: osvEco },
    }));

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

    let chunkResults: OsvQueryResult[];
    try {
      const resp = await fetch('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ queries: chunkQueries }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!resp.ok) {
        console.warn(`[osv] querybatch chunk at ${chunkStart} failed with status ${resp.status}`);
        noteDegraded(`OSV querybatch${tag}`, `HTTP ${resp.status}`);
        continue; // degrade to empty for this chunk
      }
      const parsed = (await resp.json()) as { results: typeof chunkResults };
      chunkResults = parsed.results ?? [];
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn(`[osv] querybatch chunk at ${chunkStart} failed:`, err);
      noteDegraded(`OSV querybatch${tag}`, err);
      continue; // degrade to empty for this chunk (abort/timeout or network error)
    }

    // Map each result back to its corresponding dep (index alignment per page)
    const record = (results: OsvQueryResult[], depsOfResults: DepEntry[]) => {
      for (let j = 0; j < results.length && j < depsOfResults.length; j++) {
        const vulns = results[j]?.vulns ?? [];
        for (const vuln of vulns) {
          const list = vulnToDeps.get(vuln.id) ?? [];
          list.push(depsOfResults[j]);
          vulnToDeps.set(vuln.id, list);
        }
      }
    };
    record(chunkResults, chunkDeps);

    // Read the later pages of the queries that came back with a page token.
    let pending = pageTokens(
      chunkResults,
      chunkDeps.map((_, j) => j),
      tag,
    );
    for (let page = 1; pending.length > 0; page++) {
      if (page > MAX_FOLLOW_UP_PAGES) {
        console.warn(`[osv] querybatch chunk at ${chunkStart} still paged after ${MAX_FOLLOW_UP_PAGES} follow-up pages`);
        noteDegraded(
          `OSV querybatch pages${tag}`,
          `a query still had more results after ${MAX_FOLLOW_UP_PAGES} follow-up pages, the rest was not read`,
        );
        break;
      }
      let pageResults: OsvQueryResult[];
      try {
        pageResults = await postFollowUpPage(
          pending.map(({ index, token }) => ({ ...chunkQueries[index], page_token: token })),
        );
      } catch (err) {
        console.warn(`[osv] querybatch follow-up page at ${chunkStart} failed:`, err);
        noteDegraded(`OSV querybatch pages${tag}`, err);
        break; // keep what the earlier pages gave
      }
      record(
        pageResults,
        pending.map(({ index }) => chunkDeps[index]),
      );
      pending = pageTokens(
        pageResults,
        pending.map(({ index }) => index),
        tag,
        pending.length,
      );
    }
  }

  return vulnToDeps;
}

/**
 * Fetch CVE advisories for a repository from OSV.dev. Returns advisories (may
 * be empty) and the detected PRIMARY ecosystem string. Never throws: OSV is
 * supplementary. ecosystem is null only on a top-level unexpected error;
 * otherwise the primary ecosystem string is always returned even when
 * unsupported or when advisories is empty.
 *
 * Every supported ecosystem with a manifest in the repo is queried (not only
 * the primary one), each with its own OSV ecosystem name, and each advisory
 * carries the ecosystem of the dependency it was found for. The primary
 * ecosystem is only the label stored on the scan row. Request volume stays
 * bounded: deps are batched per ecosystem (<=1000 per request) and vuln
 * details are fetched once per vuln id across all ecosystems.
 *
 * An empty result is "read, nothing found" only when every read succeeded. A
 * failed manifest read, OSV request or vulnerability lookup still returns what
 * was found but is reported through `noteDegraded` (lib/scan/degraded.ts), so
 * a scanner that tracks degraded sources does not count the run as a success.
 * A failure in a secondary ecosystem is reported under a label naming it.
 *
 * `phpDependencies` are the PHP entries collected for OSV, whatever OSV then
 * answered, for the Packagist lookup (lib/cve/packagist.ts); absent when the
 * repository has none or they were not collected.
 */
export async function fetchOsvAdvisories(
  accessToken: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<{
  advisories: GitHubAdvisory[];
  ecosystem: string | null;
  phpDependencies?: Array<{ name: string; version: string }>;
}> {
  let phpDependencies: DepEntry[] | undefined;
  try {
    // 1. Detect ecosystems
    const ecosystemInfo = await detectEcosystem(accessToken, owner, repo, branch);
    const eco = ecosystemInfo.ecosystem;

    const targets = osvScanTargets(ecosystemInfo);
    if (targets.length === 0) {
      return { advisories: [], ecosystem: eco };
    }

    // 2. Per ecosystem: collect deps (manifest-only, no registry lookups) and
    //    batch-query OSV. A failure in one ecosystem degrades that ecosystem only.
    const octokit = createGitHubClient(accessToken);
    const groups: Array<{ target: OsvScanTarget; vulnToDeps: Map<string, DepEntry[]> }> = [];

    for (const target of targets) {
      const tag = target.eco === eco ? '' : ` (${target.eco})`;
      let deps: DepEntry[];
      try {
        deps = await collectDeps(
          target.eco,
          octokit,
          owner,
          repo,
          target.manifestPaths,
          ecosystemInfo.observedLockfilePaths,
          ecosystemInfo.observedTreeFacts,
        );
      } catch (err) {
        console.warn(`[osv] dep collection failed${tag}:`, err);
        noteDegraded(`OSV dependency collection${tag}`, err);
        continue;
      }
      // The cut sits behind everything `collectDeps` needs the full list for
      // (narrow override, lockfile maps, repo-local names), see entry-cap.ts.
      deps = capDependencyEntries(deps, target.eco);
      if (deps.length === 0) continue;
      if (target.eco === 'php') phpDependencies = deps;

      try {
        const vulnToDeps = await queryOsvBatches(deps, target.osvEco, tag);
        if (vulnToDeps.size > 0) groups.push({ target, vulnToDeps });
      } catch (err) {
        // An answer the batch reading cannot take: the later ecosystems are
        // still collected and asked about.
        console.warn(`[osv] querybatch answer not readable${tag}:`, err);
        noteDegraded(`OSV querybatch${tag}`, err);
      }
    }

    if (groups.length === 0) return { advisories: [], ecosystem: eco, phpDependencies };

    // 3. Fetch full vuln details with bounded concurrency, once per vuln id
    const vulnIds = [...new Set(groups.flatMap((g) => [...g.vulnToDeps.keys()]))];
    const vulnDetails = new Map<string, OsvVuln>();

    await withConcurrency(vulnIds, CONCURRENCY, async (id) => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const resp = await fetch(
          `https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`,
          { signal: controller.signal },
        );
        clearTimeout(timeoutId);
        if (!resp.ok) {
          console.warn(`[osv] failed to fetch vuln ${id}: ${resp.status}`);
          noteDegraded('OSV vulnerability detail', `HTTP ${resp.status}`);
          return;
        }
        const vuln = (await resp.json()) as OsvVuln;
        vulnDetails.set(id, vuln);
      } catch (err) {
        clearTimeout(timeoutId);
        console.warn(`[osv] failed to fetch vuln ${id}:`, err);
        noteDegraded('OSV vulnerability detail', err);
        // On abort/timeout, skip this vuln (treated as not found)
      }
    });

    // 4. Build one GitHubAdvisory per (vuln, affected dep), with the ecosystem
    //    the dep was queried under
    const advisories: GitHubAdvisory[] = [];
    for (const { target, vulnToDeps } of groups) {
      for (const [vulnId, affectedDeps] of vulnToDeps) {
        const vuln = vulnDetails.get(vulnId);
        if (!vuln) continue;

        const { ghsaId, cveId } = extractAliases(vuln);
        const severity = mapOsvSeverity(vuln);
        const summary =
          vuln.summary ??
          (vuln.details ? vuln.details.slice(0, 200) : vulnId);
        const publishedAt = vuln.published ? new Date(vuln.published) : null;
        // Only an http(s) ADVISORY reference is usable as the advisory link; a
        // rejected one falls back to the osv.dev link, as when no ADVISORY
        // reference exists at all.
        const url =
          safeHttpUrl(vuln.references?.find((r) => r.type === 'ADVISORY')?.url) ??
          `https://osv.dev/vulnerability/${vulnId}`;

        for (const dep of affectedDeps) {
          const { vulnerableRange, fixedVersion } = extractVulnRangeInfo(
            vuln,
            dep.name,
            target.osvEco,
            dep.version,
          );
          advisories.push({
            ghsaId,
            cveId,
            severity,
            summary,
            packageName: dep.name,
            ecosystem: target.eco,
            vulnerableRange,
            fixedVersion,
            publishedAt,
            url,
            source: 'osv',
          });
        }
      }
    }

    return { advisories, ecosystem: eco, phpDependencies };
  } catch (err) {
    console.warn('[osv] unexpected error in fetchOsvAdvisories:', err);
    noteDegraded('OSV scan', err);
    return { advisories: [], ecosystem: null, phpDependencies };
  }
}
