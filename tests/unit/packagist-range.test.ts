/**
 * `matchPackagistRange`: an installed Composer version against an
 * `affectedVersions` text of the Packagist advisory API. The yes and no answers
 * of the first two tables are those of composer/semver 3.6.2.
 */
import { describe, it, expect } from 'vitest';
import { matchPackagistRange } from '@/lib/cve/packagist-range';
import { MAX_VERSION_CHARS } from '@/lib/scan/work-budget';

const status = (version: string, text: string) => matchPackagistRange(version, text).status;
/** The status, or for `unreadable` the side that is not read. */
const outcome = (version: string, text: string) => {
  const answer = matchPackagistRange(version, text);
  return answer.status === 'unreadable' ? answer.what : answer.status;
};

describe('matchPackagistRange agrees with composer/semver', () => {
  it.each<[string, string, 'yes' | 'no']>([
    ['2.0.0-RC1', '<2.0.0', 'no'],
    ['2.0.0-RC1', '>=2.0.0', 'yes'],
    ['2.0.0-beta1', '>=2.0.0-RC1', 'no'],
    ['2.0.0-dev', '<2.0.0', 'no'],
    ['1.0', '=1.0.0', 'yes'],
    ['1.2', '<1.2.0', 'no'],
    ['1.10.0', '<1.9.0', 'no'],
    ['1.2.3.4', '<1.2.3.5', 'yes'],
    ['1.2.3.5', '<1.2.3.5', 'no'],
    ['1.2.3-p1', '<=1.2.3', 'no'],
    ['1.2.3-p1', '>1.2.3', 'yes'],
    ['1.0.0-pl2', '<1.0.0-p3', 'yes'],
    ['14.3.2', '14.0.0 - 14.3.2', 'yes'],
    ['14.3.2.1', '14.0.0 - 14.3.2', 'no'],
    ['3.7.5.9', '3.7 - 3.7', 'yes'],
    ['9.9.9', '*', 'yes'],
    ['4.4.3', '>=4.4.0,<4.4.4||>=5.0.0,<5.0.4', 'yes'],
    ['4.20.1', '>=4.20.0 <4.20.2', 'yes'],
    ['1.5', '<v1.6', 'yes'],
    ['20231231', '<20240101', 'yes'],
    ['1.0.0', '1.0.0@RC', 'yes'],
    ['1.0.0-RC1', '1.0.0@RC', 'no'],
    ['2.0.0+build.5', '=2.0.0', 'yes'],
  ])('%s in "%s": %s', (version, text, affected) => {
    expect(status(version, text)).toBe(affected === 'yes' ? 'affected' : 'not-affected');
  });

  it.each<[string, string, string, 'yes' | 'no']>([
    ['a comma and a space as one AND', '1.5.0', '>=1.0.0, <2.0.0', 'yes'],
    ['the second part of an AND', '2.0.0', '>=1.0.0, <2.0.0', 'no'],
    ['an operator apart from its version', '1.5', '>= 1.0 < 2.0', 'yes'],
    ['a strict >', '1.0.0', '>1.0.0', 'no'],
    ['no operator means equal', '1.0.1', '1.0.0', 'no'],
    ['a trailing vertical tab', '1.5', '>=1.0\u000b', 'yes'],
    ['a version between two || parts', '1.5', '<1.0||>=2.0', 'no'],
    ['a version between two | parts', '1.5', '<1.0 | >=2.0', 'no'],
    ['a leading v on the installed version', 'v1.2.3', '=1.2.3', 'yes'],
    ['leading zeros', '1.2.03', '=1.2.3', 'yes'],
    ['the longer of two numbers', '1.0.10', '<1.0.9', 'no'],
    ['upper-case alpha', '1.0.0-ALPHA1', '<1.0.0-beta1', 'yes'],
    ['upper-case patch level', '1.0.0-PL1', '>1.0.0', 'yes'],
    ['upper-case beta', '1.0.0-BETA', '>=1.0.0-rc1', 'no'],
    ['a stability number with a dot', '1.0.0-RC.2', '<1.0.0-RC10', 'yes'],
    ['dev before alpha', '1.0.0-dev', '<1.0.0-alpha', 'yes'],
    ['a suffix without a hyphen still gets -dev', '1.0.0-p1-dev', '<1.0.0p1', 'no'],
    ['-stable ends the version and takes no -dev', '2.0.0-RC1', '<2.0.0-stable', 'yes'],
    ['@stable keeps the -dev of <', '2.0.0-RC1', '<2.0.0@stable', 'no'],
    ['@stable leaves <= as it is', '2.0.0', '<=2.0.0@stable', 'yes'],
    ['a flag on >=', '2.0.0-alpha1', '>=2.0.0@RC', 'no'],
    ['a flag on <, above it', '2.0.0-RC1', '<2.0.0@RC', 'no'],
    ['a flag on <, below it', '2.0.0-beta1', '<2.0.0@RC', 'yes'],
    ['a flag on a patch level', '1.0.0-p1', '<=1.0.0-p1@alpha', 'no'],
    ['a flag in another letter case', '1.0.0-dev', '>=1.0.0@Beta', 'yes'],
    ['a flag after a spaced operator does not count', '1.0.0-beta1', '>= 1.0.0@RC', 'yes'],
    ['a flag beside a prerelease does not count', '1.0.0-alpha1', '<=1.0.0-alpha1@RC', 'yes'],
    ['a flag alone', '1.0.0', '@dev', 'yes'],
    ['a wildcard part, its prereleases', '11.0.0-alpha1', '11.x', 'yes'],
    ['a wildcard part, past it', '12.0.0-dev', '11.x', 'no'],
    ['a wildcard part with a leading zero', '1.5', '01.x', 'yes'],
    ['a date with hyphens', '2020-09-01', '<2020-09-14', 'yes'],
    ['the date itself', '2020.09.14', '<2020-09-14', 'no'],
    ['a hyphen range takes in the prereleases of from', '14.0.0-RC1', '14.0.0 - 14.3.2', 'yes'],
    ['but not before a suffixed from', '1.0.0-beta-dev', '1.0.0-beta - 2.0', 'no'],
    ['a to with a suffix is the end', '2.0.0', '1.0 - 2.0-RC1', 'no'],
    ['a to with -dev is the end', '2.0.0', '1.0 - 2.0-dev', 'no'],
    ['build metadata in a hyphen range', '1.5', '1.0.0+b - 2.0.0+b', 'yes'],
    ['a to of one number takes all of it', '3.9', '1 - 3', 'yes'],
    ['a to with a minor of 0 is short', '3.0.5', '1.0 - 3.0', 'yes'],
    ['a to with a patch of 0 is the end', '3.0.1', '1.0 - 3.0.0', 'no'],
    ['a range beside another part', '1.5', '1.0 - 2.0,<1.4', 'no'],
    ['the higher of two lower ends', '1.5', '>=1.0,>=2.0', 'no'],
    ['the lower of two upper ends', '2.5', '<3,<2', 'no'],
    ['> over >= at one version', '1.0.0', '>=1.0.0-stable,>1.0.0', 'no'],
    ['> over >= at one version, turned', '1.0.0', '>1.0.0,>=1.0.0-stable', 'no'],
    ['< over <= at one version', '1.0.0', '<=1.0.0,<1.0.0-stable', 'no'],
    ['< over <= at one version, turned', '1.0.0', '<1.0.0-stable,<=1.0.0', 'no'],
    ['a version ending in - before two separators', '1.5', '>=1.0-  <2.0', 'yes'],
    ['the suffix a', '1.0.0a1', '<1.0.0-alpha2', 'yes'],
    ['the suffix b', '1.0.0b1', '<1.0.0-beta2', 'yes'],
    ['the suffix patch', '1.0.0-patch1', '>1.0.0', 'yes'],
    ['an underscore before a suffix', '1.0.0_beta1', '<1.0.0', 'no'],
    ['a number of over five digits is a date', '20200101', '<20200101.0', 'yes'],
    ['a date with colons', '2020:01:02', '<2020:01:03', 'yes'],
    ['a date with two numbers after it', '2020-01-01-1-2', '<2020-01-01-1-3', 'yes'],
    ['an upper-case X', '11.5', '11.X', 'yes'],
    ['a v before a wildcard', '1.5', 'v1.x', 'yes'],
    ['build metadata with a second +', '1.0', '=1.0+a+b', 'yes'],
    ['a tab after an operator', '1.0', '>=\t1.0', 'yes'],
    ['a flag after -STABLE', '1.0.0-STABLE', '<=1.0.0-STABLE@RC', 'no'],
    ['two flags', '1.0', '1.0@dev@dev', 'yes'],
    ['<= at the computed end of a wildcard', '12.0.0-dev', '11.x,<=12-dev', 'no'],
    ['patch level 0 before a range that starts at 1', '2.4.5-p0', '=2.4.5|>=2.4.5-p1,<2.4.5-p8', 'no'],
  ])('%s: %s in "%s": %s', (_, version, text, affected) => {
    expect(status(version, text)).toBe(affected === 'yes' ? 'affected' : 'not-affected');
  });
});

describe('matchPackagistRange names the whole contiguous run', () => {
  const chain = '>=6.2.0,<6.3.0|>=6.3.0,<6.4.0|>=6.4.0,<6.4.50';

  it.each<[string, string, string, string, string | null]>([
    ['touching parts', '6.2.0', chain, '>=6.2.0 <6.4.50', '6.4.50'],
    [
      'parts in any order',
      '6.2.0',
      '>=6.4.0,<6.4.50||>=6.2.0,<6.3.0||>=6.3.0,<6.4.0',
      '>=6.2.0 <6.4.50',
      '6.4.50',
    ],
    ['a gap', '6.2.0', '>=6.2.0,<6.2.5|>=6.3.0,<6.4.50', '>=6.2.0 <6.2.5', '6.2.5'],
    ['the run after a gap', '6.3.1', '>=6.2.0,<6.2.5|>=6.3.0,<6.4.50', '>=6.3.0 <6.4.50', '6.4.50'],
    ['an end with <=', '1.5', '>=1.0,<2.0|>=2.0,<=2.5', '>=1.0 <=2.5', null],
    ['no upper end', '1.5', '>=1.0,<2.0|>=2.0', '>=1.0', null],
    ['no lower end', '1.0', '<1.5|>=1.5,<v1.6', '<1.6', '1.6'],
    ['a part inside another', '1.2', '>=1.0,<3.0|>=1.5,<2.0', '>=1.0 <3.0', '3.0'],
    ['<= then >', '1.0', '>=1.0,<=1.5|>1.5,<2.0', '>=1.0 <2.0', '2.0'],
    [
      'two exclusive ends at one version',
      '1.0',
      '>=1.0,<1.5-p1|>1.5-p1,<2.0',
      '>=1.0 <1.5-p1',
      '1.5-p1',
    ],
    ['<= over < at one version', '1.5', '<2.0.0-stable|<=2.0.0', '<=2.0.0', null],
    ['<= over < at one version, turned', '1.5', '<=2.0.0|<2.0.0-stable', '<=2.0.0', null],
    ['>= over > at one version', '1.0', '>1.0,<2.0|>=1.0-stable,<1.5', '>=1.0-stable <2.0', '2.0'],
    ['the open lower end last', '1.0', '>=1.5,<1.6|<1.5', '<1.6', '1.6'],
    ['a part under an open end', '2.5', '>=1.0|>=2.0,<3', '>=1.0', null],
    ['single versions', '1.2.3', '=1.2.3|=1.2.5', '=1.2.3', null],
    ['everything', '1.0', '*', '*', null],
    ['a short hyphen end', '3.7.1', '3.6 - 3.7', '>=3.6 <3.8', null],
    ['a full hyphen end', '14.1', 'v14.0.0 - v14.3.2', '>=14.0.0 <=14.3.2', null],
    ['a wildcard part', '11.5', '11.x|>=12,<12.4', '>=11 <12.4', '12.4'],
    ['a carry in the next version', '1.9.5', '1.9.x', '>=1.9 <1.10', null],
    ['a carry into a new digit', '19.1', '19.x', '>=19 <20', null],
    ['a carry past all digits', '9.1', '9.x', '>=9 <10', null],
    ['a flag', '1.0', '<2.0.0@beta', '<2.0.0-beta', '2.0.0-beta'],
    ['@stable is not shown', '1.0', '<2.0.0@stable', '<2.0.0', '2.0.0'],
    ['an end with <= and a flag in another case', '1.0', '<=2.0.0@Beta', '<=2.0.0-Beta', null],
    ['v and build metadata left out', '1.5', '>=v1.0.0+b1,<v2.0.0', '>=1.0.0 <2.0.0', '2.0.0'],
    ['an end that another part affects', '1.0.0', '<2.0.0|=2.0.0', '<2.0.0', null],
    ['an end that is no version', '1.0', '<1.0.1-p1@alpha', '<1.0.1-p1-alpha', null],
    ['a wildcard alone', '11.5', '11.x', '>=11 <12', null],
    ['a written end after a computed one', '11.5', '11.x|<12', '<12', '12'],
    ['a written end before a computed one', '11.5', '<12|11.x', '<12', '12'],
    ['a computed AND a written end', '11.5', '11.x,<12', '>=11 <12', '12'],
    ['a written AND a computed end', '11.5', '<12,11.x', '>=11 <12', '12'],
    // A release followed by its patch levels is shown as one range.
    ['the first patch level follows', '2.4.5', '=2.4.5|>=2.4.5-p1,<2.4.5-p8', '>=2.4.5 <2.4.5-p8', '2.4.5-p8'],
    ['a patch level after its release', '2.4.5-p1', '=2.4.5|>=2.4.5-p1,<2.4.5-p8', '>=2.4.5 <2.4.5-p8', '2.4.5-p8'],
    ['pl and patch as p', '2.4.5', '=2.4.5|>=2.4.5-patch1,<2.4.5-pl8', '>=2.4.5 <2.4.5-pl8', '2.4.5-pl8'],
    [
      'two releases followed by patch levels, from the last',
      '2.4.6-p2',
      '=2.4.5|>=2.4.5-p1,<=2.4.6|>=2.4.6-p1,<2.4.6-p3',
      '>=2.4.5 <2.4.6-p3',
      '2.4.6-p3',
    ],
    [
      'two releases followed by patch levels, from the first',
      '2.4.5',
      '=2.4.5|>=2.4.5-p1,<=2.4.6|>=2.4.6-p1,<2.4.6-p3',
      '>=2.4.5 <2.4.6-p3',
      '2.4.6-p3',
    ],
    ['patch levels without an end', '2.4.5', '=2.4.5|>=2.4.5-p1', '>=2.4.5', null],
    ['an affected end after patch levels', '2.4.5', '=2.4.5|>=2.4.5-p1,<2.4.6|=2.4.6', '>=2.4.5 <2.4.6', null],
    ['a start at the second patch level', '2.4.5', '=2.4.5|>=2.4.5-p2,<2.4.5-p8', '=2.4.5', null],
    ['the second patch level', '2.4.5-p2', '=2.4.5|>=2.4.5-p2,<2.4.5-p8', '>=2.4.5-p2 <2.4.5-p8', '2.4.5-p8'],
    ['a start after the first patch level', '2.4.5', '=2.4.5|>2.4.5-p1,<2.4.5-p8', '=2.4.5', null],
    ['a start at patch level 0', '2.4.5', '=2.4.5|>=2.4.5-p0,<2.4.5-p8', '=2.4.5', null],
    ['a part that ends before it starts', '2.4.5', '=2.4.5|>=2.4.5-p1,<2.4.0', '=2.4.5', null],
    ['a part that ends where it starts', '2.4.5', '=2.4.5|>=2.4.5-p1,<2.4.5-p1', '=2.4.5', null],
    [
      'an empty part before the patch levels',
      '2.4.5-p1',
      '>=2.4.5-p0,<=2.4.5|>=2.4.5-p1,<2.4.5-p8',
      '>=2.4.5-p1 <2.4.5-p8',
      '2.4.5-p8',
    ],
    [
      'an end before the release',
      '2.4.5-p1',
      '<2.4.5-stable|>=2.4.5-p1,<2.4.5-p8',
      '>=2.4.5-p1 <2.4.5-p8',
      '2.4.5-p8',
    ],
    ['patch levels with an inclusive end', '2.4.5', '=2.4.5|>=2.4.5-p1,<=2.4.5-p8', '=2.4.5', null],
    ['a release after its prereleases', '2.4.9', '=2.4.9|>=2.4.9-alpha1,<=2.4.9-beta1', '=2.4.9', null],
  ])('%s', (_, version, text, vulnerableRange, fixedVersion) => {
    expect(matchPackagistRange(version, text)).toEqual({
      status: 'affected',
      vulnerableRange,
      fixedVersion,
    });
  });
});

describe('matchPackagistRange answers unreadable', () => {
  it.each<[string, string]>([
    ['an empty text', ''],
    ['an empty || part', '<1.0||'],
    ['three bars', '<1.0|||>=2.0'],
    ['two commas', '>=1.0,,<2.0'],
    ['a trailing comma', '>=1.0,<2.0,'],
    ['a caret', '^1.0'],
    ['a tilde', '~1.0'],
    ['!=', '!=1.0'],
    ['==', '==1.0'],
    ['an alias', '1.0 as 2.0'],
    ['a branch', 'dev-master'],
    ['a numbered branch', '1.2.x-dev'],
    ['five number parts', '<1.0.0.0.0'],
    ['a tab as AND', '>=1.0\t<2.0'],
    ['a hyphen range with two spaces after -', '1.0 -  2.0'],
    ['a hyphen range with two spaces before -', '1.0  - 2.0'],
    ['a hyphen range without its from', '- 2.0'],
    ['a hyphen range with a word', '1.0 - abc'],
    ['an operator in a hyphen range', '>= 1.0 - 2.0'],
    ['a version ending in - before one space', '>=1.0- <2.0'],
    ['a version ending in - before a comma', '>=1.0-, <2.0'],
    ['one bad part beside a matching one', '>=1.0|abc'],
    ['one bad part beside a part that does not match', '<1.0|abc'],
    ['a non-breaking space', '\u00a01.0'],
    ['a trailing NUL', '1.0\u0000'],
  ])('a text with %s', (_, text) => {
    expect(matchPackagistRange('1.5', text)).toEqual({ status: 'unreadable', what: 'range' });
  });

  it.each(['', 'dev-main', '1.x-dev', '1.0.0.0.0'])('an installed version "%s"', (version) => {
    expect(matchPackagistRange(version, '*')).toEqual({ status: 'unreadable', what: 'version' });
  });

  const longVersion = '1'.repeat(MAX_VERSION_CHARS + 1);
  const longText = '*'.padStart(4097, ' ');

  it.each<[string, string, string]>([
    ['neither is read', 'dev-main', '^1.0'],
    ['a long version and an unread text', longVersion, '^1.0'],
    ['an unread version and a long text', 'dev-main', longText],
    ['both too long', longVersion, longText],
  ])('%s: the range is named', (_, version, text) => {
    expect(matchPackagistRange(version, text)).toEqual({ status: 'unreadable', what: 'range' });
  });

  it.each<[number, string]>([
    [MAX_VERSION_CHARS, 'affected'],
    [MAX_VERSION_CHARS + 1, 'version'],
  ])('an installed version of %i characters: %s', (length, expected) => {
    expect(outcome('1.0.0-p'.padEnd(length, '1'), '*')).toBe(expected);
  });

  // An end is shown as written, so it has the limit of a version.
  const end = (length: number) => '2.'.padEnd(length, '1');

  it.each<[string, string, string]>([
    ['an end as long as a version', `<${end(MAX_VERSION_CHARS)}`, 'affected'],
    ['a longer end', `<${end(MAX_VERSION_CHARS + 1)}`, 'range'],
    ['a longer lower end', `>=0.${'1'.repeat(MAX_VERSION_CHARS)}`, 'range'],
    ['a longer wildcard', `${end(MAX_VERSION_CHARS + 1)}.*`, 'range'],
    ['a longer hyphen end', `1.0 - ${'2'.repeat(MAX_VERSION_CHARS + 1)}`, 'range'],
  ])('%s: %s', (_, text, expected) => {
    expect(outcome('1.0', text)).toBe(expected);
  });

  it.each<[number, string]>([
    // The longest text of the advisory API has 1,050 characters.
    [1050, 'affected'],
    [4096, 'affected'],
    [4097, 'range'],
  ])('a text of %i characters: %s', (length, expected) => {
    expect(outcome('1.0', '<2.0'.padStart(length, ' '))).toBe(expected);
  });
});

// Each of these would hold up a reader that backtracks, above all the stability
// number read as Composer writes it, which JavaScript takes exponential time on.
describe('matchPackagistRange reads long runs in linear time', () => {
  const run = (unit: string) => unit.repeat(Math.floor(4000 / unit.length));

  it.each<[string, string]>([
    ['digits in a stability number', `<1.0.0-p${run('1')}x`],
    ['digits in a date', `<${run('2')}x`],
    ['digits and dots', `<1.${run('1.')}x`],
    ['spaces', `<1.0${run(' ')}x`],
    ['separators', `<1.0${run(', ')}x`],
    ['operators', `${run('> ')}x`],
    ['hyphens', `${run('- ')}x`],
    ['bars', `<1.0${run('|')}x`],
  ])('%s', (_, text) => {
    expect(status('1.5', text)).toBe('unreadable');
  });
});
