import { fetchManifestContents, type Octokit } from '@/lib/manifest-discovery';
import { isNothingThere, noteDegraded } from '@/lib/scan/degraded';
import {
  MAX_COMPOSER_JSON_CONTAINERS,
  MAX_COMPOSER_JSON_MEMBERS,
  MAX_COMPOSER_LOCK_BYTES,
  MAX_JSON_CONTAINERS_PER_FILE,
  MAX_JSON_MEMBERS_PER_FILE,
  admitFileContent,
  capFileDeclarations,
  createDeclarationBudget,
  jsonStructureFits,
  noteScanContentFull,
  scanContentHasRoom,
  textFits,
} from '@/lib/scan/work-budget';

export interface ComposerDep {
  name: string;
  version: string;
}

const DEFAULT_PATHS = ['composer.json'];

/**
 * The `require` entries of a parsed composer.json that may leave the parser,
 * each constraint as text. An entry with an over-long name or constraint, or
 * with an array or object in place of the constraint, is left out and noted
 * (`textFits`); `String` of a nested array takes its depth times its length and
 * overflows the stack on a deep one. A number or boolean in place of a
 * constraint is read as its text, as before. php and ext-* are skipped.
 */
function requireEntries(require: object): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [name, constraint] of capFileDeclarations('php', Object.entries(require))) {
    if (name === 'php' || name.startsWith('ext-')) continue;
    if (!textFits('php', 'name', name) || !textFits('php', 'constraint', constraint)) continue;
    out.push([name, String(constraint)]);
  }
  return out;
}

/**
 * Parse composer.json to extract production dependencies.
 * Skips `php` and `ext-*` entries (PHP extensions, not packages).
 * A file whose JSON structure is over the parse limits (`jsonStructureFits`,
 * which notes the scan as degraded) is read as the malformed file it is not.
 */
export function parseComposerJson(content: string): ComposerDep[] {
  const deps: ComposerDep[] = [];
  if (!jsonStructureFits('php', content, MAX_JSON_CONTAINERS_PER_FILE, MAX_JSON_MEMBERS_PER_FILE)) return deps;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return deps;
  }

  const require = parsed.require as Record<string, string> | undefined;
  if (!require || typeof require !== 'object') return deps;

  for (const [name, version] of requireEntries(require)) {
    // Clean version constraint: strip ^, ~, >=, etc. to get base version
    const cleanVersion = version.replace(/^[^0-9]*/, '').split(',')[0].trim();
    deps.push({ name, version: cleanVersion });
  }

  return deps;
}

/**
 * Read every discovered composer.json (root + monorepo packages) and union
 * their `require` dependencies. Deduped by package name with first-seen
 * (root-first) wins.
 */
export async function collectPhpDeps(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<ComposerDep[]> {
  const paths = manifestPaths.length > 0 ? manifestPaths : DEFAULT_PATHS;
  const contents = await fetchManifestContents(octokit, owner, repo, paths, 'php');

  const byName = new Map<string, ComposerDep>();
  for (const { content } of contents) {
    for (const dep of parseComposerJson(content)) {
      if (!byName.has(dep.name)) byName.set(dep.name, dep);
    }
  }

  return [...byName.values()];
}

// ---- Resolved versions (composer.lock) ---------------------------------------

/**
 * Reduce a composer version constraint to the one version OSV is asked about:
 * an `@<stability>` suffix is dropped from every term (an `as <alias>` falls
 * away with the first term), then the first
 * alternative of an `||`/`|` list, the first term of an AND list (space or
 * comma, whitespace after the operator allowed), its operator stripped, and a
 * wildcard segment (`.*`, `.x`) read as `.0` (`6.4.*` gives `6.4.0`). A `-dev`
 * suffix is dropped after `^`, `~` or `>=` (`^1.2-dev` gives `1.2`).
 * Returns '' when no release version is left: `*`, a `dev-` branch, a `-dev`
 * branch alias (`1.0.x-dev`, `1.2-dev`), and a first term that gives no lower
 * bound (`<`, `<=`, `!=`, or a strict `>`, which excludes the version it
 * names). The caller drops those.
 */
export function composerConstraintFloor(constraint: string): string {
  // The first alternative is what comes before the first `|`; whitespace in
  // front of it goes with `trim`. (A split on `\s*\|\|?\s*` does the same
  // work in time quadratic in a run of whitespace.)
  const firstBar = constraint.indexOf('|');
  const alternative = (firstBar === -1 ? constraint : constraint.slice(0, firstBar))
    .trim()
    .replace(/@[A-Za-z]+/g, '')
    .replace(/(>=|<=|!=|==|[<>=^~])\s+/g, '$1');
  const term = alternative.split(/[\s,]+/)[0] ?? '';
  if (/^[^0-9a-z]*dev-/i.test(term)) return '';
  // An upper bound, an exclusion or a strict `>` says nothing about the
  // installed version; a strict `>` excludes the version it names.
  if (/^(<|!=|>(?!=))/.test(term)) return '';
  let release = term;
  if (/-dev$/i.test(term)) {
    // `^1.2-dev` allows dev stability from 1.2 on; a bare or `=` version and a
    // wildcard are a branch alias, not a release.
    if (!/^(\^|~|>=)/.test(term)) return '';
    release = term.replace(/-dev$/i, '');
    if (/\.(\*|x)(?=\.|$)/i.test(release)) return '';
  }
  const version = release.replace(/^[^0-9]*/, '').replace(/\.(\*|x)(?=\.|$)/gi, '.0');
  return /\d/.test(version) ? version : '';
}

/** `require` entries of a composer.json as raw constraints; php and ext-* are skipped. */
function parseComposerRequire(content: string): Array<[string, string]> {
  if (!jsonStructureFits('php', content, MAX_JSON_CONTAINERS_PER_FILE, MAX_JSON_MEMBERS_PER_FILE)) return [];
  try {
    const parsed = JSON.parse(content) as { require?: unknown };
    const req = parsed.require;
    if (!req || typeof req !== 'object') return [];
    return requireEntries(req);
  } catch {
    return [];
  }
}

/**
 * Read the composer.lock files in the raw media type. The default contents
 * response is empty (`encoding: "none"`) for a file over 1 MB, which a large
 * lock easily is; the raw type is served up to 100 MB. A missing file is
 * skipped; any other failure is reported as an unreadable file, like
 * `fetchManifestContents` does.
 *
 * A lock over `MAX_COMPOSER_LOCK_BYTES` is dropped as it arrives. The others
 * are taken into the content budget of the scan in the order of `paths`, after
 * their batch has arrived: which lock still fits never depends on which one
 * GitHub answered first. The raw type has no size to ask for first, so a batch
 * is kept small: up to four bodies are in flight at once. A run whose budget
 * has closed (it has taken the whole budget in, or a file of it was refused)
 * asks for no later batch at all (`scanContentHasRoom`), so a closed run
 * downloads no further lock only to refuse it, and notes the limit once.
 */
async function fetchComposerLocks(
  octokit: Octokit,
  owner: string,
  repo: string,
  paths: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const BATCH_SIZE = 4;
  type Body = { bytes: number; text: () => string };
  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    if (!scanContentHasRoom()) {
      // Asking for this batch would pay a request and a decode of up to
      // 8 MiB per lock only to refuse every one of them, so it is not asked
      // for; the note is the one the run makes when it reads no more content.
      noteScanContentFull('php');
      break;
    }
    const bodies = await Promise.all(
      paths.slice(i, i + BATCH_SIZE).map(async (path): Promise<Body | null> => {
        try {
          const resp = await octokit.rest.repos.getContent({
            owner,
            repo,
            path,
            mediaType: { format: 'raw' },
          });
          const data = resp.data as unknown;
          let body: Body | null = null;
          if (typeof data === 'string') {
            body = { bytes: Buffer.byteLength(data, 'utf8'), text: () => data };
          } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            // A raw response can arrive as bytes (an ArrayBuffer or a Buffer/Uint8Array).
            body = { bytes: data.byteLength, text: () => new TextDecoder('utf-8').decode(data) };
          }
          // The size is checked before the text is decoded or kept, so a file
          // over the limit is never turned into a string. This call only notes
          // and refuses: nothing is counted for a file over its own limit.
          if (body !== null && body.bytes > MAX_COMPOSER_LOCK_BYTES) {
            admitFileContent('php', body.bytes, MAX_COMPOSER_LOCK_BYTES);
            return null;
          }
          return body;
        } catch (err) {
          if (!isNothingThere(err)) noteDegraded('GitHub file read', err);
          return null;
        }
      }),
    );
    bodies.forEach((body, at) => {
      if (body !== null && admitFileContent('php', body.bytes, MAX_COMPOSER_LOCK_BYTES)) {
        out.set(paths[i + at], body.text());
      }
    });
  }
  return out;
}

/**
 * Parse a composer.lock into `name -> installed version` over `packages` and
 * `packages-dev`. A leading `v` is dropped; a branch version (`dev-main`,
 * `1.x-dev`) is not an installed release and is skipped. A package whose name
 * or version is over the text limits (`textFits`) counts as not locked, and the
 * scan is noted as degraded. Throws when the content is not a JSON object, so
 * the caller can report the lock as unread, and (after noting the scan as
 * degraded) when its JSON structure is over the parse limits
 * (`jsonStructureFits`), which keeps the file unparsed.
 */
export function parseComposerLock(content: string): Map<string, string> {
  if (!jsonStructureFits('php', content, MAX_COMPOSER_JSON_CONTAINERS, MAX_COMPOSER_JSON_MEMBERS)) {
    throw new SyntaxError('composer.lock over the JSON structure limit');
  }
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('composer.lock is not a JSON object');
  }
  const out = new Map<string, string>();
  const lock = parsed as Record<string, unknown>;
  const budget = createDeclarationBudget('php');
  for (const key of ['packages', 'packages-dev']) {
    const list = lock[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list as Array<{ name?: unknown; version?: unknown }>) {
      if (!budget.take()) return out;
      if (typeof entry?.name !== 'string' || typeof entry.version !== 'string') continue;
      if (!textFits('php', 'name', entry.name) || !textFits('php', 'version', entry.version)) continue;
      const version = entry.version.replace(/^v/i, '');
      if (!/^\d/.test(version) || /(^|[-.])dev$/i.test(version)) continue;
      if (!out.has(entry.name)) out.set(entry.name, version);
    }
  }
  return out;
}

/**
 * Dependencies to ask OSV about, for the OSV channel. Per composer.json, the
 * composer.lock beside it (when present) supplies the installed versions: a
 * direct dependency takes its locked version over the constraint floor, and a
 * locked package that composer.json does not list (a transitive one, or a
 * dev one) is added. Without a lock, or when the lock is empty or cannot be
 * parsed (skipped silently, like a malformed npm lockfile), the project falls
 * back to the floors of its `require`. `observedLockPaths` (the composer.lock
 * files a complete tree walk saw) limits the lock reads to files known to
 * exist; null or absent (the walk was truncated or fell back to a root probe)
 * reads the sibling of every composer.json. Entries are deduped by name and
 * version for locked ones and by name (first seen, root first) for floors. A directory holding only a
 * composer.lock is not a manifest and is not read.
 *
 * The manifests are read and counted first, then the locks of the manifests
 * that were read. Each lock is fetched, counted and parsed once, however many
 * composer.json name it (two spellings of the file name in one directory share
 * one lock), and the packages only it lists are added once.
 */
export async function collectPhpDepsResolved(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
  observedLockPaths?: string[] | null,
): Promise<ComposerDep[]> {
  const paths = manifestPaths.length > 0 ? manifestPaths : DEFAULT_PATHS;
  const lockPathOf = (p: string) => p.replace(/composer\.json$/i, 'composer.lock');
  const observed =
    observedLockPaths == null ? null : new Set(observedLockPaths.map((p) => p.toLowerCase()));
  const manifests = await fetchManifestContents(octokit, owner, repo, paths, 'php');
  const lockPaths = new Set(
    manifests.map(({ path }) => lockPathOf(path)).filter((p) => observed == null || observed.has(p.toLowerCase())),
  );
  const lockByPath = await fetchComposerLocks(octokit, owner, repo, [...lockPaths]);

  // Each lock is parsed once, on the first manifest that names it.
  const parsedLocks = new Map<string, Map<string, string> | null>();
  const lockAt = (lockPath: string): Map<string, string> | null => {
    let locked = parsedLocks.get(lockPath);
    if (locked === undefined) {
      locked = null;
      const lockContent = lockByPath.get(lockPath);
      if (lockContent) {
        try {
          locked = parseComposerLock(lockContent);
        } catch {
          // Malformed lock: skipped like a malformed npm lockfile, the floors
          // stand. Not a degraded source, a rescan cannot clear it.
        }
      }
      parsedLocks.set(lockPath, locked);
    }
    return locked;
  };

  // Seen locked entries by name and version, seen floors by name. Lookups by
  // the texts themselves: a joined key per entry would build and hash a new
  // text for every entry of every manifest.
  const seenLocked = new Map<string, Set<string>>();
  const seenFloor = new Set<string>();
  const out: ComposerDep[] = [];
  const addLocked = (name: string, version: string) => {
    let versions = seenLocked.get(name);
    if (versions === undefined) {
      versions = new Set();
      seenLocked.set(name, versions);
    }
    if (versions.has(version)) return;
    versions.add(version);
    out.push({ name, version });
  };
  // Locks whose own packages are in `out` already: a second manifest beside
  // the same lock would add nothing (what it lists itself is added just below).
  const listed = new Set<string>();

  for (const { path, content } of manifests) {
    const lockPath = lockPathOf(path);
    const locked = lockAt(lockPath);

    const direct = new Set<string>();
    for (const [name, constraint] of parseComposerRequire(content)) {
      direct.add(name);
      const lockedVersion = locked?.get(name);
      if (lockedVersion) {
        addLocked(name, lockedVersion);
        continue;
      }
      const floor = composerConstraintFloor(constraint);
      if (floor && !seenFloor.has(name)) {
        seenFloor.add(name);
        out.push({ name, version: floor });
      }
    }
    if (locked && !listed.has(lockPath)) {
      listed.add(lockPath);
      for (const [name, version] of locked) {
        if (!direct.has(name)) addLocked(name, version);
      }
    }
  }

  return out;
}
