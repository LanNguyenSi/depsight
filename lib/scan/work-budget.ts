// Upper bounds on the content one scan reads, on the declarations it parses,
// on the length of the texts a parser hands on, and on the work that pairs two
// lists with each other.
//
// The entry cap (`entry-cap.ts`) bounds how many dependency entries a scan
// processes, after the parsers and the resolution against the locks have run.
// It bounds nothing about the work before that. A manifest or lockfile of a
// tracked repository is arbitrary text of a size GitHub allows (a file up to
// 1 MB through the default contents type, and a composer.lock up to 100 MB
// through the raw type), up to 100 manifests per ecosystem and six ecosystems,
// read by three scanners. Each limit below is for one way that work grows:
//
//   bytes         of a file, of a composer.lock, of all files of a scanner run:
//                 the parsers take time in proportion to them
//   declarations  of a file and of a scanner run: everything after a parser
//                 (lookup tables, dedupe, lock resolution) handles each one again
//   characters    of a name, a version, a version constraint: a text is hashed,
//                 compared and split once for every pair it takes part in
//   containers    of a file and of a scanner run: `JSON.parse` allocates an
//                 object or array per one, several times the bytes it was read
//                 from, so they are counted before the file is parsed
//   members       of a file and of a scanner run: `JSON.parse` keeps the key
//                 text and a property slot for every one, so the same pass
//                 that counts the containers counts the members too
//   steps         of a scanner run, for the work that grows with the product of
//                 two lists (patterns and directories, requirements and locked
//                 versions)
//
// Measured on this code (Node 26, one core, CPU time of one scanner run in a
// process of its own) on input shapes built to be slow, as large as the limits
// admit: 200,000 npm alias declarations took 1.4 seconds, 15 Cargo.toml of
// 1 MiB made of two-character lines 1.1 seconds, and the slowest one, an npm
// workspace of nine members 16 directories deep with 19,800 dependencies each,
// 2.0 seconds. Two shapes of the work behind those numbers, of the kind that
// counted for nothing until now (measured on the npm narrow resolution and the
// tree walk alone, same host): those nine members make 178,200 lookups of their
// declarations in the root lockfile, which cost 0.7 s of CPU while those lookups
// were free of any count and 0.3 s now, the run degraded after about 2,100 of
// them; and ordering the manifests of a git tree that holds 100,000 of them took
// 0.30 s while a comparator split both paths and compared them by locale for
// every one of its comparisons, and 0.13 s now that both are taken once per
// path. These are some shapes on one host: what the limits were sized against,
// no upper bound for a scan. What the limits do not hold is listed at the end
// of this file.
//
// A file over a byte limit is never parsed and never cut: a cut file would read
// as a valid file with fewer entries. It counts as a file that could not be
// read (`fetchManifestContents`, `fetchComposerLocks`): it adds nothing, the
// lock-based resolutions and the narrow npm override treat it as absent, and
// the scan is noted as degraded so that the entries missing from the result are
// not read as fixed. The notes name the ecosystem and the limit, never a path
// or a package name: both are repository content.
import {
  chargeScanContent,
  grantJsonContainers,
  grantJsonMembers,
  grantScanDeclarations,
  hasScanContentRoom,
  noteDegraded,
  scanWorkSteps,
  type WorkSteps,
} from './degraded';

/**
 * Bytes of one manifest or lockfile a scan reads. GitHub's default contents
 * type serves no content for a file over 1 MB (`encoding: "none"`); the readers
 * count that answer as a file over this limit too (`fetchManifestContents`),
 * so a file is turned away the same way whether its body arrived or not.
 */
export const MAX_MANIFEST_FILE_BYTES = 1_048_576;

/**
 * Bytes of one composer.lock. The raw media type delivers a lock up to 100 MB,
 * and a generated lock of a large application can pass a megabyte, so it is the
 * one file kind that legitimately exceeds `MAX_MANIFEST_FILE_BYTES`. Two locks
 * of this size whose object keys are each 16,406 characters long took 0.4
 * seconds to read, the slowest composer.lock shape tried (V8 hashes a string of
 * more than 16,383 characters by its length alone, so `JSON.parse` compares
 * such keys with each other; half the size took a quarter of the time).
 */
export const MAX_COMPOSER_LOCK_BYTES = 8 * 1_048_576;

/**
 * Bytes of manifest and lockfile content one scanner run takes in over all
 * ecosystems. The manifest cap alone allows 100 manifests per ecosystem, six
 * ecosystems, and a lockfile beside each. Sixteen megabytes is sixteen files
 * at the file limit or two composer.lock at theirs. The files are admitted in a
 * fixed order (the manifests of an ecosystem before its locks, each in path
 * order), so the same repository is cut at the same file on every run. A
 * repository with more lock content than this is read up to it and degraded:
 * the declarations whose lock was turned away are queried as declared.
 *
 * A reader that fetches more than one file asks `scanContentHasRoom` first, so
 * a run asks for and decodes nothing further once a file of its has gone past
 * this budget (or once it has taken the whole budget in): the bytes of a file
 * are only known once it has arrived, so the other files of that batch are
 * already in and get refused one after the other, and no later batch is asked
 * for.
 */
export const MAX_SCAN_CONTENT_BYTES = 16 * 1_048_576;

/**
 * Can the current scanner run still take in another file? False once it has
 * taken `MAX_SCAN_CONTENT_BYTES` in, and already once its budget has refused a
 * file: a file that did not fit closes the run even when the count stops short
 * of the limit and a smaller file could still fit (`chargeScanContent`);
 * always true outside a run, which has no budget. A reader asks this before a
 * batch of files so a closed run neither requests nor decodes them.
 */
export function scanContentHasRoom(): boolean {
  return hasScanContentRoom(MAX_SCAN_CONTENT_BYTES);
}

/**
 * Declarations one parser reads from one file: dependencies, locked packages,
 * dependency blocks, requires. Real files list a few hundred (a lockfile of a
 * large application a few thousand). It sits above the entry cap on purpose
 * (`MAX_DEPENDENCY_ENTRIES`): a file between the two limits is read in full and
 * cut by the entry cap, which keeps the order the collectors produce. Past this
 * one the parser stops reading the file, before any lookup table, resolution or
 * dedupe has seen the rest.
 */
export const MAX_FILE_DECLARATIONS = 20_000;

/**
 * Admit one file of `bytes` bytes into the scan: false, with the file to be
 * left unread, when it is over `fileLimit` or would take the run past
 * `MAX_SCAN_CONTENT_BYTES` in all. A refused file is noted as degraded with the
 * ecosystem and the limit that stopped it, and a refusal of the second kind
 * closes the run to further content (`chargeScanContent`). Returns true, and
 * counts the bytes against the run, otherwise. Outside a scanner run only the
 * file limit applies.
 */
export function admitFileContent(ecosystem: string, bytes: number, fileLimit: number): boolean {
  if (bytes > fileLimit) {
    console.warn(`[scan] ${ecosystem} file of ${bytes} bytes over the limit of ${fileLimit}, not read`);
    noteDegraded(`${ecosystem} files over the size limit`, `a file over ${fileLimit} bytes was not read`);
    return false;
  }
  if (!chargeScanContent(bytes, MAX_SCAN_CONTENT_BYTES)) {
    console.warn(`[scan] ${ecosystem} file of ${bytes} bytes past the scan limit of ${MAX_SCAN_CONTENT_BYTES}, not read`);
    noteDegraded(
      `${ecosystem} files over the scan size limit`,
      `a file past ${MAX_SCAN_CONTENT_BYTES} bytes of content in the scan was not read`,
    );
    return false;
  }
  return true;
}

/**
 * Note that the run reads no more content (`scanContentHasRoom` told its
 * reader so): it has taken all of it in, or a file has gone past the budget,
 * which closes the run. The same note as the file the budget turned away, which
 * is what this is: every later file is refused too, and `noteDegraded` keeps
 * one of each reason, so the scan says it once.
 */
export function noteScanContentFull(ecosystem: string): void {
  console.warn(`[scan] the scan limit of ${MAX_SCAN_CONTENT_BYTES} bytes is used up, the rest not read (${ecosystem})`);
  noteDegraded(
    `${ecosystem} files over the scan size limit`,
    `a file past ${MAX_SCAN_CONTENT_BYTES} bytes of content in the scan was not read`,
  );
}

/**
 * Declarations the parsers of one scanner run read in all, over every file and
 * ecosystem: ten files at the file limit. Everything after the parsers handles
 * each declaration several times (lookup tables, dedupe, resolution against the
 * locks, the narrow npm override), so what a run costs grows with their number
 * as well as with the bytes, and the content budget alone admits about a
 * million of the shortest ones. The entry cap keeps `MAX_DEPENDENCY_ENTRIES` of
 * them per ecosystem in the end. Past the limit the parsers read no further
 * declaration, in the fixed order the files are read in, and the scan is noted
 * as degraded.
 */
export const MAX_SCAN_DECLARATIONS = 200_000;

function noteScanDeclarationsOver(ecosystem: string): void {
  console.warn(`[scan] more than ${MAX_SCAN_DECLARATIONS} declarations in the scan, the rest not read (${ecosystem})`);
  noteDegraded(
    `${ecosystem} declarations over the scan limit`,
    `the first ${MAX_SCAN_DECLARATIONS} declarations of the scan were read, the rest was not`,
  );
}

function noteDeclarationsOver(ecosystem: string): void {
  console.warn(`[scan] ${ecosystem} file with more than ${MAX_FILE_DECLARATIONS} declarations, the rest not read`);
  noteDegraded(
    `${ecosystem} declarations over the file limit`,
    `the first ${MAX_FILE_DECLARATIONS} declarations of a file were read, the rest was not`,
  );
}

/**
 * Counts the declarations a parser reads from one file. `take()` is true for
 * each declaration up to `MAX_FILE_DECLARATIONS` and false from the next one on,
 * which is when the parser stops reading the file; that is noted once, with the
 * ecosystem and the limit. It is false as well, and noted with that limit, once
 * the scanner run has read `MAX_SCAN_DECLARATIONS` in all.
 */
export interface DeclarationBudget {
  take(): boolean;
}

export function createDeclarationBudget(ecosystem: string): DeclarationBudget {
  let taken = 0;
  return {
    take() {
      if (taken < MAX_FILE_DECLARATIONS) {
        if (grantScanDeclarations(1, MAX_SCAN_DECLARATIONS) === 0) {
          noteScanDeclarationsOver(ecosystem);
          return false;
        }
        taken++;
        return true;
      }
      if (taken === MAX_FILE_DECLARATIONS) {
        taken++;
        noteDeclarationsOver(ecosystem);
      }
      return false;
    },
  };
}

/**
 * The first `MAX_FILE_DECLARATIONS` of the declarations of an already parsed
 * file (a JSON object or array whose entries are all there is to read). Returns
 * `declarations` itself when it is within the limits: the one of a file, and
 * what the scanner run has left of `MAX_SCAN_DECLARATIONS`.
 */
export function capFileDeclarations<T>(ecosystem: string, declarations: T[]): T[] {
  const withinFile = Math.min(declarations.length, MAX_FILE_DECLARATIONS);
  if (withinFile < declarations.length) noteDeclarationsOver(ecosystem);
  const granted = grantScanDeclarations(withinFile, MAX_SCAN_DECLARATIONS);
  if (granted < withinFile) noteScanDeclarationsOver(ecosystem);
  return granted === declarations.length ? declarations : declarations.slice(0, granted);
}

/**
 * Longest text of each kind a parser hands on: a locked version, a version
 * constraint as a manifest declares it, a package name. A version over 256
 * characters is none `semver` reads; a name and a constraint of a real project
 * are a few dozen characters. A text is compared, hashed, split and joined
 * again by everything after the parser, once per pair it takes part in, so its
 * length multiplies into all the work below; held to these lengths that work
 * is a count of pairs, which the step budget bounds. Workspace patterns have
 * limits of the same size where they are read (`MAX_WORKSPACE_PATTERN_CHARS`,
 * `MAX_CARGO_WORKSPACE_PATTERN_CHARS`), and npm has shorter ones for names
 * (`entry-cap.ts`).
 */
export const MAX_VERSION_CHARS = 256;
export const MAX_CONSTRAINT_CHARS = 1024;
export const MAX_NAME_CHARS = 1024;

export type TextKind = 'name' | 'version' | 'constraint';

const TEXT_KINDS: Record<TextKind, { limit: number; many: string; one: string }> = {
  name: { limit: MAX_NAME_CHARS, many: 'package names', one: 'a name' },
  version: { limit: MAX_VERSION_CHARS, many: 'versions', one: 'a version' },
  constraint: { limit: MAX_CONSTRAINT_CHARS, many: 'version constraints', one: 'a version constraint' },
};

/**
 * May `value`, read from a file of `ecosystem`, leave its parser as a text of
 * `kind`? False for a string over the limit of the kind (or over `limit`, for a
 * reader with a limit of its own) and for an array or object, whose text a later
 * `String` or template would make as long as the file allows and whose nesting
 * can overflow the stack. The caller then leaves the value out (it is never
 * cut: a cut name or version would be another name or version) and the scan is
 * noted as degraded, with the ecosystem, the kind and the limit, never the
 * text. A number, a boolean, null or undefined passes; what they mean is the
 * caller's.
 */
export function textFits(ecosystem: string, kind: TextKind, value: unknown, limit = TEXT_KINDS[kind].limit): boolean {
  const { many, one } = TEXT_KINDS[kind];
  if (typeof value === 'object' && value !== null) {
    noteDegraded(`${ecosystem} ${many}`, `an array or object in place of ${one}, skipped`);
    return false;
  }
  if (typeof value !== 'string' || value.length <= limit) return true;
  noteDegraded(`${ecosystem} ${many}`, `over ${limit} characters, skipped`);
  return false;
}

/**
 * Longest license text a registry hands on, as the license scan stores it.
 * A published license field is arbitrary text (npm once allowed a whole
 * license block as a string, and PyPI accepts free text of any length), and
 * the scan uses it as an object key and stores it twice per entry (the row and
 * the scan's JSON payload; the summary keeps it as a key in memory), so its
 * length multiplies into the key hashing, the dedupe and the payload of every
 * entry that shares it; V8 hashes a string of more than 16,383 characters by
 * its length alone, so equally long texts collide in every object. A real
 * license identifier is a few dozen characters. Past the limit the text is
 * kept truncated, unlike a name or a version, which is never cut: a cut
 * version would be another version, while a cut license text still says which
 * license it spells out. The truncation does not mark the scan as degraded:
 * PyPI's `info.license` routinely carries a whole license text (scipy 55,281
 * characters, matplotlib 74,656), so a note would keep the license scan's
 * success time from ever advancing for every repository that depends on such
 * a package.
 */
export const MAX_LICENSE_TEXT_CHARS = 256;

/**
 * The license text a registry sent, as the scan stores and classifies it: a
 * value that is not a string passes through unchanged (for the caller to
 * reject), a string passes unchanged up to `MAX_LICENSE_TEXT_CHARS`
 * characters, a longer one is trimmed first (so padding never pushes a short
 * identifier out of the bound or changes its classification) and, when it is
 * still longer, cut to the first that many characters without a split
 * surrogate pair (Postgres cannot store a lone surrogate) and without the
 * blanks the cut may leave at its end (so the stored text and the text the
 * classifier reads are the same). Nothing is noted as
 * degraded. Call it where the registry text enters, before any preparation and
 * before the classifier runs, so the stored entry and the summary key see one
 * bounded text.
 */
export function boundedLicenseText(text: string): string {
  if (typeof text !== 'string' || text.length <= MAX_LICENSE_TEXT_CHARS) return text;
  return text.trim().slice(0, MAX_LICENSE_TEXT_CHARS).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/**
 * Steps of pairwise work in one scanner run, over all ecosystems: a workspace
 * pattern tested against a directory (one step per character compared and one
 * per pattern tried), a version requirement tested against a locked version
 * (one step per comparator and prerelease identifier), and the key a workspace
 * member resolves one declaration from looked up in its root's lockfile (one
 * step per character of every key it tries, which is one key per folder above
 * the member). The parsers take time in proportion to the bytes they read; this
 * is the work that grows with the product of two lists instead.
 *
 * The count is of steps, never of time, so the same repository gets the same
 * answer on every host. A run that spends exactly the budget and is done is not
 * degraded. A resolution that would pass it is not started or is abandoned as a
 * whole: it answers as if there were no lock (the declared requirement stays),
 * never with the match found so far, and the scan is noted as degraded.
 */
export const MAX_SCAN_WORK_STEPS = 10_000_000;

export type { WorkSteps };

/** The step counter of the current scanner run (a new one per call outside a run). */
export function scanWork(): WorkSteps {
  return scanWorkSteps(MAX_SCAN_WORK_STEPS);
}

/** Note that `ecosystem` ran out of steps. Says the limit, nothing of the content. */
export function noteWorkSpent(ecosystem: string): void {
  noteDegraded(
    `${ecosystem} work over the scan limit`,
    `matching and version comparison past ${MAX_SCAN_WORK_STEPS} steps in the scan, the rest was left unresolved`,
  );
}

/**
 * Take `steps` from `work`. False, and noted for `ecosystem`, when fewer are
 * left; the counter then stays below zero, so every later call is refused too.
 */
export function spendWork(work: WorkSteps, steps: number, ecosystem: string): boolean {
  if (work.remaining >= steps) {
    work.remaining -= steps;
    return true;
  }
  work.remaining = -1;
  noteWorkSpent(ecosystem);
  return false;
}

/**
 * JSON containers (objects and arrays) of one file up to `MAX_MANIFEST_FILE_BYTES`,
 * counted over the raw text before `JSON.parse`. The byte limit bounds the text
 * a parse reads, not what it allocates: measured on this code, a parsed file
 * keeps between 1 and 28 times its bytes, the worst shape being deeply nested
 * arrays (16 files of 1 MiB of them kept 449 MiB together). Containers are what
 * a parse allocates one object graph node for, so counting them bounds the
 * graph size: this limit sits about four times above the densest legitimate
 * lockfile measured (about 26,000 containers per MiB; an ordinary
 * `package-lock.json` holds about 6 per kilobyte, this repository's own 6.13),
 * while 1 MiB of `[` costs about 524,000 of them.
 */
export const MAX_JSON_CONTAINERS_PER_FILE = 100_000;

/**
 * The same count for one `composer.lock`, scaled with its byte limit (8 files
 * at the manifest limit): the densest legitimate lock at 8 MiB holds about
 * 208,000 containers, and the margin over it is the one `MAX_JSON_CONTAINERS_PER_FILE`
 * keeps over the densest 1 MiB file.
 */
export const MAX_COMPOSER_JSON_CONTAINERS = 800_000;

/**
 * JSON members (object keys, counted as the `:` that separates a key from its
 * value outside string literals, at depth over 0) of one file up to
 * `MAX_MANIFEST_FILE_BYTES`, counted in the same pass as the containers. A
 * file of many distinct keys is one container, so the container limit does not
 * bound its key count: a 1 MiB `package.json` of distinct keys held 187 MiB of
 * heap over sixteen parses, about 8.7 times its bytes per parse, and the run
 * noted nothing. Real lockfiles measured on a sample hold about 18,000 to
 * 28,000 members per MiB (the densest of them is npm/cli's `package-lock.json`
 * at 28,177), and the densest legitimate prepared lock 50,500 of them, so a
 * legitimate file at its byte limit stays below this (50,500 in 1 MiB, well
 * above the real ones). A `:` inside a string literal is not counted, and one
 * at depth 0 (outside any object or array, which is no JSON) either; the
 * members of an object inside an array count, charged once per parse of the
 * file.
 */
export const MAX_JSON_MEMBERS_PER_FILE = 100_000;

/**
 * The same count for one `composer.lock`, scaled with its byte limit as
 * `MAX_COMPOSER_JSON_CONTAINERS` is (8 files at the manifest limit): the
 * densest legitimate lock at 8 MiB holds about 404,000 members, and the
 * margin over it is the one `MAX_JSON_MEMBERS_PER_FILE` keeps over the
 * densest 1 MiB file.
 */
export const MAX_COMPOSER_JSON_MEMBERS = 800_000;

/**
 * JSON nesting depth of one file, counted the same way. `JSON.parse` reads a
 * value at depth d nested inside d others, and real manifests and lockfiles
 * reach depth 5 (root, `packages`, an entry, an edge map); every shape measured
 * was below 10. Past this the file is not parsed.
 */
export const MAX_JSON_NESTING_DEPTH = 256;

/**
 * JSON containers the parsers of one scanner run parse in all, over every file
 * and ecosystem. Every parse allocates again, so a file a run reads twice (a
 * `package-lock.json` read by the repo-wide resolution and by the narrow
 * override, a `package.json` read for its declarations and for the narrow
 * override's copy) is counted twice, once per parse; the memory the second
 * parse holds is the reason it is not counted once. The limit sits below one
 * million: the densest legitimate lock holds about 26,000 containers per MiB,
 * so the 16 MiB a run reads, each parsed twice, come to 16 x 26,000 x 2 =
 * about 832,000. A run over this limit is a run of dense small structures. The
 * count closes on the first refusal, as the content budget does: the file that
 * would pass the limit takes the rest of the run's room, so it is not parsed
 * and neither is any later file with a container.
 */
export const MAX_SCAN_JSON_CONTAINERS = 1_000_000;

/**
 * JSON members the parsers of one scanner run parse in all, over every file
 * and ecosystem, counted and closed on the run the same way
 * `MAX_SCAN_JSON_CONTAINERS` is: every parse counts, so a file a run reads
 * twice is counted twice. The densest legitimate lock measured holds about
 * 50,500 members per MiB, so the 16 MiB a run reads, each parsed twice, come
 * to 16 x 50,500 x 2 = about 1,616,000; the limit sits above that. A run over
 * it is a run of files made of keys.
 */
export const MAX_SCAN_JSON_MEMBERS = 2_000_000;

const JSON_QUOTE = 34;
const JSON_COLON = 58;
const JSON_BACKSLASH = 92;
const JSON_OBJECT_OPEN = 123;
const JSON_ARRAY_OPEN = 91;
const JSON_OBJECT_CLOSE = 125;
const JSON_ARRAY_CLOSE = 93;

function noteJsonContainersOver(ecosystem: string, limit: number): void {
  console.warn(`[scan] ${ecosystem} file with more than ${limit} JSON containers, not read`);
  noteDegraded(
    `${ecosystem} JSON containers over the file limit`,
    `a file with more than ${limit} JSON containers was not read`,
  );
}

function noteJsonDepthOver(ecosystem: string): void {
  console.warn(`[scan] ${ecosystem} file nested deeper than ${MAX_JSON_NESTING_DEPTH} levels, not read`);
  noteDegraded(
    `${ecosystem} nesting over the file limit`,
    `a file nested deeper than ${MAX_JSON_NESTING_DEPTH} levels was not read`,
  );
}

function noteJsonMembersOver(ecosystem: string, limit: number): void {
  console.warn(`[scan] ${ecosystem} file with more than ${limit} JSON members, not read`);
  noteDegraded(
    `${ecosystem} JSON members over the file limit`,
    `a file with more than ${limit} JSON members was not read`,
  );
}

function noteScanJsonContainersOver(ecosystem: string): void {
  console.warn(`[scan] more than ${MAX_SCAN_JSON_CONTAINERS} JSON containers in the scan, the rest not read (${ecosystem})`);
  noteDegraded(
    `${ecosystem} JSON containers over the scan limit`,
    `a file past ${MAX_SCAN_JSON_CONTAINERS} JSON containers of the scan was not read`,
  );
}

function noteScanJsonMembersOver(ecosystem: string): void {
  console.warn(`[scan] more than ${MAX_SCAN_JSON_MEMBERS} JSON members in the scan, the rest not read (${ecosystem})`);
  noteDegraded(
    `${ecosystem} JSON members over the scan limit`,
    `a file past ${MAX_SCAN_JSON_MEMBERS} JSON members of the scan was not read`,
  );
}

/**
 * May `content`, about to be parsed as JSON in a scan of `ecosystem`, be
 * parsed? One pass over the raw text counts the containers outside string
 * literals (a backslash escapes the next character, as in `overlongText` in
 * `lib/manifests/npm-text-limits.ts`), the members (a `:` outside string
 * literals, at depth over 0) and the nesting depth; text that is no JSON can
 * still be counted (the parse that follows turns it away). False, and noted
 * with the ecosystem and the limit, never the file, when the file holds more
 * than `containerLimit` containers or `memberLimit` members, nests deeper than
 * `MAX_JSON_NESTING_DEPTH`, or would take the scanner run past
 * `MAX_SCAN_JSON_CONTAINERS` containers or `MAX_SCAN_JSON_MEMBERS` members;
 * the caller then leaves the file unparsed and unread, like text that is no
 * JSON. A file refused for a scan limit takes the rest of the run's count
 * with it (the count is raised to the limit), so every later file with a
 * container or a member is refused too, the way a file the content budget
 * turned away closes the run's content. Outside a scanner run only the file
 * limits apply (the run has no count to pass).
 */
export function jsonStructureFits(ecosystem: string, content: string, containerLimit: number, memberLimit: number): boolean {
  const end = content.length;
  let containers = 0;
  let members = 0;
  let depth = 0;
  let i = 0;
  while (i < end) {
    const code = content.charCodeAt(i);
    if (code === JSON_QUOTE) {
      // Skip the string literal the way the parser reads it: an escape takes
      // the character after the backslash, however it reads.
      i++;
      while (i < end) {
        const c = content.charCodeAt(i);
        if (c === JSON_QUOTE) break;
        i += c === JSON_BACKSLASH ? 2 : 1;
      }
      i++;
      continue;
    }
    if (code === JSON_OBJECT_OPEN || code === JSON_ARRAY_OPEN) {
      containers++;
      depth++;
      if (depth > MAX_JSON_NESTING_DEPTH) {
        noteJsonDepthOver(ecosystem);
        return false;
      }
      if (containers > containerLimit) {
        noteJsonContainersOver(ecosystem, containerLimit);
        return false;
      }
    } else if (depth > 0 && code === JSON_COLON) {
      members++;
      if (members > memberLimit) {
        noteJsonMembersOver(ecosystem, memberLimit);
        return false;
      }
    } else if (depth > 0 && (code === JSON_OBJECT_CLOSE || code === JSON_ARRAY_CLOSE)) {
      depth--;
    }
    i++;
  }
  if (grantJsonContainers(containers, MAX_SCAN_JSON_CONTAINERS) < containers) {
    noteScanJsonContainersOver(ecosystem);
    return false;
  }
  if (grantJsonMembers(members, MAX_SCAN_JSON_MEMBERS) < members) {
    noteScanJsonMembersOver(ecosystem);
    return false;
  }
  return true;
}

// What the limits above do not hold:
//
//   - Memory. The limits bound the file content a run reads (a run whose
//     content budget refused a file asks for no more file, so its requests and
//     decodes stop there too) and the declarations it keeps. What `JSON.parse`
//     allocates for a file within the byte limit is bounded by the container,
//     member and depth pre-pass: a file that passes them builds at most
//     100,000 containers and 100,000 members (800,000 of each for a
//     `composer.lock`), so an object of many distinct keys no longer passes
//     uncounted - it is the shape that made sixteen 1 MiB `package.json` hold
//     187 MiB of heap with no note (about 8.7 times their bytes per parse).
//     What the pre-pass leaves open within the byte limit is the text of the
//     file itself: long strings and numbers are kept as parsed, and the parse
//     holds several times their bytes, so a file of one long string still
//     costs a multiple of its size to hold.
