import { describe, it, expect } from 'vitest';
import { pickLatestGoVersion } from '@/lib/deps/go';
import { trackDegraded } from '@/lib/scan/degraded';
import { MAX_VERSION_CHARS } from '@/lib/scan/work-budget';

describe('pickLatestGoVersion', () => {
  it('returns empty string for empty input', () => {
    expect(pickLatestGoVersion([])).toBe('');
  });

  it('returns the single entry when only one version is present', () => {
    expect(pickLatestGoVersion(['v1.2.3'])).toBe('v1.2.3');
  });

  it('picks the highest stable version from an unsorted list', () => {
    const versions = ['v1.3.0', 'v1.10.0', 'v1.2.0', 'v1.9.1'];
    expect(pickLatestGoVersion(versions)).toBe('v1.10.0');
  });

  it('ignores pseudo-versions (pre-release containing -) when stable versions exist', () => {
    const versions = [
      'v0.0.0-20210101120000-abcdef012345', // pseudo-version
      'v1.2.3',
      'v1.4.0',
      'v1.3.0-alpha.1',                     // pre-release
    ];
    expect(pickLatestGoVersion(versions)).toBe('v1.4.0');
  });

  it('ignores +incompatible suffixes when stable versions exist', () => {
    const versions = ['v1.2.0', 'v2.0.0+incompatible', 'v1.5.0'];
    expect(pickLatestGoVersion(versions)).toBe('v1.5.0');
  });

  it('falls back to the last element when all versions are pseudo/pre-release', () => {
    const versions = [
      'v0.0.0-20210101120000-aaa111bbb222',
      'v0.0.0-20220202130000-ccc333ddd444',
    ];
    expect(pickLatestGoVersion(versions)).toBe('v0.0.0-20220202130000-ccc333ddd444');
  });

  it('handles a mix of stable and incompatible, picks max stable', () => {
    const versions = [
      'v3.0.0+incompatible',
      'v1.0.0',
      'v1.1.0',
      'v0.0.0-20190901000000-abcdef123456',
    ];
    expect(pickLatestGoVersion(versions)).toBe('v1.1.0');
  });

  it('returns the single stable version even when pseudo-versions appear before it', () => {
    const versions = [
      'v0.0.0-20200101000000-deadbeef1234',
      'v1.0.0',
    ];
    expect(pickLatestGoVersion(versions)).toBe('v1.0.0');
  });
});

// The version length limit (lib/scan/work-budget.ts): a version of exactly
// MAX_VERSION_CHARS characters is still picked, unchanged; a longer one is
// none this picker could answer about (it is the same limit the Go module
// reader applies to a go.mod require, so both inputs of the age comparison
// stay bounded). A skipped version marks the scan degraded once.
describe('pickLatestGoVersion: versions past MAX_VERSION_CHARS', () => {
  const atLimit = 'v1.0.' + '9'.repeat(MAX_VERSION_CHARS - 5);
  const over = `${atLimit}9`;
  const PRE = 'v0.0.0-20210101000000-aaa111bbb222';
  const SKIPPED = `go versions: over ${MAX_VERSION_CHARS} characters, skipped`;

  const PICKS = [
    {
      what: 'a stable version past the limit is skipped, the highest of the rest wins',
      versions: ['v1.0.0', over, 'v2.0.0'],
      picked: 'v2.0.0',
      note: SKIPPED,
    },
    {
      what: 'an over-long version that would out-rank every other is skipped, not picked',
      versions: ['v1.0.1', `v1.0.${'9'.repeat(300)}`],
      picked: 'v1.0.1',
      note: SKIPPED,
    },
    {
      what: 'a version of exactly the limit is kept and wins, byte-identical',
      versions: ['v1.0.1', atLimit],
      picked: atLimit,
      note: null,
    },
    {
      what: 'the pre-release fallback skips an over-long last element',
      versions: [PRE, `v0.0.0-${'9'.repeat(300)}`],
      picked: PRE,
      note: SKIPPED,
    },
    {
      what: 'a list of nothing but over-long versions picks nothing',
      versions: [over, `v0.0.0-${'8'.repeat(300)}`],
      picked: '',
      note: SKIPPED,
    },
    {
      what: 'a list within the limit picks as before',
      versions: ['v1.3.0', 'v1.10.0', 'v1.2.0'],
      picked: 'v1.10.0',
      note: null,
    },
  ];

  it.each(PICKS)('$what', async ({ versions, picked, note }) => {
    const { value, degraded } = await trackDegraded(async () => pickLatestGoVersion(versions));
    expect(value).toBe(picked);
    expect(degraded).toBe(note);
  });

  // The shape that made the pick quadratic: an unbounded version (60,000
  // digits, the highest of the list) wins the first comparison and is then
  // parsed again on every later entry, about 12 seconds of CPU time on the largest list the Go
  // proxy lookup delivers (4 MiB, GO_PROXY_MAX_BYTES). Past the limit the
  // version is skipped before it is ever parsed, and a kept version is
  // parsed exactly once, so one pass costs one parse per entry. The bound
  // is 2000 ms: about twenty times what the bounded pick takes on a desktop
  // core here, and above what even a runner slowed by coverage needs.
  const MIB = 1_048_576;
  const LONG = `v99999.0.${'3'.repeat(59_994)}`; // 60,000 characters, outranks every v1.* entry

  const bigList: string[] = [];
  {
    let size = LONG.length + 1;
    for (let i = 0; ; i++) {
      const v = `v1.${i}.0`;
      if (size + v.length + 1 > 4 * MIB) break;
      bigList.push(v);
      size += v.length + 1;
    }
  }
  bigList.splice(bigList.length >> 1, 0, LONG);

  it('a 4 MiB list with one 60,000-digit version: under 2000 ms of CPU time', async () => {
    // The long version is the would-be winner: without the bound it is picked.
    const expected = bigList[bigList.length - 1];
    expect(expected).not.toBe(LONG);
    const before = process.cpuUsage();
    const { value, degraded } = await trackDegraded(async () => pickLatestGoVersion(bigList));
    const used = process.cpuUsage(before);

    expect(value).toBe(expected);
    expect(degraded).toBe(SKIPPED);
    expect((used.user + used.system) / 1000).toBeLessThan(2_000);
  }, 120_000);
});
