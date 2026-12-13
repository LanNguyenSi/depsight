// Where the text of npm files enters the scanners: the length limits of
// `lib/scan/entry-cap.ts`, applied before a repository string can become a key.
//
// Names and versions are checked where a reader takes them from a file, an
// over-long spec inside `NpmSpecReader`, and object keys here, on the raw text,
// because `JSON.parse` interns every key it reads: by the time a parsed file
// could be filtered, the cost of long keys is already paid. A lockfile is held
// to the same pass for its values: no reader of it has to ask how long a
// `name`, a `resolved` or any other of its strings is.
import { noteDegraded } from '@/lib/scan/degraded';
import { jsonStructureFits, textFits, MAX_JSON_CONTAINERS_PER_FILE, MAX_JSON_MEMBERS_PER_FILE } from '@/lib/scan/work-budget';
import {
  MAX_NPM_JSON_KEY_CHARS,
  MAX_NPM_NAME_CHARS,
  MAX_NPM_SPEC_TEXT_CHARS,
  MAX_NPM_VERSION_CHARS,
} from '@/lib/scan/entry-cap';

const QUOTE = 34;
const BACKSLASH = 92;
const COLON = 58;

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 10 || code === 13 || code === 9;
}

/**
 * Can the text hold a string literal of more than `limit` characters at all?
 * Any backslash sends the text to the full pass. Without one every quote ends or
 * starts a literal, so a longer one leaves more than `limit` characters without
 * a quote. Looking backwards for a quote from the end of each such stretch skips
 * most of an ordinary file. (Both searches run backwards because `includes` is
 * slow in text full of characters that share a byte with the one searched for.)
 */
export function mayHoldLongerText(text: string, limit: number): boolean {
  if (text.lastIndexOf('\\') !== -1) return true;
  let quote = -1;
  while (quote + limit + 1 < text.length) {
    const next = text.lastIndexOf('"', quote + limit + 1);
    if (next <= quote) return true;
    quote = next;
  }
  return false;
}

/**
 * Does the JSON text hold an object key of more than `keyLimit` characters, or
 * any other string of more than `valueLimit`? One pass over the raw text, which
 * needs no valid JSON: string literals are found the way the parser finds them
 * (a backslash escapes the next character), and a literal is a key when a colon
 * follows it. The raw length counts, escapes included, which is never less than
 * the length of the string they stand for.
 */
function overlongText(text: string, keyLimit: number, valueLimit: number): 'key' | 'value' | null {
  if (!mayHoldLongerText(text, Math.min(keyLimit, valueLimit))) return null;
  const end = text.length;
  let i = 0;
  while (i < end) {
    if (text.charCodeAt(i) !== QUOTE) {
      i++;
      continue;
    }
    const start = ++i;
    while (i < end) {
      const code = text.charCodeAt(i);
      if (code === QUOTE) break;
      i += code === BACKSLASH ? 2 : 1;
    }
    if (i - start > keyLimit) {
      let next = i + 1;
      while (next < end && isJsonWhitespace(text.charCodeAt(next))) next++;
      if (next < end && text.charCodeAt(next) === COLON) return 'key';
      if (i - start > valueLimit) return 'value';
    }
    i++;
  }
  return null;
}

/**
 * `JSON.parse` for a package.json or, with `lockfile`, a package-lock.json.
 * The JSON structure of the file is bounded before the parse runs
 * (`jsonStructureFits`, always, whether or not the length pass below takes
 * the short way out): a file with more than `MAX_JSON_CONTAINERS_PER_FILE`
 * containers or `MAX_JSON_MEMBERS_PER_FILE` members, or nested deeper than
 * `MAX_JSON_NESTING_DEPTH`, or past the per-scan container or member budget,
 * is not parsed. A file with an object key over
 * `MAX_NPM_JSON_KEY_CHARS` is not parsed either, nor is a lockfile with any
 * string over `MAX_NPM_SPEC_TEXT_CHARS` (a real one holds versions, URLs,
 * hashes and short ranges; a package.json may hold one long spec, which stays
 * one unread spec). It throws like text that is no JSON, so every caller
 * treats the file as unreadable, and the scan is noted as degraded.
 */
export function parseNpmJson(content: string, lockfile = false): unknown {
  if (!jsonStructureFits('npm', content, MAX_JSON_CONTAINERS_PER_FILE, MAX_JSON_MEMBERS_PER_FILE)) {
    throw new SyntaxError('JSON structure over the limit');
  }
  const overlong = overlongText(content, MAX_NPM_JSON_KEY_CHARS, lockfile ? MAX_NPM_SPEC_TEXT_CHARS : Infinity);
  if (overlong === 'key') {
    noteDegraded('npm files', `an object key over ${MAX_NPM_JSON_KEY_CHARS} characters, file not read`);
    throw new SyntaxError('object key over the length limit');
  }
  if (overlong === 'value') {
    noteDegraded('npm lockfiles', `a text over ${MAX_NPM_SPEC_TEXT_CHARS} characters, file not read`);
    throw new SyntaxError('lockfile text over the length limit');
  }
  return JSON.parse(content);
}

/**
 * Is the value an array or an object? JSON has no other value whose text can
 * be long: a number, a boolean and null turn into a few characters.
 */
export function isJsonContainer(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/**
 * May `name` be used as a package name? False for a string over
 * `MAX_NPM_NAME_CHARS` and for an array or object, whose text a later `String`
 * or template would make as long as the file allows; the caller skips it and
 * the scan is noted as degraded. A number, a boolean or null passes. The rule
 * is the one every ecosystem applies (`textFits`), with the npm limits.
 */
export function npmNameFits(name: unknown): boolean {
  return textFits('npm', 'name', name, MAX_NPM_NAME_CHARS);
}

/**
 * Is `version` something a reader may turn into text itself? False, and noted,
 * for an array or object.
 */
export function npmVersionIsText(version: unknown): boolean {
  return textFits('npm', 'version', version, Infinity);
}

/** The same as `npmNameFits` for a version and `MAX_NPM_VERSION_CHARS`. */
export function npmVersionFits(version: unknown): boolean {
  return textFits('npm', 'version', version, MAX_NPM_VERSION_CHARS);
}
