import { createGitHubClient } from '@/lib/github';
import { getEcosystemLabel, type Ecosystem } from '@/lib/ecosystem';
import {
  detectEcosystem,
  fetchNpmManifests,
  unionNpmDeps,
} from '@/lib/manifest-discovery';
import { noteDegraded } from '@/lib/scan/degraded';
import { capDependencyEntries } from '@/lib/scan/entry-cap';
import { boundedLicenseText } from '@/lib/scan/work-budget';
import {
  fetchRegistryBody,
  NPM_LATEST_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';
import { classifyLicense } from './classifier';
import { scanPythonLicenses } from './python';
import { scanGoLicenses } from './go';
import { scanJavaLicenses } from './java';
import { scanRustLicenses } from './rust';
import { scanPhpLicenses } from './php';

export interface LicenseEntry {
  packageName: string;
  version: string;
  license: string;
  isCompatible: boolean;
  policyViolation: boolean;
  needsReview: boolean; // true when license is unknown/undetected (not necessarily a violation)
}

export interface LicenseScanResult {
  licenses: LicenseEntry[];
  summary: Record<string, number>; // license -> count
  hasConflicts: boolean;
  conflictCount: number;
  unsupportedEcosystem?: { ecosystem: Ecosystem; label: string };
}

export async function detectLicenses(
  accessToken: string,
  owner: string,
  repo: string,
  branch?: string,
): Promise<LicenseScanResult> {
  const octokit = createGitHubClient(accessToken);
  const licenses: LicenseEntry[] = [];

  // Check ecosystem and dispatch to the correct scanner
  const ecosystemInfo = await detectEcosystem(accessToken, owner, repo, branch);
  if (!ecosystemInfo.supported && ecosystemInfo.ecosystem !== 'unknown') {
    return {
      ...buildLicenseScanResult([]),
      unsupportedEcosystem: {
        ecosystem: ecosystemInfo.ecosystem,
        label: getEcosystemLabel(ecosystemInfo.ecosystem),
      },
    };
  }

  // Dispatch to ecosystem-specific scanners, passing every discovered manifest
  // path of the primary ecosystem so monorepos union all module licenses.
  if (ecosystemInfo.ecosystem === 'python') return buildLicenseScanResult(await scanPythonLicenses(accessToken, owner, repo, ecosystemInfo.manifestPaths));
  if (ecosystemInfo.ecosystem === 'go') return buildLicenseScanResult(await scanGoLicenses(accessToken, owner, repo, ecosystemInfo.manifestPaths));
  if (ecosystemInfo.ecosystem === 'java') return buildLicenseScanResult(await scanJavaLicenses(accessToken, owner, repo, ecosystemInfo.manifestPaths));
  if (ecosystemInfo.ecosystem === 'rust') return buildLicenseScanResult(await scanRustLicenses(accessToken, owner, repo, ecosystemInfo.manifestPaths));
  if (ecosystemInfo.ecosystem === 'php') return buildLicenseScanResult(await scanPhpLicenses(accessToken, owner, repo, ecosystemInfo.manifestPaths));

  // Default: npm
  try {
    // 1. Read every discovered manifest (root + workspaces / monorepo packages)
    //    and union their dependencies into the list to resolve.
    const manifestPaths = ecosystemInfo.manifestPaths.length > 0
      ? ecosystemInfo.manifestPaths
      : ['package.json'];
    const manifests = await fetchNpmManifests(octokit, owner, repo, manifestPaths);

    if (manifests.length > 0) {
      const depEntries: LicenseEntry[] = capDependencyEntries(unionNpmDeps(manifests), 'npm').map((d) => ({
        packageName: d.name,
        version: d.versionSpec,
        license: 'UNKNOWN',
        isCompatible: true,
        policyViolation: false,
        needsReview: true,
      }));

      // 2. Fetch npm registry metadata for each dep to get actual license
      const BATCH_SIZE = 10;
      for (let i = 0; i < depEntries.length; i += BATCH_SIZE) {
        const batch = depEntries.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async (entry) => {
            try {
              const latestBody = await fetchRegistryBody(
                `https://registry.npmjs.org/${encodeURIComponent(entry.packageName)}/latest`,
                {
                  maxBytes: NPM_LATEST_MAX_BYTES,
                  timeoutMs: REGISTRY_TIMEOUT_MS,
                  headers: { Accept: 'application/json' },
                },
              );
              if (latestBody !== null) {
                const data = JSON.parse(latestBody) as { license?: string };
                // Bounded before the classifier and the entry: the registry
                // text is arbitrary published text (see work-budget.ts).
                const detectedLicense = boundedLicenseText('npm', data.license ?? 'UNKNOWN');
                const classification = classifyLicense(detectedLicense);
                licenses.push({
                  ...entry,
                  license: detectedLicense,
                  ...classification,
                });
              } else {
                licenses.push({ ...entry, needsReview: true });
              }
            } catch {
              licenses.push({ ...entry, needsReview: true });
            }
          }),
        );
      }
    }
  } catch (error: unknown) {
    const err = error as { status?: number };
    if (err?.status === 404) {
      return buildLicenseScanResult([]);
    }
    if (err?.status === 403) {
      noteDegraded('GitHub license scan', error);
      return buildLicenseScanResult([]);
    }
    throw error;
  }

  return buildLicenseScanResult(licenses);
}

function buildLicenseScanResult(licenses: LicenseEntry[]): LicenseScanResult {
  const summary: Record<string, number> = {};
  for (const entry of licenses) {
    summary[entry.license] = (summary[entry.license] ?? 0) + 1;
  }

  // Only count real policy violations as conflicts (not unknown/needs-review)
  const conflicts = licenses.filter((l) => l.policyViolation);

  return {
    licenses,
    summary,
    hasConflicts: conflicts.length > 0,
    conflictCount: conflicts.length,
  };
}
