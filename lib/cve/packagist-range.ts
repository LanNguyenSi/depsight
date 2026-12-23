/**
 * Whether an installed Composer version lies in an `affectedVersions` text of
 * the Packagist advisory API, and in which contiguous range.
 *
 * Versions are normalised and compared as composer/semver does it (PHP's
 * `version_compare` on the normalised form). `semver.coerce` cannot stand in:
 * it cuts a fourth number part and every prerelease suffix. A form that is not
 * read here (`^`, `~`, `!=`, a `dev-` or `x-dev` branch) answers `unreadable`,
 * never affected or not affected.
 */

import { MAX_VERSION_CHARS } from '@/lib/scan/work-budget';

/**
 * Longest `affectedVersions` text that is read. The longest of the 5,393
 * distinct texts the Packagist advisory API sends is 1,050 characters, which is
 * over `MAX_CONSTRAINT_CHARS` (1,024), so these texts have a limit of their own.
 */
export const MAX_AFFECTED_VERSIONS_CHARS = 4096;

export type PackagistRangeMatch =
  | {
      status: 'affected';
      /**
       * The whole contiguous run that holds the version, as `>=a <b`, together
       * with the runs that continue it at a first patch level (`shownRun`). For
       * display, not to be parsed again.
       */
      vulnerableRange: string;
      /**
       * The version that ends the run; null where the advisory names none (an
       * inclusive, open or computed end) or where that version is affected.
       */
      fixedVersion: string | null;
    }
  | { status: 'not-affected' }
  /** `what` names the side that is not read: `range` also when neither is. */
  | { status: 'unreadable'; what: 'range' | 'version' };

/** The parts of a normalised version: digit strings and suffix words. */
export type Version = string[];

interface End {
  version: Version;
  inclusive: boolean;
  /** The version as a range shows it. */
  text: string;
  /** Worked out from a wildcard or a short hyphen end, not written. */
  computed?: boolean;
}

/** A null end is unbounded. */
export interface Range {
  lower: End | null;
  upper: End | null;
}

// Composer's `$modifierRegex`, with the stability number read one digit at a
// time. Its `(?:[.-]?\d+)*+` is possessive; written without that in JavaScript
// it backtracks exponentially over a run of digits.
const MODIFIER = String.raw`[._-]?(?:(stable|beta|b|rc|alpha|a|patch|pl|p)((?:[.-]?\d)*))?([.-]?dev)?`;
const CLASSICAL_VERSION = new RegExp(
  String.raw`^v?(\d{1,5})(\.\d+)?(\.\d+)?(\.\d+)?${MODIFIER}$`,
  'i',
);
const DATE_VERSION = new RegExp(
  String.raw`^v?(\d{4}(?:[.:-]?\d{2}){1,6}(?:[.:-]?\d{1,3}){0,2})${MODIFIER}$`,
  'i',
);
const ENDS_WITH_MODIFIER = new RegExp(`-${MODIFIER}$`, 'i');
/** One side of a hyphen range: major, minor, patch, fourth, word, number, dev. */
const HYPHEN_END = new RegExp(
  String.raw`^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?${MODIFIER}(?:\+\S+)?$`,
  'i',
);
const HYPHEN_RANGE = /^(\S+) - (\S+)$/;
const WILDCARD_RANGE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.[xX*])+$/;
const BUILD_METADATA = /^([^,\s+]+)\+\S+$/;
const COMPARATOR = /^(>=|<=|>|<|=)?[ \t\n\r\f\v]*/;
const STABILITY_FLAG = /^(stable|rc|beta|alpha|dev)$/i;
const SPACE_CHARS = ' \t\n\r\f\v';

/** A loop, since `/\s+$/` takes quadratic time over a run of spaces. */
function trimSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SPACE_CHARS.includes(text[start])) start++;
  while (end > start && SPACE_CHARS.includes(text[end - 1])) end--;
  return text.slice(start, end);
}

/** `text` without its `@<stability>` flag, and the flag. */
function splitFlag(text: string): [string, string] {
  const at = text.lastIndexOf('@');
  const flag = text.slice(at + 1);
  return at !== -1 && STABILITY_FLAG.test(flag) ? [text.slice(0, at), flag] : [text, ''];
}

/** `text` without spaces around it, stability flag and build metadata. */
function bareVersion(text: string): string {
  const [unflagged] = splitFlag(trimSpace(text));
  return BUILD_METADATA.exec(unflagged)?.[1] ?? unflagged;
}

/** The version as a range shows it. */
function writtenVersion(text: string): string {
  return bareVersion(text).replace(/^v/i, '');
}

/** Stripped once here, so that each later comparison costs the shorter number. */
function withoutLeadingZeros(parts: Version): Version {
  return parts.map((part) => part.replace(/^0+(?=\d)/, ''));
}

/** Composer's `VersionParser::normalize` for a release version; else null. */
function normalize(text: string): Version | null {
  const bare = bareVersion(text);
  let parts: Version;
  let suffix: Array<string | undefined>;
  const classical = CLASSICAL_VERSION.exec(bare);
  if (classical) {
    parts = [classical[1], ...classical.slice(2, 5).map((part) => part?.slice(1) ?? '0')];
    suffix = classical.slice(5);
  } else {
    const date = DATE_VERSION.exec(bare);
    if (!date) return null;
    parts = date[1].split(/\D/);
    suffix = date.slice(2);
  }
  const [word, number, dev] = suffix;
  // Composer ends at a `stable` suffix, whatever follows it.
  if (word === 'stable') return withoutLeadingZeros(parts);
  if (word) {
    parts.push(word.toLowerCase());
    if (number) parts.push(...number.replace(/^[.-]/, '').split(/[.-]/));
  }
  if (dev) parts.push('dev');
  return withoutLeadingZeros(parts);
}

function isNumber(part: string): boolean {
  return /^\d/.test(part);
}

/**
 * PHP's order of the parts of a version: an unknown word, `dev`, alpha, beta,
 * RC, a number (and the end of a version), patch. Words match by their start.
 */
const WORD_RANKS = [
  ['dev', 0],
  ['a', 1],
  ['b', 2],
  ['RC', 3],
  ['rc', 3],
  ['p', 5],
] as const;
const NUMBER_RANK = 4;

function rank(part: string): number {
  if (isNumber(part)) return NUMBER_RANK;
  return WORD_RANKS.find(([word]) => part.startsWith(word))?.[1] ?? -1;
}

/** As numbers of any length, so `10` comes after `9`. */
function compareNumbers(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function compareVersions(a: Version, b: Version): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const order =
      isNumber(a[i]) && isNumber(b[i]) ? compareNumbers(a[i], b[i]) : rank(a[i]) - rank(b[i]);
    if (order !== 0) return Math.sign(order);
  }
  // The longer version is later when a number follows, else its word decides.
  if (a.length > shared) return isNumber(a[shared]) ? 1 : Math.sign(rank(a[shared]) - NUMBER_RANK);
  if (b.length > shared) return isNumber(b[shared]) ? -1 : Math.sign(NUMBER_RANK - rank(b[shared]));
  return 0;
}

function addOne(digits: string): string {
  let i = digits.length - 1;
  while (i >= 0 && digits[i] === '9') i--;
  const zeros = '0'.repeat(digits.length - 1 - i);
  return i < 0 ? `1${zeros}` : `${digits.slice(0, i)}${Number(digits[i]) + 1}${zeros}`;
}

/** The first version, prereleases included, that begins with these numbers. */
function firstOf(numbers: string[], inclusive: boolean): End {
  return {
    version: withoutLeadingZeros([...numbers, '0', '0', '0'].slice(0, 4).concat('dev')),
    inclusive,
    text: numbers.join('.'),
    computed: true,
  };
}

function incrementLast(numbers: string[]): string[] {
  return [...numbers.slice(0, -1), addOne(numbers[numbers.length - 1])];
}

/** `from - to`: a `to` of one or two numbers takes in all that begin with them. */
function parseHyphenRange(from: string, to: string): Range | null {
  const low = HYPHEN_END.exec(from);
  const high = HYPHEN_END.exec(to);
  const lowVersion = normalize(from);
  const highVersion = normalize(to);
  if (!low || !high || !lowVersion || !highVersion) return null;
  // A `from` without a stability word takes in its own prereleases.
  if (!low[5]) lowVersion.push('dev');
  const lower = { version: lowVersion, inclusive: true, text: writtenVersion(from) };
  const [, major, minor, patch, , word, , dev] = high;
  if ((minor !== undefined && patch !== undefined) || word || dev) {
    return { lower, upper: { version: highVersion, inclusive: true, text: writtenVersion(to) } };
  }
  const given = minor === undefined ? [major] : [major, minor];
  return { lower, upper: firstOf(incrementLast(given), false) };
}

/** One term of an AND list as a range; null when it is not read. */
function parseTerm(term: string): Range | null {
  let text = term;
  let flag = '';
  // A flag counts on a term without spaces (`>=2.0.0@RC`).
  if (!/\s/.test(term)) {
    [text, flag] = splitFlag(term);
    if (!text && flag) text = '*';
    if (flag === 'stable') flag = '';
  }
  if (text === '*') return { lower: null, upper: null };

  const wildcard = WILDCARD_RANGE.exec(text);
  if (wildcard) {
    const given = wildcard.slice(1).filter((part) => part !== undefined);
    return { lower: firstOf(given, true), upper: firstOf(incrementLast(given), false) };
  }

  const hyphen = HYPHEN_RANGE.exec(text);
  if (hyphen) return parseHyphenRange(hyphen[1], hyphen[2]);

  const [prefix, operator = '='] = COMPARATOR.exec(text) as RegExpExecArray;
  const rest = text.slice(prefix.length);
  const version = normalize(rest);
  if (!version) return null;
  let written = writtenVersion(rest);
  const stable = version.every((part) => isNumber(part) || /^(p|stable)/.test(part));
  if (operator !== '=' && flag && stable) {
    version.push(flag);
    written += `-${flag}`;
  } else if ((operator === '<' || operator === '>=') && !ENDS_WITH_MODIFIER.test(rest)) {
    // `<2.0.0` leaves out the prereleases of 2.0.0, `>=2.0.0` takes them in.
    version.push('dev');
  }
  const end = { version, inclusive: operator !== '<' && operator !== '>', text: written };
  return {
    lower: operator.startsWith('<') ? null : end,
    upper: operator.startsWith('>') ? null : end,
  };
}

/**
 * The terms of one `||` alternative: split at spaces and commas, except where
 * Composer does not split: after an operator and on either side of the hyphen
 * of a range. Null for a separator with two commas. The rules read the single
 * words, never the term grown so far, which keeps the work linear.
 */
function splitTerms(alternative: string): string[] | null {
  const pieces = alternative.split(/([ ,]+)/);
  const terms = [pieces[0]];
  for (let i = 1; i < pieces.length; i += 2) {
    const [previous, separator, word] = [pieces[i - 1], pieces[i], pieces[i + 1]];
    if (separator.indexOf(',') !== separator.lastIndexOf(',')) return null;
    const glued =
      /[=<>]$/.test(previous) ||
      word === '-' ||
      // After a version ending in `-`, only two or more characters led by a space split.
      (previous.endsWith('-') && (separator.length === 1 || separator[0] === ','));
    if (glued) terms[terms.length - 1] += separator + word;
    else terms.push(word);
  }
  return terms;
}

/** Of two ends on one side, the one that lets fewer versions in; `side` is 1 for lower ends. */
function narrower(a: End | null, b: End | null, side: 1 | -1): End | null {
  if (!a || !b) return a ?? b;
  const order = compareVersions(a.version, b.version) * side;
  if (order !== 0) return order > 0 ? a : b;
  // Of two exclusive ends at one version, the written one.
  if (a.computed && !b.inclusive) return b;
  return a.inclusive ? b : a;
}

/** One range per `||` alternative; null when any part is not read. */
function parseRanges(affectedVersions: string): Range[] | null {
  const ranges: Range[] = [];
  for (const alternative of affectedVersions.split(/\|\|?/)) {
    const terms = splitTerms(trimSpace(alternative));
    if (!terms) return null;
    let range: Range = { lower: null, upper: null };
    for (const term of terms) {
      const next = parseTerm(term);
      if (!next) return null;
      // An end is shown as written: one longer than any version is not read.
      if ([next.lower, next.upper].some((end) => end && end.text.length > MAX_VERSION_CHARS)) return null;
      range = {
        lower: narrower(range.lower, next.lower, 1),
        upper: narrower(range.upper, next.upper, -1),
      };
    }
    ranges.push(range);
  }
  return ranges;
}

function contains({ lower, upper }: Range, version: Version): boolean {
  if (lower) {
    const order = compareVersions(version, lower.version);
    if (order < 0 || (order === 0 && !lower.inclusive)) return false;
  }
  if (upper) {
    const order = compareVersions(version, upper.version);
    if (order > 0 || (order === 0 && !upper.inclusive)) return false;
  }
  return true;
}

/** Unbounded first; of two equal versions the inclusive end first. */
function compareLowerEnds({ lower: a }: Range, { lower: b }: Range): number {
  if (!a || !b) return Number(!!a) - Number(!!b);
  return compareVersions(a.version, b.version) || Number(b.inclusive) - Number(a.inclusive);
}

/** Whether no version lies between a run that ends here and one that starts there. */
function touches(upper: End | null, lower: End | null): boolean {
  if (!upper || !lower) return true;
  const order = compareVersions(lower.version, upper.version);
  return order < 0 || (order === 0 && (upper.inclusive || lower.inclusive));
}

function laterUpperEnd(a: End | null, b: End | null): End | null {
  if (!a || !b) return null;
  const order = compareVersions(a.version, b.version);
  if (order !== 0) return order > 0 ? a : b;
  // As in `narrower`, a written end over a computed one.
  if (b.computed) return a;
  return a.inclusive ? a : b;
}

/** The contiguous runs that the ranges cover. */
function joinRanges(ranges: Range[]): Range[] {
  const runs: Range[] = [];
  for (const range of [...ranges].sort(compareLowerEnds)) {
    const run = runs[runs.length - 1];
    if (run && touches(run.upper, range.lower)) run.upper = laterUpperEnd(run.upper, range.upper);
    else runs.push(range);
  }
  return runs;
}

function rangeText({ lower, upper }: Range): string {
  if (lower && upper && compareVersions(lower.version, upper.version) === 0) {
    return `=${upper.text}`;
  }
  const parts: string[] = [];
  if (lower) parts.push(`${lower.inclusive ? '>=' : '>'}${lower.text}`);
  if (upper) parts.push(`${upper.inclusive ? '<=' : '<'}${upper.text}`);
  return parts.join(' ') || '*';
}

/** Whether the upper end of a run is not after its lower end, so it holds no version. */
function isEmpty({ lower, upper }: Range): boolean {
  if (!lower || !upper) return false;
  const order = compareVersions(upper.version, lower.version);
  return order < 0 || (order === 0 && !(lower.inclusive && upper.inclusive));
}

/**
 * Whether `after` starts at the first patch level of the version `before` ends
 * at, both inclusive (`<=2.4.5`, then `>=2.4.5-p1`). An empty run continues
 * nothing and is continued by nothing.
 */
function continuesAtPatch(before: Range, after: Range): boolean {
  if (isEmpty(before) || isEmpty(after)) return false;
  const [{ upper }, { lower }] = [before, after];
  if (!upper?.inclusive || !lower?.inclusive) return false;
  return compareVersions(lower.version, [...upper.version, 'p', '1']) === 0;
}

/**
 * The run at `at` as a range shows it: together with the runs before and after
 * it that continue at a first patch level. Only for display: the versions
 * between two such runs stay not affected. A chain that ends inclusively names
 * no version that ends it, so the run is shown alone.
 */
function shownRun(runs: Range[], at: number): Range {
  let first = at;
  while (first > 0 && continuesAtPatch(runs[first - 1], runs[first])) first--;
  let last = at;
  while (last + 1 < runs.length && continuesAtPatch(runs[last], runs[last + 1])) last++;
  const { upper } = runs[last];
  return upper?.inclusive ? runs[at] : { lower: runs[first].lower, upper };
}

/** The written, exclusive upper end of a run, unless that release is affected. */
function fixedVersionOf({ upper }: Range, runs: Range[]): string | null {
  if (!upper || upper.inclusive) return null;
  if (upper.computed) return null;
  const release = normalize(upper.text);
  return release && !runs.some((run) => contains(run, release)) ? upper.text : null;
}

/** An installed version as a range is matched against it; null when it is not read. */
export function parseInstalledVersion(version: string): Version | null {
  return version.length > MAX_VERSION_CHARS ? null : normalize(version);
}

/**
 * An `affectedVersions` text as its contiguous runs; null when it is not read.
 * Parsed once, it is matched against any number of installed versions.
 */
export function parsePackagistRange(affectedVersions: string): Range[] | null {
  if (affectedVersions.length > MAX_AFFECTED_VERSIONS_CHARS) return null;
  const ranges = parseRanges(affectedVersions);
  return ranges && joinRanges(ranges);
}

/** Where `installed` lies in the runs of a parsed range. */
export function matchParsedRange(
  installed: Version,
  runs: Range[],
): Exclude<PackagistRangeMatch, { status: 'unreadable' }> {
  const at = runs.findIndex((candidate) => contains(candidate, installed));
  if (at === -1) return { status: 'not-affected' };
  const shown = shownRun(runs, at);
  return {
    status: 'affected',
    vulnerableRange: rangeText(shown),
    fixedVersion: fixedVersionOf(shown, runs),
  };
}

export function matchPackagistRange(
  version: string,
  affectedVersions: string,
): PackagistRangeMatch {
  const installed = parseInstalledVersion(version);
  const runs = parsePackagistRange(affectedVersions);
  if (!runs) return { status: 'unreadable', what: 'range' };
  if (!installed) return { status: 'unreadable', what: 'version' };
  return matchParsedRange(installed, runs);
}
