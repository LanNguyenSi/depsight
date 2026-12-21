// Unit tests for lib/cron/auto-scan.ts (startAutoScan / the internal runAutoScan cycle).
// PATTERN B: hoisted mock handles, vi.mock() before imports.
//
// runAutoScan itself is not exported — it is invoked by the setTimeout(...,
// 10_000) that startAutoScan schedules on the way in. Each test uses fake
// timers, calls startAutoScan(), then advances 10s to trigger exactly one
// runAutoScan cycle and asserts on the mocked dependencies it drove. The
// startup run first asks prisma.repo.aggregate when the last run was; the
// default answer in beforeEach is "long ago", so every case that is not about
// the startup gate still triggers its run.
//
// The module keeps mutable singleton state (`timer`, `running`), so each test
// resets the module registry and re-imports to get a clean instance; the
// hoisted vi.fn() mock handles persist across resetModules() since they are
// plain closures, not part of the module registry.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoist mock handles
// ---------------------------------------------------------------------------
const {
  userFindMany,
  repoFindMany,
  repoUpdate,
  repoUpdateMany,
  repoAggregate,
  getUserReposMock,
  syncUserReposMock,
  scanRepositoryMock,
  scanLicensesMock,
  scanDependenciesMock,
  syncAllUserReposMock,
} = vi.hoisted(() => ({
  userFindMany: vi.fn(),
  repoFindMany: vi.fn(),
  repoUpdate: vi.fn(),
  repoUpdateMany: vi.fn(),
  repoAggregate: vi.fn(),
  getUserReposMock: vi.fn(),
  syncUserReposMock: vi.fn(),
  scanRepositoryMock: vi.fn(),
  scanLicensesMock: vi.fn(),
  scanDependenciesMock: vi.fn(),
  syncAllUserReposMock: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findMany: userFindMany },
    repo: { findMany: repoFindMany, update: repoUpdate, updateMany: repoUpdateMany, aggregate: repoAggregate },
  },
}));
vi.mock('@/lib/github', () => ({ getUserRepos: getUserReposMock }));
vi.mock('@/lib/repos/sync', () => ({ syncUserRepos: syncUserReposMock }));
vi.mock('@/lib/cve/scanner', () => ({ scanRepository: scanRepositoryMock }));
vi.mock('@/lib/license/scanner', () => ({ scanLicenses: scanLicensesMock }));
vi.mock('@/lib/deps/scanner', () => ({ scanDependencies: scanDependenciesMock }));
vi.mock('@/lib/ci/sync', () => ({ syncAllUserRepos: syncAllUserReposMock }));

const USER = { id: 'user-1', githubLogin: 'acme', githubToken: 'tok-abc' };

// Shape of prisma.repo.aggregate({ _max: { updatedAt, lastScanAttemptAt, lastScannedAt } }).
function maxOf({ attempt, scanned, updated }: { attempt?: string; scanned?: string; updated?: string }) {
  return {
    _max: {
      updatedAt: updated ? new Date(updated) : null,
      lastScanAttemptAt: attempt ? new Date(attempt) : null,
      lastScannedAt: scanned ? new Date(scanned) : null,
    },
  };
}

let logSpy: ReturnType<typeof vi.spyOn>;

async function loadFreshModule() {
  vi.resetModules();
  const mod = await import('@/lib/cron/auto-scan');
  return mod;
}

beforeEach(() => {
  userFindMany.mockReset();
  repoFindMany.mockReset();
  repoUpdate.mockReset();
  repoUpdateMany.mockReset();
  repoAggregate.mockReset();
  getUserReposMock.mockReset();
  syncUserReposMock.mockReset();
  scanRepositoryMock.mockReset();
  scanLicensesMock.mockReset();
  scanDependenciesMock.mockReset();
  syncAllUserReposMock.mockReset();

  // Defaults: one user, syncs cleanly, CI sync cleanly, no console noise assertions.
  userFindMany.mockResolvedValue([USER]);
  getUserReposMock.mockResolvedValue([]);
  syncUserReposMock.mockResolvedValue({ syncedCount: 0, removedCount: 0 });
  syncAllUserReposMock.mockResolvedValue({ reposSucceeded: 0, totalRunsIngested: 0 });
  repoFindMany.mockResolvedValue([]);
  repoUpdate.mockResolvedValue({});
  repoUpdateMany.mockResolvedValue({ count: 1 });
  // Default: the last run is long ago, so the startup run is due.
  repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-06-01T00:00:00Z', scanned: '2026-06-01T00:00:00Z', updated: '2026-06-01T00:00:00Z' }));

  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.removeAllListeners('SIGTERM');
});

describe('auto-scan — scan selection', () => {
  it('queries repo.findMany scoped by userId + tracked:true + due (no scanner success and no cron attempt within the interval)', async () => {
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // Default INTERVAL_MS = 60min (SCAN_INTERVAL_MINUTES unset -> 60).
    expect(repoFindMany).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        tracked: true,
        AND: [
          { OR: [{ lastScannedAt: null }, { lastScannedAt: { lt: new Date('2026-07-01T11:00:10.000Z') } }] },
          { OR: [{ lastScanAttemptAt: null }, { lastScanAttemptAt: { lt: new Date('2026-07-01T11:00:10.000Z') } }] },
        ],
      },
      select: { id: true, fullName: true, lastScanAttemptAt: true },
    });
  });

  it('skips dependency scans entirely when no repo is stale', async () => {
    repoFindMany.mockResolvedValue([]);
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(scanRepositoryMock).not.toHaveBeenCalled();
    expect(scanLicensesMock).not.toHaveBeenCalled();
    expect(scanDependenciesMock).not.toHaveBeenCalled();
  });

  it('scans each stale repo returned by repo.findMany and records the attempt (not a success) on the repo', async () => {
    repoFindMany.mockResolvedValue([{ id: 'repo-1', fullName: 'acme/repo-1' }]);
    scanRepositoryMock.mockResolvedValue({ scanId: 'cve-1' });
    scanLicensesMock.mockResolvedValue({ scanId: 'lic-1' });
    scanDependenciesMock.mockResolvedValue({ scanId: 'dep-1' });
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(scanRepositoryMock).toHaveBeenCalledWith('user-1', 'repo-1', 'tok-abc');
    expect(scanLicensesMock).toHaveBeenCalledWith('user-1', 'repo-1', 'tok-abc');
    expect(scanDependenciesMock).toHaveBeenCalledWith('user-1', 'repo-1', 'tok-abc');
    expect(repoUpdate).toHaveBeenCalledTimes(1);
    expect(repoUpdate).toHaveBeenCalledWith({
      where: { id: 'repo-1' },
      data: { lastScanAttemptAt: new Date('2026-07-01T12:00:10.000Z') },
    });
    // The attempt is written first, so a scan that ends the process (an out of
    // memory kill, a restart in the middle of a deploy) still counts as one for
    // the due-gate.
    expect(repoUpdate.mock.invocationCallOrder[0]).toBeLessThan(scanRepositoryMock.mock.invocationCallOrder[0]);
  });
});

describe('auto-scan — the attempt when the scanners fail', () => {
  it('a scanner that throws leaves the attempt of that repo standing', async () => {
    repoFindMany.mockResolvedValue([{ id: 'repo-1', fullName: 'acme/repo-1', lastScanAttemptAt: null }]);
    scanRepositoryMock.mockRejectedValue(new Error('CVE scan exploded'));
    scanLicensesMock.mockResolvedValue({ scanId: 'lic-1' });
    scanDependenciesMock.mockResolvedValue({ scanId: 'dep-1' });
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // One write, the attempt: a scanner that throws is no rate limit, so nothing
    // is put back, and the repo is due again on the next interval only.
    expect(repoUpdate).toHaveBeenCalledTimes(1);
    expect(repoUpdate).toHaveBeenCalledWith({
      where: { id: 'repo-1' },
      data: { lastScanAttemptAt: new Date('2026-07-01T12:00:10.000Z') },
    });
  });

  // A rate limited batch is not an attempt (one of its scanners may have
  // finished before another was rate limited, but the repo did not go
  // through): the value the repo had is put back. Each row is what the repo's
  // `lastScanAttemptAt` was before the cycle, and which of those wins the row
  // states (the old value, never the timestamp of the run that was rate
  // limited). The put-back names that timestamp in its `where`: only an
  // attempt equal to it is put back, so a newer attempt written to the repo by
  // another process in the meantime does not match and stays.
  it.each([
    { what: 'no attempt ever', before: null, restored: null },
    {
      what: 'an attempt from an earlier cycle',
      before: new Date('2026-07-01T11:00:10.000Z'),
      restored: new Date('2026-07-01T11:00:10.000Z'),
    },
  ])('rate limited after $what: the repo keeps that value', async ({ before, restored }) => {
    repoFindMany.mockResolvedValue([{ id: 'repo-1', fullName: 'acme/repo-1', lastScanAttemptAt: before }]);
    scanRepositoryMock.mockRejectedValue(new Error('API rate limit exceeded'));
    scanLicensesMock.mockRejectedValue(new Error('API rate limit exceeded'));
    scanDependenciesMock.mockRejectedValue(new Error('API rate limit exceeded'));
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // The attempt of this cycle is written, then put back by a conditional
    // write that only touches a row still holding that very timestamp.
    const attemptAt = new Date('2026-07-01T12:00:10.000Z');
    expect(repoUpdate).toHaveBeenCalledTimes(1);
    expect(repoUpdate).toHaveBeenCalledWith({ where: { id: 'repo-1' }, data: { lastScanAttemptAt: attemptAt } });
    expect(repoUpdateMany).toHaveBeenCalledTimes(1);
    expect(repoUpdateMany).toHaveBeenCalledWith({
      where: { id: 'repo-1', lastScanAttemptAt: attemptAt },
      data: { lastScanAttemptAt: restored },
    });
  });
});

describe('auto-scan — failure handling: one repo must not abort the others', () => {
  it('a repo whose scans all reject (non-rate-limit) does not stop the next repo from being scanned', async () => {
    // Non-rate-limit scan failures are logged (console.warn) but do not set
    // `rateLimited`, so the loop does not `break` — the next repo is still
    // attempted. (Both repos get their attempt recorded: the source only
    // skips that when the batch was rate-limited.)
    repoFindMany.mockResolvedValue([
      { id: 'repo-fail', fullName: 'acme/repo-fail' },
      { id: 'repo-ok', fullName: 'acme/repo-ok' },
    ]);
    scanRepositoryMock
      .mockRejectedValueOnce(new Error('CVE scan exploded'))
      .mockResolvedValueOnce({ scanId: 'cve-2' });
    scanLicensesMock
      .mockRejectedValueOnce(new Error('license scan exploded'))
      .mockResolvedValueOnce({ scanId: 'lic-2' });
    scanDependenciesMock
      .mockRejectedValueOnce(new Error('deps scan exploded'))
      .mockResolvedValueOnce({ scanId: 'dep-2' });
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // Both repos were attempted — the failure on repo-fail did not stop repo-ok.
    expect(scanRepositoryMock).toHaveBeenCalledWith('user-1', 'repo-fail', 'tok-abc');
    expect(scanRepositoryMock).toHaveBeenCalledWith('user-1', 'repo-ok', 'tok-abc');
    // One attempt per repo, and both stand: a scanner that throws is no rate
    // limit, so nothing is put back.
    expect(repoUpdate).toHaveBeenCalledTimes(2);
    expect(repoUpdate).toHaveBeenCalledWith({
      where: { id: 'repo-ok' },
      data: { lastScanAttemptAt: new Date('2026-07-01T12:00:10.000Z') },
    });
  });

  it('a rate-limit-flavored rejection stops further repos for that user, but does not throw', async () => {
    repoFindMany.mockResolvedValue([
      { id: 'repo-a', fullName: 'acme/repo-a' },
      { id: 'repo-b', fullName: 'acme/repo-b' },
    ]);
    scanRepositoryMock.mockRejectedValueOnce(new Error('API rate limit exceeded'));
    scanLicensesMock.mockRejectedValueOnce(new Error('API rate limit exceeded'));
    scanDependenciesMock.mockRejectedValueOnce(new Error('API rate limit exceeded'));
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // repo-a was attempted, repo-b was not (loop broke on rate limit).
    expect(scanRepositoryMock).toHaveBeenCalledTimes(1);
    expect(scanRepositoryMock).toHaveBeenCalledWith('user-1', 'repo-a', 'tok-abc');
    // repo-a's attempt was written before its scanners ran and put back (named
    // by its timestamp) when the run was rate limited; repo-b was never
    // written to at all.
    expect(repoUpdate).toHaveBeenCalledTimes(1);
    expect(repoUpdateMany).toHaveBeenCalledTimes(1);
    expect(repoUpdateMany).toHaveBeenCalledWith({
      where: { id: 'repo-a', lastScanAttemptAt: new Date('2026-07-01T12:00:10.000Z') },
      data: { lastScanAttemptAt: null },
    });
    const writtenIds = repoUpdate.mock.calls.map(([args]) => (args as { where: { id: string } }).where.id);
    expect(writtenIds).toEqual(['repo-a']);
  });

  it('a user-level fatal error (getUserRepos throws) is caught and does not abort the whole run', async () => {
    const userB = { id: 'user-2', githubLogin: 'user-b', githubToken: 'tok-b' };
    userFindMany.mockResolvedValue([USER, userB]);
    getUserReposMock
      .mockRejectedValueOnce(new Error('GitHub auth revoked'))
      .mockResolvedValueOnce([]);
    const { startAutoScan } = await loadFreshModule();

    // Should not throw despite the first user's hard failure.
    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(getUserReposMock).toHaveBeenCalledTimes(2);
  });

  it('the `running` guard skips an overlapping cycle: an interval-triggered run during a slow in-flight run is a no-op', async () => {
    let resolveUsers!: (v: unknown[]) => void;
    userFindMany.mockReturnValue(new Promise((resolve) => { resolveUsers = resolve; }));
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    // Fire the initial 10s setTimeout -> first runAutoScan() begins and is
    // left in-flight (awaiting the still-pending user.findMany promise).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(userFindMany).toHaveBeenCalledTimes(1);

    // Advance by the full interval (60min default) to fire the setInterval
    // callback while the first cycle is still running. The `running` guard
    // should make this second call a no-op (no second user.findMany call).
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(userFindMany).toHaveBeenCalledTimes(1);

    // Let the first cycle finish so fake timers/mocks don't leak into other tests.
    resolveUsers([]);
    await vi.advanceTimersByTimeAsync(0);
  });

  it('a generic (non-rate-limit) CI sync failure is logged and dependency scanning still proceeds', async () => {
    repoFindMany.mockResolvedValue([{ id: 'repo-1', fullName: 'acme/repo-1' }]);
    syncAllUserReposMock.mockRejectedValueOnce(new Error('CI database unreachable'));
    scanRepositoryMock.mockResolvedValue({ scanId: 'cve-1' });
    scanLicensesMock.mockResolvedValue({ scanId: 'lic-1' });
    scanDependenciesMock.mockResolvedValue({ scanId: 'dep-1' });
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    // Dep scans still ran despite the CI sync failure (not rate-limit-flavored).
    expect(scanRepositoryMock).toHaveBeenCalledWith('user-1', 'repo-1', 'tok-abc');
  });

  it('a rate-limit-flavored CI sync failure skips dependency scans for that user even though repos are stale', async () => {
    repoFindMany.mockResolvedValue([{ id: 'repo-1', fullName: 'acme/repo-1' }]);
    syncAllUserReposMock.mockRejectedValueOnce(new Error('secondary rate limit hit'));
    const { startAutoScan } = await loadFreshModule();

    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(scanRepositoryMock).not.toHaveBeenCalled();
  });
});

describe('auto-scan — SCAN_INTERVAL_MINUTES parsing', () => {
  const MAX = 35791; // floor((2^31 - 1) / 60000)

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('exposes the largest interval a 32-bit timer delay can hold', async () => {
    const { MAX_SCAN_INTERVAL_MINUTES } = await loadFreshModule();
    expect(MAX_SCAN_INTERVAL_MINUTES).toBe(MAX);
    expect(MAX * 60_000).toBeLessThanOrEqual(2 ** 31 - 1);
    expect((MAX + 1) * 60_000).toBeGreaterThan(2 ** 31 - 1);
  });

  it('accepts unset and blank as the 60 minute default', async () => {
    const { parseScanIntervalMinutes } = await loadFreshModule();
    expect(parseScanIntervalMinutes(undefined)).toBe(60);
    expect(parseScanIntervalMinutes('')).toBe(60);
    expect(parseScanIntervalMinutes('   ')).toBe(60);
  });

  it('accepts 1 and the maximum, and trims whitespace', async () => {
    const { parseScanIntervalMinutes } = await loadFreshModule();
    expect(parseScanIntervalMinutes('1')).toBe(1);
    expect(parseScanIntervalMinutes(' 15 ')).toBe(15);
    expect(parseScanIntervalMinutes(String(MAX))).toBe(MAX);
  });

  it.each([String(MAX + 1), '99999999999', '0', '-5', 'abc', '1.5', '10min', '1e3', '0x10'])(
    'rejects %s with an error naming the maximum',
    async (raw) => {
      const { parseScanIntervalMinutes } = await loadFreshModule();
      expect(() => parseScanIntervalMinutes(raw)).toThrow(/SCAN_INTERVAL_MINUTES.*between 1 and 35791/);
    },
  );

  it('fails startup when the environment value is out of range', async () => {
    vi.stubEnv('SCAN_INTERVAL_MINUTES', String(MAX + 1));
    await expect(loadFreshModule()).rejects.toThrow(/between 1 and 35791/);
  });

  it('schedules the interval at the maximum without overflowing', async () => {
    vi.stubEnv('SCAN_INTERVAL_MINUTES', String(MAX));
    const spy = vi.spyOn(globalThis, 'setInterval');
    const { startAutoScan } = await loadFreshModule();
    startAutoScan();
    expect(spy).toHaveBeenCalledWith(expect.any(Function), MAX * 60_000);
  });
});

// The startup run is 10 s after start. Fake time is 12:00:00Z, so the check runs
// at 12:00:10Z; with the default 60 min interval a run at or after 11:00:10Z is
// "recent". Input combinations of the two timestamps, each its own case; the
// newest of the two decides.
describe('auto-scan: startup run gate', () => {
  const RECENT = '2026-07-01T11:30:00Z'; // 30 min before the check
  const OLD = '2026-07-01T10:00:00Z'; // 2 h before the check

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function startAndAdvance() {
    const { startAutoScan } = await loadFreshModule();
    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000);
  }

  // Second start inside one test: drop the first module's timers and mock
  // calls and put the clock back, so the check runs at 12:00:10Z again.
  function restartClock() {
    vi.clearAllTimers();
    vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
    userFindMany.mockClear();
    getUserReposMock.mockClear();
    syncAllUserReposMock.mockClear();
    repoFindMany.mockClear();
  }

  function expectSkipped() {
    expect(userFindMany).not.toHaveBeenCalled();
    expect(getUserReposMock).not.toHaveBeenCalled();
    expect(syncAllUserReposMock).not.toHaveBeenCalled();
    expect(repoFindMany).not.toHaveBeenCalled();
  }

  function expectRan() {
    expect(userFindMany).toHaveBeenCalledTimes(1);
    expect(getUserReposMock).toHaveBeenCalledTimes(1);
  }

  it('asks for the newest sync and both scan timestamps over all repos in one query', async () => {
    await startAndAdvance();

    expect(repoAggregate).toHaveBeenCalledTimes(1);
    expect(repoAggregate).toHaveBeenCalledWith({ _max: { updatedAt: true, lastScanAttemptAt: true, lastScannedAt: true } });
  });

  it('skips the startup run, with a log line, when the last run is inside the interval', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: RECENT, scanned: RECENT }));

    await startAndAdvance();

    expectSkipped();
    expect(logSpy).toHaveBeenCalledWith('[auto-scan] Startup sync skipped, last run 30 min ago');
  });

  it('runs at startup when the last run is older than the interval', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: OLD, scanned: OLD }));

    await startAndAdvance();

    expectRan();
    expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining('Startup sync skipped'));
  });

  it('runs at startup on a fresh install (no repos, both maxima null)', async () => {
    repoAggregate.mockResolvedValue(maxOf({}));

    await startAndAdvance();

    expectRan();
  });

  it('only lastScannedAt set and recent: skips', async () => {
    repoAggregate.mockResolvedValue(maxOf({ scanned: RECENT }));

    await startAndAdvance();

    expectSkipped();
  });

  it('only lastScannedAt set and old: runs', async () => {
    repoAggregate.mockResolvedValue(maxOf({ scanned: OLD }));

    await startAndAdvance();

    expectRan();
  });

  it('only lastScanAttemptAt set and recent: skips', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: RECENT }));

    await startAndAdvance();

    expectSkipped();
  });

  it('only lastScanAttemptAt set and old: runs', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: OLD }));

    await startAndAdvance();

    expectRan();
  });

  it('both set, the attempt old and the success recent (a manual scan): the newer one wins, skips', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: OLD, scanned: RECENT }));

    await startAndAdvance();

    expectSkipped();
  });

  it('both set, the success old and the attempt recent: the newer one wins, skips', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: RECENT, scanned: OLD }));

    await startAndAdvance();

    expectSkipped();
  });

  it('a run exactly one interval old is due; one millisecond younger is not', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-07-01T11:00:10.000Z' }));
    await startAndAdvance();
    expectRan();

    restartClock();
    repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-07-01T11:00:10.001Z' }));
    await startAndAdvance();
    expectSkipped();
  });

  it('a newest timestamp after the check time (clock skew) counts as recent: skips and reports 0 min ago', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-07-01T12:05:10Z' })); // 5 min after the check

    await startAndAdvance();

    expectSkipped();
    expect(logSpy).toHaveBeenCalledWith('[auto-scan] Startup sync skipped, last run 0 min ago');
  });

  it('runs at startup when the aggregate query fails (fail open) and logs why', async () => {
    repoAggregate.mockRejectedValue(new Error('database unreachable'));

    await startAndAdvance();

    expectRan();
    expect(console.warn).toHaveBeenCalledWith(
      '[auto-scan] Could not read the last run time, running at startup:',
      'database unreachable',
    );
  });

  it('only the repo sync recent (a cycle that scanned nothing): skips', async () => {
    repoAggregate.mockResolvedValue(maxOf({ updated: RECENT, attempt: OLD, scanned: OLD }));

    await startAndAdvance();

    expectSkipped();
    expect(logSpy).toHaveBeenCalledWith('[auto-scan] Startup sync skipped, last run 30 min ago');
  });

  it('only the repo sync set and old, scans old: runs', async () => {
    repoAggregate.mockResolvedValue(maxOf({ updated: OLD, attempt: OLD, scanned: OLD }));

    await startAndAdvance();

    expectRan();
  });

  it('a repo sync exactly one interval old is due; one millisecond younger is not', async () => {
    repoAggregate.mockResolvedValue(maxOf({ updated: '2026-07-01T11:00:10.000Z' }));
    await startAndAdvance();
    expectRan();

    restartClock();
    repoAggregate.mockResolvedValue(maxOf({ updated: '2026-07-01T11:00:10.001Z' }));
    await startAndAdvance();
    expectSkipped();
  });

  it('runs at startup when the query does not answer within 5 s, warns, and a late answer starts nothing more', async () => {
    let resolveLate: (v: ReturnType<typeof maxOf>) => void = () => undefined;
    repoAggregate.mockReturnValue(new Promise((r) => { resolveLate = r; }));

    const { startAutoScan } = await loadFreshModule();
    startAutoScan();
    await vi.advanceTimersByTimeAsync(10_000 + 4_999);
    expect(userFindMany).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expectRan();
    expect(console.warn).toHaveBeenCalledWith(
      '[auto-scan] Could not read the last run time, running at startup:',
      'no answer within 5 s',
    );
    resolveLate(maxOf({ updated: RECENT }));
    await vi.advanceTimersByTimeAsync(0);
    expect(userFindMany).toHaveBeenCalledTimes(1);
  });

  it('a query that fails after the time limit raises no unhandled rejection and leaves no timer', async () => {
    let rejectLate: (e: Error) => void = () => undefined;
    repoAggregate.mockReturnValue(new Promise((_, rej) => { rejectLate = rej; }));
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await startAndAdvance();
      await vi.advanceTimersByTimeAsync(5_000);
      rejectLate(new Error('late failure'));
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('an answer inside the limit leaves no gate timer behind', async () => {
    repoAggregate.mockResolvedValue(maxOf({ updated: RECENT }));
    await startAndAdvance();
    // Only the interval timer is left; the 5 s gate timer was cleared.
    expect(vi.getTimerCount()).toBe(1);
  });

  it('the interval tick after a skipped startup run still runs', async () => {
    repoAggregate.mockResolvedValue(maxOf({ attempt: RECENT, scanned: RECENT }));
    await startAndAdvance();
    expectSkipped();

    // The timer was scheduled at start; it fires one full interval after it.
    await vi.advanceTimersByTimeAsync(60 * 60_000 - 10_000);

    expectRan();
    // The tick does not consult the startup gate.
    expect(repoAggregate).toHaveBeenCalledTimes(1);
  });

  it('SCAN_INTERVAL_MINUTES sets the startup threshold as well as the interval', async () => {
    vi.stubEnv('SCAN_INTERVAL_MINUTES', '5');
    // 3 min before the check: inside a 5 min interval, so skipped.
    repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-07-01T11:57:10Z' }));
    await startAndAdvance();
    expectSkipped();
    expect(logSpy).toHaveBeenCalledWith('[auto-scan] Startup sync skipped, last run 3 min ago');

    // 10 min before the check: older than 5 min, due (the default 60 min would skip it).
    restartClock();
    repoAggregate.mockResolvedValue(maxOf({ attempt: '2026-07-01T11:50:10Z' }));
    await startAndAdvance();
    expectRan();
  });
});
