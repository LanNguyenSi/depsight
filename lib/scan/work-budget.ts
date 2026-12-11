// Upper bounds on the content one scan reads and on the declarations it parses.
//
// The entry cap (`entry-cap.ts`) bounds how many dependency entries a scan
// processes, after the parsers have run. It bounds nothing about the work inside
// them. A manifest or lockfile of a tracked repository is arbitrary text of a
// size GitHub allows (a file up to 1 MB through the default contents type, and
// a composer.lock up to 100 MB through the raw type), up to 100 manifests per
// ecosystem and six ecosystems, read by three scanners. The limits below keep
// the parsing time of everything one scanner run reads to a small, known
// multiple of the time a linear parser needs per byte.
//
// Measured on the parsers as they are (Node, one core, a host under load):
// every input shape tried that the limits admit parsed in under 0.5 seconds per
// file of 1 MB, and 16 MiB of such files, in one file or spread over 100, took
// under 1.5 seconds per scanner run and ecosystem. A composer.lock of 8 MiB
// parsed in under 0.4 seconds (about 0.1 second when it holds ordinary
// packages). A manifest is hand-written text of a few kilobytes, and only a
// generated lock reaches into the megabytes.
//
// A file over a byte limit is never parsed and never cut: a cut file would read
// as a valid file with fewer entries. It counts as a file that could not be
// read (`fetchManifestContents`, `fetchComposerLocks`): it adds nothing, the
// lock-based resolutions and the narrow npm override treat it as absent, and
// the scan is noted as degraded so that the entries missing from the result are
// not read as fixed. The notes name the ecosystem and the limit, never a path
// or a package name: both are repository content.
import { chargeScanContent, noteDegraded } from './degraded';

/**
 * Bytes of one manifest or lockfile a scan reads. This is the size GitHub's
 * default contents type serves (it answers an empty body above 1 MB, which the
 * readers already see as an empty file), so it only bites a body that arrives in
 * full from another source.
 */
export const MAX_MANIFEST_FILE_BYTES = 1_048_576;

/**
 * Bytes of one composer.lock. The raw media type delivers a lock up to 100 MB,
 * and a generated lock of a large application can pass a megabyte, so it is the
 * one file kind that legitimately exceeds `MAX_MANIFEST_FILE_BYTES`. Eight times the
 * ordinary limit leaves room for a lock of a large application and keeps the parse of
 * a file of the worst shape tried under 0.4 seconds.
 */
export const MAX_COMPOSER_LOCK_BYTES = 8 * 1_048_576;

/**
 * Bytes of manifest and lockfile content one scanner run takes in over all
 * ecosystems. The manifest cap alone allows 100 manifests per ecosystem, six
 * ecosystems, and a lockfile beside each. Sixteen megabytes is room for a
 * monorepo of a hundred packages with their locks several times over and costs at most 1.5 seconds of parsing
 * in the worst shape tried.
 */
export const MAX_SCAN_CONTENT_BYTES = 16 * 1_048_576;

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
 * ecosystem and the limit that stopped it. Returns true, and counts the bytes
 * against the run, otherwise. Outside a scanner run only the file limit applies.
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
 * ecosystem and the limit.
 */
export interface DeclarationBudget {
  take(): boolean;
}

export function createDeclarationBudget(ecosystem: string): DeclarationBudget {
  let taken = 0;
  return {
    take() {
      if (taken < MAX_FILE_DECLARATIONS) {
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
 * `declarations` itself when it is within the limit.
 */
export function capFileDeclarations<T>(ecosystem: string, declarations: T[]): T[] {
  if (declarations.length <= MAX_FILE_DECLARATIONS) return declarations;
  noteDeclarationsOver(ecosystem);
  return declarations.slice(0, MAX_FILE_DECLARATIONS);
}
