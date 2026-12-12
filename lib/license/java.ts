import { createGitHubClient } from '@/lib/github';
import { collectJavaDeps } from '@/lib/manifests/java';
import { readTagSpan } from '@/lib/manifests/xml-tag';
import { capDependencyEntries } from '@/lib/scan/entry-cap';
import { boundedLicenseText } from '@/lib/scan/work-budget';
import type { LicenseEntry } from './detector';
import {
  COPYLEFT_CLASSIFICATION,
  classifyLicense,
  type LicenseClassification,
} from './classifier';
import {
  fetchRegistryBody,
  MAVEN_CENTRAL_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';

// Map common non-SPDX license names to copyleft detection
const COPYLEFT_NAME_PATTERNS: ReadonlyArray<string> = [
  'GNU General Public License',
  'GNU Lesser General Public License',
  'GNU Affero General Public License',
  'GNU GPL',
  'GNU LGPL',
  'GNU AGPL',
  'GPL v2', 'GPL v3', 'GPLv2', 'GPLv3',
  'Mozilla Public License',
  'Common Development and Distribution License',
  'Eclipse Public License',
  'European Union Public License',
  'Open Software License',
];

/**
 * Maven <license> blocks often carry a human-readable name rather than an SPDX
 * id, so a full-name substring match runs before the shared classifier.
 */
export function classifyJavaLicense(license: string): LicenseClassification {
  const upper = license.trim().toUpperCase();
  if (COPYLEFT_NAME_PATTERNS.some((pattern) => upper.includes(pattern.toUpperCase()))) {
    return { ...COPYLEFT_CLASSIFICATION };
  }
  return classifyLicense(license);
}

/**
 * The name of the first license of a pom, as
 * `/<licenses>([\s\S]*?)<\/licenses>/` and then
 * `/<license>[\s\S]*?<name>\s*(.*?)\s*<\/name>[\s\S]*?<\/license>/` read it: the
 * block from the first `<licenses>` to the first `</licenses>` after it; in it,
 * after the first `<license>`, the first `<name>` whose text holds no line
 * break, provided a `</license>` follows its closing tag. Searches from left to
 * right only. The second regex tried every split of the whitespace after a
 * `<name>` against the rest of the block, and every `<license>` and
 * `<name>` again: a pom is what somebody published to the registry, and for
 * one whose `<name>` is followed by 4,000 spaces and no closing tag the regex
 * took 11 s of CPU time where it was measured (1.1 s for 2,000 spaces).
 */
function parseLicenseFromPom(pomXml: string): string {
  const open = pomXml.indexOf('<licenses>');
  if (open === -1) return 'UNKNOWN';
  const bodyStart = open + '<licenses>'.length;
  const close = pomXml.indexOf('</licenses>', bodyStart);
  if (close === -1) return 'UNKNOWN';
  const block = pomXml.slice(bodyStart, close);

  const license = block.indexOf('<license>');
  if (license === -1) return 'UNKNOWN';
  const name = readTagSpan(block, 'name', license + '<license>'.length);
  if (name === null || block.indexOf('</license>', name.end) === -1) return 'UNKNOWN';
  return name.text;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function scanJavaLicenses(
  accessToken: string,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<LicenseEntry[]> {
  const octokit = createGitHubClient(accessToken);
  const results: LicenseEntry[] = [];

  // 1. Read every discovered pom.xml (root + reactor modules) and union deps.
  const deps = capDependencyEntries(await collectJavaDeps(octokit, owner, repo, manifestPaths), 'java');
  if (deps.length === 0) return [];

  // 2. Fetch license info from Maven Central POMs in batches
  const BATCH_SIZE = 10;
  const BATCH_DELAY_MS = 50;

  for (let i = 0; i < deps.length; i += BATCH_SIZE) {
    if (i > 0) await delay(BATCH_DELAY_MS);

    const batch = deps.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (dep) => {
        const packageName = `${dep.groupId}:${dep.artifactId}`;

        try {
          // groupPath: replace '.' with '/' in groupId
          const groupPath = dep.groupId.replace(/\./g, '/');
          const pomUrl = `https://repo1.maven.org/maven2/${groupPath}/${dep.artifactId}/${dep.version}/${dep.artifactId}-${dep.version}.pom`;

          const pomXml = await fetchRegistryBody(pomUrl, {
            maxBytes: MAVEN_CENTRAL_MAX_BYTES,
            timeoutMs: REGISTRY_TIMEOUT_MS,
            headers: { Accept: 'application/xml' },
          });

          if (pomXml === null) {
            results.push({
              packageName,
              version: dep.version,
              license: 'UNKNOWN',
              isCompatible: true,
              policyViolation: false,
              needsReview: true,
            });
            return;
          }

          // The full-name matching reads the whole name (a linear substring
          // scan, so a copyleft name past the bound still classifies as
          // copyleft); only the stored name is bounded (see work-budget.ts).
          const fullName = parseLicenseFromPom(pomXml);
          const classification = classifyJavaLicense(fullName);
          const licenseName = boundedLicenseText(fullName);

          results.push({
            packageName,
            version: dep.version,
            license: licenseName,
            ...classification,
          });
        } catch {
          results.push({
            packageName,
            version: dep.version,
            license: 'UNKNOWN',
            isCompatible: true,
            policyViolation: false,
            needsReview: true,
          });
        }
      }),
    );
  }

  return results;
}
