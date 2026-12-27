import { prisma } from '@/lib/prisma';
import { NextResponse } from 'next/server';

// The route answers from these, so requests at the same time share one check
// instead of each running its own query. The status codes and the body of every answer are what
// the check itself decided; only `timestamp` is the time of the answer.
type CheckResult = { status: number; body: { status: string; db: string } };

// An `ok` answer stays good for this long. A result that is not `ok` is never
// reused once its check ended, so a recovery shows up on the next request.
const OK_REUSE_MS = 5_000;

// A check that has not answered within this long is left behind and the next
// request starts a new one, so a hung query cannot pin the route.
const SHARED_CHECK_MAX_MS = 10_000;

// The stamps below are `performance.now()` readings: ages are measured on the
// monotonic clock, so a backward step of the system clock changes neither the
// reuse window nor the bound on a shared check. `timestamp` stays wall clock.
let sharedCheck: { startedAt: number; promise: Promise<CheckResult> } | null = null;
let lastOk: { finishedAt: number; result: CheckResult } | null = null;

// Never rejects: every failure is an answer of its own.
async function checkDatabase(): Promise<CheckResult> {
  try {
    // One query proves both that the database answers and that the schema was
    // applied. The name is unqualified so the search_path Prisma sets from a
    // `?schema=` URL decides which schema is looked at.
    const rows = await prisma.$queryRaw<Array<{ schemaPresent: boolean }>>`SELECT to_regclass('"User"') IS NOT NULL AS "schemaPresent"`;
    if (rows?.[0]?.schemaPresent !== true) {
      // A fresh self-host has no schema until `npm run db:push` was run.
      console.error('[health] database reachable but the "User" table is missing; apply the schema (npm run db:push)');
      return { status: 503, body: { status: 'degraded', db: 'schema-missing' } };
    }
    return { status: 200, body: { status: 'ok', db: 'ok' } };
  } catch (e) {
    // The driver message can carry the database host and port; this route is
    // public, so it goes to the server log and never into the body.
    console.error('[health] database check failed:', e instanceof Error ? e.message : 'Unknown database error');
    return { status: 503, body: { status: 'degraded', db: 'unreachable' } };
  }
}

function answer(result: CheckResult): NextResponse {
  return NextResponse.json(
    { ...result.body, timestamp: new Date().toISOString() },
    { status: result.status },
  );
}

export async function GET() {
  if (lastOk && performance.now() - lastOk.finishedAt < OK_REUSE_MS) return answer(lastOk.result);

  // Requests that arrive while a check runs share it, as long as it started
  // recently enough to still be believed.
  if (sharedCheck && performance.now() - sharedCheck.startedAt < SHARED_CHECK_MAX_MS) {
    return answer(await sharedCheck.promise);
  }

  const check = { startedAt: performance.now(), promise: checkDatabase() };
  sharedCheck = check;
  const result = await check.promise;
  const finishedAt = performance.now();
  // Only the check that is still the shared one may fill the reuse: one that a
  // later request left behind is too old to answer with again.
  if (sharedCheck === check) {
    sharedCheck = null;
    if (result.status === 200) lastOk = { finishedAt, result };
  }
  return answer(result);
}
