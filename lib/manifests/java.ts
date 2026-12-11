import { fetchManifestContents, type Octokit } from '@/lib/manifest-discovery';
import { parseGradleDependencies } from '@/lib/manifests/gradle';
import { createDeclarationBudget, type DeclarationBudget } from '@/lib/scan/work-budget';

export interface MavenDependency {
  groupId: string;
  artifactId: string;
  version: string;
}

interface RawMavenDep {
  groupId: string;
  artifactId: string;
  // null when the <dependency> omits <version> or uses a ${...} property
  // reference (which we cannot resolve from the manifest alone).
  version: string | null;
}

const DEFAULT_PATHS = ['pom.xml', 'build.gradle', 'build.gradle.kts'];

function isGradlePath(path: string): boolean {
  const base = path.split('/').pop() ?? path;
  return base === 'build.gradle' || base === 'build.gradle.kts';
}

/**
 * The bodies of the `<tag>...</tag>` sections of `xml`, in order and without
 * overlap: each runs from an opening tag to the first closing tag after it, and
 * the search goes on after that closing tag. An opening tag with no closing tag
 * after it ends the list (no later opening tag has one either). This is what
 * `/<tag>([\s\S]*?)<\/tag>/g` finds, without trying every opening tag against
 * the rest of the text when closing tags are missing, which takes quadratic time.
 */
function* sectionBodies(xml: string, tag: string): Generator<string> {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let from = 0;
  for (;;) {
    const start = xml.indexOf(open, from);
    if (start === -1) return;
    const bodyStart = start + open.length;
    const end = xml.indexOf(close, bodyStart);
    if (end === -1) return;
    yield xml.slice(bodyStart, end);
    from = end + close.length;
  }
}

const LINE_TERMINATORS = /[\n\r\u2028\u2029]/g;

function isSpace(c: string): boolean {
  return /\s/.test(c);
}

/**
 * The text of the first `<tag>` of `block` that reads as
 * `/<tag>\s*(.*?)\s*<\/tag>/` does (`.` stops at a line terminator): the text up
 * to the first closing tag after the opening tag, without whitespace at either
 * end, when that holds no line terminator; an opening tag whose text holds one
 * is passed over for the next one. Null when there is none. The regex tries
 * every opening tag against the rest of the block and every split of the
 * whitespace around the text, which takes time quadratic and cubic in what the
 * block holds; this reads each character a bounded number of times.
 */
function readTag(block: string, tag: string): string | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let from = 0;
  let closeAt = -1; // the closing tag that the opening tags below share
  let textEnd = 0; // the end of the text before closeAt, whitespace not counted
  for (;;) {
    const start = block.indexOf(open, from);
    if (start === -1) return null;
    const contentStart = start + open.length;
    if (closeAt < contentStart) {
      closeAt = block.indexOf(close, contentStart);
      if (closeAt === -1) return null;
      textEnd = closeAt;
      while (textEnd > contentStart && isSpace(block[textEnd - 1])) textEnd--;
    }
    let textStart = contentStart;
    while (textStart < textEnd && isSpace(block[textStart])) textStart++;
    if (textStart >= textEnd) return '';
    LINE_TERMINATORS.lastIndex = textStart;
    const terminator = LINE_TERMINATORS.exec(block);
    if (terminator === null || terminator.index >= textEnd) return block.slice(textStart, textEnd);
    // This text holds a line terminator. Every opening tag before it has the
    // terminator in its text too, except one that is followed by whitespace
    // only up to it; the next candidate is that one or one past the terminator.
    const nearest = block.lastIndexOf(open, terminator.index);
    from = nearest > start ? nearest : terminator.index + 1;
  }
}

/**
 * Parse every `<dependency>` block in the given XML fragment into coordinates +
 * an optional version. A version that is absent or a `${...}` property
 * reference is returned as null (unresolved). Used for both the regular
 * `<dependencies>` and the `<dependencyManagement>` section. `budget` counts
 * the blocks of one file; the rest of the fragment is not read once it is spent.
 */
function parseDependencyBlocks(xml: string, budget: DeclarationBudget): RawMavenDep[] {
  const deps: RawMavenDep[] = [];

  for (const block of sectionBodies(xml, 'dependency')) {
    if (!budget.take()) break;

    const groupId = readTag(block, 'groupId');
    const artifactId = readTag(block, 'artifactId');
    if (groupId === null || artifactId === null) continue;

    const versionText = readTag(block, 'version');
    // Skip property references like ${project.version} — treat as unresolved.
    const version = versionText !== null && !versionText.startsWith('${') ? versionText : null;

    deps.push({ groupId, artifactId, version });
  }

  return deps;
}

/**
 * Build a `groupId:artifactId -> version` map from every `<dependencyManagement>`
 * section in a pom. These are the versions a parent pom manages on behalf of its
 * reactor children, which omit `<version>` in their own `<dependency>` blocks.
 */
function parseDependencyManagement(pomXml: string, budget: DeclarationBudget): Map<string, string> {
  const managed = new Map<string, string>();

  for (const section of sectionBodies(pomXml, 'dependencyManagement')) {
    for (const dep of parseDependencyBlocks(section, budget)) {
      if (dep.version === null) continue;
      const key = `${dep.groupId}:${dep.artifactId}`;
      if (!managed.has(key)) managed.set(key, dep.version);
    }
  }

  return managed;
}

/**
 * Remove the `<dependencyManagement>` sections so their entries are read only as
 * a version source, not counted as actual dependencies (they are declarations,
 * and would otherwise surface BOM imports and managed-but-unused artifacts as
 * installed deps). An unclosed opening tag stays, with everything after it.
 */
function stripDependencyManagement(pomXml: string): string {
  const open = '<dependencyManagement>';
  const close = '</dependencyManagement>';
  const kept: string[] = [];
  let from = 0;
  for (;;) {
    const start = pomXml.indexOf(open, from);
    if (start === -1) break;
    const end = pomXml.indexOf(close, start + open.length);
    if (end === -1) break;
    kept.push(pomXml.slice(from, start));
    from = end + close.length;
  }
  kept.push(pomXml.slice(from));
  return kept.join('');
}

/**
 * Read every discovered pom.xml and Gradle build file (root + modules) and
 * union their declared dependencies. Deduped by `groupId:artifactId` with
 * first-seen (root-first) wins. Gradle build files (build.gradle,
 * build.gradle.kts) are read with the parser in lib/manifests/gradle.ts: only
 * literal versions count, and they take part in the same first-seen dedupe as
 * the poms, in path order.
 *
 * Versions managed by a parent pom's `<dependencyManagement>` are resolved: the
 * managed versions are aggregated across all discovered poms, then versionless
 * child `<dependency>` blocks are resolved against that map. `<dependencyManagement>`
 * entries are used only as a version source, not counted as dependencies
 * themselves. A `${...}` property reference is never resolved; a versionless dep
 * with no managed version is skipped, as before.
 */
export async function collectJavaDeps(
  octokit: Octokit,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<MavenDependency[]> {
  const paths = manifestPaths.length > 0 ? manifestPaths : DEFAULT_PATHS;
  const contents = await fetchManifestContents(octokit, owner, repo, paths, 'java');

  // Pass 1: aggregate dependencyManagement versions across the whole reactor.
  // The declarations of one pom count once, over both passes.
  const budgets = new Map<string, DeclarationBudget>();
  const managed = new Map<string, string>();
  for (const { path, content } of contents) {
    if (isGradlePath(path)) continue;
    const budget = createDeclarationBudget('java');
    budgets.set(path, budget);
    for (const [key, version] of parseDependencyManagement(content, budget)) {
      if (!managed.has(key)) managed.set(key, version);
    }
  }

  // Pass 2: union the actual <dependencies> (dependencyManagement stripped out),
  // resolving versionless ones from the managed map.
  const byKey = new Map<string, MavenDependency>();
  for (const { path, content } of contents) {
    const raws = isGradlePath(path)
      ? parseGradleDependencies(content)
      : parseDependencyBlocks(stripDependencyManagement(content), budgets.get(path)!);
    for (const raw of raws) {
      const key = `${raw.groupId}:${raw.artifactId}`;
      const version = raw.version ?? managed.get(key) ?? null;
      if (version === null) continue; // unresolved versionless — skip, as before
      if (!byKey.has(key)) {
        byKey.set(key, { groupId: raw.groupId, artifactId: raw.artifactId, version });
      }
    }
  }

  return [...byKey.values()];
}
