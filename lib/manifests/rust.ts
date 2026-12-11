import semver from 'semver';
import { fetchManifestContents, type Octokit } from '@/lib/manifest-discovery';
import { knownTreeLockPaths, noteDegraded } from '@/lib/scan/degraded';
import {
  MAX_CONSTRAINT_CHARS,
  createDeclarationBudget,
  noteWorkSpent,
  scanWork,
  spendWork,
  textFits,
  type WorkSteps,
} from '@/lib/scan/work-budget';

export interface CargoDep {
  name: string;
  version: string;
  /**
   * Member dependency declared as `{ workspace = true }`. Its version is
   * resolved from the workspace's `[workspace.dependencies]` table during
   * collection; carries an empty version until then.
   */
  inheritsWorkspace?: boolean;
}

const DEFAULT_PATHS = ['Cargo.toml'];

const CRATES_IO_SOURCES = new Set([
  'registry+https://github.com/rust-lang/crates.io-index',
  'sparse+https://index.crates.io/',
]);

/**
 * Directory levels of a Cargo.toml whose ancestors are searched for a lock and
 * a workspace root, and Cargo.lock files one scan reads. Every level of every
 * manifest is one candidate lock path and one workspace lookup, so without the
 * first limit a path of a thousand levels asks for a thousand locks per
 * manifest. A real crate sits two or three levels deep and a repository holds
 * one lock per workspace. A manifest deeper than the first limit, or one whose
 * own candidates fall past the second, resolves as without a lock (a lock that
 * was not looked at could be the one that governs it), and the scan is noted as
 * degraded.
 */
export const MAX_CARGO_LOCK_DEPTH = 16;
export const MAX_CARGO_LOCK_CANDIDATES = 256;

/**
 * The directories of a manifest path from the repo root ('') down to its own,
 * or null when it sits deeper than `MAX_CARGO_LOCK_DEPTH`. One search per level;
 * splitting the path and joining a prefix per level again costs the path once
 * per level on top.
 */
function manifestDirs(manifestPath: string): string[] | null {
  const dirs = [''];
  let slash = manifestPath.indexOf('/');
  while (slash !== -1) {
    if (dirs.length > MAX_CARGO_LOCK_DEPTH) return null;
    dirs.push(manifestPath.slice(0, slash));
    slash = manifestPath.indexOf('/', slash + 1);
  }
  return dirs;
}

const lockIn = (dir: string): string => (dir === '' ? 'Cargo.lock' : `${dir}/Cargo.lock`);

/**
 * Candidate Cargo.lock paths for a set of Cargo.toml paths: the repo root plus
 * every ancestor directory and the directory of each manifest. Cargo keeps one
 * lockfile at the workspace root, so a member crate's Cargo.toml in a
 * subdirectory resolves against the root (or an enclosing workspace) lock.
 * Probed paths may not exist; the fetch skips the missing ones. A manifest
 * deeper than `MAX_CARGO_LOCK_DEPTH` adds none.
 *
 * Pure function, exported for testing.
 */
export function discoverCargoLockPaths(manifestPaths: string[]): string[] {
  const lockPaths = new Set<string>(['Cargo.lock']);
  for (const p of manifestPaths) {
    const dirs = manifestDirs(p);
    if (dirs === null) continue;
    for (let i = 1; i < dirs.length; i++) lockPaths.add(lockIn(dirs[i]));
  }
  return [...lockPaths];
}

/**
 * Parse a Cargo.lock into the exact crates.io versions it resolves. Each
 * `[[package]]` table carries `name`, `version` and, for anything not local,
 * `source`. Entries are skipped, never guessed, when they cannot be looked up
 * on crates.io:
 *   - no `source` (the workspace's own member crates and `path` dependencies)
 *   - `git+...` sources
 *   - alternate registries (`registry+`/`sparse+` URLs other than crates.io)
 * A crate locked at several versions yields one entry per version.
 */
export function parseCargoLock(content: string): CargoDep[] {
  const deps: CargoDep[] = [];
  let inPackage = false;
  let name: string | null = null;
  let version: string | null = null;
  let source: string | null = null;
  const budget = createDeclarationBudget('rust');

  const flush = () => {
    if (
      inPackage &&
      name &&
      version &&
      source &&
      CRATES_IO_SOURCES.has(source) &&
      // An over-long name or version is not locked at all: nothing can ask for it.
      textFits('rust', 'name', name) &&
      textFits('rust', 'version', version)
    ) {
      deps.push({ name, version });
    }
    name = version = source = null;
  };

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      flush();
      inPackage = line === '[[package]]';
      // The package that would start past the budget is not read, nor is the rest.
      if (inPackage && !budget.take()) {
        inPackage = false;
        break;
      }
      continue;
    }
    if (!inPackage || !line || line.startsWith('#')) continue;
    const kv = /^(name|version|source)\s*=\s*"([^"]*)"/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'name') name = kv[2];
    else if (kv[1] === 'version') version = kv[2];
    else source = kv[2];
  }
  flush();

  return deps;
}

/**
 * What `collectRustDeps` resolves against a lock (per call, that is per scanner
 * run and ecosystem): the characters of the requirements in all, and the
 * comparators of one. A real requirement is a few comparators of a dozen
 * characters (`>=1.2, <2`). No requirement is longer than
 * `MAX_CARGO_REQUIREMENT_CHARS`: the parsers leave a longer one out. `semver`
 * parses a requirement once, in time that grows with its length, which the
 * total bounds. Each test of it against a locked version of the crate repeats
 * once per comparator; that product is what the step budget of the run counts
 * (`MAX_SCAN_WORK_STEPS`), and the comparator limit keeps one requirement from
 * taking the budget of all others. A requirement past a limit is not resolved:
 * the crate keeps the requirement text as its version, as for a requirement no
 * locked version satisfies, and the scan is noted as degraded.
 */
export const MAX_CARGO_REQUIREMENT_CHARS = MAX_CONSTRAINT_CHARS;
export const MAX_CARGO_REQUIREMENTS_TOTAL_CHARS = 300_000;
export const MAX_CARGO_REQUIREMENT_COMPARATORS = 32;

/** A version a Cargo.lock holds for a crate, parsed once when the lock is read. */
interface LockedVersion {
  text: string;
  parsed: semver.SemVer | null;
}

/** The versions one Cargo.lock holds for one crate, in file order, each once. */
interface LockedCrate {
  versions: LockedVersion[];
  seen: Set<string>;
  /** Steps one comparator costs against all of them: one per version, prerelease and build identifier. */
  weight: number;
}

const readLockedVersion = (text: string): LockedVersion => ({ text, parsed: semver.parse(text) });

const weightOf = ({ parsed }: LockedVersion): number =>
  parsed === null ? 1 : 1 + parsed.prerelease.length + parsed.build.length;

/** A plain numeric requirement such as `1`, `1.2`, `1.2.3` or `1.2.3-rc.1`. */
const PLAIN_VERSION = /^\d+(\.\d+){0,2}(-[\w.]+)?(\+[\w.]+)?$/;

/**
 * Pick the locked version that resolves a Cargo.toml requirement. Cargo reads a
 * bare `1.2` as `^1.2` and joins comparators with commas, which npm-style
 * semver ranges spell differently, so the requirement is translated first:
 * plain numeric comparators get a caret, while operators (`=`, `~`, `>=`, ...)
 * and wildcards (`1.2.*`) pass through unchanged. When several locked versions
 * satisfy it the highest wins. An empty requirement or `*` matches every
 * (non-prerelease) locked version, so the highest one is returned. When the
 * requirement cannot be parsed the highest valid locked version is used. When
 * none satisfies it (or nothing is locked) null is returned and the caller
 * keeps the requirement.
 */
export function pickLockedVersion(requirement: string, locked: string[]): string | null {
  if (locked.length === 0) return null;
  return highestLocked(requirementRange(requirement), locked.map(readLockedVersion));
}

/** The range `semver` reads from a Cargo requirement, or null when it reads none. */
function requirementRange(requirement: string): semver.Range | null {
  const cargoReq = requirement
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => (PLAIN_VERSION.test(c) ? `^${c}` : c))
    .join(' ');
  try {
    return new semver.Range(cargoReq && cargoReq !== '*' ? cargoReq : '*');
  } catch {
    return null;
  }
}

/**
 * The highest version of `locked` that `range` admits, or with no range the
 * highest valid one: what `semver.maxSatisfying` and `semver.rsort` answer, in
 * one pass over versions that are already parsed. Both of those parse every
 * version again for each comparison they make, and sorting makes many. Among
 * equal versions the first in the lock wins, as there.
 */
function highestLocked(range: semver.Range | null, locked: LockedVersion[]): string | null {
  let best: LockedVersion | null = null;
  let bestParsed: semver.SemVer | null = null;
  for (const candidate of locked) {
    const { parsed } = candidate;
    if (parsed === null) continue;
    const higher =
      bestParsed === null ||
      (range === null
        ? (parsed.compare(bestParsed) || parsed.compareBuild(bestParsed)) === 1
        : bestParsed.compare(parsed) === -1);
    if (higher && (range === null || range.test(parsed))) {
      best = candidate;
      bestParsed = parsed;
    }
  }
  return best === null ? null : best.text;
}

/**
 * Resolve one requirement against the versions a lock holds for its crate, or
 * null when it stays unresolved: no locked version satisfies it, it has more
 * comparators than `MAX_CARGO_REQUIREMENT_COMPARATORS`, or the run has no steps
 * left for the whole of it (each comparator against each version, and the
 * search for the highest).
 */
function resolveAgainstLock(requirement: string, crate: LockedCrate, work: WorkSteps): string | null {
  const range = requirementRange(requirement);
  const comparators = range === null ? 0 : range.set.reduce((count, alternative) => count + alternative.length, 0);
  if (comparators > MAX_CARGO_REQUIREMENT_COMPARATORS) {
    noteDegraded(
      'rust requirements over the limit',
      `a requirement of more than ${MAX_CARGO_REQUIREMENT_COMPARATORS} comparators was not resolved against Cargo.lock`,
    );
    return null;
  }
  if (!spendWork(work, (comparators + 1) * crate.weight, 'rust')) return null;
  return highestLocked(range, crate.versions);
}

export interface CargoWorkspace {
  members: string[];
  exclude: string[];
}

/**
 * Caps on the `members` and `exclude` patterns of a Cargo.toml `[workspace]`
 * table, mirroring the npm workspace matcher (`MAX_WORKSPACE_PATTERNS` and
 * `MAX_WORKSPACE_PATTERN_CHARS` in `lib/manifest-discovery.ts`). A `[workspace]`
 * whose `members` or `exclude` holds more than `MAX_CARGO_WORKSPACE_PATTERNS`
 * entries, or any entry longer than `MAX_CARGO_WORKSPACE_PATTERN_CHARS`
 * characters, is treated as not modelled: `parseCargoWorkspace` warns once
 * (naming the manifest path and which cap was hit, never the pattern text) and
 * returns null, so `nearestCargoLock` falls back to the nearest-lock walk
 * instead of compiling and matching an unbounded pattern list for every manifest
 * in the scan. Real Cargo workspaces list a handful of short globs, so the caps
 * only bite a hostile `Cargo.toml`.
 */
export const MAX_CARGO_WORKSPACE_PATTERNS = 1000;
export const MAX_CARGO_WORKSPACE_PATTERN_CHARS = 1024;

/**
 * Read the `members` and `exclude` arrays of a Cargo.toml `[workspace]` table.
 * Returns null when the file has no `[workspace]` table, and null for a
 * `[workspace]` that exceeds a cap (`MAX_CARGO_WORKSPACE_PATTERNS` entries per
 * key, or `MAX_CARGO_WORKSPACE_PATTERN_CHARS` characters per entry): that case
 * logs one `console.warn` naming `manifestPath` and the cap hit (never the
 * pattern text), so the caller drops it and `nearestCargoLock` falls back to the
 * nearest-lock walk rather than resolving an unbounded pattern set. Arrays may
 * span lines and carry `#` comments; only quoted string entries are read.
 *
 * Only the exact header `[workspace]` is recognised (not `[ workspace ]`).
 *
 * Exported for testing. Aside from the over-cap warning it is a pure read of
 * `content`.
 */
export function parseCargoWorkspace(content: string, manifestPath?: string): CargoWorkspace | null {
  let inWorkspace = false;
  let found = false;
  let key: 'members' | 'exclude' | null = null;
  const ws: CargoWorkspace = { members: [], exclude: [] };

  for (const rawLine of content.split('\n')) {
    const line = withoutComment(rawLine).trim();
    // An empty line, or one of a comment only, changes nothing in or outside a
    // list. Passed over first: a file can be a million of them.
    if (line === '') continue;
    if (!key && line.startsWith('[')) {
      inWorkspace = line === '[workspace]';
      if (inWorkspace) found = true;
      continue;
    }
    if (!inWorkspace) continue;
    let rest = line;
    if (!key) {
      const start = /^(members|exclude)\s*=\s*\[(.*)$/.exec(line);
      if (!start) continue;
      key = start[1] as 'members' | 'exclude';
      rest = start[2];
    }
    const closed = rest.includes(']');
    const body = closed ? rest.slice(0, rest.indexOf(']')) : rest;
    if (body.includes('"') || body.includes("'")) {
      for (const m of body.matchAll(/"([^"]*)"|'([^']*)'/g)) ws[key].push(m[1] ?? m[2]);
    }
    if (closed) key = null;
  }
  if (!found) return null;
  const over = overWorkspaceCap(ws);
  if (over !== null) {
    console.warn(
      `[depsight] Cargo workspace in ${manifestPath ?? '(unknown path)'} has ${over}; ` +
        `not modelled, falling back to the nearest Cargo.lock`,
    );
    return null;
  }
  return ws;
}

/**
 * `line.replace(/#.*$/, '')`: the line up to the first `#` that no line
 * terminator follows (`.` does not match one, so a `#` before a `\r` inside the
 * line is not a comment start). One search from the last terminator on; the regex
 * tries every `#` against the rest of the line, which takes quadratic time in a
 * run of them when a terminator ends the line.
 */
function withoutComment(line: string): string {
  if (!line.includes('#')) return line;
  const lastTerminator = Math.max(
    line.lastIndexOf('\n'),
    line.lastIndexOf('\r'),
    line.lastIndexOf('\u2028'),
    line.lastIndexOf('\u2029'),
  );
  const hash = line.indexOf('#', lastTerminator + 1);
  return hash === -1 ? line : line.slice(0, hash);
}

/**
 * Which `parseCargoWorkspace` cap `ws` exceeds, as a phrase to name in the
 * warning (no pattern text), or null when it fits within all caps.
 */
function overWorkspaceCap(ws: CargoWorkspace): string | null {
  if (ws.members.length > MAX_CARGO_WORKSPACE_PATTERNS) {
    return `more than ${MAX_CARGO_WORKSPACE_PATTERNS} members patterns`;
  }
  if (ws.exclude.length > MAX_CARGO_WORKSPACE_PATTERNS) {
    return `more than ${MAX_CARGO_WORKSPACE_PATTERNS} exclude patterns`;
  }
  if (ws.members.some((p) => p.length > MAX_CARGO_WORKSPACE_PATTERN_CHARS)) {
    return `a members pattern longer than ${MAX_CARGO_WORKSPACE_PATTERN_CHARS} characters`;
  }
  if (ws.exclude.some((p) => p.length > MAX_CARGO_WORKSPACE_PATTERN_CHARS)) {
    return `an exclude pattern longer than ${MAX_CARGO_WORKSPACE_PATTERN_CHARS} characters`;
  }
  return null;
}

/**
 * Member globs built by `compileWorkspace`, one per `members` pattern and
 * workspace object. Exported so a test can show the compile-once property (each
 * pattern compiles at most once per workspace object); production logic never
 * reads it.
 */
export const cargoMemberGlobCompiles = { count: 0 };

/** `pattern` without a leading `./` and without trailing `/`. */
function normalizeGlob(pattern: string): string {
  const start = pattern.startsWith('./') ? 2 : 0;
  let end = pattern.length;
  // A loop, not `replace(/\/+$/, '')`: that regex retries every `/` of a run
  // against the end of the text and takes quadratic time.
  while (end > start && pattern.charCodeAt(end - 1) === 47) end--;
  return pattern.slice(start, end);
}

/**
 * Does `text` (no `/` in it) match `pattern` (no `/` in it) with `*` for any
 * run of characters and `?` for one character, everything else literal? The
 * two-pointer match: a `*` is remembered and, on a mismatch, grows by one
 * character. Linear in the sum of the lengths for ordinary patterns and at most
 * their product, where a regex of the same pattern backtracks without bound
 * (a few `*` between literals take exponential time). Each loop turn is one
 * step of `work`, the step budget of the scanner run; false once it is spent.
 * `pattern` holds no two `*` in a row (`compileWorkspace` joins a run of them,
 * which matches what one does), so at most one is left when the text ends.
 */
function matchGlobSegment(pattern: string, text: string, work: WorkSteps): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (--work.remaining < 0) return false;
    if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  if (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

interface CompiledWorkspace {
  /** Normalized `members` without `*` or `?`: matched by equality. */
  literals: Set<string>;
  /** Normalized `members` with `*` or `?`, split into path segments. */
  globs: string[][];
  /** Normalized `members` that name a directory exactly (no `*`, `?` or `[`). */
  exact: Set<string>;
  /** Normalized `exclude` entries: each claims its directory and everything below. */
  excludes: Set<string>;
}

// The compiled `members` and `exclude` of a workspace, built at most once per
// workspace object and reused by every `isWorkspaceMember` call for it. A
// WeakMap keeps it off the returned object (so it stays `{ members, exclude }`)
// and drops the cache with the workspace.
const compiledWorkspaces = new WeakMap<CargoWorkspace, CompiledWorkspace>();

function compileWorkspace(ws: CargoWorkspace): CompiledWorkspace {
  let compiled = compiledWorkspaces.get(ws);
  if (compiled === undefined) {
    compiled = {
      literals: new Set(),
      globs: [],
      exact: new Set(),
      excludes: new Set(ws.exclude.map(normalizeGlob)),
    };
    for (const pattern of ws.members) {
      const normalized = normalizeGlob(pattern);
      cargoMemberGlobCompiles.count++;
      if (/[*?]/.test(normalized)) compiled.globs.push(normalized.replace(/\*+/g, '*').split('/'));
      else compiled.literals.add(normalized);
      if (!/[*?[]/.test(pattern)) compiled.exact.add(normalized);
    }
    compiledWorkspaces.set(ws, compiled);
  }
  return compiled;
}

/**
 * Does a `members` entry match `memberDir`? Null when the step budget of the
 * run ended before every pattern was tried: the directory may be a member or
 * not, so the caller must not assign it a lock either way. One step per pattern
 * tried and per character compared.
 */
function matchesAnyMember(compiled: CompiledWorkspace, memberDir: string, work: WorkSteps): boolean | null {
  if (compiled.literals.has(memberDir)) return true;
  if (compiled.globs.length === 0) return false;
  const segments = memberDir.split('/');
  for (const glob of compiled.globs) {
    if (--work.remaining < 0) break;
    if (glob.length !== segments.length) continue;
    if (glob.every((segment, i) => matchGlobSegment(segment, segments[i], work))) return true;
  }
  if (work.remaining >= 0) return false;
  noteWorkSpent('rust');
  return null;
}

/** Is `memberDir`, or a directory above it, an `exclude` entry? One lookup per level. */
function isExcluded(excludes: Set<string>, memberDir: string): boolean {
  if (excludes.size === 0) return false;
  if (excludes.has(memberDir)) return true;
  let slash = memberDir.indexOf('/');
  while (slash !== -1) {
    if (excludes.has(memberDir.slice(0, slash))) return true;
    slash = memberDir.indexOf('/', slash + 1);
  }
  return false;
}

function workspaceMembership(ws: CargoWorkspace, memberDir: string, work: WorkSteps): boolean | null {
  const compiled = compileWorkspace(ws);
  const matched = matchesAnyMember(compiled, memberDir, work);
  if (matched !== true) return matched;
  if (compiled.exact.has(memberDir)) return true;
  return !isExcluded(compiled.excludes, memberDir);
}

/**
 * Whether `memberDir` (relative to the workspace root) is a workspace member,
 * following Cargo: it matches an entry of `members`, and is not excluded. An
 * `exclude` entry is a path prefix, not a glob (`crates` excludes everything
 * under `crates/`), and a non-glob `members` entry that names the directory
 * exactly wins over `exclude`. Supported glob subset in `members`: `*` and `?`
 * inside one path segment (for example `crates/*`), plus exact paths; a
 * leading `./` and a trailing `/` are ignored.
 *
 * The `members` and `exclude` entries are normalized and split once per
 * workspace object and reused across calls, so a workspace read from
 * `parseCargoWorkspace` compiles at most `MAX_CARGO_WORKSPACE_PATTERNS` patterns
 * in total no matter how many manifests resolve against it, and the glob
 * matching work is counted against the step budget of the scanner run
 * (`MAX_SCAN_WORK_STEPS`; a directory the budget ended on counts as no member
 * here, and as undecided in `nearestCargoLock`). `parseCargoWorkspace`
 * enforces those caps and the `MAX_CARGO_WORKSPACE_PATTERN_CHARS` per-pattern
 * length, dropping an over-cap `[workspace]` (with a warning) so
 * `nearestCargoLock` never sees one and falls back to the nearest-lock walk.
 *
 * Not modelled: a `[ workspace ]` header with inner spaces, `package.workspace`
 * pointers, Cargo's implicit membership of path dependencies, `**` as a whole
 * segment (it behaves like `*`), character classes, and a non-glob `members`
 * entry naming a parent directory overriding `exclude` (Cargo allows that).
 */
export function isWorkspaceMember(ws: CargoWorkspace, memberDir: string): boolean {
  return workspaceMembership(ws, memberDir, scanWork()) === true;
}

/**
 * The Cargo.lock that governs a manifest. Cargo resolves every member of a
 * workspace against the lock next to the workspace root and ignores a
 * Cargo.lock inside a member directory. So when an ancestor directory holds a
 * `[workspace]` (from `workspaces`, keyed by root directory, '' for the repo
 * root) that lists or globs the manifest's directory and does not exclude it,
 * that root's lock is returned, or null when the root has none. Otherwise the
 * nearest lockfile walking up from the manifest's directory to the repo root
 * is used (a nested crate outside any workspace keeps its own lock). Returns
 * null when no lock applies. `lockPaths` holds the lock paths that exist.
 *
 * Also null, so that the manifest resolves as without a lock, when the answer
 * is not known: the manifest sits deeper than `MAX_CARGO_LOCK_DEPTH`, or the
 * step budget `work` ended while a workspace above it was being matched (the
 * nearest lock would then be a guess that a member's stale lock could win).
 *
 * Exported for testing; it only reads its arguments and spends steps of `work`.
 */
export function nearestCargoLock(
  manifestPath: string,
  lockPaths: Set<string>,
  workspaces: Map<string, CargoWorkspace> = new Map(),
  work: WorkSteps = scanWork(),
): string | null {
  const dirs = manifestDirs(manifestPath);
  if (dirs === null) return null;
  const depth = dirs.length - 1;
  const ownDir = dirs[depth];

  for (let i = depth - 1; i >= 0; i--) {
    const ws = workspaces.get(dirs[i]);
    if (!ws) continue;
    const member = workspaceMembership(ws, i === 0 ? ownDir : ownDir.slice(dirs[i].length + 1), work);
    if (member === null) return null;
    if (member) {
      const lock = lockIn(dirs[i]);
      return lockPaths.has(lock) ? lock : null;
    }
  }
  for (let i = depth; i >= 0; i--) {
    if (lockPaths.has(lockIn(dirs[i]))) return lockIn(dirs[i]);
  }
  return null;
}

/**
 * Parse a single dependency line into name + version, or null if it is not a
 * versioned dependency. Handles:
 *   serde = "1.0"
 *   serde = { version = "1.0", features = [...] }
 */
function parseDepLine(line: string): CargoDep | null {
  // name = "version"
  const simpleMatch = /^([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"/.exec(line);
  if (simpleMatch) return { name: simpleMatch[1], version: simpleMatch[2] };

  // name = { version = "version", ... }
  const tableMatch = /^([a-zA-Z0-9_-]+)\s*=\s*\{.*?version\s*=\s*"([^"]*)"/.exec(line);
  if (tableMatch) return { name: tableMatch[1], version: tableMatch[2] };

  return null;
}

/** A declaration with an over-long name or requirement is left out, and noted. */
function declarationFits(dep: CargoDep): boolean {
  return textFits('rust', 'name', dep.name) && textFits('rust', 'constraint', dep.version);
}

/**
 * Detect a workspace-inherited dependency line, e.g.
 *   serde = { workspace = true }
 *   serde = { workspace = true, features = ["derive"] }
 *   serde.workspace = true            (dotted-key form)
 * Returns the crate name, or null if the line is not a workspace inherit.
 */
function workspaceInheritName(line: string): string | null {
  // Inline-table form: name = { workspace = true, ... }
  const inline = /^([a-zA-Z0-9_-]+)\s*=\s*\{[^}]*\bworkspace\s*=\s*true\b/.exec(line);
  if (inline) return inline[1];

  // Dotted-key form: name.workspace = true
  const dotted = /^([a-zA-Z0-9_-]+)\.workspace\s*=\s*true\b/.exec(line);
  if (dotted) return dotted[1];

  return null;
}

/**
 * Parse a Cargo.toml file to extract dependencies from `[dependencies]` and
 * `[dev-dependencies]`. Inline-versioned deps carry their version; deps
 * declared as `{ workspace = true }` are returned with `inheritsWorkspace`
 * set and an empty version, to be resolved against the workspace table.
 */
export function parseCargoToml(content: string): CargoDep[] {
  const deps: CargoDep[] = [];
  const budget = createDeclarationBudget('rust');
  let inDepsSection = false;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();

    // Detect section headers
    if (line.startsWith('[')) {
      inDepsSection =
        line === '[dependencies]' ||
        line === '[dev-dependencies]';
      continue;
    }

    if (!inDepsSection || !line || line.startsWith('#')) continue;

    const dep = parseDepLine(line);
    if (dep) {
      if (!budget.take()) break;
      if (declarationFits(dep)) deps.push(dep);
      continue;
    }

    const inheritName = workspaceInheritName(line);
    if (inheritName) {
      if (!budget.take()) break;
      if (textFits('rust', 'name', inheritName)) deps.push({ name: inheritName, version: '', inheritsWorkspace: true });
    }
  }

  return deps;
}

/**
 * Parse the `[workspace.dependencies]` table — the version source of truth for
 * crates that members inherit via `{ workspace = true }`. Same line grammar as
 * a normal dependency section.
 */
export function parseCargoWorkspaceDeps(content: string): CargoDep[] {
  const deps: CargoDep[] = [];
  const budget = createDeclarationBudget('rust');
  let inSection = false;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();

    if (line.startsWith('[')) {
      inSection = line === '[workspace.dependencies]';
      continue;
    }

    if (!inSection || !line || line.startsWith('#')) continue;

    const dep = parseDepLine(line);
    if (dep) {
      if (!budget.take()) break;
      if (declarationFits(dep)) deps.push(dep);
    }
  }

  return deps;
}

/**
 * Read every discovered Cargo.toml (workspace root + member crates) and union
 * the crates they DECLARE. Deduped by crate name with first-seen (root-first)
 * wins. A virtual workspace root (only `[workspace]`, no `[dependencies]`)
 * contributes nothing of its own. Pure path-only `{ path = "../x" }` member
 * deps carry no version and are skipped by the parser.
 *
 * Workspace dependency inheritance is resolved: versions declared once in a
 * `[workspace.dependencies]` table are applied to member crates that opt in via
 * `serde = { workspace = true }`. An inherited dep whose name is absent from the
 * workspace table keeps an empty version (surfaced as UNKNOWN downstream) rather
 * than being dropped. Resolution only spans the discovered manifests; it does
 * not chase a workspace root outside the repo.
 *
 * Cargo.lock only sharpens the version of a declared crate: each manifest is
 * resolved against the lock of its workspace root when an ancestor `[workspace]`
 * lists it as a member (a stale Cargo.lock inside the member is ignored, as
 * Cargo does), otherwise against its nearest Cargo.lock (its own directory
 * first, then each ancestor up to the repo root), never against an unrelated
 * lock elsewhere in the tree, and a declared crate's requirement is replaced by the locked
 * version in that lock that satisfies it (highest on several matches). Crates
 * present only in the lock (transitive dependencies), and workspace-local, git
 * and alternate-registry packages, are never added.
 */
export async function collectRustDeps(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<CargoDep[]> {
  const paths = manifestPaths.length > 0 ? manifestPaths : DEFAULT_PATHS;
  const contents = await fetchManifestContents(octokit, owner, repo, paths, 'rust');

  // Pass 1: collect the workspace dependency versions (the table is usually in
  // the workspace root, but is gathered from every manifest defensively).
  const workspaceVersions = new Map<string, string>();
  for (const { content } of contents) {
    for (const dep of parseCargoWorkspaceDeps(content)) {
      if (!workspaceVersions.has(dep.name)) workspaceVersions.set(dep.name, dep.version);
    }
  }

  // Locked versions per crate name, kept separately for every lockfile found.
  // The candidates are the locks the git tree holds when the run saw all of it,
  // and every directory at or above a manifest otherwise; the first
  // `MAX_CARGO_LOCK_CANDIDATES` of them are read.
  const lockedByLock = new Map<string, Map<string, LockedCrate>>();
  const treeLocks = knownTreeLockPaths();
  const candidates = discoverCargoLockPaths(contents.map((c) => c.path)).filter(
    (candidate) => treeLocks === null || treeLocks.has(candidate),
  );
  const unread = new Set(candidates.slice(MAX_CARGO_LOCK_CANDIDATES));
  const lockContents = await fetchManifestContents(
    octokit,
    owner,
    repo,
    candidates.slice(0, MAX_CARGO_LOCK_CANDIDATES),
    'rust',
  );
  for (const { path, content } of lockContents) {
    const locked = new Map<string, LockedCrate>();
    for (const dep of parseCargoLock(content)) {
      let crate = locked.get(dep.name);
      if (crate === undefined) {
        crate = { versions: [], seen: new Set(), weight: 0 };
        locked.set(dep.name, crate);
      }
      if (crate.seen.has(dep.version)) continue;
      crate.seen.add(dep.version);
      const version = readLockedVersion(dep.version);
      crate.versions.push(version);
      crate.weight += weightOf(version);
    }
    lockedByLock.set(path, locked);
  }
  const lockPaths = new Set(lockedByLock.keys());
  const workspaces = new Map<string, CargoWorkspace>();
  for (const { path, content } of contents) {
    const ws = parseCargoWorkspace(content, path);
    if (ws) workspaces.set(path.slice(0, Math.max(0, path.lastIndexOf('/'))), ws);
  }
  const work = scanWork();
  // The lock that governs a manifest, or null when none does or none can be
  // named: see `MAX_CARGO_LOCK_DEPTH` and `nearestCargoLock`.
  const governingLock = (path: string): string | null => {
    const dirs = manifestDirs(path);
    if (dirs === null || (unread.size > 0 && dirs.some((dir) => unread.has(lockIn(dir))))) {
      noteDegraded(
        'rust lockfiles over the limit',
        `a manifest more than ${MAX_CARGO_LOCK_DEPTH} directories deep, or with a Cargo.lock past the first ${MAX_CARGO_LOCK_CANDIDATES}, was resolved without one`,
      );
      return null;
    }
    return nearestCargoLock(path, lockPaths, workspaces, work);
  };

  // Pass 2: union member deps, resolving workspace-inherited versions, then
  // replacing each requirement by the version the lockfile resolved it to.
  const byName = new Map<string, CargoDep>();
  let requirementChars = 0;
  const mayResolve = (requirement: string): boolean => {
    if (requirementChars + requirement.length > MAX_CARGO_REQUIREMENTS_TOTAL_CHARS) {
      noteDegraded(
        'rust requirements over the limit',
        `requirements past ${MAX_CARGO_REQUIREMENTS_TOTAL_CHARS} characters in all were not resolved against Cargo.lock`,
      );
      return false;
    }
    requirementChars += requirement.length;
    return true;
  };
  for (const { path, content } of contents) {
    const lockPath = governingLock(path);
    const locked = lockPath === null ? undefined : lockedByLock.get(lockPath);
    for (const dep of parseCargoToml(content)) {
      if (byName.has(dep.name)) continue;
      const requirement = dep.inheritsWorkspace
        ? (workspaceVersions.get(dep.name) ?? '')
        : dep.version;
      // A crate the lock does not hold asks nothing of it and uses none of the limits.
      const crate = locked?.get(dep.name);
      const exact = crate !== undefined && mayResolve(requirement) ? resolveAgainstLock(requirement, crate, work) : null;
      byName.set(dep.name, { name: dep.name, version: exact ?? requirement });
    }
  }

  return [...byName.values()];
}
