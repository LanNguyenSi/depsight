export type Ecosystem =
  | 'npm'
  | 'python'
  | 'java'
  | 'go'
  | 'rust'
  | 'php'
  | 'ruby'
  | 'dotnet'
  | 'unknown';

/**
 * Lockfile paths seen in a complete git-tree walk. `composer` is absent on a
 * hand-built value: readers then treat the composer.lock files as unknown and
 * probe the sibling of every composer.json.
 */
export interface ObservedLockfilePaths {
  npm: string[];
  yarn: string[];
  composer?: string[];
}

export interface EcosystemInfo {
  ecosystem: Ecosystem;
  manifestFile: string | null; // e.g. 'package.json', 'requirements.txt'
  supported: boolean;
  // Every manifest of the primary ecosystem found in the repo (root + workspaces /
  // monorepo packages), repo-relative. Empty for unknown/unsupported ecosystems.
  manifestPaths: string[];
  /**
   * Manifests of EVERY supported ecosystem in the repo, repo-relative, keyed by
   * ecosystem (the primary one included, with the same paths as
   * `manifestPaths`). `ecosystem`/`manifestPaths` stay the label and the file
   * set of the primary ecosystem; consumers that must cover the whole repo (the
   * OSV channel) read this. Absent on a hand-built info: readers then fall back
   * to `{ [ecosystem]: manifestPaths }`.
   */
  manifestPathsByEcosystem?: Partial<Record<Ecosystem, string[]>>;
  /**
   * Lockfile paths (package-lock.json, yarn.lock, composer.lock) OBSERVED during the same
   * full git-tree walk that produced manifestPaths — the actual existing
   * paths, not guessed candidates; using them replaces the parallel
   * npm+yarn lockfile-discovery blind-probe pass. `fetchNpmLockfileResolutions`
   * / `fetchYarnLockfileResolutions` use this to fetch only paths known to
   * exist instead of probing every co-located candidate over the network;
   * `collectPhpDepsResolved` does the same with the `composer` list.
   * `null` when the tree walk fell back to a root-only probe (the recursive
   * git-tree read failed or came back truncated) and the full path set is
   * therefore unknown — callers must blind-probe every candidate in that case,
   * exactly as they do whenever no observed set is passed to them.
   *
   * Ref-coupling caveat: this set is observed at the tree-walk's ref (the
   * repo's stored defaultBranch), while `fetchManifestContents` reads via
   * getContent WITHOUT a ref (live default branch). The set is only valid
   * against that same ref; if the two ever diverge (stale defaultBranch
   * snapshot), a file on the read ref could be filtered out. Known,
   * accepted: it costs lockfile precision (a floor fallback), never a silence.
   */
  observedLockfilePaths: ObservedLockfilePaths | null;
}

export const SUPPORTED_ECOSYSTEMS = new Set<Ecosystem>([
  'npm', 'python', 'go', 'java', 'rust', 'php',
]);

export const MANIFEST_MAP: Array<{ file: string; ecosystem: Ecosystem }> = [
  { file: 'package.json', ecosystem: 'npm' },
  { file: 'requirements.txt', ecosystem: 'python' },
  { file: 'pyproject.toml', ecosystem: 'python' },
  { file: 'setup.py', ecosystem: 'python' },
  { file: 'Pipfile', ecosystem: 'python' },
  { file: 'pom.xml', ecosystem: 'java' },
  { file: 'build.gradle', ecosystem: 'java' },
  { file: 'build.gradle.kts', ecosystem: 'java' },
  { file: 'go.mod', ecosystem: 'go' },
  { file: 'Cargo.toml', ecosystem: 'rust' },
  { file: 'composer.json', ecosystem: 'php' },
  { file: 'Gemfile', ecosystem: 'ruby' },
  { file: 'Gemfile.lock', ecosystem: 'ruby' },
  { file: '*.csproj', ecosystem: 'dotnet' },
  { file: '*.sln', ecosystem: 'dotnet' },
];

const ECOSYSTEM_LABELS: Record<Ecosystem, string> = {
  npm: 'Node.js / npm',
  python: 'Python',
  java: 'Java / Maven / Gradle',
  go: 'Go',
  rust: 'Rust',
  php: 'PHP / Composer',
  ruby: 'Ruby',
  dotnet: '.NET',
  unknown: 'Unbekannt',
};

export function getEcosystemLabel(ecosystem: Ecosystem): string {
  return ECOSYSTEM_LABELS[ecosystem];
}

/**
 * Map a single file path to its ecosystem by basename, or null if it is not a
 * known manifest. Pure: the basis for tree-wide manifest discovery.
 */
/**
 * Precedence of an ecosystem by its first appearance in MANIFEST_MAP. Lower wins.
 * Used to break ties when a repo root carries manifests for several ecosystems
 * (e.g. package.json + go.mod), preserving npm-first ordering.
 */
export function ecosystemPrecedence(ecosystem: Ecosystem): number {
  const i = MANIFEST_MAP.findIndex((m) => m.ecosystem === ecosystem);
  return i === -1 ? Number.MAX_SAFE_INTEGER : i;
}

export function manifestEcosystem(filePath: string): Ecosystem | null {
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  for (const { file, ecosystem } of MANIFEST_MAP) {
    if (file.startsWith('*')) {
      if (base.endsWith(file.slice(1).toLowerCase())) return ecosystem;
    } else if (base === file.toLowerCase()) {
      return ecosystem;
    }
  }
  return null;
}
