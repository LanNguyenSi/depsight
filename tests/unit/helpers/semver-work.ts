/**
 * Counts the semver work a function causes, for tests that bound it without a
 * clock: the characters of range text parsed and the comparators tested. Taken
 * inside semver itself (`Range.prototype.parseRange` runs per `||` alternative
 * of every parse, whichever function asked for it), so a caller that goes back
 * to `satisfies`, `validRange` or `minVersion` on a string is counted too.
 */
import semver from 'semver';

type Method = (this: unknown, arg: unknown) => unknown;

export async function countSemverWork<T>(fn: () => T | Promise<T>) {
  const range = semver.Range.prototype as unknown as { parseRange: Method };
  const comparator = semver.Comparator.prototype as unknown as { test: Method };
  const real = { parseRange: range.parseRange, test: comparator.test };
  // Plain counters: a spy would record millions of argument lists.
  const work = { parsedChars: 0, comparators: 0 };
  range.parseRange = function (text) {
    work.parsedChars += (text as string).length;
    return real.parseRange.call(this, text);
  };
  comparator.test = function (version) {
    work.comparators += 1;
    return real.test.call(this, version);
  };
  try {
    return { result: await fn(), ...work };
  } finally {
    range.parseRange = real.parseRange;
    comparator.test = real.test;
  }
}
