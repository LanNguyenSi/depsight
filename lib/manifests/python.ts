import { fetchManifestContents, type Octokit } from '@/lib/manifest-discovery';
import { createDeclarationBudget, textFits } from '@/lib/scan/work-budget';

export interface ParsedPyDep {
  name: string;
  version: string;
}

// ---- Python name normalization (PEP 503) ------------------------------------

/**
 * Normalize a Python package name to its PEP 503 canonical form: lowercase with
 * runs of `_`, `.`, or `-` collapsed to a single `-`. Applied when building and
 * looking up lockfile resolution keys so that `my_package` and `my-package`
 * resolve to the same entry.
 *
 * Pure function — exported for testing.
 */
export function normalizePythonPackageName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

// ---- Python lockfile version comparison -------------------------------------

// Simple numeric version comparison. Lockfile versions are exact (no range
// operators), so a triple-integer comparison is correct. A version is read into
// its triple once, when its block is read; comparing the texts read both again
// for every block of the same package.
type PyVersionTriple = [number, number, number];

function pyVersionTriple(version: string): PyVersionTriple {
  const m = version.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return [0, 0, 0];
  return [Number(m[1] ?? 0), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

function pyTripleIsLower(pa: PyVersionTriple, pb: PyVersionTriple): boolean {
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return false;
}

// ---- Python lockfile resolver -----------------------------------------------

/**
 * Discover the `uv.lock` and `poetry.lock` paths that should be fetched for a
 * given set of Python manifest paths. Always probes the repo-root lockfiles;
 * also probes co-located lockfiles next to each discovered manifest.
 *
 * Pure function — exported for testing.
 */
export function discoverPythonLockfilePaths(manifestPaths: string[]): string[] {
  const lockPathSet = new Set<string>();
  // Always probe repo root
  lockPathSet.add('uv.lock');
  lockPathSet.add('poetry.lock');
  for (const p of manifestPaths) {
    const dir = p.split('/').slice(0, -1).join('/');
    if (dir) {
      // Co-located lockfiles for non-root manifests
      lockPathSet.add(`${dir}/uv.lock`);
      lockPathSet.add(`${dir}/poetry.lock`);
    }
    // dir === '' means the manifest is at the root — already probed above
  }
  return [...lockPathSet];
}

/**
 * Parse a list of `uv.lock` or `poetry.lock` content strings (both share the
 * same `[[package]]` TOML block structure) and return a flat
 * `normalizedPackageName → resolvedVersion` map.
 *
 * Each `[[package]]` block must contain both `name = "..."` and
 * `version = "..."` fields to be included; partial or malformed blocks are
 * silently skipped. Names are stored in PEP 503 canonical form (see
 * `normalizePythonPackageName`) so `my_package` and `my-package` resolve to
 * the same entry.
 *
 * For a package that appears in multiple entries (e.g. across two lockfiles),
 * the LOWEST resolved version is kept — security-conservative. (The npm
 * lockfile parser kept the lowest too, and now drops a name whose entries
 * disagree instead; the python parser keeps lowest-wins deliberately, its
 * multi-lockfile ambiguity surface is narrower. See the shared-helpers banner
 * above `LockfileResolutions` in
 * `lib/manifest-discovery.ts` for that drop-on-disagreement rule and the
 * `ambiguous` last-resort fallback this parser does not participate in.)
 *
 * A block whose name or version is over the text limits (`textFits`) counts as
 * not there, and the scan is noted as degraded.
 *
 * Pure function — exported for testing.
 */
export function parsePythonLockfileContents(contentsList: string[]): Map<string, string> {
  const resolved = new Map<string, string>();
  const triples = new Map<string, PyVersionTriple>();

  const updateIfLower = (name: string, version: string): void => {
    if (!textFits('python', 'name', name) || !textFits('python', 'version', version)) return;
    if (!/\d/.test(version)) return; // skip non-concrete placeholders
    const normalized = normalizePythonPackageName(name);
    const triple = pyVersionTriple(version);
    const existing = triples.get(normalized);
    if (!existing || pyTripleIsLower(triple, existing)) {
      resolved.set(normalized, version);
      triples.set(normalized, triple);
    }
  };

  for (const content of contentsList) {
    const lines = content.split('\n');
    const budget = createDeclarationBudget('python');
    let inBlock = false;
    let blockName: string | null = null;
    let blockVersion: string | null = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (line === '[[package]]') {
        // Commit the previous block if it has both required fields
        if (inBlock && blockName !== null && blockVersion !== null) {
          updateIfLower(blockName, blockVersion);
        }
        // The block that would start past the budget is not read, nor is the rest.
        if (!budget.take()) {
          inBlock = false;
          blockName = null;
          blockVersion = null;
          break;
        }
        // Start a new block
        inBlock = true;
        blockName = null;
        blockVersion = null;
        continue;
      }

      if (!inBlock) continue;

      // First-match-wins within a block. The main [[package]] table always lists
      // `name` and `version` BEFORE any sub-table ([package.dependencies],
      // [package.source], [metadata], ...). poetry.lock sub-tables can contain a
      // constraint keyed literally `name` or `version` (e.g. a transitive dep
      // `version = ">=2.0"`); a last-match-wins parse would overwrite the block
      // with that garbage and silently hide the package's real vulns. uv.lock
      // inline-table arrays (`{ name = "x" }`) are already protected by the `^`
      // anchor (they start with `{`).
      const nameMatch = /^name\s*=\s*"([^"]+)"/.exec(line);
      if (nameMatch) {
        if (blockName === null) blockName = nameMatch[1];
        continue;
      }

      const versionMatch = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (versionMatch) {
        if (blockVersion === null) blockVersion = versionMatch[1];
      }
    }

    // Commit the final block in this content string
    if (inBlock && blockName !== null && blockVersion !== null) {
      updateIfLower(blockName, blockVersion);
    }
  }

  return resolved;
}

/**
 * Given a list of Python manifest paths, discover and fetch the co-located
 * `uv.lock` / `poetry.lock` files plus the repo root lockfiles. Parse them and
 * return a flat `normalizedPackageName → resolvedVersion` map.
 *
 * Missing or unreadable lockfiles are silently skipped (404-safe). Returns an
 * empty map when no lockfiles are found; the caller must fall back to the
 * manifest-floor behaviour in that case.
 */
export async function fetchPythonLockfileResolutions(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[],
): Promise<Map<string, string>> {
  const lockPaths = discoverPythonLockfilePaths(manifestPaths);
  const fetched = await fetchManifestContents(octokit, owner, repo, lockPaths, 'python');
  if (fetched.length === 0) return new Map<string, string>();
  return parsePythonLockfileContents(fetched.map((f) => f.content));
}

// Conventional root manifests, used when no discovered paths are supplied so a
// direct/defensive call still behaves like the legacy single-root probe.
const DEFAULT_PATHS = ['pyproject.toml', 'requirements.txt'];

/**
 * Parse a pyproject.toml `dependencies` array using simple regex.
 * Handles formats like: "requests>=2.28", "flask==2.3.0", "numpy"
 */
export function parsePyprojectToml(content: string): ParsedPyDep[] {
  const deps: ParsedPyDep[] = [];

  // Find the [project] section's dependencies array: the first `dependencies = [`
  // and the first `]` after it. When that `[` has no `]` after it, no later
  // one has either, so the file has no array to read. (A single regex for the
  // whole array tries every `dependencies = [` against the rest of the file,
  // which takes time quadratic in their number.)
  const open = /\bdependencies\s*=\s*\[/.exec(content);
  if (!open) return deps;
  const start = open.index + open[0].length;
  const end = content.indexOf(']', start);
  if (end === -1) return deps;

  const block = content.slice(start, end);
  const budget = createDeclarationBudget('python');
  // Extract each quoted string from the array
  const entryPattern = /["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = entryPattern.exec(block)) !== null) {
    if (!budget.take()) break;
    const raw = match[1].trim();
    parseDependencySpec(raw, deps);
  }

  return deps;
}

/**
 * Parse requirements.txt lines.
 * Handles: package==1.0.0, package>=1.0.0, package~=1.0.0, package (no version)
 */
export function parseRequirementsTxt(content: string): ParsedPyDep[] {
  const deps: ParsedPyDep[] = [];
  const budget = createDeclarationBudget('python');

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    // Skip comments, empty lines, and options
    if (!line || line.startsWith('#') || line.startsWith('-')) continue;
    if (!budget.take()) break;
    parseDependencySpec(line, deps);
  }

  return deps;
}

function isLineTerminator(c: string): boolean {
  return c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';
}

/**
 * `spec.replace(/\[.*?\]/, '')`: remove the first `[` that has a `]` after it on
 * the same line, up to that `]`. One pass: the regex tries every `[` against
 * the rest of the line, which takes time quadratic in a run of them.
 */
function removeFirstBracketPair(spec: string): string {
  let open = -1;
  for (let i = 0; i < spec.length; i++) {
    const c = spec[i];
    if (c === '[') {
      if (open === -1) open = i;
    } else if (c === ']') {
      if (open !== -1) return spec.slice(0, open) + spec.slice(i + 1);
    } else if (isLineTerminator(c)) {
      open = -1;
    }
  }
  return spec;
}

const NAME_RUN = /[a-zA-Z0-9_.-]+/y;
const SPACE_RUN = /\s*/y;
const OPERATOR_RUN = /[><=!~]+/y;

/**
 * `/^([a-zA-Z0-9_.-]+)\s*(?:[><=!~]+)\s*(.+)$/.exec(spec)` as `[name, rest]`, or
 * null: a name, optional whitespace, a run of operator characters, optional
 * whitespace, and a rest that is not empty and holds no line terminator.
 * Greedy first; when the rest would be empty the whitespace and then the
 * operators give characters back, as the regex does. Each part is one run of a
 * single character class, so the time is linear; the regex backtracks through
 * all splits of the operators and whitespace when a line terminator follows,
 * which takes quadratic time.
 */
function splitNameAndVersion(spec: string): [string, string] | null {
  NAME_RUN.lastIndex = 0;
  const name = NAME_RUN.exec(spec);
  if (!name) return null;
  SPACE_RUN.lastIndex = name[0].length;
  const afterName = SPACE_RUN.exec(spec)![0].length + name[0].length;
  OPERATOR_RUN.lastIndex = afterName;
  const operators = OPERATOR_RUN.exec(spec);
  if (!operators) return null;
  const operatorsEnd = afterName + operators[0].length;
  SPACE_RUN.lastIndex = operatorsEnd;
  const spaceEnd = operatorsEnd + SPACE_RUN.exec(spec)![0].length;
  const lastTerminator = Math.max(
    spec.lastIndexOf('\n'),
    spec.lastIndexOf('\r'),
    spec.lastIndexOf('\u2028'),
    spec.lastIndexOf('\u2029'),
  );
  // The rest starts at the end of the whitespace, or one character earlier
  // when that leaves it empty; it must start after the last line terminator.
  const last = spec.length - 1;
  let restStart = Math.min(spaceEnd, last);
  if (restStart < operatorsEnd) {
    // Nothing follows the operators: give one operator character back (it
    // needs another one in the run to give).
    restStart = operators[0].length > 1 ? operatorsEnd - 1 : -1;
  }
  if (restStart === -1 || restStart <= lastTerminator) return null;
  return [name[0], spec.slice(restStart)];
}

/**
 * Parse a single dependency specifier like "requests>=2.28" into name + version.
 * Strips comparison operators to extract the package name and pinned/minimum version.
 */
function parseDependencySpec(spec: string, deps: ParsedPyDep[]): void {
  // Remove extras like [security] and environment markers like ; python_version >= "3.8"
  const withoutMarkers = spec.split(';')[0].trim();
  const withoutExtras = removeFirstBracketPair(withoutMarkers);

  // Split on version operators: ==, >=, <=, ~=, !=, >, <
  const splitMatch = splitNameAndVersion(withoutExtras);
  if (splitMatch) {
    const name = splitMatch[0].trim();
    // Take only the first version if there are multiple constraints (e.g. ">=1.0,<2.0")
    const versionPart = splitMatch[1].split(',')[0].trim();
    if (declarationFits(name, versionPart)) deps.push({ name, version: versionPart });
  } else {
    // No version specifier
    const name = withoutExtras.trim();
    if (name && declarationFits(name, '')) {
      deps.push({ name, version: '' });
    }
  }
}

/** A declaration with an over-long name or version text is left out, and noted. */
function declarationFits(name: string, version: string): boolean {
  return textFits('python', 'name', name) && textFits('python', 'constraint', version);
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

interface DirManifests {
  pyproject?: string;
  requirements?: string;
}

/**
 * Read every discovered Python manifest (root + monorepo modules) and union
 * their dependencies. Modules are unioned, but WITHIN a single directory
 * pyproject.toml takes precedence over requirements.txt (with a fallback to
 * requirements.txt when pyproject declares no PEP 621 `dependencies` array).
 * This mirrors the legacy single-manifest precedence: a module that ships both
 * a pyproject.toml and a pip-freeze-style requirements.txt is not double-counted
 * with the full transitive tree. Other Python manifest types (setup.py, Pipfile)
 * have no parser and are not fetched, and a requirements.txt is fetched only
 * for a directory whose pyproject.toml is missing, unread or declares nothing:
 * a file no parser reads takes nothing from the content budget of the scan.
 * Deduped by package name with first-seen (root-first) wins.
 *
 * Version collapse: if two modules pin the same package at different versions,
 * the first-seen spec is kept and the others dropped. Per-module version
 * provenance is a deliberate follow-up (see manifest-discovery `unionNpmDeps`).
 */
export async function collectPythonDeps(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<ParsedPyDep[]> {
  const paths = manifestPaths.length > 0 ? manifestPaths : DEFAULT_PATHS;
  const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const pyprojectPaths = paths.filter((path) => baseOf(path) === 'pyproject.toml');
  const requirementsPaths = paths.filter((path) => baseOf(path) === 'requirements.txt');

  // Every pyproject.toml first: what it declares decides whether the
  // requirements.txt beside it is read at all.
  const byDir = new Map<string, DirManifests>();
  const entryOf = (dir: string): DirManifests => {
    let entry = byDir.get(dir);
    if (!entry) {
      entry = {};
      byDir.set(dir, entry);
    }
    return entry;
  };
  const parsedByDir = new Map<string, ParsedPyDep[]>();
  for (const { path, content } of await fetchManifestContents(octokit, owner, repo, pyprojectPaths, 'python')) {
    const dir = dirOf(path);
    const entry = entryOf(dir);
    if (entry.pyproject !== undefined) continue;
    entry.pyproject = content;
    parsedByDir.set(dir, parsePyprojectToml(content));
  }

  // Fall back to requirements.txt only when pyproject is absent or declares
  // no dependencies (legacy precedence, applied per directory).
  const fallbackPaths = requirementsPaths.filter((path) => (parsedByDir.get(dirOf(path)) ?? []).length === 0);
  for (const { path, content } of await fetchManifestContents(octokit, owner, repo, fallbackPaths, 'python')) {
    const dir = dirOf(path);
    const entry = entryOf(dir);
    if (entry.requirements !== undefined) continue;
    entry.requirements = content;
    parsedByDir.set(dir, parseRequirementsTxt(content));
  }

  // Union in the order the directories first appear in the manifest list, so
  // the union stays root-first.
  const byName = new Map<string, ParsedPyDep>();
  const done = new Set<string>();
  for (const path of paths) {
    const base = baseOf(path);
    if (base !== 'pyproject.toml' && base !== 'requirements.txt') continue;
    const dir = dirOf(path);
    if (done.has(dir)) continue;
    done.add(dir);
    for (const dep of parsedByDir.get(dir) ?? []) {
      if (!byName.has(dep.name)) byName.set(dep.name, dep);
    }
  }

  return [...byName.values()];
}
