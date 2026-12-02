import { NextRequest, NextResponse } from 'next/server';
import { resolveRequestUser } from '@/lib/auth-api';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

// GET /api/history?repoId=xxx&limit=30 — get scan history for a repo
export async function GET(req: NextRequest) {
  const user = await resolveRequestUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const repoId = searchParams.get('repoId');

  if (!repoId) {
    return NextResponse.json({ error: 'repoId is required' }, { status: 400 });
  }

  // limit: absent or empty means 30; anything else must be all digits with a
  // value of at least 1. A parseInt prefix read would swallow `10abc` into 10
  // and turn `abc` into NaN, and a NaN take makes Prisma throw, so a malformed
  // value answers 400 instead; above the cap it stays capped at 100.
  const limitParam = searchParams.get('limit');
  let limit = 30;
  if (limitParam !== null && limitParam !== '') {
    if (!/^\d+$/.test(limitParam)) {
      return NextResponse.json({ error: 'limit must be a positive integer' }, { status: 400 });
    }
    const requestedLimit = Number(limitParam);
    if (requestedLimit < 1) {
      return NextResponse.json({ error: 'limit must be a positive integer' }, { status: 400 });
    }
    limit = Math.min(requestedLimit, 100);
  }

  // Verify user owns repo
  const repo = await prisma.repo.findFirst({
    where: { id: repoId, userId: user.id, tracked: true },
    select: { id: true, fullName: true },
  });

  if (!repo) {
    return NextResponse.json({ error: 'Repository not found' }, { status: 404 });
  }

  // Get completed CVE scans only (not license/deps scans which have riskScore 0)
  const scans = await prisma.scan.findMany({
    where: {
      repoId,
      status: 'COMPLETED',
      cvePayload: { not: Prisma.DbNull },
    },
    // Newest `limit` scans; the response below is reversed to oldest first.
    orderBy: { scannedAt: 'desc' },
    take: limit,
    select: {
      id: true,
      scannedAt: true,
      riskScore: true,
      cveCount: true,
      criticalCount: true,
      highCount: true,
      mediumCount: true,
      lowCount: true,
      licenseCount: true,
      licenseIssues: true,
    },
  });

  return NextResponse.json({
    repoId,
    repoName: repo.fullName,
    history: [...scans].reverse().map((s) => ({
      scanId: s.id,
      scannedAt: s.scannedAt.toISOString(),
      riskScore: s.riskScore,
      cveCount: s.cveCount,
      criticalCount: s.criticalCount,
      highCount: s.highCount,
      mediumCount: s.mediumCount,
      lowCount: s.lowCount,
      licenseCount: s.licenseCount,
      licenseIssues: s.licenseIssues,
    })),
  });
}
