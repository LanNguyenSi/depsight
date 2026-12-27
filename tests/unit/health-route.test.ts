// Route-level tests for GET /api/health.
// Public endpoint — no auth. Mocks only prisma.$queryRaw.
//
// The route keeps its reuse state at module scope (that is what makes many
// requests cost one query), so every case loads a fresh copy of the route: a
// result of one case never answers the next one.
//
// The route measures the age of a cached ok and of a shared check on the
// monotonic clock, which the fake timers of vitest only move with
// advanceTimersByTime (vi.setSystemTime moves Date.now, not performance.now),
// so every timed case advances with advanceTimersByTime.
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoist mock handles
// ---------------------------------------------------------------------------
const { queryRawMock } = vi.hoisted(() => ({
  queryRawMock: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: queryRawMock,
  },
}));

// ---------------------------------------------------------------------------
// Imports AFTER mocks
// ---------------------------------------------------------------------------
type Get = typeof import('@/app/api/health/route').GET;

async function loadGet(): Promise<Get> {
  vi.resetModules();
  return (await import('@/app/api/health/route')).GET;
}

// The route's own bounds, stated here again so a change to either side shows up
// as a failing case.
const OK_REUSE_MS = 5000;
const SHARED_CHECK_MAX_MS = 10000;

const START = '2026-01-01T00:00:00.000Z';
const at = (ms: number) => new Date(Date.parse(START) + ms).toISOString();

function pendingRows(): { promise: Promise<{ schemaPresent: boolean }[]>; settle: (rows: { schemaPresent: boolean }[]) => void } {
  let settle: (rows: { schemaPresent: boolean }[]) => void = () => {};
  const promise = new Promise<{ schemaPresent: boolean }[]>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('GET /api/health', () => {
  beforeEach(() => {
    queryRawMock.mockReset();
  });

  it('(1) returns 200 with status:ok and db:ok when $queryRaw resolves with the schema present', async () => {
    const GET = await loadGet();
    queryRawMock.mockResolvedValue([{ schemaPresent: true }]);

    const res = await GET();

    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; db: string; timestamp: string };
    expect(body.status).toBe('ok');
    expect(body.db).toBe('ok');
    expect(typeof body.timestamp).toBe('string');
    expect(body.timestamp).toBeTruthy();
  });

  it('(2) returns 503 with status:degraded and db:unreachable when $queryRaw throws, without the error text', async () => {
    const GET = await loadGet();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    queryRawMock.mockRejectedValue(
      new Error("Can't reach database server at `db.internal:5432`"),
    );

    const res = await GET();

    expect(res.status).toBe(503);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.status).toBe('degraded');
    expect(body.db).toBe('unreachable');
    expect(Object.keys(body).sort()).toEqual(['db', 'status', 'timestamp']);
    expect(body).not.toHaveProperty('error');
    expect(typeof body.timestamp).toBe('string');
    expect(body.timestamp).toBeTruthy();
    // No part of the driver message (host, port) reaches the unauthenticated body.
    expect(text).not.toContain('db.internal');
    expect(text).not.toContain('5432');
    // It is logged server side instead.
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0].join(' ')).toContain('db.internal:5432');
    errorLog.mockRestore();
  });

  it('(3) answers a non-Error rejection the same way and logs a generic message', async () => {
    const GET = await loadGet();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    queryRawMock.mockRejectedValue('raw string error');

    const res = await GET();

    expect(res.status).toBe(503);
    const body = await res.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('error');
    expect(body.db).toBe('unreachable');
    expect(errorLog.mock.calls[0].join(' ')).toContain('Unknown database error');
    errorLog.mockRestore();
  });

  it('(4) returns 503 with db:schema-missing when the user table is absent, logging it once and keeping the body generic', async () => {
    const GET = await loadGet();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    queryRawMock.mockResolvedValue([{ schemaPresent: false }]);

    const res = await GET();

    expect(res.status).toBe(503);
    const body = await res.json() as Record<string, unknown>;
    expect(body.status).toBe('degraded');
    expect(body.db).toBe('schema-missing');
    expect(Object.keys(body).sort()).toEqual(['db', 'status', 'timestamp']);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0].join(' ')).toContain('"User"');
    errorLog.mockRestore();
  });

  it('(5) treats a malformed result as a missing schema (fails closed)', async () => {
    const GET = await loadGet();
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    queryRawMock.mockResolvedValue([]);

    const res = await GET();

    expect(res.status).toBe(503);
    const body = await res.json() as Record<string, unknown>;
    expect(body.db).toBe('schema-missing');
    errorLog.mockRestore();
  });

  it('(6) answers requests that arrive at the same time from one database check', async () => {
    const GET = await loadGet();
    const check = pendingRows();
    queryRawMock.mockReturnValue(check.promise);

    const first = GET();
    const second = GET();
    expect(queryRawMock).toHaveBeenCalledTimes(1);

    check.settle([{ schemaPresent: true }]);
    const a = await first;
    const b = await second;

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await a.json()).toMatchObject({ status: 'ok', db: 'ok' });
    expect(await b.json()).toMatchObject({ status: 'ok', db: 'ok' });
    expect(queryRawMock).toHaveBeenCalledTimes(1);
  });

  it('(7) reuses an ok result for 5 seconds and asks the database again after it', async () => {
    vi.useFakeTimers({ now: new Date(START) });
    try {
      const GET = await loadGet();
      queryRawMock.mockResolvedValue([{ schemaPresent: true }]);

      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(OK_REUSE_MS - 1);
      const reused = await GET();
      expect(reused.status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(1);
      const body = await reused.json() as { status: string; db: string; timestamp: string };
      expect(body).toMatchObject({ status: 'ok', db: 'ok' });
      // The timestamp is the time of the answer, not the time of the check.
      expect(body.timestamp).toBe(at(OK_REUSE_MS - 1));

      vi.advanceTimersByTime(1);
      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(7a) counts the reuse of an ok from the end of its check, not its start', async () => {
    vi.useFakeTimers({ now: new Date(START) });
    try {
      const GET = await loadGet();
      const slow = pendingRows();
      queryRawMock.mockReturnValueOnce(slow.promise);

      const first = GET();
      vi.advanceTimersByTime(4000);
      slow.settle([{ schemaPresent: true }]);
      // The check ended at 4000.
      expect((await first).status).toBe(200);

      // 2000 after the end is inside the 5 second window even though 6000
      // passed since the check started.
      vi.advanceTimersByTime(2000);
      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(1);

      // The window ends 5 seconds after the end: 5001 after it, a new check runs.
      vi.advanceTimersByTime(3001);
      queryRawMock.mockResolvedValueOnce([{ schemaPresent: true }]);
      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['schema-missing', () => queryRawMock.mockResolvedValue([{ schemaPresent: false }])],
    ['unreachable', () => queryRawMock.mockRejectedValue(new Error('connection reset'))],
  ])('(8) never reuses a %s result after its check ended', async (_label, arm) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const GET = await loadGet();
      arm();

      expect((await GET()).status).toBe(503);
      expect((await GET()).status).toBe(503);
      expect(queryRawMock).toHaveBeenCalledTimes(2);
    } finally {
      errorLog.mockRestore();
    }
  });

  it('(9) a check that hangs does not pin the route: past 10 seconds a new request starts a new check', async () => {
    vi.useFakeTimers({ now: new Date(START) });
    try {
      const GET = await loadGet();
      const hung = pendingRows();
      queryRawMock.mockReturnValueOnce(hung.promise).mockResolvedValueOnce([{ schemaPresent: true }]);

      const first = GET();
      vi.advanceTimersByTime(SHARED_CHECK_MAX_MS - 1);
      const shared = GET();
      expect(queryRawMock).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(2);
      const fresh = await GET();
      expect(fresh.status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(2);
      // The route moved on: the answer of the new check is reusable while the
      // first query is still hanging.
      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(2);

      hung.settle([{ schemaPresent: false }]);
      expect((await first).status).toBe(503);
      expect((await shared).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'the reuse of an ok',
      async (GET: Get) => {
        queryRawMock.mockResolvedValue([{ schemaPresent: true }]);
        // The ok is cached at t=0; its window is over at t=6000.
        expect((await GET()).status).toBe(200);
        vi.advanceTimersByTime(OK_REUSE_MS + 1000);
        // The wall clock steps 10 minutes back: a Date.now age would read
        // negative and serve the stale ok again, for as long as the clock is
        // behind. The monotonic age says 6000: a fresh check runs.
        vi.setSystemTime(new Date(Date.parse(START) - 600_000));
        expect((await GET()).status).toBe(200);
        expect(queryRawMock).toHaveBeenCalledTimes(2);
      },
    ],
    [
      'the bound on a shared check',
      async (GET: Get) => {
        const hung = pendingRows();
        queryRawMock.mockReturnValueOnce(hung.promise).mockResolvedValueOnce([{ schemaPresent: true }]);
        const first = GET();
        // Past the bound at t=11000, with the wall clock 10 minutes behind: a
        // Date.now age would read negative and keep sharing the hung check
        // until the clock catches up. The monotonic age says 11000: a new
        // check starts and answers.
        vi.advanceTimersByTime(SHARED_CHECK_MAX_MS + 1000);
        vi.setSystemTime(new Date(Date.parse(START) - 600_000));
        const fresh = GET();
        expect(queryRawMock).toHaveBeenCalledTimes(2);
        expect((await fresh).status).toBe(200);
        hung.settle([{ schemaPresent: true }]);
        // The left-behind caller still gets its own answer.
        expect((await first).status).toBe(200);
      },
    ],
  ])('(9a) a backward step of the system clock changes neither %s', async (_label, steps) => {
    vi.useFakeTimers({ now: new Date(START) });
    try {
      const GET = await loadGet();
      await steps(GET);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(10) a check that answers after it was left behind neither ends the running check nor answers later requests', async () => {
    vi.useFakeTimers({ now: new Date(START) });
    try {
      const GET = await loadGet();
      const check1 = pendingRows();
      const check2 = pendingRows();
      queryRawMock.mockReturnValueOnce(check1.promise).mockReturnValueOnce(check2.promise);

      const first = GET();
      vi.advanceTimersByTime(SHARED_CHECK_MAX_MS + 1);
      const second = GET();
      expect(queryRawMock).toHaveBeenCalledTimes(2);

      // The left-behind check answers ok: its caller gets that answer, and the
      // running check is still the one later requests join.
      check1.settle([{ schemaPresent: true }]);
      expect((await first).status).toBe(200);
      const joined = GET();
      expect(queryRawMock).toHaveBeenCalledTimes(2);

      check2.settle([{ schemaPresent: false }]);
      expect((await second).status).toBe(503);
      expect((await joined).status).toBe(503);
      // The stale ok is not held for later requests either: a fresh check runs.
      queryRawMock.mockResolvedValueOnce([{ schemaPresent: true }]);
      expect((await GET()).status).toBe(200);
      expect(queryRawMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['ok', () => queryRawMock.mockResolvedValue([{ schemaPresent: true }]), 200],
    ['failing', () => queryRawMock.mockRejectedValue(new Error('connection reset')), 503],
  ])('(11) answers every request of a busy caller, whatever the db is (%s): none is refused for its rate', async (_label, arm, expected) => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const GET = await loadGet();
      arm();

      for (let i = 0; i < 200; i++) {
        expect((await GET()).status).toBe(expected);
      }
    } finally {
      errorLog.mockRestore();
    }
  });
});
