import { createGitHubClient } from '@/lib/github';
import { collectPhpDeps } from '@/lib/manifests/php';
import { capDependencyEntries } from '@/lib/scan/entry-cap';
import { boundedLicenseText } from '@/lib/scan/work-budget';
import type { LicenseEntry } from './detector';
import { classifyLicense } from './classifier';
import {
  fetchRegistryBody,
  PACKAGIST_P2_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';

interface PackagistVersionEntry {
  version: string;
  license?: string[];
}

interface PackagistData {
  packages: Record<string, PackagistVersionEntry[]>;
}

/**
 * Scan PHP package licenses across all discovered composer.json manifests
 * (root + monorepo packages) via the Packagist registry.
 */
export async function scanPhpLicenses(
  accessToken: string,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<LicenseEntry[]> {
  const octokit = createGitHubClient(accessToken);
  const licenses: LicenseEntry[] = [];

  const parsedDeps = capDependencyEntries(
    await collectPhpDeps(octokit, owner, repo, manifestPaths),
    'php',
  );
  if (parsedDeps.length === 0) return [];

  const BATCH_SIZE = 10;

  for (let i = 0; i < parsedDeps.length; i += BATCH_SIZE) {
    const batch = parsedDeps.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async ({ name, version }) => {
        try {
          const responseBody = await fetchRegistryBody(
            `https://repo.packagist.org/p2/${name}.json`,
            {
              maxBytes: PACKAGIST_P2_MAX_BYTES,
              timeoutMs: REGISTRY_TIMEOUT_MS,
              headers: { Accept: 'application/json' },
            },
          );
          if (responseBody === null) {
            licenses.push({
              packageName: name,
              version,
              license: 'UNKNOWN',
              isCompatible: true,
              policyViolation: false,
              needsReview: true,
            });
            return;
          }

          const data = JSON.parse(responseBody) as PackagistData;
          const packageVersions = data.packages[name];
          if (!packageVersions || packageVersions.length === 0) {
            licenses.push({
              packageName: name,
              version,
              license: 'UNKNOWN',
              isCompatible: true,
              policyViolation: false,
              needsReview: true,
            });
            return;
          }

          // License from the latest version entry (first in array), bounded
          // before the classifier and the entry (see work-budget.ts).
          const licenseArray = packageVersions[0].license;
          const detectedLicense = boundedLicenseText(
            'php',
            licenseArray && licenseArray.length > 0 ? licenseArray[0] : 'UNKNOWN',
          );
          const classification = classifyLicense(detectedLicense);

          licenses.push({
            packageName: name,
            version,
            license: detectedLicense,
            ...classification,
          });
        } catch {
          licenses.push({
            packageName: name,
            version,
            license: 'UNKNOWN',
            isCompatible: true,
            policyViolation: false,
            needsReview: true,
          });
        }
      }),
    );
  }

  return licenses;
}
