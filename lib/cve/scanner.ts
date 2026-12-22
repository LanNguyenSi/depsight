import { prisma } from '@/lib/prisma';
import { fetchRepoAdvisories, buildScanResult } from './github-advisories';
import type { ScanResultWithStatus } from './github-advisories';
import { fetchOsvAdvisories } from './osv';
import { fetchPackagistAdvisories } from './packagist';
import { mergeCveAdvisories } from './merge';
import { notifyForScan } from '@/lib/alerts/notifier';
import { runPostScanHooks } from '@/lib/alerts/post-scan';
import type { Severity as PrismaSeverity } from '@prisma/client';
import { scanDegradedData, scanDegradedReason, scanSuccessData } from '@/lib/scan/freshness';
import { noteDegraded, trackDegraded } from '@/lib/scan/degraded';
import { recordScanFailure } from '@/lib/scan/record-failure';

export class ScanAccessError extends Error {
  constructor(
    public readonly status: 403 | 404,
    message: string,
  ) {
    super(message);
    this.name = 'ScanAccessError';
  }
}

export interface ScanRepositoryResult {
  scanId: string;
  dependabotDisabled?: boolean;
  /** Why the completed scan is partial (unreadable sources); null when every source was read. */
  degradedReason?: string | null;
  alreadyRunning?: boolean;
}

export async function scanRepository(
  userId: string,
  repoId: string,
  accessToken: string,
): Promise<ScanRepositoryResult> {
  // Get repo info from DB — distinguish not-found, not-owned, and not-tracked
  const repo = await prisma.repo.findUnique({ where: { id: repoId } });

  if (!repo) {
    throw new ScanAccessError(404, 'Repository not found');
  }
  if (repo.userId !== userId) {
    throw new ScanAccessError(403, 'Access denied');
  }
  if (!repo.tracked) {
    throw new ScanAccessError(404, 'Repository is not tracked');
  }

  // Short-circuit if a RUNNING scan already exists within the recent window.
  // Only a positive, finite override is honored; unset/empty/invalid/0/negative
  // fall back to the 5-minute default so the guard can never be silently disabled.
  const rawWindow = Number(process.env.SCAN_RUNNING_WINDOW_MS);
  const windowMs = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : 5 * 60 * 1000;
  const existingRunning = await prisma.scan.findFirst({
    where: { repoId, status: 'RUNNING', scannedAt: { gte: new Date(Date.now() - windowMs) } },
    orderBy: { scannedAt: 'desc' },
  });
  if (existingRunning) {
    return { scanId: existingRunning.id, alreadyRunning: true };
  }

  // Create a pending scan
  const scan = await prisma.scan.create({
    data: {
      repoId,
      status: 'RUNNING',
    },
  });

  try {
    // All sources are read inside a tracking scope: a source that cannot be
    // read (revoked token, outage) must not look like "read, nothing found".
    const {
      value: { dependabotResult, osvAdvisories, packagistFindings, ecosystem },
      degraded,
    } = await trackDegraded(async () => {
      // Fetch Dependabot advisories (source: 'dependabot').
      // A transient Dependabot failure no longer fails the scan because OSV is
      // an independent source; the scan completes with whatever sources
      // succeeded and the failure is recorded as a degraded source.
      let dependabotResult: ScanResultWithStatus;
      try {
        dependabotResult = await fetchRepoAdvisories(accessToken, repo.owner, repo.name);
      } catch (err) {
        console.error('[scan] Dependabot fetch failed:', err);
        noteDegraded('Dependabot alerts', err);
        dependabotResult = { ...buildScanResult([]), dependabotDisabled: false };
      }

      // Fetch OSV advisories (never throws; source: 'osv')
      const {
        advisories: osvAdvisories,
        ecosystem,
        phpDependencies,
      } = await fetchOsvAdvisories(accessToken, repo.owner, repo.name, repo.defaultBranch);

      // Packagist is asked about the PHP entries collected for OSV, whatever
      // OSV answered (never throws; source: 'packagist')
      const packagistFindings = await fetchPackagistAdvisories(phpDependencies ?? []);
      return { dependabotResult, osvAdvisories, packagistFindings, ecosystem };
    });

    // One row per identifier and package: an OSV finding for a package
    // Dependabot did NOT cover is preserved, a Packagist finding neither of the
    // two covers is added, and alias duplicates collapse to one.
    const mergedAdvisories = mergeCveAdvisories(dependabotResult.advisories, osvAdvisories, packagistFindings);
    const merged = buildScanResult(mergedAdvisories);

    // Store advisories and update scan in DB
    await prisma.$transaction(async (tx) => {
      // Bulk create all advisories (of every source, deduped)
      if (mergedAdvisories.length > 0) {
        await tx.advisory.createMany({
          data: mergedAdvisories.map((a) => ({
            scanId: scan.id,
            ghsaId: a.ghsaId,
            cveId: a.cveId,
            severity: a.severity as PrismaSeverity,
            summary: a.summary,
            packageName: a.packageName,
            ecosystem: a.ecosystem,
            vulnerableRange: a.vulnerableRange,
            fixedVersion: a.fixedVersion,
            publishedAt: a.publishedAt,
            url: a.url,
            source: a.source,
          })),
        });
      }

      // Update scan with merged counts, risk score, and detected ecosystem
      await tx.scan.update({
        where: { id: scan.id },
        data: {
          status: 'COMPLETED',
          degradedReason: scanDegradedReason(degraded),
          cveCount: merged.counts.total,
          criticalCount: merged.counts.critical,
          highCount: merged.counts.high,
          mediumCount: merged.counts.medium,
          lowCount: merged.counts.low,
          riskScore: merged.riskScore,
          cvePayload: JSON.parse(JSON.stringify(mergedAdvisories)),
          ecosystem,
        },
      });

      // Stamp this scanner's success (and clear its failure marker), or, when a
      // source could not be read, record the degraded run without a success stamp
      await tx.repo.update({
        where: { id: repoId },
        data: degraded === null ? scanSuccessData('cve') : scanDegradedData('cve', degraded),
      });
    });

    // Fire notifications (non-blocking); each channel applies its own severity threshold
    const savedAdvisories = await prisma.advisory.findMany({
      where: { scanId: scan.id },
    });
    if (savedAdvisories.length > 0) {
      notifyForScan(userId, repoId, repo.fullName, scan.id, merged.riskScore, savedAdvisories).catch(
        (err) => console.error('Notification error:', err),
      );
    }

    // Fire post-scan hooks: policy eval + scan.completed webhook (non-blocking)
    runPostScanHooks(userId, repoId, repo.fullName, scan.id, 'cve', {
      cveCount: merged.counts.total,
      riskScore: merged.riskScore,
      criticalCount: merged.counts.critical,
      highCount: merged.counts.high,
    }, scanDegradedReason(degraded)).catch((err) => console.error('[post-scan] cve hook error:', err));

    return {
      scanId: scan.id,
      dependabotDisabled: dependabotResult.dependabotDisabled,
      degradedReason: scanDegradedReason(degraded),
    };
  } catch (error) {
    // Record the failure on the repo first so it is kept even if the scan row update fails
    await recordScanFailure(repoId, 'cve', error);
    // Mark scan as failed
    await prisma.scan.update({
      where: { id: scan.id },
      data: {
        status: 'FAILED',
        error: error instanceof Error ? error.message : 'Unknown error',
      },
    });
    throw error;
  }
}
