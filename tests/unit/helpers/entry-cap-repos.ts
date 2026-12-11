/**
 * Synthetic repositories whose single manifest holds `n` dependency entries,
 * one builder per supported ecosystem, for the per-scan entry limit. Shared by
 * the OSV channel tests and the three-scanner degraded-source tests, which is
 * why it is a helper and not part of either file.
 *
 * `names(n)` is what the OSV channel queries them as, in manifest order.
 */
export interface EntryRepo {
  eco: 'npm' | 'python' | 'go' | 'java' | 'rust' | 'php';
  files: (n: number) => Record<string, string>;
  names: (n: number) => string[];
}

const id = (i: number) => String(i).padStart(5, '0');
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

export const ENTRY_REPOS: EntryRepo[] = [
  {
    eco: 'npm',
    files: (n) => ({
      'package.json': JSON.stringify({
        name: 'app',
        dependencies: Object.fromEntries(range(n).map((i) => [`dep-${id(i)}`, '1.0.0'])),
      }),
    }),
    names: (n) => range(n).map((i) => `dep-${id(i)}`),
  },
  {
    eco: 'python',
    files: (n) => ({
      'requirements.txt': range(n)
        .map((i) => `dep-${id(i)}==1.0.0`)
        .join('\n'),
    }),
    names: (n) => range(n).map((i) => `dep-${id(i)}`),
  },
  {
    eco: 'go',
    files: (n) => ({
      'go.mod': [
        'module example.com/app',
        '',
        'go 1.21',
        '',
        'require (',
        ...range(n).map((i) => `\texample.org/dep${id(i)} v1.0.0`),
        ')',
      ].join('\n'),
    }),
    names: (n) => range(n).map((i) => `example.org/dep${id(i)}`),
  },
  {
    eco: 'java',
    files: (n) => ({
      'pom.xml': `<project><dependencies>${range(n)
        .map(
          (i) =>
            `<dependency><groupId>org.acme</groupId><artifactId>dep${id(i)}</artifactId><version>1.0.0</version></dependency>`,
        )
        .join('')}</dependencies></project>`,
    }),
    names: (n) => range(n).map((i) => `org.acme:dep${id(i)}`),
  },
  {
    eco: 'rust',
    files: (n) => ({
      'Cargo.toml': [
        '[package]',
        'name = "app"',
        'version = "0.1.0"',
        '',
        '[dependencies]',
        ...range(n).map((i) => `dep-${id(i)} = "1.0.0"`),
      ].join('\n'),
    }),
    names: (n) => range(n).map((i) => `dep-${id(i)}`),
  },
  {
    eco: 'php',
    files: (n) => ({
      'composer.json': JSON.stringify({
        require: Object.fromEntries(range(n).map((i) => [`acme/dep${id(i)}`, '1.0.0'])),
      }),
    }),
    names: (n) => range(n).map((i) => `acme/dep${id(i)}`),
  },
];
