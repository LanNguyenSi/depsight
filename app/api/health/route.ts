import { prisma } from '@/lib/prisma';
import { NextResponse } from 'next/server';

export async function GET() {
  const status: { status: string; db: string; timestamp: string } = {
    status: 'ok',
    db: 'ok',
    timestamp: new Date().toISOString(),
  };

  try {
    // One query proves both that the database answers and that the schema was
    // applied. The name is unqualified so the search_path Prisma sets from a
    // `?schema=` URL decides which schema is looked at.
    const rows = await prisma.$queryRaw<Array<{ schemaPresent: boolean }>>`SELECT to_regclass('"User"') IS NOT NULL AS "schemaPresent"`;
    if (rows?.[0]?.schemaPresent !== true) {
      status.status = 'degraded';
      status.db = 'schema-missing';
      // A fresh self-host has no schema until `npm run db:push` was run.
      console.error('[health] database reachable but the "User" table is missing; apply the schema (npm run db:push)');
      return NextResponse.json(status, { status: 503 });
    }
  } catch (e) {
    status.status = 'degraded';
    status.db = 'unreachable';
    // The driver message can carry the database host and port; this route is
    // public, so it goes to the server log and never into the body.
    console.error('[health] database check failed:', e instanceof Error ? e.message : 'Unknown database error');
    return NextResponse.json(status, { status: 503 });
  }

  return NextResponse.json(status);
}
