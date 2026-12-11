// The one place the npm path parses declared dependency specs.
//
// A spec is repository content of any length (one `||` chain can fill a whole
// package.json), and every `semver.satisfies`, `semver.validRange` and
// `semver.minVersion` call on a string parses it again. Called once per
// lockfile copy or once per further declaration of a name, that is spec length
// times a second size the repository controls. A reader parses each distinct
// spec text once per mode (strict, loose) and hands out the parsed range, so
// what is left to bound is the total of parsed characters and the number of
// comparators tested, both in the unit that costs time. A text over
// `MAX_NPM_SPEC_TEXT_CHARS` is turned away before anything looks it up (see
// `lib/scan/entry-cap.ts` for why the length of a key matters).
import semver from 'semver';
import { noteDegraded } from '@/lib/scan/degraded';
import { MAX_NPM_RANGE_COMPARATORS, MAX_NPM_SPEC_CHARS, MAX_NPM_SPEC_TEXT_CHARS } from '@/lib/scan/entry-cap';

/** One spec text, read in one mode. The same object for every read of the same text. */
export interface ReadSpec {
  /** The parsed range, or null when the text is no semver range (or `unread`). */
  readonly range: semver.Range | null;
  /** Comparators over all `||` alternatives: the work of testing one version. */
  readonly comparators: number;
  /** The text is over the length limit or past the character budget, so nothing is known about it. */
  readonly unread: boolean;
}

const NO_RANGE: Omit<ReadSpec, 'unread'> = { range: null, comparators: 0 };
const UNREAD: ReadSpec = { ...NO_RANGE, unread: true };

/**
 * Reads npm dependency specs for one scan step. Create one per scan and pass it
 * along; nothing is shared between scans. Results equal `semver.validRange`,
 * `semver.minVersion` and `semver.satisfies` on the same text and mode. A spec
 * over the length limit or past the character budget is `unread`, a check past
 * the comparator budget is undecided, and the surrounding scan is noted as
 * degraded (once per limit).
 */
export class NpmSpecReader {
  private readonly strict = new Map<string, ReadSpec>();
  private readonly loose = new Map<string, ReadSpec>();
  private readonly lowestBySpec = new Map<ReadSpec, semver.SemVer | null>();
  private charsLeft = MAX_NPM_SPEC_CHARS;
  private comparatorsLeft = MAX_NPM_RANGE_COMPARATORS;
  private specsUnread = false;
  private overlongNoted = false;
  private budgetNoted = false;
  private checksSkipped = false;

  /** Was some spec left unread? Then no proof that rests on reading every spec holds. */
  get hasUnreadSpecs(): boolean {
    return this.specsUnread;
  }

  read(spec: string, loose = false): ReadSpec {
    // Before the lookup: an over-long text must not become a key, not even one asked for.
    if (spec.length > MAX_NPM_SPEC_TEXT_CHARS) {
      if (!this.overlongNoted) {
        this.overlongNoted = true;
        noteDegraded('npm dependency specs', `over ${MAX_NPM_SPEC_TEXT_CHARS} characters, not read`);
      }
      this.specsUnread = true;
      return UNREAD;
    }
    const known = loose ? this.loose : this.strict;
    const cached = known.get(spec);
    if (cached !== undefined) return cached;
    if (spec.length > this.charsLeft) {
      if (!this.budgetNoted) {
        this.budgetNoted = true;
        noteDegraded('npm dependency specs', 'character budget used up, remaining ranges not read');
      }
      this.specsUnread = true;
      return UNREAD;
    }
    this.charsLeft -= spec.length;
    let result: ReadSpec;
    try {
      const range = new semver.Range(spec, loose);
      const comparators = range.set.reduce((sum, alternative) => sum + alternative.length, 0);
      result = { range, comparators, unread: false };
    } catch {
      result = { ...NO_RANGE, unread: false };
    }
    known.set(spec, result);
    return result;
  }

  /** The lowest version the spec admits in strict mode, or null (no range, or one that admits nothing). */
  lowest(spec: string): semver.SemVer | null {
    const read = this.read(spec);
    if (read.range === null) return null;
    let lowest = this.lowestBySpec.get(read);
    if (lowest === undefined) {
      try {
        lowest = semver.minVersion(read.range);
      } catch {
        lowest = null;
      }
      this.lowestBySpec.set(read, lowest);
    }
    return lowest;
  }

  /**
   * `semver.satisfies` for a check made a fixed number of times per declaration.
   * Not charged: its work is bounded by the text of the manifests. A check
   * repeated over the versions of a lockfile goes through `satisfiedByAny`.
   */
  satisfies(version: string, spec: string, loose = false): boolean {
    return this.read(spec, loose).range?.test(version) ?? false;
  }

  /**
   * Does any of `versions` (parsed in the same mode) satisfy the spec? Each
   * check is charged the comparators of the range; null when the budget does
   * not cover the next one, which leaves the question open.
   */
  satisfiedByAny(versions: readonly semver.SemVer[], spec: string, loose = false): boolean | null {
    const { range, comparators } = this.read(spec, loose);
    if (range === null) return false;
    for (const version of versions) {
      if (comparators > this.comparatorsLeft) {
        if (!this.checksSkipped) {
          this.checksSkipped = true;
          noteDegraded('npm range checks', 'comparator budget used up, remaining ranges counted as not satisfied');
        }
        return null;
      }
      this.comparatorsLeft -= comparators;
      if (range.test(version)) return true;
    }
    return false;
  }
}

/** Is the range the universal wildcard (`*`, `x`, the empty string), which `semver.validRange` writes as `*`? */
export function isWildcardRange(range: semver.Range): boolean {
  return range.range === '';
}
