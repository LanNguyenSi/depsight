import { createGitHubClient } from '@/lib/github';
import { collectPythonDeps } from '@/lib/manifests/python';
import { capDependencyEntries } from '@/lib/scan/entry-cap';
import { boundedLicenseText } from '@/lib/scan/work-budget';
import type { LicenseEntry } from './detector';
import { COPYLEFT_LICENSES, classifyLicense, type LicenseClassification } from './classifier';
import {
  fetchRegistryBody,
  PYPI_PACKAGE_JSON_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';

interface PyPIPackageInfo {
  info?: {
    version?: string;
    license?: string;
  };
}

/**
 * Normalize common Python license strings to SPDX identifiers.
 * PyPI packages often use free-text license names instead of SPDX.
 */
function normalizeLicense(raw: string): string {
  if (!raw || raw.trim() === '') return 'UNKNOWN';

  const trimmed = raw.trim();
  const upper = trimmed.toUpperCase();

  // Direct SPDX-like match — return as-is (trimmed)
  if (COPYLEFT_LICENSES.has(trimmed)) return trimmed;

  // Common free-text variants used in PyPI
  const LICENSE_MAP: Record<string, string> = {
    'MIT LICENSE': 'MIT',
    'MIT': 'MIT',
    'THE MIT LICENSE': 'MIT',
    'BSD LICENSE': 'BSD-3-Clause',
    'BSD': 'BSD-3-Clause',
    'BSD-2-CLAUSE': 'BSD-2-Clause',
    'BSD 2-CLAUSE LICENSE': 'BSD-2-Clause',
    'BSD-3-CLAUSE': 'BSD-3-Clause',
    'BSD 3-CLAUSE LICENSE': 'BSD-3-Clause',
    'APACHE LICENSE 2.0': 'Apache-2.0',
    'APACHE LICENSE, VERSION 2.0': 'Apache-2.0',
    'APACHE 2.0': 'Apache-2.0',
    'APACHE-2.0': 'Apache-2.0',
    'APACHE SOFTWARE LICENSE': 'Apache-2.0',
    'APACHE': 'Apache-2.0',
    'ISC LICENSE': 'ISC',
    'ISC LICENSE (ISCL)': 'ISC',
    'ISC': 'ISC',
    'MOZILLA PUBLIC LICENSE 2.0 (MPL 2.0)': 'MPL-2.0',
    'MPL 2.0': 'MPL-2.0',
    'MPL-2.0': 'MPL-2.0',
    'GNU GENERAL PUBLIC LICENSE V3 (GPLV3)': 'GPL-3.0',
    'GNU GENERAL PUBLIC LICENSE V3': 'GPL-3.0',
    'GPLV3': 'GPL-3.0',
    'GPL-3.0': 'GPL-3.0',
    'GNU GENERAL PUBLIC LICENSE V2 (GPLV2)': 'GPL-2.0',
    'GNU GENERAL PUBLIC LICENSE V2': 'GPL-2.0',
    'GPLV2': 'GPL-2.0',
    'GPL-2.0': 'GPL-2.0',
    'GNU LESSER GENERAL PUBLIC LICENSE V3 (LGPLV3)': 'LGPL-3.0',
    'LGPLV3': 'LGPL-3.0',
    'LGPL-3.0': 'LGPL-3.0',
    'GNU LESSER GENERAL PUBLIC LICENSE V2 (LGPLV2)': 'LGPL-2.1',
    'LGPLV2': 'LGPL-2.1',
    'LGPL-2.1': 'LGPL-2.1',
    'GNU AFFERO GENERAL PUBLIC LICENSE V3': 'AGPL-3.0',
    'AGPLV3': 'AGPL-3.0',
    'AGPL-3.0': 'AGPL-3.0',
    'PYTHON SOFTWARE FOUNDATION LICENSE': 'PSF-2.0',
    'PSF': 'PSF-2.0',
    'PUBLIC DOMAIN': 'Unlicense',
    'UNLICENSE': 'Unlicense',
    'THE UNLICENSE': 'Unlicense',
    'ECLIPSE PUBLIC LICENSE 2.0': 'EPL-2.0',
    'EPL-2.0': 'EPL-2.0',
  };

  return LICENSE_MAP[upper] ?? trimmed;
}

/** Free-text PyPI names are normalized to SPDX ids before the shared classifier runs. */
function resolvePythonLicense(raw: string): { license: string; classification: LicenseClassification } {
  const license = normalizeLicense(raw);
  return { license, classification: classifyLicense(license) };
}

export function classifyPythonLicense(raw: string): LicenseClassification {
  return resolvePythonLicense(raw).classification;
}

/**
 * Scannt Python-Abhaengigkeiten ueber alle entdeckten Manifeste (pyproject.toml
 * / requirements.txt; Monorepo-Module eingeschlossen) und ermittelt die
 * Lizenzinformationen ueber die PyPI-Registry.
 */
export async function scanPythonLicenses(
  accessToken: string,
  owner: string,
  repo: string,
  manifestPaths: string[] = [],
): Promise<LicenseEntry[]> {
  const octokit = createGitHubClient(accessToken);
  const licenses: LicenseEntry[] = [];

  const parsedDeps = capDependencyEntries(
    await collectPythonDeps(octokit, owner, repo, manifestPaths),
    'python',
  );
  if (parsedDeps.length === 0) return [];

  // PyPI-Registry-Abfragen in Batches
  const BATCH_SIZE = 10;
  const BATCH_DELAY_MS = 50;

  for (let i = 0; i < parsedDeps.length; i += BATCH_SIZE) {
    if (i > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
    }

    const batch = parsedDeps.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async ({ name, version }) => {
        try {
          const responseBody = await fetchRegistryBody(
            `https://pypi.org/pypi/${encodeURIComponent(name)}/json`,
            {
              maxBytes: PYPI_PACKAGE_JSON_MAX_BYTES,
              timeoutMs: REGISTRY_TIMEOUT_MS,
              headers: { Accept: 'application/json' },
            },
          );
          if (responseBody === null) {
            licenses.push({
              packageName: name,
              version: version || 'unknown',
              license: 'UNKNOWN',
              isCompatible: true,
              policyViolation: false,
              needsReview: true,
            });
            return;
          }

          const data = JSON.parse(responseBody) as PyPIPackageInfo;
          // Bounded before normalization and the classifier: PyPI accepts
          // free-text license fields of any length (see work-budget.ts).
          const rawLicense = boundedLicenseText('python', data.info?.license ?? '');
          const resolved = resolvePythonLicense(rawLicense);

          licenses.push({
            packageName: name,
            version: version || (data.info?.version ?? 'unknown'),
            license: resolved.license,
            ...resolved.classification,
          });
        } catch {
          licenses.push({
            packageName: name,
            version: version || 'unknown',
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
