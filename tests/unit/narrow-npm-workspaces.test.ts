/**
 * Unit tests for the npm workspace part of the narrow lockfile override
 * (lib/manifest-discovery.ts, tasks b031d380 and 15162e9f): workspace
 * membership comes from the root package-lock.json (its folder and
 * `link: true` entries); the `workspaces` patterns only demote a linked folder
 * they do not match (`matchWorkspacePatterns`), they never prove one.
 *
 * Part 1 enumerates the truth tables of the two pure predicates
 * (`provenWorkspaceFolders`, `workspaceMemberLockKey`) against expectations
 * written as plain boolean logic, not by calling the code under test, and the
 * features of the pattern matcher (differential tests against npm itself are in
 * narrow-npm-workspace-patterns-npm.test.ts, a real-npm oracle in
 * narrow-npm-workspaces-npm-oracle.test.ts).
 *
 * Part 2 drives `resolveNarrowNpm` on a workspace fixture. The fixture is
 * droppable as it stands (the positive control pins that), and every negative
 * test breaks exactly one thing and expects the drop to turn false:
 *
 *   root `package.json` (workspaces `packages/*`, devDependencies vite ^7.3.5
 *   and vitest ^3.2.0), members `packages/a` (vite ^7.3.5, member b ^1.0.0) and
 *   `packages/b` (vite ^7.0.0); one root `package-lock.json` with vite 7.3.7 at
 *   the top level and a transitive vite 6.4.0 under vitest. The baseline floor
 *   7.0.0 (b's range) is installed nowhere.
 *
 * Part 3 feeds adversarial lockfiles (huge maps, `..` keys, absolute paths,
 * backslashes, links outside the repository, duplicate names) and bounds the
 * time.
 *
 * Part 4 covers the folder bounds (depth and length of a member folder), the
 * dependency spec rule (a workspace is narrowed only when every spec the scan
 * reads is a registry spec: `isRegistrySpec`, `registrySpecCount`,
 * `repoHasOnlyRegistrySpecs`, and the same through `resolveNarrowNpm`), a
 * member in a directory the scan does not read, and a surviving-mutant
 * scenario for the root-containment check of the candidate list.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import semver from 'semver';
import {
  MAX_LOCK_INDEX_NODES,
  MAX_MEMBER_FOLDER_CHARS,
  MAX_MEMBER_FOLDER_SEGMENTS,
  MAX_SLOW_SPEC_CHARS,
  MAX_WORKSPACE_MATCH_STEPS,
  MAX_WORKSPACE_PATTERN_CHARS,
  MAX_WORKSPACE_PATTERN_GLOBSTARS,
  MAX_WORKSPACE_PATTERNS,
  isRegistrySpec,
  matchWorkspacePatterns,
  provenWorkspaceFolders,
  registrySpecCount,
  repoHasOnlyRegistrySpecs,
  resolveNarrowNpm,
  workspaceMemberLockKey,
  type NarrowNpmInputs,
} from '@/lib/manifest-discovery';
import { countSemverWork } from './helpers/semver-work';
import { pkg } from './helpers/npm-repo-fixture';
import { trackDegraded } from '@/lib/scan/degraded';

type Files = Record<string, string>;
type Packages = Record<string, unknown>;

// ---- part 1: truth tables of the pure predicates ------------------------------

describe('provenWorkspaceFolders: truth table', () => {
  // Eleven independent conditions. Each is true in the fixture and has one
  // representative way to be false; every combination is built and checked.
  const DIMENSIONS = [
    'lockShape', // lockfileVersion 3 with a packages map (false: lockfileVersion 1)
    'rootEntry', // the root entry "" is an object (false: absent)
    'patterns', // the package.json value is an npm shape (false: an empty array, recorded as is)
    'recorded', // the root entry records the same value (false: another pattern list)
    'folderEntry', // the folder has an entry of its own (false: absent)
    'linkEntry', // node_modules/<name> exists (false: absent)
    'linkResolves', // the link resolves to exactly the folder (false: a trailing slash)
    'noStrayLink', // no other link entry (false: a link to a folder that is no candidate)
    'cleanFolder', // the folder is a clean relative path (false: it holds a `..` segment)
    'linkableName', // the name addresses one node_modules entry (false: a name with `..`)
    'patternsMatch', // the patterns match the folder (false: `apps/*`, recorded unchanged)
  ] as const;
  type Dim = (typeof DIMENSIONS)[number];

  const build = (on: Record<Dim, boolean>) => {
    const folder = on.cleanFolder ? 'packages/a' : 'packages/x/../a';
    const name = on.linkableName ? 'a' : '../a';
    const pkgWorkspaces = !on.patterns ? [] : on.patternsMatch ? ['packages/*'] : ['apps/*'];
    const recorded = on.recorded ? pkgWorkspaces : ['packages/*', 'tools/*'];
    const packages: Packages = {};
    if (on.rootEntry) packages[''] = { name: 'root', workspaces: recorded };
    if (on.folderEntry) packages[folder] = { name, version: '1.0.0' };
    if (on.linkEntry) packages[`node_modules/${name}`] = { resolved: on.linkResolves ? folder : `${folder}/`, link: true };
    if (!on.noStrayLink) {
      packages['node_modules/tool'] = { resolved: 'tools/tool', link: true };
      packages['tools/tool'] = { version: '1.0.0' };
    }
    const lock = on.lockShape ? { lockfileVersion: 3, packages } : { lockfileVersion: 1, dependencies: {} };
    return { pkgWorkspaces, lock, folder, name };
  };

  // The expectation, from the rule alone: the lockfile proves something only
  // with a known shape, a root entry, an npm pattern value recorded unchanged,
  // and every link entry resolving to a linked candidate folder. The candidate
  // is linked when its folder entry and its link resolving to it both exist and
  // its folder and name are clean, and proven when it is linked and the
  // patterns match its folder. Its own link counts as a link entry: when the
  // candidate is not linked, that link resolves to no linked folder; when it is
  // linked but the patterns do not match, the link is still accounted for.
  const expected = (on: Record<Dim, boolean>): string[] | null => {
    const lockOk = on.lockShape && on.rootEntry && on.patterns && on.recorded;
    const linked = on.folderEntry && on.linkEntry && on.linkResolves && on.cleanFolder && on.linkableName;
    const linksAccounted = on.noStrayLink && (!on.linkEntry || linked);
    if (!lockOk || !linksAccounted) return null;
    return linked && on.patternsMatch ? [on.cleanFolder ? 'packages/a' : 'packages/x/../a'] : [];
  };

  const combos: Array<Record<Dim, boolean>> = [];
  for (let bits = 0; bits < 1 << DIMENSIONS.length; bits++) {
    combos.push(Object.fromEntries(DIMENSIONS.map((d, i) => [d, (bits & (1 << i)) !== 0])) as Record<Dim, boolean>);
  }

  it(`matches the rule on all ${1 << DIMENSIONS.length} combinations`, () => {
    const mismatches: string[] = [];
    let proven = 0;
    let empty = 0;
    for (const on of combos) {
      const { pkgWorkspaces, lock, folder, name } = build(on);
      const got = provenWorkspaceFolders(pkgWorkspaces, lock, [{ folder, name }]);
      const want = expected(on);
      const gotList = got === null ? null : [...got];
      if (JSON.stringify(gotList) !== JSON.stringify(want)) mismatches.push(`${JSON.stringify(on)} got ${JSON.stringify(gotList)} want ${JSON.stringify(want)}`);
      if (want !== null && want.length === 1) proven++;
      if (want !== null && want.length === 0) empty++;
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    // non-vacuous: all three outcomes occur
    expect(proven).toBe(1);
    expect(empty).toBeGreaterThan(0);
  });

  it('each condition alone, with all others true, decides the outcome', () => {
    const all = Object.fromEntries(DIMENSIONS.map((d) => [d, true])) as Record<Dim, boolean>;
    const { pkgWorkspaces, lock, folder, name } = build(all);
    expect([...(provenWorkspaceFolders(pkgWorkspaces, lock, [{ folder, name }]) ?? [])]).toEqual(['packages/a']);
    for (const d of DIMENSIONS) {
      const on = { ...all, [d]: false };
      const b = build(on);
      const got = provenWorkspaceFolders(b.pkgWorkspaces, b.lock, [{ folder: b.folder, name: b.name }]);
      expect(got === null ? null : [...got], d).toEqual(expected(on));
      expect(got === null || got.size === 0, `${d} false must not prove the member`).toBe(true);
    }
  });
});

describe('provenWorkspaceFolders: the variants of each condition', () => {
  const okPackages = (): Packages => ({
    '': { name: 'root', workspaces: ['packages/*'] },
    'node_modules/a': { resolved: 'packages/a', link: true },
    'packages/a': { name: 'a', version: '1.0.0' },
  });
  const prove = (packages: Packages, extra: { workspaces?: unknown; folder?: string; name?: unknown; lock?: unknown } = {}) => {
    const lock = 'lock' in extra ? extra.lock : { lockfileVersion: 3, packages };
    const got = provenWorkspaceFolders(
      'workspaces' in extra ? extra.workspaces : ['packages/*'],
      lock,
      [{ folder: extra.folder ?? 'packages/a', name: 'name' in extra ? extra.name : 'a' }],
    );
    return got === null ? null : [...got];
  };

  it('positive control, version 2 and 3', () => {
    expect(prove(okPackages())).toEqual(['packages/a']);
    expect(provenWorkspaceFolders(['packages/*'], { lockfileVersion: 2, packages: okPackages(), dependencies: {} }, [{ folder: 'packages/a', name: 'a' }])).toEqual(new Set(['packages/a']));
  });

  it('a lockfile of another shape proves nothing', () => {
    for (const lock of [null, 'x', [], {}, { lockfileVersion: 1, packages: okPackages() }, { lockfileVersion: 4, packages: okPackages() }, { lockfileVersion: '3', packages: okPackages() }, { lockfileVersion: 3 }, { lockfileVersion: 3, packages: [] }]) {
      expect(prove(okPackages(), { lock }), JSON.stringify(lock)).toBeNull();
    }
  });

  it('a root entry that is not an object proves nothing', () => {
    for (const root of [undefined, null, 'root', []]) {
      const packages = okPackages();
      if (root === undefined) delete packages[''];
      else packages[''] = root;
      expect(prove(packages)).toBeNull();
    }
  });

  it('a package.json workspaces value npm does not read (or does not record) proves nothing, even when recorded the same', () => {
    for (const value of [[], false, null, 'packages/*', {}, { packages: [] }, { nohoist: ['x'] }, [1], ['packages/*', 2], { packages: 'packages/*' }]) {
      const packages = okPackages();
      packages[''] = { name: 'root', workspaces: value };
      expect(prove(packages, { workspaces: value }), JSON.stringify(value)).toBeNull();
    }
  });

  it('the object form proves when recorded the same', () => {
    const value = { packages: ['packages/*'], nohoist: ['**/x'] };
    const packages = okPackages();
    packages[''] = { name: 'root', workspaces: value };
    expect(prove(packages, { workspaces: value })).toEqual(['packages/a']);
  });

  it('a recorded value that differs in any way proves nothing (stale lockfile)', () => {
    for (const recorded of [undefined, ['packages/*', 'tools/*'], ['packages/**'], ['./packages/*'], { packages: ['packages/*'] }, 'packages/*', ['packages/*', '!packages/a']]) {
      const packages = okPackages();
      packages[''] = recorded === undefined ? { name: 'root' } : { name: 'root', workspaces: recorded };
      expect(prove(packages), JSON.stringify(recorded)).toBeNull();
    }
  });

  it('the patterns only demote: a linked folder they do not match is not proven, and its link still counts as read', () => {
    // packages/a does not match `apps/*`: not proven, but the lockfile still
    // proves (an empty set, not null), so other members keep their proof
    const packages = okPackages();
    packages[''] = { name: 'root', workspaces: ['apps/*'] };
    expect(prove(packages, { workspaces: ['apps/*'] })).toEqual([]);
    packages['node_modules/w'] = { resolved: 'apps/w', link: true };
    packages['apps/w'] = { name: 'w', version: '1.0.0' };
    const both = provenWorkspaceFolders(['apps/*'], { lockfileVersion: 3, packages }, [
      { folder: 'packages/a', name: 'a' },
      { folder: 'apps/w', name: 'w' },
    ]);
    expect(both === null ? null : [...both]).toEqual(['apps/w']);
  });

  it('the patterns never prove: a folder they match without its link is not proven', () => {
    const packages = okPackages();
    delete packages['node_modules/a'];
    expect(prove(packages)).toEqual([]);
    const noEntry = okPackages();
    delete noEntry['node_modules/a'];
    delete noEntry['packages/a'];
    expect(prove(noEntry)).toEqual([]);
  });

  it('the folder entry must be an object, not a link, not extraneous, and named like the member when it names one', () => {
    for (const entry of [undefined, null, '1.0.0', { name: 'b', version: '1.0.0' }, { version: '1.0.0', link: true }, { version: '1.0.0', link: false }, { version: '1.0.0', extraneous: true }]) {
      const packages = okPackages();
      if (entry === undefined) delete packages['packages/a'];
      else packages['packages/a'] = entry;
      // the member's own link then resolves to an unproven folder
      expect(prove(packages), JSON.stringify(entry)).toBeNull();
    }
    const unnamed = okPackages();
    unnamed['packages/a'] = { version: '1.0.0' };
    expect(prove(unnamed)).toEqual(['packages/a']);
  });

  it('the link must be `link: true`, not extraneous, and resolve to exactly the folder', () => {
    for (const link of [
      { resolved: 'packages/a', link: 'true' },
      { resolved: 'packages/a', link: 1 },
      { resolved: 'packages/a', link: true, extraneous: true },
      { resolved: 'packages/a/', link: true },
      { resolved: './packages/a', link: true },
      { resolved: '/packages/a', link: true },
      { resolved: '/repo/packages/a', link: true },
      { resolved: 'packages\\a', link: true },
      { resolved: 'packages/x/../a', link: true },
      { resolved: 'Packages/a', link: true },
      { resolved: '../repo/packages/a', link: true },
      { link: true },
      { resolved: ['packages/a'], link: true },
    ]) {
      const packages = okPackages();
      packages['node_modules/a'] = link;
      expect(prove(packages), JSON.stringify(link)).toBeNull();
    }
    // a link that is not a link entry at all leaves the member unproven
    for (const link of [undefined, null, { resolved: 'packages/a' }, { resolved: 'packages/a', link: false }, { version: '1.0.0' }]) {
      const packages = okPackages();
      if (link === undefined) delete packages['node_modules/a'];
      else packages['node_modules/a'] = link;
      expect(prove(packages), JSON.stringify(link)).toEqual([]);
    }
  });

  it('every other link entry must resolve to a proven folder', () => {
    for (const [key, entry] of [
      ['node_modules/shared', { resolved: '../shared', link: true }],
      ['node_modules/abs', { resolved: '/etc', link: true }],
      ['node_modules/self', { resolved: '', link: true }],
      ['node_modules/tool', { resolved: 'tools/tool', link: true }],
      ['packages/a/node_modules/tool', { resolved: 'tools/tool', link: true }],
      ['node_modules/odd', { resolved: 'packages/a', link: 'yes' }],
      ['node_modules/nores', { link: true }],
    ] as Array<[string, unknown]>) {
      const packages = okPackages();
      packages[key] = entry;
      expect(prove(packages), key).toBeNull();
    }
    // a second link to the proven folder is accounted for
    const twice = okPackages();
    twice['node_modules/alias-of-a'] = { resolved: 'packages/a', link: true };
    twice['packages/b/node_modules/a'] = { resolved: 'packages/a', link: true };
    expect(prove(twice)).toEqual(['packages/a']);
  });

  it('a folder that is no clean relative path is never proven', () => {
    for (const folder of ['', '/packages/a', 'packages//a', './packages/a', 'packages/./a', 'packages/../a', '..', 'packages\\a', 'packages/node_modules/a', 'packages/Node_Modules/a']) {
      const packages: Packages = {
        '': { name: 'root', workspaces: ['packages/*'] },
        'node_modules/a': { resolved: folder, link: true },
        [folder]: { name: 'a', version: '1.0.0' },
      };
      expect(prove(packages, { folder }), JSON.stringify(folder)).toBeNull();
    }
  });

  it('a name that does not address one node_modules entry is never proven', () => {
    for (const name of [undefined, null, 1, '', '.a', '..', '../a', 'a/b', 'ab/c', '@scope', '@/a', '@scope/', '@scope/.a', '@scope/a/b', 'a\\b', 'node_modules', '@node_modules/a']) {
      const packages: Packages = {
        '': { name: 'root', workspaces: ['packages/*'] },
        [`node_modules/${String(name)}`]: { resolved: 'packages/a', link: true },
        'packages/a': { version: '1.0.0' },
      };
      expect(prove(packages, { name }), JSON.stringify(name)).toBeNull();
    }
    const scoped: Packages = {
      '': { name: 'root', workspaces: ['packages/*'] },
      'node_modules/@scope/a': { resolved: 'packages/a', link: true },
      'packages/a': { name: '@scope/a', version: '1.0.0' },
    };
    expect(prove(scoped, { name: '@scope/a' })).toEqual(['packages/a']);
  });

  it('own properties only: __proto__ and constructor keys are not looked up on the prototype', () => {
    // `*` matches the top-level folders `__proto__` and `constructor`
    const packages = JSON.parse('{"": {"workspaces": ["*"]}, "__proto__": {"version": "1.0.0"}, "node_modules/__proto__": {"resolved": "__proto__", "link": true}}');
    expect([...(provenWorkspaceFolders(['*'], { lockfileVersion: 3, packages }, [{ folder: '__proto__', name: '__proto__' }]) ?? [])]).toEqual(['__proto__']);
    const missing = { '': { workspaces: ['*'] } };
    expect([...(provenWorkspaceFolders(['*'], { lockfileVersion: 3, packages: missing }, [{ folder: 'constructor', name: 'constructor' }]) ?? ['x'])]).toEqual([]);
  });

  it('a lockfile above the entry budget proves nothing', () => {
    const packages: Packages = okPackages();
    for (let i = 0; i <= MAX_LOCK_INDEX_NODES; i++) packages[`node_modules/f${i}`] = { version: '1.0.0' };
    expect(prove(packages)).toBeNull();
  });
});

describe('matchWorkspacePatterns: what it reads', () => {
  const FOLDERS = [
    'packages',
    'packages/a',
    'packages/ab',
    'packages/b',
    'packages/b/inner',
    'packages/x-ui',
    'packages/a/x',
    'packages/a/b/x',
    'packages/x',
    'packages/.hidden',
    'packages/.hidden/x',
    'apps/a',
    'tools/t',
  ];
  const match = (workspaces: unknown, folders: string[] = FOLDERS) => {
    const got = matchWorkspacePatterns(workspaces, folders);
    return got instanceof Set ? [...got].sort() : got;
  };
  const sorted = (list: string[]) => [...list].sort();

  it('a literal folder path matches that folder only', () => {
    expect(match(['packages/a'])).toEqual(['packages/a']);
    expect(match(['packages/a', 'tools/t'])).toEqual(['packages/a', 'tools/t']);
    expect(match(['packages'])).toEqual(['packages']);
  });

  it('`*` matches within one segment, never across a slash', () => {
    expect(match(['packages/*'])).toEqual(sorted(['packages/a', 'packages/ab', 'packages/b', 'packages/x-ui', 'packages/x']));
    expect(match(['packages/a*'])).toEqual(['packages/a', 'packages/ab']);
    expect(match(['packages/*-ui'])).toEqual(['packages/x-ui']);
    expect(match(['*/a'])).toEqual(['apps/a', 'packages/a']);
    expect(match(['*'])).toEqual(['packages']);
    // a run of stars is one star, also `***` (not a globstar)
    expect(match(['packages/***'])).toEqual(match(['packages/*']));
    expect(match(['packages/a**'])).toEqual(['packages/a', 'packages/ab']);
  });

  it('`**` matches zero or more segments, the folder before it included', () => {
    expect(match(['packages/**'])).toEqual(sorted(FOLDERS.filter((f) => f.startsWith('packages') && !f.includes('.'))));
    expect(match(['packages/**/x'])).toEqual(['packages/a/b/x', 'packages/a/x', 'packages/x']);
    expect(match(['**'])).toEqual(sorted(FOLDERS.filter((f) => !f.includes('.'))));
    expect(match(['**/a'])).toEqual(['apps/a', 'packages/a']);
    expect(match(['packages/**/**/x'])).toEqual(match(['packages/**/x']));
  });

  it('`*` and `**` skip a segment starting with a dot; a pattern segment starting with a dot matches it', () => {
    expect(match(['packages/*'])).not.toContain('packages/.hidden');
    expect(match(['packages/**'])).not.toContain('packages/.hidden/x');
    expect(match(['packages/.hidden'])).toEqual(['packages/.hidden']);
    expect(match(['packages/.*'])).toEqual(['packages/.hidden']);
    expect(match(['packages/.hidden/*'])).toEqual(['packages/.hidden/x']);
  });

  it('a trailing slash and a leading ./ or / change nothing', () => {
    for (const ws of [['packages/*/'], ['./packages/*'], ['/packages/*'], ['.//packages/*'], ['///packages/*/']]) {
      expect(match(ws), JSON.stringify(ws)).toEqual(match(['packages/*']));
    }
    expect(match(['packages/a/'])).toEqual(['packages/a']);
    expect(match(['./tools/t/'])).toEqual(['tools/t']);
  });

  it('an odd number of leading ! negates, an even number does not', () => {
    expect(match(['packages/*', '!packages/b'])).toEqual(sorted(['packages/a', 'packages/ab', 'packages/x-ui', 'packages/x']));
    expect(match(['packages/*', '!!packages/b'])).toEqual(match(['packages/*']));
    expect(match(['packages/*', '!!!packages/b'])).toEqual(match(['packages/*', '!packages/b']));
    expect(match(['packages/*', '!./packages/b'])).toEqual(match(['packages/*', '!packages/b']));
  });

  it('a negation excludes the folder, with a trailing slash too; `/**` excludes what is below as well', () => {
    expect(match(['packages/*', '!packages/b/'])).toEqual(match(['packages/*', '!packages/b']));
    expect(match(['packages/**', '!packages/b/**'])).not.toContain('packages/b');
    expect(match(['packages/**', '!packages/b/**'])).not.toContain('packages/b/inner');
    expect(match(['packages/**', '!packages/b'])).toContain('packages/b/inner');
    expect(match(['packages/**', '!packages/b'])).not.toContain('packages/b');
    // a negation matches a segment starting with a dot (npm's ignore list reads with `dot`)
    expect(match(['packages/.hidden', '!packages/*'])).toEqual([]);
    // a negation with a dot segment after a globstar is read
    expect(match(['packages/*', '!**/.x'])).toEqual(match(['packages/*']));
  });

  it('negation order: a later pattern drops an earlier negation its text matches, a negation drops the patterns whose text it matches', () => {
    // a negation before the pattern still applies (the pattern's text `packages/*` does not match `packages/b`)
    expect(match(['!packages/b', 'packages/*'])).toEqual(match(['packages/*', '!packages/b']));
    // `packages/b` after the negation drops it
    expect(match(['packages/*', '!packages/b', 'packages/b'])).toEqual(match(['packages/*']));
    // `packages/b/inner` drops `!packages/b/**` entirely, so `packages/b` is back as well
    expect(match(['packages/**', '!packages/b/**', 'packages/b/inner'])).toEqual(match(['packages/**']));
    // `packages/a` drops `!packages/*`
    expect(match(['packages/*', '!packages/*', 'packages/a'])).toEqual(match(['packages/*']));
    // a negation that matches a pattern's text removes the pattern: nothing is left
    expect(match(['packages/a', '!packages/*'])).toEqual([]);
    expect(match(['packages/**', '!packages/*'])).toEqual([]);
    // only negations: nothing matches
    expect(match(['!packages/a'])).toEqual([]);
    // a pattern's text is compared case-sensitively and without `dot`
    expect(match(['packages/*', '!packages/B', 'packages/b'])).toEqual(match(['packages/*']));
    expect(match(['packages/*', '!packages/*', 'packages/.hidden'])).toEqual([]);
  });

  it("a pattern's text is read as a path with its trailing slash, as npm's minimatch reads it", () => {
    // `packages/b` does not match the negation `packages/b/` (the negation needs the slash): b stays excluded
    expect(match(['packages/*', '!packages/b/', 'packages/b'])).not.toContain('packages/b');
    // `packages/b/` matches the negation `packages/b` (a path may end in one slash): the negation is dropped
    expect(match(['packages/*', '!packages/b', 'packages/b/'])).toContain('packages/b');
    // `*` never matches an empty segment: `packages/` is not matched by `!packages/*`
    expect(match(['packages/', '!packages/*'])).toEqual(['packages']);
    // a globstar that ends the pattern needs a segment: `packages` does not match `!packages/**`, so the negation stays
    expect(match(['!packages/**', 'packages'])).toEqual([]);
    // a globstar that ends the pattern does not swallow a segment starting with a dot when it compares a text
    expect(match(['!packages/**', 'packages/.hidden'])).toEqual([]);
  });

  it('case: a pattern matches a folder whatever its case, a negation only in its own case', () => {
    expect(match(['Packages/*'])).toEqual(match(['packages/*']));
    expect(match(['PACKAGES/A'])).toEqual(['packages/a']);
    expect(match(['packages/*', '!packages/B'])).toEqual(match(['packages/*']));
  });

  it('case: a folder with upper-case letters is matched by a pattern of the same case and by a glob', () => {
    const folders = ['packages/MyLib', 'Apps/web', 'packages/mylib2'];
    expect(match(['packages/MyLib'], folders)).toEqual(['packages/MyLib']);
    expect(match(['Apps/*'], folders)).toEqual(['Apps/web']);
    expect(match(['packages/*'], folders)).toEqual(['packages/MyLib', 'packages/mylib2']);
    expect(match(['**'], folders)).toEqual(sorted(folders));
  });

  it('a negation matches with `dot`, the text of a pattern is compared without it', () => {
    // the text `packages/.hidden/**` is not matched by `!packages/*/*` (no dot:
    // `*` does not read `.hidden`), so the pattern stays; the folder
    // `packages/.hidden/x` is excluded (dot: `*` reads `x` and the folder)
    expect(match(['packages/.hidden/**', '!packages/*/*'])).toEqual(['packages/.hidden']);
    // the same negation with a plain folder name removes the pattern's text
    expect(match(['packages/hidden/**', '!packages/*/*'], ['packages/hidden', 'packages/hidden/x'])).toEqual([]);
  });

  it('the object form reads `packages`', () => {
    expect(match({ packages: ['packages/a'], nohoist: ['**'] })).toEqual(['packages/a']);
  });

  it('syntax the matcher does not support: the whole list is unsupported', () => {
    for (const pattern of [
      'packages/{a,b}',
      'packages/?',
      'packages/[ab]',
      'packages\\a',
      '#packages/a',
      'packages/../a',
      '../packages/a',
      'packages/./a',
      'packages//a',
      'packages/a//',
      'packages/@(a)',
      'packages/+(a)',
      'packages/!(a)',
      'packages/a b',
      'packages/ä',
      '',
      '!',
      './',
      '.',
      '**/.*',
      'packages/**/.hidden',
      // the dot segment is checked against the first globstar, a globstar after it does not hide it
      'x/**/.h/**',
      '**/.h/**',
      '**/.h/*/**',
    ]) {
      expect(match([pattern]), JSON.stringify(pattern)).toBe('unsupported');
      expect(match(['packages/*', pattern]), JSON.stringify(pattern)).toBe('unsupported');
      if (pattern !== '' && pattern !== '!' && !pattern.includes('.*') && !pattern.includes('.h')) {
        expect(match(['packages/*', `!${pattern}`]), JSON.stringify(pattern)).toBe('unsupported');
      }
    }
  });

  it('a pattern with more globstars than the matcher reads is unsupported (minimatch stops at 200 sections)', () => {
    expect(MAX_WORKSPACE_PATTERN_GLOBSTARS).toBe(100);
    const withGlobstars = (count: number, tail = 'a') => `${'**/'.repeat(count)}${tail}`;
    // a positive pattern: 100 globstars are read, 101 are not
    expect(match([withGlobstars(MAX_WORKSPACE_PATTERN_GLOBSTARS)])).toEqual(['apps/a', 'packages/a']);
    expect(match([withGlobstars(MAX_WORKSPACE_PATTERN_GLOBSTARS + 1)])).toBe('unsupported');
    // a negation: the same bound
    expect(match(['packages/*', `!${withGlobstars(MAX_WORKSPACE_PATTERN_GLOBSTARS)}`])).not.toBe('unsupported');
    expect(match(['packages/*', `!${withGlobstars(MAX_WORKSPACE_PATTERN_GLOBSTARS + 1)}`])).toBe('unsupported');
    // the count is per pattern: two patterns of 60 globstars are read
    expect(match([withGlobstars(60), withGlobstars(60, 'b')])).not.toBe('unsupported');
    // the shape that made the matcher drop members npm keeps: a positive with
    // 250 globstars, a negation with 201 sections of `*/**` (npm's minimatch
    // gives up on it and keeps the pattern, the plain reading removes it)
    const positive = withGlobstars(250);
    const negation = `!**/${'*/**/'.repeat(201)}a`;
    for (const ws of [[positive, negation], [negation, positive], ['packages/*', negation, positive]]) {
      expect(match(ws, ['packages/a', 'x/b/a'])).toBe('unsupported');
    }
    // through the proof: the folders stay proven
    const lock = { lockfileVersion: 3, packages: { '': { workspaces: [positive, negation] }, 'packages/a': { name: 'a' }, 'node_modules/a': { resolved: 'packages/a', link: true } } };
    expect(provenWorkspaceFolders([positive, negation], lock, [{ folder: 'packages/a', name: 'a' }])).toEqual(new Set(['packages/a']));
  });

  it("npm's walk over its negations: when it skips one that the pattern matches, the list is unsupported", () => {
    // npm drops the first `!packages/a` and steps past the second, so it keeps
    // excluding packages/a; the matcher does not rest on that
    expect(match(['packages/*', '!packages/a', '!packages/a', 'packages/a'])).toBe('unsupported');
    // the entry it steps past does not match the pattern: read as usual
    expect(match(['packages/*', '!packages/a', '!packages/b', 'packages/a'])).toEqual(sorted(['packages/a', 'packages/ab', 'packages/x-ui', 'packages/x']));
  });

  it('a value npm does not read is null', () => {
    for (const value of [null, 'packages/*', 1, {}, { packages: 'packages/*' }, [1], ['packages/*', null]]) {
      expect(match(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('bounds: the number of patterns, the length of a pattern, the matching work (null past each)', () => {
    expect([MAX_WORKSPACE_PATTERNS, MAX_WORKSPACE_PATTERN_CHARS, MAX_WORKSPACE_MATCH_STEPS]).toEqual([1000, 1024, 10_000_000]);
    const many = Array.from({ length: MAX_WORKSPACE_PATTERNS }, (_, i) => `packages/p${i}`);
    expect(match(many, ['packages/p7'])).toEqual(['packages/p7']);
    expect(match([...many, 'packages/a'], ['packages/a'])).toBeNull();
    const long = `packages/${'a'.repeat(MAX_WORKSPACE_PATTERN_CHARS - 'packages/'.length)}`;
    expect(long.length).toBe(MAX_WORKSPACE_PATTERN_CHARS);
    expect(match([long], ['packages/a'])).toEqual([]);
    expect(match([`${long}a`], ['packages/a'])).toBeNull();
    // the step budget: the same question with too few steps left is null
    expect(matchWorkspacePatterns(['packages/*'], ['packages/a'], 1_000)).toEqual(new Set(['packages/a']));
    expect(matchWorkspacePatterns(['packages/*'], ['packages/a'], 3)).toBeNull();
  });

  it('adversarial patterns within the bounds end quickly', () => {
    const star = Array.from({ length: MAX_WORKSPACE_PATTERNS }, (_, i) => `${'*a'.repeat(250)}/**/${'**/b/'.repeat(MAX_WORKSPACE_PATTERN_GLOBSTARS - 2)}${i}`.slice(0, MAX_WORKSPACE_PATTERN_CHARS));
    const negations = star.map((p, i) => (i % 2 === 0 ? `!${p}`.slice(0, MAX_WORKSPACE_PATTERN_CHARS) : p));
    const folders = Array.from({ length: 100 }, (_, i) => `${'a'.repeat(120)}/${'b/'.repeat(14)}${i}`);
    const started = performance.now();
    const got = matchWorkspacePatterns(negations, folders);
    const elapsed = performance.now() - started;
    expect(got).toBeNull(); // the step budget ran out
    expect(elapsed).toBeLessThan(5_000);
  }, 30_000);
});

describe('provenWorkspaceFolders: the lockfile proves, the patterns only demote', () => {
  // One candidate, packages/a. Linked: the lockfile has its folder entry and
  // links node_modules/a to it (not linked: no link entry). Patterns: they
  // match the folder, do not match it, use syntax the matcher does not
  // support, or exceed a bound; recorded unchanged in the root entry. Which
  // input wins: a bound makes the root prove nothing (null); otherwise the
  // lockfile decides the proof and the patterns can only take it away, and
  // unsupported patterns take nothing away.
  const PATTERNS = {
    match: ['packages/*'],
    noMatch: ['apps/*'],
    unsupported: ['packages/{a,b}'],
    overBound: Array.from({ length: MAX_WORKSPACE_PATTERNS + 1 }, () => 'packages/*'),
  } as const;
  const prove = (linked: boolean, patterns: readonly string[]) => {
    const packages: Packages = {
      '': { name: 'root', workspaces: patterns },
      'packages/a': { name: 'a', version: '1.0.0' },
    };
    if (linked) packages['node_modules/a'] = { resolved: 'packages/a', link: true };
    const got = provenWorkspaceFolders(patterns, { lockfileVersion: 3, packages }, [{ folder: 'packages/a', name: 'a' }]);
    return got === null ? null : [...got];
  };
  const EXPECTED: Record<string, string[] | null> = {
    'linked,match': ['packages/a'],
    'linked,noMatch': [],
    'linked,unsupported': ['packages/a'],
    'linked,overBound': null,
    'unlinked,match': [],
    'unlinked,noMatch': [],
    'unlinked,unsupported': [],
    'unlinked,overBound': null,
  };
  for (const linked of [true, false]) {
    for (const [kind, patterns] of Object.entries(PATTERNS)) {
      const key = `${linked ? 'linked' : 'unlinked'},${kind}`;
      it(key, () => {
        expect(prove(linked, patterns)).toEqual(EXPECTED[key]);
      });
    }
  }
});

describe('workspaceMemberLockKey: truth table', () => {
  // own: <folder>/node_modules/vite; between: <parent>/node_modules/vite for a
  // parent folder of the member; hoisted: node_modules/vite (its presence never
  // changes the answer, which names the key npm resolves from).
  for (const folder of ['a', 'packages/a', 'packages/group/a']) {
    for (const own of [false, true]) {
      for (const between of [false, true]) {
        for (const hoisted of [false, true]) {
          const parents = folder.split('/').slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join('/'));
          if (between && parents.length === 0) continue;
          it(`${folder}: own ${own}, between ${between}, hoisted ${hoisted}`, () => {
            const packages: Packages = {};
            if (own) packages[`${folder}/node_modules/vite`] = { version: '7.3.6' };
            if (between) packages[`${parents[parents.length - 1]}/node_modules/vite`] = { version: '7.3.5' };
            if (hoisted) packages['node_modules/vite'] = { version: '7.3.7' };
            const want = own ? `${folder}/node_modules/vite` : between ? null : 'node_modules/vite';
            expect(workspaceMemberLockKey(packages, folder, 'vite')).toBe(want);
          });
        }
      }
    }
  }

  it('every parent folder is checked, not only the nearest', () => {
    expect(workspaceMemberLockKey({ 'packages/node_modules/vite': {} }, 'packages/group/a', 'vite')).toBeNull();
    expect(workspaceMemberLockKey({ 'packages/group/node_modules/vite': {} }, 'packages/group/a', 'vite')).toBeNull();
  });

  it('a key of another name, a deeper copy or a sibling folder does not count', () => {
    const packages = {
      'packages/a/node_modules/vitest/node_modules/vite': {},
      'packages/b/node_modules/vite': {},
      'packages/a/node_modules/vite-plugin': {},
      'packages/ab/node_modules/vite': {},
    };
    expect(workspaceMemberLockKey(packages, 'packages/a', 'vite')).toBe('node_modules/vite');
  });

  it('scoped names', () => {
    expect(workspaceMemberLockKey({ 'packages/a/node_modules/@s/x': {} }, 'packages/a', '@s/x')).toBe('packages/a/node_modules/@s/x');
    expect(workspaceMemberLockKey({}, 'packages/a', '@s/x')).toBe('node_modules/@s/x');
  });

  it('own properties only', () => {
    const packages = JSON.parse('{"__proto__": {}}');
    expect(workspaceMemberLockKey(packages, 'packages/a', 'constructor')).toBe('node_modules/constructor');
  });
});

// ---- part 2: the workspace shape through resolveNarrowNpm ---------------------

function inputs(manifests: Files, locks: Files, overrides: Partial<NarrowNpmInputs> = {}): NarrowNpmInputs {
  return {
    manifestPaths: Object.keys(manifests),
    manifestFiles: Object.entries(manifests).map(([path, content]) => ({ path, content })),
    lockfileFiles: Object.entries(locks).map(([path, content]) => ({ path, content })),
    observedLockfilePaths: { npm: Object.keys(locks), yarn: [] },
    observedTreeFacts: { foreignLockfilePaths: [], manifestsCapped: false, npmrcPaths: [], packageManagerConfigPaths: [] },
    ...overrides,
  };
}

const WS = ['packages/*'];
const ROOT_DEV = { vite: '^7.3.5', vitest: '^3.2.0' };
const rootManifest = (extra: object = {}) => ({ name: 'root', private: true, workspaces: WS, devDependencies: ROOT_DEV, ...extra });
const memberA = (extra: object = {}) => ({ name: 'a', version: '1.0.0', dependencies: { vite: '^7.3.5', b: '^1.0.0' }, ...extra });
const memberB = (extra: object = {}) => ({ name: 'b', version: '1.0.0', dependencies: { vite: '^7.0.0' }, ...extra });

const manifests = (): Files => ({
  'package.json': pkg(rootManifest()),
  'packages/a/package.json': pkg(memberA()),
  'packages/b/package.json': pkg(memberB()),
});
const lockPackages = (): Packages => ({
  '': { name: 'root', workspaces: WS, devDependencies: ROOT_DEV },
  'node_modules/a': { resolved: 'packages/a', link: true },
  'node_modules/b': { resolved: 'packages/b', link: true },
  'node_modules/vite': { version: '7.3.7' },
  'node_modules/vitest': { version: '3.2.4', dependencies: { vite: '^6.0.0' } },
  'node_modules/vitest/node_modules/vite': { version: '6.4.0' },
  'packages/a': { name: 'a', version: '1.0.0', dependencies: { vite: '^7.3.5', b: '^1.0.0' } },
  'packages/b': { name: 'b', version: '1.0.0', dependencies: { vite: '^7.0.0' } },
});
const lockOf = (packages: Packages, lockfileVersion = 3) => JSON.stringify({ lockfileVersion, requires: true, packages });
const locks = (packages: Packages = lockPackages()): Files => ({ 'package-lock.json': lockOf(packages) });

const resolve = (m: Files = manifests(), l: Files = locks(), o: Partial<NarrowNpmInputs> = {}) => resolveNarrowNpm(inputs(m, l, o));
const droppable = (m?: Files, l?: Files, o?: Partial<NarrowNpmInputs>, version = '7.0.0') => resolve(m, l, o).dropSafe('vite', version);
const versions = (r: ReturnType<typeof resolveNarrowNpm>) => r.additions.map((a) => `${a.name}@${a.version}`).sort();
const withPackages = (edit: (p: Packages) => void): Files => {
  const p = lockPackages();
  edit(p);
  return locks(p);
};
const withManifest = (path: string, body: object): Files => ({ ...manifests(), [path]: pkg(body) });

describe('workspace: positive control', () => {
  it('drops the floor no lockfile installs and adds the hoisted version every declarer resolves', () => {
    const r = resolve();
    expect(r.dropSafe('vite', '7.0.0')).toBe(true);
    expect(r.dropSafe('vite', '7.3.5')).toBe(true);
    expect(versions(r)).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
  });

  it('keeps every version some entry installs (hoisted, nested transitive)', () => {
    const r = resolve();
    expect(r.dropSafe('vite', '7.3.7')).toBe(false);
    expect(r.dropSafe('vite', '6.4.0')).toBe(false);
  });

  it('never drops or adds a member name (the baseline never queries it)', () => {
    const r = resolve();
    expect(r.dropSafe('b', '1.0.0')).toBe(false);
    expect(versions(r).some((v) => v.startsWith('a@') || v.startsWith('b@'))).toBe(false);
  });

  it('lockfileVersion 2 like 3', () => {
    expect(droppable(manifests(), { 'package-lock.json': JSON.stringify({ lockfileVersion: 2, packages: lockPackages(), dependencies: {} }) })).toBe(true);
  });

  it('a nested workspace root below a plain root package.json, beside a standalone project', () => {
    const m: Files = {
      'package.json': pkg({ name: 'top', private: true }),
      'ws/package.json': pkg(rootManifest()),
      'ws/packages/a/package.json': pkg(memberA()),
      'ws/packages/b/package.json': pkg(memberB()),
      'app/package.json': pkg({ name: 'app', dependencies: { vite: '^8.3.0' } }),
    };
    const l: Files = {
      'package-lock.json': lockOf({ '': { name: 'top' } }),
      'ws/package-lock.json': lockOf(lockPackages()),
      'app/package-lock.json': lockOf({ '': { name: 'app' }, 'node_modules/vite': { version: '8.3.5' } }),
    };
    const r = resolve(m, l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(true);
    expect(versions(r)).toEqual(['vite@7.3.7', 'vite@8.3.5', 'vitest@3.2.4']);
  });

  it('the root alone (no member manifest) whose lockfile records its workspaces', () => {
    const m = { 'package.json': pkg(rootManifest()) };
    const l = withPackages((p) => {
      for (const k of ['node_modules/a', 'node_modules/b', 'packages/a', 'packages/b']) delete p[k];
    });
    const r = resolve(m, l);
    expect(r.dropSafe('vite', '7.3.5')).toBe(true);
    expect(versions(r)).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
  });

  it('a member dependency on another member, linked: its version must satisfy the range', () => {
    // positive control: b is 1.0.0, a declares ^1.0.0
    expect(droppable()).toBe(true);
    expect(droppable(withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', b: '^2.0.0' } })))).toBe(false);
    expect(droppable(withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', b: '*' } })))).toBe(true);
    // a spec that is no range only needs the entry
    expect(droppable(withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', b: 'latest' } })))).toBe(true);
    // ... unless it is a file: spec to a folder: npm installs that folder as a project of its own, so b is no member
    expect(droppable(withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', b: 'file:../b' } })))).toBe(false);
  });

  it('the linked member version comes from its package.json and must equal the lockfile folder entry', () => {
    expect(droppable(withManifest('packages/b/package.json', memberB({ version: '1.1.0' })))).toBe(false);
    expect(droppable(manifests(), withPackages((p) => (p['packages/b'] = { name: 'b', version: '1.1.0', dependencies: { vite: '^7.0.0' } })))).toBe(false);
    for (const version of [undefined, '', 'one', 1, '01.0.0']) {
      const m = withManifest('packages/b/package.json', { name: 'b', version, dependencies: { vite: '^7.0.0' } });
      const l = withPackages((p) => (p['packages/b'] = { name: 'b', version, dependencies: { vite: '^7.0.0' } }));
      expect(droppable(m, l), JSON.stringify(version)).toBe(false);
    }
  });

  it('the root depending on a member through a link follows the same rule', () => {
    const m = withManifest('package.json', rootManifest({ dependencies: { a: '^1.0.0' } }));
    expect(droppable(m)).toBe(true);
    const wrong = withManifest('package.json', rootManifest({ dependencies: { a: '^2.0.0' } }));
    expect(droppable(wrong)).toBe(false);
  });

  it('a link under another name than the member it resolves to does not satisfy a range', () => {
    const m = withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', bee: '^1.0.0' } }));
    const l = withPackages((p) => (p['node_modules/bee'] = { resolved: 'packages/b', link: true }));
    expect(droppable(m, l)).toBe(false);
  });

  it('a member that lists a dependency in range under its own folder is locked; that name keeps its floor, others drop', () => {
    const m = withManifest('packages/a/package.json', memberA({ dependencies: { vite: '^7.3.5', b: '^1.0.0', ms: '^2.0.0' } }));
    const l = withPackages((p) => {
      p['packages/a/node_modules/ms'] = { version: '2.1.3' };
      p['packages/a'] = { name: 'a', version: '1.0.0', dependencies: { vite: '^7.3.5', b: '^1.0.0', ms: '^2.0.0' } };
    });
    const r = resolve(m, l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(true);
    expect(r.dropSafe('ms', '2.0.0')).toBe(false);
  });

  it('dependencies and devDependencies of a member both take part', () => {
    const m = withManifest('packages/b/package.json', memberB({ dependencies: {}, devDependencies: { vite: '^7.0.0' } }));
    const l = withPackages((p) => (p['packages/b'] = { name: 'b', version: '1.0.0', devDependencies: { vite: '^7.0.0' } }));
    expect(droppable(m, l)).toBe(true);
  });
});

describe('workspace: what the root lockfile cannot prove keeps the floor', () => {
  it('root lockfile of lockfileVersion 1', () => {
    const l = { 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: { vite: { version: '7.3.7' } } }) };
    const r = resolve(manifests(), l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(versions(r)).toEqual([]);
  });

  it('no root lockfile', () => {
    const r = resolve(manifests(), {});
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(versions(r)).toEqual([]);
  });

  it('a root lockfile that was observed but not read, or does not parse', () => {
    const files = inputs(manifests(), locks());
    files.lockfileFiles = [];
    expect(resolveNarrowNpm(files).dropSafe('vite', '7.0.0')).toBe(false);
    expect(resolveNarrowNpm(files).additions).toEqual([]);
    expect(droppable(manifests(), { 'package-lock.json': '{ not json' })).toBe(false);
  });

  it('the lockfile does not record the workspaces (no additions from the workspace either)', () => {
    const l = withPackages((p) => (p[''] = { name: 'root', devDependencies: ROOT_DEV }));
    const r = resolve(manifests(), l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(versions(r)).toEqual([]);
  });

  it('the lockfile records other workspaces (stale)', () => {
    const l = withPackages((p) => (p[''] = { name: 'root', workspaces: ['packages/*', 'tools/*'], devDependencies: ROOT_DEV }));
    expect(droppable(manifests(), l)).toBe(false);
  });

  it('the package.json workspaces value is not one npm reads, even when the lockfile records the same value', () => {
    for (const value of [[], false, null, 'packages/*', { nohoist: ['x'] }, { packages: [] }]) {
      const m = withManifest('package.json', rootManifest({ workspaces: value }));
      const l = withPackages((p) => (p[''] = { name: 'root', workspaces: value, devDependencies: ROOT_DEV }));
      const r = resolve(m, l);
      expect(r.dropSafe('vite', '7.0.0'), JSON.stringify(value)).toBe(false);
      expect(versions(r), JSON.stringify(value)).toEqual([]);
    }
  });

  it('a member the lockfile does not list (a folder entry or its link missing)', () => {
    expect(droppable(manifests(), withPackages((p) => delete p['packages/b']))).toBe(false);
    expect(droppable(manifests(), withPackages((p) => delete p['node_modules/b']))).toBe(false);
    const third = { ...manifests(), 'packages/c/package.json': pkg({ name: 'c', version: '1.0.0', dependencies: { left: '^1.0.0' } }) };
    expect(droppable(third)).toBe(false);
  });

  it('a member not listed does not stop the others adding their versions', () => {
    const third = { ...manifests(), 'packages/c/package.json': pkg({ name: 'c', version: '1.0.0', dependencies: { vite: '^7.3.5' } }) };
    expect(versions(resolve(third))).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
  });

  it('a link that resolves elsewhere, a folder entry of another name, a link to an unread folder', () => {
    expect(droppable(manifests(), withPackages((p) => (p['node_modules/b'] = { resolved: 'packages/b/', link: true })))).toBe(false);
    expect(droppable(manifests(), withPackages((p) => (p['packages/b'] = { name: 'bee', version: '1.0.0', dependencies: { vite: '^7.0.0' } })))).toBe(false);
    const stray = withPackages((p) => {
      p['node_modules/tool'] = { resolved: 'tools/tool', link: true };
      p['tools/tool'] = { version: '1.0.0' };
    });
    expect(droppable(manifests(), stray)).toBe(false);
  });

  it('a member without a name, or named so that no link can address it', () => {
    expect(droppable(withManifest('packages/b/package.json', { version: '1.0.0', dependencies: { vite: '^7.0.0' } }))).toBe(false);
    expect(droppable(withManifest('packages/b/package.json', memberB({ name: '../b' })))).toBe(false);
  });

  it('two members of the same name: the one the link does not resolve to is unproven', () => {
    const m = { ...manifests(), 'packages/b2/package.json': pkg(memberB()) };
    expect(droppable(m)).toBe(false);
  });

  it('a manifest below the root that is no member (a nested project with its own lockfile)', () => {
    const m = { ...manifests(), 'packages/a/examples/demo/package.json': pkg({ name: 'demo', dependencies: { vite: '^7.3.5' } }) };
    const l = { ...locks(), 'packages/a/examples/demo/package-lock.json': lockOf({ '': {}, 'node_modules/vite': { version: '7.3.7' } }) };
    expect(droppable(m, l)).toBe(false);
  });

  it('nested workspace roots: a member with a workspaces key of its own', () => {
    const m = withManifest('packages/a/package.json', memberA({ workspaces: ['plugins/*'] }));
    expect(droppable(m)).toBe(false);
  });

  it('an unread package.json at or above a member', () => {
    const files = inputs(manifests(), locks());
    files.manifestFiles = files.manifestFiles.filter((f) => f.path !== 'packages/b/package.json');
    expect(resolveNarrowNpm(files).dropSafe('vite', '7.0.0')).toBe(false);
    const rootUnread = inputs(manifests(), locks());
    rootUnread.manifestFiles = rootUnread.manifestFiles.filter((f) => f.path !== 'package.json');
    expect(resolveNarrowNpm(rootUnread).dropSafe('vite', '7.0.0')).toBe(false);
    expect(resolveNarrowNpm(rootUnread).additions).toEqual([]);
  });

  it('below an unread root package.json, members with lockfiles of their own are not standalone projects', () => {
    const own = lockOf({ '': {}, 'node_modules/vite': { version: '7.3.7' }, 'node_modules/b': { version: '1.0.0' } });
    const files = inputs(manifests(), { ...locks(), 'packages/a/package-lock.json': own, 'packages/b/package-lock.json': own });
    files.manifestFiles = files.manifestFiles.filter((f) => f.path !== 'package.json');
    const r = resolveNarrowNpm(files);
    expect(r.additions).toEqual([]);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
  });
});

describe('workspace: declarations the drop proof does not vouch for keep the floor', () => {
  it('an alias declaration in a member', () => {
    const m = withManifest('packages/b/package.json', memberB({ dependencies: { myvite: 'npm:vite@^7.0.0' } }));
    const l = withPackages((p) => {
      p['node_modules/myvite'] = { name: 'vite', version: '7.3.7' };
      p['packages/b'] = { name: 'b', version: '1.0.0', dependencies: { myvite: 'npm:vite@^7.0.0' } };
    });
    expect(droppable(m, l)).toBe(false);
  });

  it('a copy under the member folder (members install different versions)', () => {
    const l = withPackages((p) => (p['packages/b/node_modules/vite'] = { version: '7.3.6' }));
    const r = resolve(manifests(), l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    // b is still locked: its vite resolves in range from its own folder; only vite keeps its floor
    expect(r.dropSafe('vitest', '3.2.0')).toBe(true);
    // b's copy is not added (the baseline queries it as a lockfile copy of the name)
    expect(versions(r)).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
  });

  it('a copy in a folder between the member and the root', () => {
    // the patterns must match the nested member, or it is no member at all
    const ws = [...WS, 'packages/group/*'];
    const m = {
      ...manifests(),
      'package.json': pkg(rootManifest({ workspaces: ws })),
      'packages/group/c/package.json': pkg({ name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } }),
    };
    const l = withPackages((p) => {
      p[''] = { name: 'root', workspaces: ws, devDependencies: ROOT_DEV };
      p['node_modules/c'] = { resolved: 'packages/group/c', link: true };
      p['packages/group/c'] = { name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
      p['packages/group/node_modules/vite'] = { version: '7.3.6' };
    });
    const r = resolve(m, l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    // the member resolves nothing it can vouch for: not locked, so no name drops
    expect(r.dropSafe('vitest', '3.2.0')).toBe(false);
    // control: the same member without the copy between
    const l2 = withPackages((p) => {
      p[''] = { name: 'root', workspaces: ws, devDependencies: ROOT_DEV };
      p['node_modules/c'] = { resolved: 'packages/group/c', link: true };
      p['packages/group/c'] = { name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
    });
    expect(resolve(m, l2).dropSafe('vite', '7.0.0')).toBe(true);
  });

  for (const field of ['optionalDependencies', 'peerDependencies'] as const) {
    it(`${field} in a member blocks the drop and adds nothing`, () => {
      const m = withManifest('packages/b/package.json', memberB({ dependencies: {}, [field]: { vite: '^7.0.0' } }));
      const l = withPackages((p) => (p['packages/b'] = { name: 'b', version: '1.0.0', [field]: { vite: '^7.0.0' } }));
      const r = resolve(m, l);
      expect(r.dropSafe('vite', '7.0.0')).toBe(false);
      expect(versions(r)).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
    });

    it(`${field} in the root blocks the drop`, () => {
      const m = withManifest('package.json', rootManifest({ [field]: { vite: '^7.0.0' } }));
      expect(droppable(m)).toBe(false);
    });
  }

  for (const field of ['bundleDependencies', 'bundledDependencies'] as const) {
    it(`${field} naming the package in a member blocks the drop`, () => {
      const m = withManifest('packages/b/package.json', memberB({ [field]: ['vite'] }));
      expect(droppable(m)).toBe(false);
    });
  }

  it('a member whose range the hoisted version does not satisfy (no copy of its own): not locked, nothing drops', () => {
    const m = withManifest('packages/b/package.json', memberB({ dependencies: { vite: '^8.0.0' } }));
    const r = resolve(m);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(r.dropSafe('vitest', '3.2.0')).toBe(false);
  });

  it('a member dependency the lockfile does not list at all: not locked', () => {
    const m = withManifest('packages/b/package.json', memberB({ dependencies: { vite: '^7.0.0', left: '^1.0.0' } }));
    expect(droppable(m)).toBe(false);
  });

  it('a member with overrides (any value) is not locked', () => {
    for (const overrides of [{ vite: '7.3.7' }, {}, { vite: { '.': '7.3.7' } }]) {
      expect(droppable(withManifest('packages/b/package.json', memberB({ overrides }))), JSON.stringify(overrides)).toBe(false);
    }
  });

  it('root overrides are checked against the whole root lockfile, member folders included', () => {
    expect(droppable(withManifest('package.json', rootManifest({ overrides: { vite: '^7.3.0' } })))).toBe(false); // 6.4.0 nested
    const reflected = withPackages((p) => (p['node_modules/vitest/node_modules/vite'] = { version: '7.3.6' }));
    expect(droppable(withManifest('package.json', rootManifest({ overrides: { vite: '^7.3.0' } })), reflected)).toBe(true);
  });

  it('the root declaring vite outside its range of the hoisted version: not locked', () => {
    expect(droppable(withManifest('package.json', rootManifest({ devDependencies: { vite: '^8.0.0', vitest: '^3.2.0' } })))).toBe(false);
  });

  it('a stray lockfile of a member counts as installed but proves nothing', () => {
    const l = { ...locks(), 'packages/b/package-lock.json': lockOf({ '': {}, 'node_modules/vite': { version: '7.0.0' } }) };
    const r = resolve(manifests(), l);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(r.dropSafe('vite', '7.3.5')).toBe(true);
    expect(versions(r)).toEqual(['vite@7.3.7', 'vitest@3.2.4']);
  });

  it('the general conditions still apply: an .npmrc, a foreign lockfile, a truncated tree', () => {
    const facts = { foreignLockfilePaths: [], manifestsCapped: false, npmrcPaths: [], packageManagerConfigPaths: [] };
    expect(droppable(manifests(), locks(), { observedTreeFacts: { ...facts, npmrcPaths: ['.npmrc'] } })).toBe(false);
    expect(droppable(manifests(), locks(), { observedTreeFacts: { ...facts, foreignLockfilePaths: ['yarn.lock'] } })).toBe(false);
    expect(droppable(manifests(), locks(), { observedLockfilePaths: null })).toBe(false);
    expect(droppable(withManifest('packages/a/package.json', memberA({ packageManager: 'npm@10.8.0' })))).toBe(false);
  });

  it('an edge of a member folder entry to a name the lockfile has no entry for makes the lockfile unusable', () => {
    expect(droppable(manifests(), withPackages((p) => (p['packages/b'] = { name: 'b', version: '1.0.0', dependencies: { vite: '^7.0.0', gone: '^1.0.0' } })))).toBe(false);
  });
});

// ---- part 3: adversarial lockfiles ---------------------------------------------

describe('workspace: adversarial lockfiles never widen a drop', () => {
  it('`..` keys, absolute keys and backslash keys that spell a member folder do not prove it', () => {
    for (const folderKey of ['packages/x/../b', '/packages/b', 'packages\\b', './packages/b', 'packages/b/.']) {
      const l = withPackages((p) => {
        delete p['packages/b'];
        p[folderKey] = { name: 'b', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
        p['node_modules/b'] = { resolved: folderKey, link: true };
      });
      expect(droppable(manifests(), l), folderKey).toBe(false);
    }
  });

  it('a member folder whose git path holds a backslash is never proven', () => {
    const m = { 'package.json': pkg(rootManifest()), 'packages/a\\b/package.json': pkg(memberB()) };
    const l = withPackages((p) => {
      for (const k of ['node_modules/a', 'node_modules/b', 'packages/a', 'packages/b']) delete p[k];
      p['packages/a\\b'] = { name: 'b', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
      p['node_modules/b'] = { resolved: 'packages/a\\b', link: true };
    });
    expect(droppable(m, l)).toBe(false);
  });

  it('a lockfile key spelled `null` is never taken for an entry a member does not resolve', () => {
    const m = {
      ...manifests(),
      'packages/group/c/package.json': pkg({ name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } }),
    };
    const l = withPackages((p) => {
      p['node_modules/c'] = { resolved: 'packages/group/c', link: true };
      p['packages/group/c'] = { name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
      p['packages/group/node_modules/vite'] = { version: '7.3.6' };
      p['null'] = { version: '7.3.6' };
    });
    // c's vite has a copy in the folder between: c is not locked, whatever the key `null` holds
    expect(resolve(m, l).dropSafe('vitest', '3.2.0')).toBe(false);
  });

  it('links outside the repository or to the root', () => {
    for (const resolved of ['../outside', '../../etc', '/tmp/x', '', '.', 'C:\\x']) {
      const l = withPackages((p) => {
        p['node_modules/outside'] = { resolved, link: true };
        p[resolved || 'x'] = { version: '1.0.0' };
      });
      expect(droppable(manifests(), l), resolved).toBe(false);
    }
  });

  it('a link of another member name to a proven folder neither proves a second member nor hides one', () => {
    const m = { ...manifests(), 'packages/c/package.json': pkg({ name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } }) };
    const l = withPackages((p) => (p['node_modules/c'] = { resolved: 'packages/b', link: true }));
    expect(droppable(m, l)).toBe(false);
    // also when c has a folder entry of its own: its link resolves to b's folder, not to c's
    const withFolder = withPackages((p) => {
      p['node_modules/c'] = { resolved: 'packages/b', link: true };
      p['packages/c'] = { name: 'c', version: '1.0.0', dependencies: { vite: '^7.0.0' } };
    });
    expect(droppable(m, withFolder)).toBe(false);
  });

  it('duplicate JSON keys: the last one wins, as for npm', () => {
    const text = lockOf(lockPackages()).replace('"node_modules/b":{"resolved":"packages/b","link":true}', '"node_modules/b":{"resolved":"packages/b","link":true},"node_modules/b":{"resolved":"elsewhere","link":true}');
    expect(text).toContain('elsewhere');
    expect(droppable(manifests(), { 'package-lock.json': text })).toBe(false);
  });

  it('a huge packages map: answered quickly and as for the small one', () => {
    // 40,000 entries: a big map the container and member pre-pass still lets
    // through (a file of more than 100,000 JSON containers or members is
    // never parsed at all; every filler is a key and a `version` member).
    const FILLER = 40_000;
    const p = lockPackages();
    for (const k of ['node_modules/a', 'node_modules/b', 'packages/a', 'packages/b']) delete p[k];
    for (let i = 0; i < FILLER; i++) p[`node_modules/f${i}`] = { version: '1.0.0' };
    const m: Files = { 'package.json': pkg(rootManifest()) };
    for (let i = 0; i < 60; i++) {
      const name = `m${i}`;
      m[`packages/${name}/package.json`] = pkg({ name, version: '1.0.0', dependencies: { vite: '^7.0.0' } });
      p[`node_modules/${name}`] = { resolved: `packages/${name}`, link: true };
      p[`packages/${name}`] = { name, version: '1.0.0', dependencies: { vite: '^7.0.0' } };
    }
    const l = locks(p);
    const started = performance.now();
    const r = resolve(m, l);
    let drops = 0;
    for (let i = 0; i < 2000; i++) if (r.dropSafe('vite', `7.0.${i % 2 === 0 ? 0 : 1}`)) drops++;
    const elapsed = performance.now() - started;
    expect(drops).toBe(2000);
    expect(r.dropSafe('vite', '7.3.7')).toBe(false);
    // One pass per lockfile plus lookups: well under this bound (measured
    // locally at a few hundred milliseconds, most of it JSON parsing).
    expect(elapsed).toBeLessThan(8_000);
  }, 20_000);

  it('a packages map past the container limit of a file is never parsed and proves nothing', () => {
    // The per-file limit applies outside a tracking scope too: this call does
    // not run inside `trackDegraded`, and the lockfile is rejected all the
    // same (110,000 containers against a file limit of 100,000).
    const p = lockPackages();
    for (const k of ['node_modules/a', 'node_modules/b', 'packages/a', 'packages/b']) delete p[k];
    for (let i = 0; i < 110_000; i++) p[`node_modules/f${i}`] = { version: '1.0.0' };
    const m: Files = { 'package.json': pkg(rootManifest()) };
    const r = resolve(m, locks(p));
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(versions(r)).toEqual([]);
  }, 30_000);

  it('a root lockfile beyond the node budget proves no member', () => {
    // A single lockfile cannot hold the whole budget as text any more (the
    // container limit turns such a file away before it is parsed), so the
    // budget is passed by twelve workspace roots whose lockfiles hold 90,000
    // entries each: read one after the other, the last of them finds the
    // budget spent, and no root is proven.
    const files: Files = {};
    const lockFiles: Files = {};
    for (let w = 0; w < 12; w++) {
      const dir = `w${w}`;
      const p = lockPackages();
      for (let i = 0; i < 90_000; i++) p[`node_modules/f${w}-${i}`] = { version: '1.0.0' };
      files[`${dir}/package.json`] = pkg(rootManifest());
      files[`${dir}/packages/a/package.json`] = pkg(memberA());
      files[`${dir}/packages/b/package.json`] = pkg(memberB());
      lockFiles[`${dir}/package-lock.json`] = lockOf(p);
    }
    const r = resolve(files, lockFiles);
    expect(r.dropSafe('vite', '7.0.0')).toBe(false);
    expect(versions(r)).toEqual([]);
  }, 60_000);
});

// ---- part 4: folder bounds, folder specs, unread members -----------------------

const deepFolder = (segments: number, segmentChars = 1) => Array.from({ length: segments }, () => 'a'.repeat(segmentChars)).join('/');

describe('member folder bounds', () => {
  const lockFor = (folder: string): unknown => ({
    lockfileVersion: 3,
    packages: {
      '': { name: 'root', workspaces: ['**'] },
      [folder]: { name: 'm', version: '1.0.0' },
      'node_modules/m': { resolved: folder, link: true },
    },
  });
  const proves = (folder: string) => provenWorkspaceFolders(['**'], lockFor(folder), [{ folder, name: 'm' }])?.has(folder) ?? false;

  it('the limits are the documented ones', () => {
    expect([MAX_MEMBER_FOLDER_SEGMENTS, MAX_MEMBER_FOLDER_CHARS]).toEqual([16, 256]);
  });

  it('a folder of up to the segment limit is proven, one segment more is not (and takes the whole root with it)', () => {
    expect(proves(deepFolder(MAX_MEMBER_FOLDER_SEGMENTS))).toBe(true);
    expect(proves(deepFolder(MAX_MEMBER_FOLDER_SEGMENTS + 1))).toBe(false);
    expect(provenWorkspaceFolders(['**'], lockFor(deepFolder(MAX_MEMBER_FOLDER_SEGMENTS + 1)), [{ folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS + 1), name: 'm' }])).toBeNull();
  });

  it('a folder of up to the character limit is proven, one character more is not', () => {
    const at = `${'b'.repeat(127)}/${'c'.repeat(128)}`; // 256 characters
    expect(at.length).toBe(MAX_MEMBER_FOLDER_CHARS);
    expect(proves(at)).toBe(true);
    expect(proves(`${at}d`)).toBe(false);
  });

  it('workspaceMemberLockKey answers null past either limit, whatever the lockfile holds', () => {
    const tooDeep = deepFolder(MAX_MEMBER_FOLDER_SEGMENTS + 1);
    const tooLong = `${'b'.repeat(128)}/${'c'.repeat(128)}`;
    const atLimit = deepFolder(MAX_MEMBER_FOLDER_SEGMENTS);
    expect(workspaceMemberLockKey({}, atLimit, 'vite')).toBe('node_modules/vite');
    expect(workspaceMemberLockKey({ [`${atLimit}/node_modules/vite`]: {} }, atLimit, 'vite')).toBe(`${atLimit}/node_modules/vite`);
    expect(workspaceMemberLockKey({}, tooDeep, 'vite')).toBeNull();
    expect(workspaceMemberLockKey({ [`${tooDeep}/node_modules/vite`]: {} }, tooDeep, 'vite')).toBeNull();
    expect(tooLong.length).toBe(MAX_MEMBER_FOLDER_CHARS + 1);
    expect(workspaceMemberLockKey({}, tooLong, 'vite')).toBeNull();
  });

  // The cost of the proof and of one lookup per declaration must not grow with
  // the depth of the folder: a proven member nested 16 folders deep and a
  // member nested 2000 deep (unproven, fail closed) both answer 80000
  // declarations quickly. Before the bound, depth 2000 took about 25 seconds.
  const costOf = (folder: string, declarations: number) => {
    const deps: Record<string, string> = {};
    for (let i = 0; i < declarations; i++) deps[`p${i}`] = '*';
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces: ['**'] },
      [folder]: { name: 'm', version: '1.0.0' },
      'node_modules/m': { resolved: folder, link: true },
      'node_modules/p1': { version: '1.2.0' },
    });
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['**'] }),
      [`${folder}/package.json`]: pkg({ name: 'm', version: '1.0.0', dependencies: deps }),
    };
    const started = performance.now();
    const r = resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
    const dropped = r.dropSafe('p1', '1.0.0');
    return { elapsed: performance.now() - started, dropped };
  };

  it('depth x declarations stays bounded: 80000 declarations in a member 16 folders deep', () => {
    const { elapsed } = costOf(deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15), 80_000);
    // measured at under a quarter of a second locally; the bound only has to
    // sit far below the quadratic cost (tens of seconds)
    expect(elapsed).toBeLessThan(8_000);
  }, 30_000);

  it('depth x declarations stays bounded: 80000 declarations in a member 2000 folders deep', () => {
    const { elapsed, dropped } = costOf(deepFolder(2000), 80_000);
    expect(dropped).toBe(false); // an unproven member keeps the floor
    expect(elapsed).toBeLessThan(8_000);
  }, 30_000);

  it('a member at the limit is narrowed like any other; one past it keeps the floor', () => {
    const run = (segments: number) => {
      const folder = deepFolder(segments);
      const files: Files = {
        'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['**'] }),
        [`${folder}/package.json`]: pkg({ name: 'm', version: '1.0.0', dependencies: { left: '^1.0.0' } }),
      };
      const lock = lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ['**'] },
        [folder]: { name: 'm', version: '1.0.0', dependencies: { left: '^1.0.0' } },
        'node_modules/m': { resolved: folder, link: true },
        'node_modules/left': { version: '1.4.0' },
      });
      return resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
    };
    expect(run(MAX_MEMBER_FOLDER_SEGMENTS).dropSafe('left', '1.0.0')).toBe(true);
    expect(run(MAX_MEMBER_FOLDER_SEGMENTS + 1).dropSafe('left', '1.0.0')).toBe(false);
  });
});

// The lookups a workspace member's declarations make in the root lockfile (one
// key for the member's folder, one for every folder above it, and the root's:
// `workspaceMemberLockKey`) are steps of the scanner run. A run whose steps are
// spent claims no further key, so its member is neither locked nor narrow: the
// floor of every declaration stays and the run is degraded, which is what a
// folder past the bounds of `isMemberFolder` already does (fail closed). The
// charge of one lookup is the keys it builds times their length, so a member 16
// folders deep with a 255-character path costs about 4,600 steps a declaration
// (17 keys of 270 characters) while a member two folders deep costs 66: about
// 2,100 declarations spend a scan's 10,000,000 steps on the versions the
// lockfile installs alone, and about half that once the lock check asks for the
// same lookups again. A shallow member is nowhere near them.
describe('the step budget covers the lockfile lookups of a member declaration', () => {
  const WORK_NOTE =
    'npm work over the scan limit: matching and version comparison past 10000000 steps in the scan, the rest was left unresolved';

  // What the scan of the repository sees, inside the tracking scope one scanner
  // run is (`trackDegraded`): the step budget is the run's, so the resolution
  // and the `dropSafe` question that reads it are asked within it. The member
  // declares p0 to p<declarations-1> at `^1.0.0` and the root lockfile installs
  // 1.4.0 for every one of them, so the floor 1.0.0 is droppable while the
  // member is locked and narrow for them.
  const runIn = (folder: string, declarations: number) =>
    trackDegraded(() => {
      const deps: Record<string, string> = {};
      for (let i = 0; i < declarations; i++) deps[`p${i}`] = '^1.0.0';
      const packages: Packages = {
        '': { name: 'root', version: '1.0.0', workspaces: ['**'] },
        [folder]: { name: 'm', version: '1.0.0', dependencies: deps },
        'node_modules/m': { resolved: folder, link: true },
      };
      for (let i = 0; i < declarations; i++) packages[`node_modules/p${i}`] = { version: '1.4.0' };
      const files: Files = {
        'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['**'] }),
        [`${folder}/package.json`]: pkg({ name: 'm', version: '1.0.0', dependencies: deps }),
      };
      const r = resolveNarrowNpm(inputs(files, { 'package-lock.json': lockOf(packages) }));
      const added = versions(r);
      return {
        drops: r.dropSafe('p0', '1.0.0'),
        firstAdded: added.includes('p0@1.4.0'),
        lastAdded: added.includes(`p${declarations - 1}@1.4.0`),
      };
    });

  it.each([
    {
      what: 'a member 16 folders deep, with the lookups the budget of a scan covers',
      folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15),
      declarations: 700,
      drops: true,
      addsLast: true,
      degraded: null,
    },
    {
      what: 'the same member, with lookups that only the lock check still fits',
      folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15),
      declarations: 1600,
      drops: false,
      addsLast: true,
      degraded: WORK_NOTE,
    },
    {
      what: 'the same member, with more lookups than the budget covers',
      folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15),
      declarations: 2800,
      drops: false,
      addsLast: false,
      degraded: WORK_NOTE,
    },
    {
      what: 'a member two folders deep with those same declarations',
      folder: deepFolder(2),
      declarations: 2800,
      drops: true,
      addsLast: true,
      degraded: null,
    },
    // The boundary of the charge, computed from the formula: a member 16
    // folders deep with a 255-character path costs 17 keys of (255 + 14 + the
    // name) steps per declaration. Over declarations named p0..p(N-1) (names
    // of two, three, four, and from p1000 on of five characters) one pass over
    // them costs 4658N - 18870 for N above 1000, and a run makes two such
    // passes (the narrow resolution, then the lock check) plus one lookup for
    // the declaration dropSafe asks about, plus a few dozen steps for the
    // workspace pattern: 1076 of them cost 9,990,936 of the 10,000,000 and are
    // neither degraded nor unlocked, and 1077 cost 10,000,252 and are both
    // (the resolution pass still fits, it is the lock check that runs out).
    // One key less per lookup, or 14 characters less per key, puts 1077 back
    // inside the budget: these two rows are what pin the count of keys and
    // their length.
    {
      what: 'the largest count of deep-member declarations that is not degraded',
      folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15),
      declarations: 1076,
      drops: true,
      addsLast: true,
      degraded: null,
    },
    {
      what: 'one deep-member declaration more, and the run is degraded',
      folder: deepFolder(MAX_MEMBER_FOLDER_SEGMENTS, 15),
      declarations: 1077,
      drops: false,
      addsLast: true,
      degraded: WORK_NOTE,
    },
  ])('$what', async ({ folder, declarations, drops, addsLast, degraded }) => {
    const { value: got, degraded: note } = await runIn(folder, declarations);

    // Past the budget the member is not locked, so the floor of the first
    // declaration is not dropped, and it is not narrow either, so the version
    // the lockfile installs for its last declaration is not added.
    expect(got.drops).toBe(drops);
    expect(got.firstAdded).toBe(true);
    expect(got.lastAdded).toBe(addsLast);
    expect(note).toBe(degraded);
  }, 60_000);
});

describe('isRegistrySpec: only the registry forms are accepted', () => {
  it.each([
    // versions and ranges (semver.validRange, strict)
    '^1.0.0',
    '~1.2.3',
    '1.2.3',
    '=1.2.3',
    'v1.2.3',
    '>=1.0.0 <2.0.0',
    '>=1 <2',
    '1.x',
    '1.x || 2.x',
    '1.2.3 - 2.0.0',
    '^1.0.0-beta.1',
    '^0.0.0',
    ' ^1.0.0 ',
    '*',
    '',
    'x',
    `^1.2.${'9'.repeat(15)}`,
    // dist-tags
    'latest',
    'next',
    'beta-1',
    'v2_rc.1',
    // npm: aliases of a version, range or tag
    'npm:string-width@^4.2.0',
    'npm:@scope/pkg@1.0.0',
    'npm:vite@latest',
    'npm:Old.Name@1.0.0',
    'npm:left@',
  ])('%j is a registry spec', (spec) => {
    expect(isRegistrySpec(spec)).toBe(true);
  });

  const notRegistry: Record<string, string[]> = {
    'file: and link: specs': ['file:tools/t', 'file:../b', 'file:', 'link:../b', 'FILE:x', ' file:x', 'file:x.tgz'],
    'bare paths in any spelling': ['tools/t', 'tools/t/', 'tools//t', 'tools/t/.', 'packages/../tools/t', 'a/b/c', '@s/x', './x', '../x', '.', '..', 'x/'],
    'absolute, home and Windows paths': ['/srv/x', '~/x', 'C:\\x', 'C:/x', '.\\x', 'a\\b', '\\x'],
    'git, hosted git and URL specs': ['git+https://example.com/x.git', 'git://example.com/x.git', 'git+ssh://git@example.com/x.git', 'github:a/b', 'gitlab:a/b', 'a/b#v1', 'git@example.com:a/b.git', 'https://example.com/x.tgz', 'http://example.com/x'],
    'tarball names': ['1.0.0-x.tgz', '1.0.0-x.TGZ', 'latest.tgz', 'x.tar', '1.0.0-a.tar.gz', '1.0.0-x.tgz ', 'npm:left@1.0.0-x.tgz', 'workspace:1.0.0-x.tgz'],
    'ranges only loose parsing accepts, which npm reads as folders': ['^1.0.0 || ./x', '1.0.0 ../tools/t', '1.0.0 tools/t/', '^1.0.0 || tools/t'],
    'aliases of anything but a version, range or tag': ['npm:foo', 'npm:@1.0.0', 'npm:@s@1.0.0', 'npm:a/b@1.0.0', 'npm:../x@1.0.0', 'npm:foo@file:../x', 'npm:foo@../x', 'npm:foo@github:a/b', 'npm:foo@npm:bar@1.0.0', 'npm:foo@workspace:*', 'NPM:foo@1.0.0', ' npm:foo@1.0.0'],
    // a workspace: spec names a package of the repository, whatever follows
    'workspace: specs of any kind': ['workspace:*', 'workspace:^', 'workspace:~', 'workspace:^1.0.0', 'workspace:1.2.3', 'workspace:latest', 'workspace:', 'workspace:../x', 'workspace:file:x', 'workspace:npm:foo@1.0.0', 'workspace:^^', 'workspace:a/b', 'Workspace:*'],
    // `latest!` is a tag npm would ask the registry for; the tag rule is stricter
    'other strings': ['$foo', '.next', 'a tag', 'latest!', 'x:', '%2E%2E'],
  };
  for (const [family, specs] of Object.entries(notRegistry)) {
    it.each(specs)(`${family}: %j is not a registry spec`, (spec) => {
      expect(isRegistrySpec(spec)).toBe(false);
    });
  }

  it.each([1, 0, null, undefined, true, {}, ['^1.0.0']])('a value that is not a string (%j) is not a registry spec', (spec) => {
    expect(isRegistrySpec(spec)).toBe(false);
  });

  it('a plain version range agrees with semver at the 15 and 16 digit boundary', () => {
    // `^` and `~` keep these out of the dist-tag form, so only the version
    // range rules decide
    for (const spec of [`^1.2.${'9'.repeat(15)}`, `~1.2.${'9'.repeat(15)}`, `^1.2.1${'0'.repeat(15)}`, `^1.2.${'9'.repeat(16)}`, `~${'9'.repeat(17)}.0.0`, '^01.0.0', '^1.02.0']) {
      expect(isRegistrySpec(spec), spec).toBe(semver.validRange(spec) !== null);
    }
  });

  it('seeded fuzz: an accepted spec never carries a path, URL or tarball part', () => {
    // An independent check on the accepted set: strip a leading `npm:<name>@`;
    // what remains has no `/`, `\`, `:`, `@` or `#`, and no accepted spec ends
    // like a tarball file, and none starts with `workspace:`.
    const rand = (() => {
      let a = 20261027;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    })();
    const PIECES = ['1', '0', '2', '.', '.', '^', '~', '>', '<', '=', ' ', '|', '-', '+', '*', 'x', 'v', 'a', 't', 'g', 'z', 'r', '/', '\\', ':', '@', '#', 'npm:', 'workspace:', 'file:', 'git+', '.tgz', '..', '%2F', '$'];
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < 40_000; i++) {
      const length = 1 + Math.floor(rand() * 8);
      let spec = '';
      for (let j = 0; j < length; j++) spec += PIECES[Math.floor(rand() * PIECES.length)];
      if (rand() < 0.3) spec = `${rand() < 0.5 ? '^' : ''}${Math.floor(rand() * 3)}.${Math.floor(rand() * 3)}.${Math.floor(rand() * 3)}${spec}`;
      if (!isRegistrySpec(spec)) {
        rejected++;
        continue;
      }
      accepted++;
      let rest = spec;
      const alias = /^npm:(@?[^@]*)@/.exec(rest);
      if (alias) rest = rest.slice(alias[0].length);
      expect(spec.startsWith('workspace:'), spec).toBe(false);
      expect(/[/\\:@#]/.test(rest), spec).toBe(false);
      expect(/[.](?:tgz|tar|tar.gz)\s*$/i.test(spec), spec).toBe(false);
    }
    expect(accepted).toBeGreaterThan(2_000);
    expect(rejected).toBeGreaterThan(2_000);
  });
});

describe('isRegistrySpec: the character budget of the slow path', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a version, a simple ^ or ~ range and a dist-tag cost nothing (also through an alias)', () => {
    const budget = { remaining: 0 };
    for (const spec of ['1.2.3', '^1.2.3', '~1.2.3', 'latest', 'next-1', 'npm:a@^1.2.3', 'npm:a@latest']) {
      expect(isRegistrySpec(spec, budget), spec).toBe(true);
    }
    expect(budget.remaining).toBe(0);
  });

  it('any other spec is charged its length (the part after npm:<name>@ for an alias)', () => {
    const budget = { remaining: 100 };
    expect(isRegistrySpec('>=1 <3', budget)).toBe(true);
    expect(budget.remaining).toBe(94);
    expect(isRegistrySpec('^1 || ^2', budget)).toBe(true);
    expect(budget.remaining).toBe(86);
    expect(isRegistrySpec('npm:a@>=1 <3', budget)).toBe(true);
    expect(budget.remaining).toBe(80);
    expect(isRegistrySpec('*', budget)).toBe(true);
    expect(budget.remaining).toBe(79);
  });

  it('a spec the budget covers exactly is read; one character more is not accepted and not parsed', () => {
    expect(isRegistrySpec('>=1 <3', { remaining: 6 })).toBe(true);
    const parse = vi.spyOn(semver, 'validRange');
    expect(isRegistrySpec('>=1 <3', { remaining: 5 })).toBe(false);
    expect(isRegistrySpec('npm:a@>=1 <3', { remaining: 5 })).toBe(false);
    expect(parse).not.toHaveBeenCalled();
  });

  it('an exhausted budget refuses every later slow-path spec, whatever its length', () => {
    const budget = { remaining: 7 };
    expect(isRegistrySpec('>=1 <3', budget)).toBe(true); // 1 left
    expect(isRegistrySpec('*', budget)).toBe(true); // 0 left
    expect(isRegistrySpec('*', budget)).toBe(false);
    expect(isRegistrySpec('^1 || ^2', budget)).toBe(false);
    expect(isRegistrySpec('^1.0.0', budget)).toBe(true); // the cheap forms stay free
  });

  it('a spec that is no registry range is charged as well (the budget bounds what is parsed)', () => {
    const budget = { remaining: 100 };
    expect(isRegistrySpec('1.0.0 ../tools/t', budget)).toBe(false);
    expect(budget.remaining).toBe(100 - '1.0.0 ../tools/t'.length);
  });

  it('without a budget nothing is charged and nothing is refused', () => {
    expect(isRegistrySpec(`>=1 <3 || ${'^1 || '.repeat(1000)}^2`)).toBe(true);
  });
});

describe('registrySpecCount', () => {
  const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;
  const hasOnlyRegistrySpecs = (data: Record<string, unknown>) => registrySpecCount(data) !== null;

  it('counts each map value and each value inside overrides once', () => {
    expect(registrySpecCount({})).toBe(0);
    expect(registrySpecCount({ dependencies: { a: '^1.0.0', b: '1.0.0' }, peerDependencies: { c: '*' } })).toBe(3);
    // overrides: the object, its two values, the nested object and its value
    expect(registrySpecCount({ overrides: { a: '1.0.0', b: { '.': '2.0.0' } } })).toBe(4);
    expect(registrySpecCount({ dependencies: { a: '^1.0.0' }, overrides: ['1.0.0'] })).toBe(3);
  });

  it('every spec of the four dependency maps and every value inside overrides is read', () => {
    const data = {
      dependencies: { a: '^1.0.0' },
      devDependencies: { b: 'latest' },
      optionalDependencies: { c: 'npm:c-real@^1.0.0' },
      peerDependencies: { d: '>=1 <3' },
      overrides: { e: '1.0.0', f: { '.': '2.0.0', g: '^3.0.0' }, h: ['1.0.0'] },
    };
    expect(hasOnlyRegistrySpecs(data)).toBe(true);
    for (const field of FIELDS) {
      expect(hasOnlyRegistrySpecs({ ...data, [field]: { x: '^1.0.0', y: 'file:../y' } }), field).toBe(false);
    }
    for (const overrides of [{ e: 'file:../e' }, { f: { g: 'github:a/b' } }, { f: { '.': 'tools/f' } }, { h: ['^1.0.0', 'link:../h'] }, { e: '$e' }, 'file:x']) {
      expect(hasOnlyRegistrySpecs({ ...data, overrides }), JSON.stringify(overrides)).toBe(false);
    }
  });

  it('the spec after the package name in an overrides key is classified like a value', () => {
    // `t@file:tools/t` overrides `t` where it is `file:tools/t`; the package
    // name's own `@` (index 0 of a scoped name) is no separator
    for (const key of ['t@file:tools/t', 't@tools/t', 't@link:../t', 't@workspace:*', 't@github:o/t', '@s/t@file:tools/t', 't@^1.0.0 || ./x', 't@1.0.0-x.tgz', 'a@b@c']) {
      expect(hasOnlyRegistrySpecs({ overrides: { [key]: '1.0.0' } }), key).toBe(false);
      expect(hasOnlyRegistrySpecs({ overrides: { ra: { [key]: '1.0.0' } } }), `nested ${key}`).toBe(false);
      expect(hasOnlyRegistrySpecs({ overrides: [{ [key]: '1.0.0' }] }), `in an array ${key}`).toBe(false);
    }
    for (const key of ['t', '@s/t', 't@^1.0.0', 't@1.0.0', 't@latest', 't@>=1 <3', '@s/t@^1.0.0', 't@npm:u@^1.0.0', '.']) {
      expect(hasOnlyRegistrySpecs({ overrides: { [key]: '1.0.0' } }), key).toBe(true);
      expect(hasOnlyRegistrySpecs({ overrides: { ra: { [key]: '1.0.0' } } }), `nested ${key}`).toBe(true);
    }
  });

  it('an overrides key adds nothing to the count, and a key of a dependency map is no spec', () => {
    expect(registrySpecCount({ overrides: { 't@^1.0.0': '1.0.0' } })).toBe(2);
    expect(registrySpecCount({ dependencies: { 't@file:tools/t': '^1.0.0' } })).toBe(1);
  });

  it('a slow-path spec of a value or of a key is charged to the budget', () => {
    const budget = { remaining: 100 };
    expect(registrySpecCount({ dependencies: { a: '>=1 <3', b: '^1.0.0' }, overrides: { 'c@>=2 <4': '>=1 <3' } }, budget)).toBe(4);
    expect(budget.remaining).toBe(100 - 6 - 6 - 6);
    expect(registrySpecCount({ dependencies: { a: '>=1 <3' } }, { remaining: 5 })).toBeNull();
    expect(registrySpecCount({ overrides: { 'c@>=2 <4': '1.0.0' } }, { remaining: 5 })).toBeNull();
    expect(registrySpecCount({ overrides: { c: '>=1 <3' } }, { remaining: 5 })).toBeNull();
  });

  it('a map that is not an object, or an overrides value of another kind, is not read as registry-only', () => {
    for (const field of FIELDS) {
      for (const map of ['^1.0.0', null, ['^1.0.0'], 1]) {
        expect(hasOnlyRegistrySpecs({ [field]: map }), `${field} ${JSON.stringify(map)}`).toBe(false);
      }
      expect(hasOnlyRegistrySpecs({ [field]: { x: 1 } }), field).toBe(false);
    }
    for (const leaf of [1, null, true]) {
      expect(hasOnlyRegistrySpecs({ overrides: { x: leaf } }), JSON.stringify(leaf)).toBe(false);
      expect(hasOnlyRegistrySpecs({ overrides: leaf }), JSON.stringify(leaf)).toBe(false);
    }
  });

  it('fields that hold no dependency spec are not read', () => {
    expect(
      hasOnlyRegistrySpecs({
        bundleDependencies: ['file:../x'],
        resolved: 'file:../x',
        version: 'git+https://example.com/x.git',
        description: 'tools/t',
        workspaces: ['packages/*'],
      }),
    ).toBe(true);
    expect(hasOnlyRegistrySpecs({})).toBe(true);
  });

  it('own properties only', () => {
    expect(hasOnlyRegistrySpecs(JSON.parse('{"__proto__": {"dependencies": {"a": "file:/abs"}, "overrides": "file:x"}}'))).toBe(true);
    expect(hasOnlyRegistrySpecs(JSON.parse('{"overrides": {"__proto__": "file:x"}}'))).toBe(false);
  });

  it('a deeply nested overrides value is read without recursion', () => {
    let overrides: unknown = 'file:../x';
    for (let i = 0; i < 100_000; i++) overrides = { [`k${i}`]: overrides };
    expect(hasOnlyRegistrySpecs({ overrides })).toBe(false);
  });
});

describe('repoHasOnlyRegistrySpecs', () => {
  it('every manifest and every entry of every root lockfile', () => {
    expect(repoHasOnlyRegistrySpecs([], [])).toBe(true);
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: '^1.0.0' } }, { devDependencies: { b: '1.0.0' } }], [{ '': {}, 'node_modules/a': { dependencies: { c: '^2.0.0' } } }])).toBe(true);
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: '^1.0.0' } }, { devDependencies: { b: 'tools/b' } }], [])).toBe(false);
    expect(repoHasOnlyRegistrySpecs([], [{ '': {} }, { 'node_modules/a/node_modules/c': { peerDependencies: { d: 'link:../d' } } }])).toBe(false);
  });

  it('a lockfile entry that is not an object is skipped (other checks reject it)', () => {
    expect(repoHasOnlyRegistrySpecs([], [{ 'node_modules/a': 'file:../a', 'node_modules/b': null, 'node_modules/c': ['x'] }])).toBe(true);
  });

  it('counts entries across all root lockfiles against one budget', () => {
    const locks = [{ a: {}, b: {} }, { c: {}, d: {} }];
    expect(repoHasOnlyRegistrySpecs([], locks, 4)).toBe(true);
    expect(repoHasOnlyRegistrySpecs([], locks, 3)).toBe(false);
    // entries that are not objects hold no spec, and count all the same
    expect(repoHasOnlyRegistrySpecs([], [{ a: 'x', b: null, c: 1 }], 3)).toBe(true);
    expect(repoHasOnlyRegistrySpecs([], [{ a: 'x', b: null, c: 1 }], 2)).toBe(false);
  });

  it('counts the specs of manifests and of lockfile entries against the same budget', () => {
    const manifests = [{ dependencies: { a: '^1.0.0', b: '^1.0.0' } }, { overrides: { c: '1.0.0' } }];
    expect(repoHasOnlyRegistrySpecs(manifests, [], 4)).toBe(true);
    expect(repoHasOnlyRegistrySpecs(manifests, [], 3)).toBe(false);
    expect(repoHasOnlyRegistrySpecs(manifests.slice(0, 1), [], 2)).toBe(true);
    expect(repoHasOnlyRegistrySpecs(manifests.slice(0, 1), [], 1)).toBe(false);
    // two entries plus the two specs of the second
    const locks = [{ '': {}, 'node_modules/a': { dependencies: { b: '^1.0.0', c: '^1.0.0' } } }];
    expect(repoHasOnlyRegistrySpecs([], locks, 4)).toBe(true);
    expect(repoHasOnlyRegistrySpecs([], locks, 3)).toBe(false);
  });

  it('counts the characters of slow-path specs across manifests and lockfile entries against one budget', () => {
    // each `>=1 <3` costs 6 characters; `^1.0.0` is free
    const manifests = [{ dependencies: { a: '>=1 <3', b: '^1.0.0' } }, { devDependencies: { c: '>=1 <3' } }];
    const locks = [{ '': {}, 'node_modules/x': { dependencies: { y: '>=1 <3' } } }, { 'node_modules/z': { peerDependencies: { y: '>=1 <3' } } }];
    expect(repoHasOnlyRegistrySpecs(manifests, locks, 1000, 24)).toBe(true);
    expect(repoHasOnlyRegistrySpecs(manifests, locks, 1000, 23)).toBe(false);
    expect(repoHasOnlyRegistrySpecs(manifests, [], 1000, 12)).toBe(true);
    expect(repoHasOnlyRegistrySpecs(manifests, [], 1000, 11)).toBe(false);
    expect(repoHasOnlyRegistrySpecs([], locks, 1000, 12)).toBe(true);
    expect(repoHasOnlyRegistrySpecs([], locks, 1000, 11)).toBe(false);
    // specs of the cheap forms cost nothing, whatever their number
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: '^1.0.0', b: '1.2.3', c: 'latest' } }], [], 1000, 0)).toBe(true);
  });

  it('the character budget is MAX_SLOW_SPEC_CHARS unless given', () => {
    // one valid range of about 1.2 million characters (cheap to parse)
    const range = Array.from({ length: 150_000 }, () => '>=1.0.0').join(' ');
    expect(range.length).toBeGreaterThan(MAX_SLOW_SPEC_CHARS / 2);
    expect(range.length).toBeLessThan(MAX_SLOW_SPEC_CHARS);
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: range } }], [])).toBe(true);
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: range } }, { dependencies: { a: range } }], [])).toBe(false);
    expect(repoHasOnlyRegistrySpecs([{ dependencies: { a: range } }], [{ 'node_modules/a': { dependencies: { b: range } } }])).toBe(false);
  }, 60_000);

  it('nothing is parsed past the budget', () => {
    const parse = vi.spyOn(semver, 'validRange');
    try {
      const specs: Record<string, string> = {};
      for (let i = 0; i < 100; i++) specs[`d${i}`] = '^1 || ^2 || ^3';
      expect(repoHasOnlyRegistrySpecs([{ dependencies: specs }], [], 1000, 14 * 10)).toBe(false);
      expect(parse).toHaveBeenCalledTimes(10);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('workspace: only registry specs anywhere (npm installs a folder named by any other spec as a project of its own)', () => {
  // root + packages/a + tools/t. tools/t is a member only where the workspace
  // patterns say so; a file: dependency on it records the same lockfile shape
  // (a folder entry and a link) without making it one.
  type Spec = { rootDeps?: Record<string, string>; aDeps?: Record<string, string>; workspaces: string[] };
  const build = ({ rootDeps, aDeps, workspaces }: Spec) => {
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces, ...(rootDeps ? { dependencies: rootDeps } : {}) }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0', ...aDeps } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
    };
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces, ...(rootDeps ? { dependencies: rootDeps } : {}) },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/t': { resolved: 'tools/t', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'node_modules/rb': { version: '1.3.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0', ...aDeps } },
      'tools/t': { name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } },
    });
    return resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
  };

  it('control: tools/t is a workspace member (pattern lists it), every spec is a registry spec', () => {
    const r = build({ workspaces: ['packages/*', 'tools/*'] });
    expect(r.dropSafe('ra', '1.0.0')).toBe(true);
    expect(r.dropSafe('rb', '1.0.0')).toBe(true);
    expect(versions(r)).toEqual(['ra@1.2.0', 'rb@1.3.0']);
  });

  it('the root depends on tools/t through file: and the patterns do not list it: the root proves nothing', () => {
    const r = build({ workspaces: ['packages/*'], rootDeps: { t: 'file:tools/t' } });
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });

  it('each spelling of a folder spec, with or without a prefix, declared by the root or by a member', () => {
    // npm reads every one of these as the folder tools/t (from the root) or
    // ../../tools/t (from packages/a)
    for (const spec of ['file:tools/t', 'file:./tools/t/', 'link:tools/t', 'LINK:Tools/T', './tools/t', 'file:packages/../tools/t', 'tools/t', 'tools/t/', 'tools//t', 'tools/t/.', 'packages/../tools/t', 'a/b/c', '@s/x']) {
      const root = build({ workspaces: ['packages/*'], rootDeps: { t: spec } });
      expect(root.dropSafe('ra', '1.0.0'), `root ${spec}`).toBe(false);
      expect(root.dropSafe('ra', '1.1.0'), `root ${spec}`).toBe(false);
      expect(root.dropSafe('rb', '1.0.0'), `root ${spec}`).toBe(false);
      expect(root.additions, `root ${spec}`).toEqual([]);
    }
    for (const spec of ['file:../../tools/t', 'link:../../tools/t', '../../tools/t', '../../tools/t/', '../..//tools/t', '../../tools/t/.']) {
      const member = build({ workspaces: ['packages/*'], aDeps: { t: spec } });
      expect(member.dropSafe('ra', '1.0.0'), `member ${spec}`).toBe(false);
      expect(member.additions, `member ${spec}`).toEqual([]);
    }
  });

  it('a member that is listed by the patterns and also named by file: is no member either', () => {
    const r = build({ workspaces: ['packages/*', 'tools/*'], aDeps: { t: 'file:../../tools/t' } });
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });

  // A further dependency `x` of member a, with a lockfile entry it is listed by:
  // with a registry spec the workspace narrows as in the control; with any
  // other spec, whatever it names, no root of the repository is proven.
  const withX = (spec: string, entry: Record<string, unknown>, place: 'dependencies' | 'devDependencies' | 'optionalDependencies' | 'peerDependencies' = 'dependencies') => {
    const workspaces = ['packages/*', 'tools/*'];
    const aBody = { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' }, [place]: { ...(place === 'dependencies' ? { ra: '^1.0.0' } : {}), x: spec } };
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces }),
      'packages/a/package.json': pkg(aBody),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
    };
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/t': { resolved: 'tools/t', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'node_modules/rb': { version: '1.3.0' },
      'node_modules/x': entry,
      'packages/a': aBody,
      'tools/t': { name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } },
    });
    return resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
  };

  it.each([
    ['a range', '^1.0.0', { version: '1.0.0' }],
    ['an exact version', '1.0.0', { version: '1.0.0' }],
    ['a dist-tag', 'latest', { version: '1.0.0' }],
    ['an npm: alias of a range', 'npm:x-real@^1.0.0', { name: 'x-real', version: '1.0.0' }],
  ])('%s: the workspace still narrows', (_label, spec, entry) => {
    const r = withX(spec, entry);
    expect(r.dropSafe('ra', '1.0.0')).toBe(true);
    expect(r.dropSafe('rb', '1.0.0')).toBe(true);
    expect(versions(r)).toContain('ra@1.2.0');
    expect(versions(r)).toContain('rb@1.3.0');
  });

  it.each([
    ['a file: spec naming another folder', 'file:tools/other', { version: '1.0.0', resolved: 'tools/other' }],
    ['a file: tarball', 'file:x.tgz', { version: '1.0.0', resolved: 'file:x.tgz' }],
    ['a link: spec', 'link:../../tools/x', { version: '1.0.0' }],
    ['a bare path outside the repository', '../../..', { version: '1.0.0' }],
    ['an absolute path', '/srv/x', { version: '1.0.0' }],
    ['a home path', '~/x', { version: '1.0.0' }],
    ['a Windows path', 'C:\\x', { version: '1.0.0' }],
    ['a git URL', 'git+https://example.com/x.git', { version: '1.0.0', resolved: 'git+https://example.com/x.git#abc' }],
    ['a hosted git shorthand', 'github:o/x', { version: '1.0.0' }],
    ['a tarball URL', 'https://example.com/x-1.0.0.tgz', { version: '1.0.0' }],
    ['a tarball name', '1.0.0-x.tgz', { version: '1.0.0-x.tgz' }],
    ['a range only loose parsing reads, a folder for npm', '^1.0.0 || ./x', { version: '1.0.0' }],
    ['an alias of a folder', 'npm:x-real@../x', { name: 'x-real', version: '1.0.0' }],
    ['a workspace: spec of a path', 'workspace:../x', { version: '1.0.0' }],
    ['workspace:*', 'workspace:*', { version: '1.0.0' }],
    ['workspace:^1.0.0', 'workspace:^1.0.0', { version: '1.0.0' }],
  ])('%s anywhere leaves every root unproven', (_label, spec, entry) => {
    const r = withX(spec, entry);
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });

  it('in each dependency field of a member', () => {
    for (const place of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      expect(withX('^1.0.0', { version: '1.0.0' }, place).dropSafe('ra', '1.0.0'), `${place} control`).toBe(true);
      const r = withX('github:o/x', { version: '1.0.0' }, place);
      expect(r.dropSafe('ra', '1.0.0'), place).toBe(false);
      expect(r.additions, place).toEqual([]);
    }
  });

  it('in the overrides of the root or of a member (any depth)', () => {
    const run = (rootOverrides?: unknown, memberOverrides?: unknown) => {
      const workspaces = ['packages/*'];
      const files: Files = {
        'package.json': pkg({ name: 'root', version: '1.0.0', workspaces, dependencies: { ra: '^1.0.0' }, ...(rootOverrides ? { overrides: rootOverrides } : {}) }),
        'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' }, ...(memberOverrides ? { overrides: memberOverrides } : {}) }),
      };
      const lock = lockOf({
        '': { name: 'root', version: '1.0.0', workspaces, dependencies: { ra: '^1.0.0' } },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/ra': { version: '1.2.0' },
        'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
      });
      return resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
    };
    // a plain range override keeps the root narrow; overrides of any other
    // kind make it unlocked (no drop), and with a spec other than a registry
    // spec the root adds nothing either
    expect(versions(run({ ra: '1.2.0' }))).toEqual(['ra@1.2.0']);
    expect(run({ ra: '1.2.0' }).dropSafe('ra', '1.0.0')).toBe(true);
    expect(versions(run({ ra: { '.': '1.2.0', x: 'latest' } }))).toEqual(['ra@1.2.0']);
    expect(versions(run(undefined, { ra: '1.2.0' }))).toEqual(['ra@1.2.0']);
    for (const overrides of [{ ra: 'file:../ra' }, { ra: { x: 'github:o/x' } }, { ra: ['tools/x'] }, { ra: '$ra' }]) {
      expect(versions(run(overrides)), `root ${JSON.stringify(overrides)}`).toEqual([]);
      expect(versions(run(undefined, overrides)), `member ${JSON.stringify(overrides)}`).toEqual([]);
    }
  });

  it('in an entry of the root lockfile: the root entry, a member folder entry, a hoisted or a nested package', () => {
    for (const entryKey of ['', 'packages/a', 'node_modules/ra', 'node_modules/ra/node_modules/y']) {
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
        const run = (spec: string) => {
          const workspaces = ['packages/*'];
          const files: Files = {
            'package.json': pkg({ name: 'root', version: '1.0.0', workspaces }),
            'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
          };
          const packages: Packages = {
            '': { name: 'root', version: '1.0.0', workspaces },
            'node_modules/a': { resolved: 'packages/a', link: true },
            'node_modules/ra': { version: '1.2.0' },
            'node_modules/ra/node_modules/y': { version: '1.0.0' },
            'node_modules/z': { version: '1.0.0', resolved: 'git+https://example.com/z.git#abc' },
            'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
          };
          packages[entryKey] = { ...(packages[entryKey] as object), [field]: { z: spec } };
          return resolveNarrowNpm(inputs(files, { 'package-lock.json': lockOf(packages) }));
        };
        expect(versions(run('^1.0.0')), `${entryKey} ${field} control`).toEqual(['ra@1.2.0']);
        const r = run('git+https://example.com/z.git');
        expect(versions(r), `${entryKey} ${field}`).toEqual([]);
        expect(r.dropSafe('ra', '1.0.0'), `${entryKey} ${field}`).toBe(false);
      }
    }
  });

  it('a spec only the lockfile declares (the manifest was edited afterwards) counts too', () => {
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0' }),
    };
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { t: 'file:tools/t' } },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/t': { resolved: 'tools/t', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
      'tools/t': { name: 't', version: '1.0.0' },
    });
    const r = resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
  });

  // mono/ holds the workspace; a standalone project beside it (in its own
  // folder, with its own lockfile) declares the spec.
  const besideStandalone = (otherSpec: string, otherLockExtra: Packages = {}) => {
    const files: Files = {
      'mono/package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['packages/*'] }),
      'mono/packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
      'other/package.json': pkg({ name: 'other', version: '1.0.0', dependencies: { x: otherSpec } }),
    };
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces: ['packages/*'] },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
    });
    const otherLock = lockOf({ '': { name: 'other', version: '1.0.0', dependencies: { x: otherSpec } }, 'node_modules/x': { version: '1.0.0' }, ...otherLockExtra });
    return resolveNarrowNpm(inputs(files, { 'mono/package-lock.json': lock, 'other/package-lock.json': otherLock }));
  };

  it('a manifest outside the workspace root counts too, whatever folder it names', () => {
    expect(besideStandalone('^1.0.0').dropSafe('ra', '1.0.0')).toBe(true); // control
    for (const spec of ['file:../mono/packages/a', 'file:../mono/packages/zzz', 'file:tools/t', '../Mono/TOOLS/T', 'github:o/x']) {
      const r = besideStandalone(spec);
      expect(r.dropSafe('ra', '1.0.0'), spec).toBe(false);
      expect(versions(r).filter((v) => v.startsWith('ra@')), spec).toEqual([]);
    }
  });

  it("a standalone project's lockfile entries are not read: only the lockfiles of workspace roots are", () => {
    // `x` 1.0.0 depends on a git package; the standalone project's lockfile
    // records that, the workspace's root lockfile does not hold it
    const r = besideStandalone('^1.0.0', {
      'node_modules/x': { version: '1.0.0', dependencies: { g: 'github:o/g' } },
      'node_modules/g': { version: '1.0.0', resolved: 'git+ssh://git@github.com/o/g.git#abc' },
    });
    expect(r.dropSafe('ra', '1.0.0')).toBe(true);
    expect(versions(r)).toContain('ra@1.2.0');
  });

  it('a spec other than a registry spec in a workspace root does not cost a standalone project its additions', () => {
    const files: Files = {
      'mono/package.json': pkg({ name: 'mono', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', x: 'file:/srv/x' } }),
      'mono/package-lock.json': lockOf({
        '': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', x: 'file:/srv/x' } },
        'node_modules/ra': { version: '1.2.0' },
      }),
      'app/package.json': pkg({ name: 'app', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'app/package-lock.json': lockOf({ '': { name: 'app', version: '1.0.0', dependencies: { rb: '^1.0.0' } }, 'node_modules/rb': { version: '1.3.0' } }),
    };
    const manifestFiles = { 'app/package.json': files['app/package.json'], 'mono/package.json': files['mono/package.json'] };
    const lockFiles = { 'app/package-lock.json': files['app/package-lock.json'], 'mono/package-lock.json': files['mono/package-lock.json'] };
    const r = resolveNarrowNpm(inputs(manifestFiles, lockFiles));
    expect(r.additions).toEqual([{ name: 'rb', version: '1.3.0' }]);
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
  });

  it('the entries of all root lockfiles share one budget (roots each below it alone)', () => {
    // A single lockfile cannot hold half the budget as text any more (the
    // container limit turns a file of over 100,000 JSON containers away
    // unread), so twelve roots hold a little under a twelfth of it each:
    // alone, every lockfile would be read; read one after the other, they
    // exceed the one shared budget, so no root is proven and the workspaces
    // add nothing.
    const underBudgetAlone = 90_000;
    const rootLock = (dir: string, filler: number) => {
      const packages: Packages = {
        '': { name: dir, version: '1.0.0', workspaces: ['packages/*'] },
        [`node_modules/${dir}-a`]: { resolved: 'packages/a', link: true },
        'node_modules/ra': { version: '1.2.0' },
        'packages/a': { name: `${dir}-a`, version: '1.0.0', dependencies: { ra: '^1.0.0' } },
      };
      for (let i = 0; i < filler; i++) packages[`node_modules/f${i}`] = { version: '1.0.0' };
      return lockOf(packages);
    };
    const run = (filler: number) => {
      const files: Files = {};
      const lockFiles: Files = {};
      for (let r = 0; r < 12; r++) {
        const dir = `root${String(r).padStart(2, '0')}`;
        files[`${dir}/package.json`] = pkg({ name: dir, version: '1.0.0', workspaces: ['packages/*'] });
        files[`${dir}/packages/a/package.json`] = pkg({ name: `${dir}-a`, version: '1.0.0', dependencies: { ra: '^1.0.0' } });
        lockFiles[`${dir}/package-lock.json`] = rootLock(dir, filler);
      }
      return resolveNarrowNpm(inputs(files, lockFiles));
    };
    expect(versions(run(10))).toEqual(['ra@1.2.0']); // control
    expect(versions(run(underBudgetAlone))).toEqual([]);
  }, 60_000);

  it('one pass over all specs: 100 workspace roots with 45000 specs each stay within a time bound', () => {
    // Before the spec pass was one pass, 100 roots of 45000 file: specs took
    // about 12 seconds. Registry specs (read until the budget of specs runs
    // out, which leaves every root unproven) and folder specs (the pass stops
    // at the first) are both timed.
    const run = (specOf: (root: number, i: number) => string) => {
      const files: Files = {};
      const lockFiles: Files = {};
      for (let j = 0; j < 100; j++) {
        const deps: Record<string, string> = {};
        for (let i = 0; i < 45_000; i++) deps[`f${i}`] = specOf(j, i);
        files[`r${j}/package.json`] = pkg({ name: `r${j}`, version: '1.0.0', workspaces: ['packages/*'], dependencies: deps });
        lockFiles[`r${j}/package-lock.json`] = lockOf({ '': { name: `r${j}`, version: '1.0.0', workspaces: ['packages/*'] } });
      }
      const started = performance.now();
      const r = resolveNarrowNpm(inputs(files, lockFiles));
      const dropped = r.dropSafe('f1', '1.0.0');
      return { elapsed: performance.now() - started, dropped, additions: r.additions.length };
    };
    const registry = run((j, i) => `^${j}.${i}.0`);
    expect(registry.dropped).toBe(false); // nothing is locked
    expect(registry.additions).toBe(0);
    // measured locally at about 2 seconds, most of it JSON parsing; the bound
    // only has to sit far below a cost that grows with roots x specs
    expect(registry.elapsed).toBeLessThan(20_000);
    const folders = run((j, i) => `file:t${i}`);
    expect(folders.dropped).toBe(false);
    expect(folders.elapsed).toBeLessThan(20_000);
  }, 120_000);
});

describe('workspace: a member in a directory the scan does not read', () => {
  // `vendor/` (like build, dist and fixture directories) is not read, so
  // vendor/v has no manifest here; the lockfile still links it. The root then
  // proves nothing, so no entry of the workspace is dropped or added.
  const build = (withVendor: boolean) => {
    const workspaces = withVendor ? ['packages/*', 'vendor/*'] : ['packages/*'];
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
    };
    const packages: Packages = {
      '': { name: 'root', version: '1.0.0', workspaces },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/rb': { version: '1.2.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { rb: '^1.0.0' } },
    };
    if (withVendor) {
      packages['node_modules/v'] = { resolved: 'vendor/v', link: true };
      packages['vendor/v'] = { name: 'v', version: '1.0.0', dependencies: { rc: '^0.1.0' } };
      packages['node_modules/rc'] = { version: '0.1.4' };
    }
    return resolveNarrowNpm(inputs(files, { 'package-lock.json': lockOf(packages) }));
  };

  it('control: the same workspace without the unread member proves its members', () => {
    const r = build(false);
    expect(r.dropSafe('rb', '1.0.0')).toBe(true);
    expect(versions(r)).toEqual(['rb@1.2.0']);
  });

  it('the unread member leaves the root unproven: the other members keep their entries too', () => {
    const r = build(true);
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.dropSafe('rc', '0.1.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });
});

describe('workspace: a manifest outside the root does not prove a link of that root', () => {
  // Without the root-containment check, `xxxxxdist/pkg` cut at the length of
  // `mono/` reads as the folder `dist/pkg` of the workspace in `mono/`, and the
  // root lockfile's link to `dist/pkg` (a member of an excluded directory, never
  // read) would look proven.
  it('a path that only looks like a folder below the root proves no link', () => {
    const rootPkg = { name: 'mono', version: '1.0.0', workspaces: ['dist/*'], dependencies: { ra: '^2.0.0' } };
    const outside = { name: 'pkg', version: '1.0.0' };
    const files: Files = {
      'mono/package.json': pkg(rootPkg),
      'xxxxxdist/pkg/package.json': pkg(outside),
    };
    const lockFiles: Files = {
      'mono/package-lock.json': lockOf({
        '': { name: 'mono', version: '1.0.0', workspaces: ['dist/*'], dependencies: { ra: '^2.0.0' } },
        'dist/pkg': { name: 'pkg', version: '1.0.0' },
        'node_modules/pkg': { resolved: 'dist/pkg', link: true },
        'node_modules/ra': { version: '2.1.0' },
      }),
      'xxxxxdist/pkg/package-lock.json': lockOf({ '': outside }),
    };
    const r = resolveNarrowNpm(inputs(files, lockFiles));
    expect(r.dropSafe('ra', '2.0.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });
});

describe('workspace: the spec in an overrides key counts like a spec in a value', () => {
  // The root overrides `ra` for one range only (`ra@^1.0.0`). An overrides key
  // with an `@` after the name is not a plain override, so the root is not
  // locked and nothing is dropped; the member still adds what the root
  // lockfile installs for it, but only where the workspace is proven, and a
  // key whose spec is not a registry spec leaves every root unproven.
  const withKey = (key: string) => {
    const workspaces = ['packages/*', 'tools/*'];
    const files: Files = {
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces, overrides: { [key]: '1.2.0' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
    };
    const lock = lockOf({
      '': { name: 'root', version: '1.0.0', workspaces },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/t': { resolved: 'tools/t', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'node_modules/rb': { version: '1.3.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
      'tools/t': { name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } },
    });
    return resolveNarrowNpm(inputs(files, { 'package-lock.json': lock }));
  };

  it.each(['t@^1.0.0', 't@1.0.0', 't@latest', 't@>=1 <3', '@s/t@^1.0.0', 'ra@npm:u@^1.0.0'])('%s: a registry spec in the key still proves the workspace', (key) => {
    expect(versions(withKey(key))).toEqual(['ra@1.2.0', 'rb@1.3.0']);
  });

  it.each(['t@file:tools/t', 't@tools/t', 't@link:../t', 't@workspace:*', 't@github:o/t', '@s/t@file:tools/t', 't@^1.0.0 || ./x', 'a@b@c'])('%s: any other spec in the key leaves every root unproven', (key) => {
    const r = withKey(key);
    expect(r.additions).toEqual([]);
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
  });

  it('control: an overrides key without a spec behaves as before', () => {
    expect(versions(withKey('ra'))).toEqual(['ra@1.2.0', 'rb@1.3.0']);
    expect(withKey('ra').dropSafe('ra', '1.0.0')).toBe(true);
  });
});

describe('workspace: long slow-path ranges in root lockfiles stay within a time bound', () => {
  // Ranges that miss the cheap forms go through `semver`. 100 workspace roots
  // (the manifest cap), each with a root lockfile of about 450 KB of entries
  // whose dependency specs are 50-way `||` ranges, are about 45 MB of ranges:
  // read to the end they take `semver` more than 15 seconds on the development
  // machine. The character budget stops the pass after MAX_SLOW_SPEC_CHARS and
  // no root is proven, which costs about a second, most of it JSON parsing.
  it('100 roots with 45 MB of 50-way || ranges in their lockfiles: unproven, in a few seconds', () => {
    let g = 0;
    const range = () => {
      g++;
      return Array.from({ length: 50 }, (_, k) => `~${g % 100_000}.${k}`).join('||');
    };
    const files: Files = {};
    const lockFiles: Files = {};
    for (let j = 0; j < 100; j++) {
      const packages: Packages = { '': { name: `r${j}`, version: '1.0.0', workspaces: ['packages/*'] } };
      let size = 200;
      for (let i = 0; size < 450_000; i++) {
        const spec = range();
        packages[`node_modules/q${i}`] = { version: '1.0.0', dependencies: { z: spec } };
        size += spec.length + 60;
      }
      files[`r${j}/package.json`] = pkg({ name: `r${j}`, version: '1.0.0', workspaces: ['packages/*'], dependencies: { d1: '^1.0.0' } });
      lockFiles[`r${j}/package-lock.json`] = lockOf(packages);
    }
    const started = performance.now();
    const r = resolveNarrowNpm(inputs(files, lockFiles));
    const dropped = r.dropSafe('d1', '1.0.0');
    const elapsed = performance.now() - started;
    expect(dropped).toBe(false);
    expect(r.additions).toEqual([]);
    expect(elapsed).toBeLessThan(8_000);
  }, 120_000);

  it('the same ranges below the budget are read: the workspace is proven', () => {
    // the control for the test above: few enough characters, same shapes
    const range = Array.from({ length: 50 }, (_, k) => `~1.${k}`).join('||');
    const packages: Packages = {
      '': { name: 'r', version: '1.0.0', workspaces: ['packages/*'] },
      'node_modules/a': { resolved: 'packages/a', link: true },
      'node_modules/ra': { version: '1.2.0' },
      'packages/a': { name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } },
    };
    for (let i = 0; i < 1000; i++) packages[`node_modules/q${i}`] = { version: '1.0.0', dependencies: { z: range } };
    const files: Files = {
      'package.json': pkg({ name: 'r', version: '1.0.0', workspaces: ['packages/*'] }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
    };
    const r = resolveNarrowNpm(inputs(files, { 'package-lock.json': lockOf(packages) }));
    expect(versions(r)).toEqual(['ra@1.2.0']);
  });
});

describe('workspace: a folder the root lockfile still links but the patterns do not match is no member', () => {
  // Both files below are the shape `npm install` writes (the registry versions
  // are the ones the lockfile pins; narrow-npm-workspaces-npm-oracle.test.ts
  // has npm write them). `npm ci` at the root installs `tools/t` from the root
  // lockfile, but `npm install` inside `tools/t` installs it on its own without
  // a lockfile, which can bring the dropped floor. The patterns do not match
  // `tools/t`, so it is no member: its governance is unknown, so it is not
  // locked, no name drops, and it adds nothing; the root and `packages/a` stay
  // proven and keep their additions.
  const SCAN = (files: Files) => {
    const manifestFiles: Files = {};
    for (const [path, content] of Object.entries(files)) if (path.endsWith('package.json')) manifestFiles[path] = content;
    return resolveNarrowNpm(inputs(manifestFiles, { 'package-lock.json': files['package-lock.json'] }));
  };

  it('residual: tools/t left the workspaces patterns, npm kept its link, and a registry range is satisfied by it', () => {
    // `npm install` after `workspaces` shrank from [packages/*, tools/*] to
    // [packages/*]: packages/a depends on `t ^1.0.0`, the link satisfies it
    const r = SCAN({
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'package-lock.json': lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0' } },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/ra': { version: '1.2.0' },
        'node_modules/rb': { version: '1.5.0', dependencies: { ra: '^2.0.0' } },
        'node_modules/rb/node_modules/ra': { version: '2.1.0' },
        'node_modules/t': { resolved: 'tools/t', link: true },
        'packages/a': { version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } },
        'tools/t': { version: '1.0.0', dependencies: { rb: '^1.0.0' } },
      }),
    });
    // tools/t is no member: the floor rb@1.0.0 stays, and so does every other floor
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(versions(r)).toEqual(['ra@1.2.0']);
  });

  it('residual: tools/t was a file: dependency, became a registry range, and npm kept the link', () => {
    const r = SCAN({
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', t: '^1.0.0' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'package-lock.json': lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', t: '^1.0.0' } },
        'packages/a': { version: '1.0.0', dependencies: { ra: '^1.0.0' } },
        'node_modules/ra': { version: '1.2.0' },
        'tools/t': { version: '1.0.0', dependencies: { rb: '^1.0.0' } },
        'node_modules/rb': { version: '1.5.0', dependencies: { ra: '^2.0.0' } },
        'node_modules/rb/node_modules/ra': { version: '2.1.0' },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/t': { resolved: 'tools/t', link: true },
      }),
    });
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.dropSafe('ra', '1.0.0')).toBe(false);
    expect(versions(r)).toEqual(['ra@1.2.0']);
  });

  it('control: with tools/* still in the patterns, tools/t is a member and the floor drops', () => {
    const ws = ['packages/*', 'tools/*'];
    const r = SCAN({
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ws, dependencies: { ra: '^1.0.0' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'package-lock.json': lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ws, dependencies: { ra: '^1.0.0' } },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/ra': { version: '1.2.0' },
        'node_modules/rb': { version: '1.5.0', dependencies: { ra: '^2.0.0' } },
        'node_modules/rb/node_modules/ra': { version: '2.1.0' },
        'node_modules/t': { resolved: 'tools/t', link: true },
        'packages/a': { version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } },
        'tools/t': { version: '1.0.0', dependencies: { rb: '^1.0.0' } },
      }),
    });
    expect(r.dropSafe('rb', '1.0.0')).toBe(true);
    expect(versions(r)).toEqual(['ra@1.2.0', 'rb@1.5.0']);
  });

  it('a pattern the matcher does not support demotes nothing: the result is the one the lockfile alone gives', () => {
    // `{packages,apps}/*` (braces) is not read, so tools/t stays proven as
    // before the patterns were read
    const ws = ['{packages,apps}/*'];
    const r = SCAN({
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ws, dependencies: { ra: '^1.0.0' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'package-lock.json': lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ws, dependencies: { ra: '^1.0.0' } },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/ra': { version: '1.2.0' },
        'node_modules/rb': { version: '1.5.0', dependencies: { ra: '^2.0.0' } },
        'node_modules/rb/node_modules/ra': { version: '2.1.0' },
        'node_modules/t': { resolved: 'tools/t', link: true },
        'packages/a': { version: '1.0.0', dependencies: { ra: '^1.0.0', t: '^1.0.0' } },
        'tools/t': { version: '1.0.0', dependencies: { rb: '^1.0.0' } },
      }),
    });
    expect(r.dropSafe('rb', '1.0.0')).toBe(true);
    expect(versions(r)).toEqual(['ra@1.2.0', 'rb@1.5.0']);
  });

  it('control: the same folder with the file: spec still in place leaves the root unproven', () => {
    const r = SCAN({
      'package.json': pkg({ name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', t: 'file:tools/t' } }),
      'packages/a/package.json': pkg({ name: 'a', version: '1.0.0', dependencies: { ra: '^1.0.0' } }),
      'tools/t/package.json': pkg({ name: 't', version: '1.0.0', dependencies: { rb: '^1.0.0' } }),
      'package-lock.json': lockOf({
        '': { name: 'root', version: '1.0.0', workspaces: ['packages/*'], dependencies: { ra: '^1.0.0', t: 'file:tools/t' } },
        'packages/a': { version: '1.0.0', dependencies: { ra: '^1.0.0' } },
        'node_modules/ra': { version: '1.2.0' },
        'tools/t': { version: '1.0.0', dependencies: { rb: '^1.0.0' } },
        'node_modules/rb': { version: '1.5.0' },
        'node_modules/a': { resolved: 'packages/a', link: true },
        'node_modules/t': { resolved: 'tools/t', link: true },
      }),
    });
    expect(r.dropSafe('rb', '1.0.0')).toBe(false);
    expect(r.additions).toEqual([]);
  });
});

describe('dropSafe: the declarers of a name are proven once, however many versions of it are asked about', () => {
  // Standalone projects each declaring `dup` with a lockfile of their own, and
  // one question per recorded version of `dup`: declarers times versions, two
  // sizes the repository controls. Work is counted in comparators tested.
  const PROJECTS = 40;
  const VERSIONS = 500;
  const standalone = () => {
    const files: Files = {};
    const lockFiles: Files = {};
    for (let i = 0; i < PROJECTS; i++) {
      files[`p${i}/package.json`] = pkg({ name: `p${i}`, version: '1.0.0', dependencies: { dup: '^1.0.0' } });
      lockFiles[`p${i}/package-lock.json`] = lockOf({ '': { name: `p${i}` }, 'node_modules/dup': { version: '1.0.0' } });
    }
    return resolveNarrowNpm(inputs(files, lockFiles));
  };

  it.each(['dropSafe', 'dropSafeForReport'] as const)('%s answers one question per recorded version with a bounded number of comparators', async (reading) => {
    const resolved = standalone();
    const { result: provable, comparators } = await countSemverWork(() => {
      let count = 0;
      // 1.0.0 is installed by every project; every other version is installed nowhere.
      for (let j = 0; j < VERSIONS; j++) if (resolved[reading]('dup', `1.${j + 1}.0`)) count++;
      expect(resolved[reading]('dup', '1.0.0')).toBe(false);
      return count;
    });
    expect(provable).toBe(VERSIONS);
    // One proof per declarer, plus the lock checks of the first question: a few
    // hundred. Per question it would be 500 x 40 x 2 = 40000.
    expect(comparators).toBeGreaterThan(0);
    expect(comparators).toBeLessThan(500);
  });
});
