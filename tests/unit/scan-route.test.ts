// Route-level status-code tests for POST /api/scan.
// Mocking @/lib/cve/scanner in this file is intentionally isolated from
// scanner.test.ts because vi.mock is file-scoped: mixing a full mock of
// scanRepository with the real implementation in one file breaks both sets.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoist mock handles
// ---------------------------------------------------------------------------
const { resolveRequestUserMock, scanRepositoryMock, scanFindFirst, stateFindMany } = vi.hoisted(() => ({
  resolveRequestUserMock: vi.fn(),
  scanRepositoryMock: vi.fn(),
  scanFindFirst: vi.fn(),
  stateFindMany: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------
// hasWriteScope is the real implementation here (see auth-api.test.ts for
// its own unit tests), pulled in via vi.importActual so a regression in the
// actual predicate is caught by this route's tests too.
vi.mock('@/lib/auth-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth-api')>('@/lib/auth-api');
  return {
    resolveRequestUser: resolveRequestUserMock,
    hasWriteScope: actual.hasWriteScope,
  };
});

// Stubs so the real @/lib/auth-api module (loaded above via importActual,
// purely to get its real hasWriteScope) can load without crashing: its own
// top-level import of ./auth pulls in next-auth, which needs next/headers.
// hasWriteScope itself never touches either, so the stub value is never
// exercised.
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn() }));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    scan: {
      findFirst: scanFindFirst,
    },
    advisoryState: {
      findMany: stateFindMany,
    },
  },
}));

// Preserve the real ScanAccessError export so route handler instanceof checks work
vi.mock('@/lib/cve/scanner', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/cve/scanner')>();
  return {
    ...original, // includes the real ScanAccessError class
    scanRepository: scanRepositoryMock,
  };
});

// ---------------------------------------------------------------------------
// Imports AFTER mocks
// ---------------------------------------------------------------------------
import { POST, GET } from '@/app/api/scan/route';
import { NextRequest } from 'next/server';
import { ScanAccessError } from '@/lib/cve/scanner';
import { scanRateLimiter, SCAN_LIMIT_PER_HOUR } from '@/lib/rate-limit';
import { DEFAULT_JSON_BODY_BYTES } from '@/lib/http/read-json-capped';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function makeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost/api/scan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('POST /api/scan — route status codes', () => {
  beforeEach(() => {
    scanRateLimiter.reset();
    resolveRequestUserMock.mockReset();
    scanRepositoryMock.mockReset();
    stateFindMany.mockReset();
    stateFindMany.mockResolvedValue([]);
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'WRITE',
    });
  });

  it('returns 403 when the token has READ scope only (a scan persists results and spends GitHub quota)', async () => {
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'READ',
    });

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(403);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('This token does not have write access');
    expect(scanRepositoryMock).not.toHaveBeenCalled();
  });

  it('returns 200 for a WRITE-scoped token', async () => {
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'WRITE',
    });
    scanRepositoryMock.mockResolvedValue({ scanId: 'scan-write', alreadyRunning: false });

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
    expect(scanRepositoryMock).toHaveBeenCalled();
  });

  it('exposes degradedReason: the reason of a degraded scan, null for a healthy one, existing fields unchanged', async () => {
    scanRepositoryMock.mockResolvedValueOnce({
      scanId: 'scan-d', dependabotDisabled: true, degradedReason: 'OSV: HTTP 500: down',
    });
    const degraded = await (await POST(makeRequest({ repoId: 'repo-1' }))).json();
    expect(degraded).toEqual({
      scanId: 'scan-d', status: 'completed', alreadyRunning: false, dependabotDisabled: true,
      degradedReason: 'OSV: HTTP 500: down',
    });

    scanRepositoryMock.mockResolvedValueOnce({ scanId: 'scan-h', dependabotDisabled: false, degradedReason: null });
    const healthy = await (await POST(makeRequest({ repoId: 'repo-1' }))).json();
    expect(healthy).toEqual({
      scanId: 'scan-h', status: 'completed', alreadyRunning: false, dependabotDisabled: false, degradedReason: null,
    });

    // an already-running short-circuit result has no reason field: null
    scanRepositoryMock.mockResolvedValueOnce({ scanId: 'scan-r', alreadyRunning: true });
    const running = await (await POST(makeRequest({ repoId: 'repo-1' }))).json();
    expect(running.degradedReason).toBeNull();
  });

  it('GET returns the stored degradedReason of the latest scan', async () => {
    scanFindFirst.mockResolvedValueOnce({
      id: 'scan-1', scannedAt: new Date('2026-07-01T00:00:00Z'), status: 'COMPLETED',
      degradedReason: 'OSV: HTTP 500: down', riskScore: 0, cveCount: 0, criticalCount: 0, highCount: 0,
      mediumCount: 0, lowCount: 0, advisories: [],
    });
    const res = await GET(new NextRequest('http://localhost/api/scan?repoId=repo-1'));
    const body = await res.json() as { scan: { degradedReason: string | null } };
    expect(body.scan.degradedReason).toBe('OSV: HTTP 500: down');
  });

  it('returns 404 when scanRepository throws ScanAccessError(404)', async () => {
    scanRepositoryMock.mockRejectedValue(new ScanAccessError(404, 'Repository not found'));

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('Repository not found');
  });

  it('returns 403 when scanRepository throws ScanAccessError(403)', async () => {
    scanRepositoryMock.mockRejectedValue(new ScanAccessError(403, 'Access denied'));

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(403);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('Access denied');
  });

  it('answers 500 with the fixed text and logs the detail for a generic scan failure', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    scanRepositoryMock.mockRejectedValue(new Error('secret internals'));

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text) as { error: string }).toEqual({ error: 'Scan failed' });
    // lib/http/server-error.ts: the raw message goes to the log, never into the body.
    expect(text).not.toContain('secret internals');
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledWith('[scan] secret internals');
    errorLog.mockRestore();
  });

  it('returns 200 with alreadyRunning:false on a successful completed scan', async () => {
    scanRepositoryMock.mockResolvedValue({
      scanId: 'scan-1',
      alreadyRunning: false,
      dependabotDisabled: false,
    });

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; alreadyRunning: boolean; scanId: string };
    expect(body.status).toBe('completed');
    expect(body.alreadyRunning).toBe(false);
    expect(body.scanId).toBe('scan-1');
  });

  it('returns 200 with status:running and alreadyRunning:true when scan is already running', async () => {
    scanRepositoryMock.mockResolvedValue({ scanId: 'running-1', alreadyRunning: true });

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; alreadyRunning: boolean; scanId: string };
    expect(body.status).toBe('running');
    expect(body.alreadyRunning).toBe(true);
    expect(body.scanId).toBe('running-1');
  });

  it('returns 401 when user is not authenticated', async () => {
    resolveRequestUserMock.mockResolvedValue(null);

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(401);
  });

  it('returns 400 when repoId is missing', async () => {
    const res = await POST(makeRequest({}));

    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Tests — GET /api/scan
// ---------------------------------------------------------------------------
describe('GET /api/scan — route status codes', () => {
  beforeEach(() => {
    resolveRequestUserMock.mockReset();
    scanRepositoryMock.mockReset();
    scanFindFirst.mockReset();
    stateFindMany.mockReset();
    stateFindMany.mockResolvedValue([]);
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'WRITE',
    });
  });

  it('returns 200 for a READ-scoped token (GET is unaffected by scope)', async () => {
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'READ',
    });
    scanFindFirst.mockResolvedValue(null);

    const req = new NextRequest('http://localhost/api/scan?repoId=repo-1');
    const res = await GET(req);

    expect(res.status).toBe(200);
  });

  it('returns 401 when user is not authenticated', async () => {
    resolveRequestUserMock.mockResolvedValue(null);

    const req = new NextRequest('http://localhost/api/scan?repoId=repo-1');
    const res = await GET(req);

    expect(res.status).toBe(401);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('Unauthorized');
  });

  it('returns 400 when repoId query param is missing', async () => {
    const req = new NextRequest('http://localhost/api/scan');
    const res = await GET(req);

    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('repoId is required');
  });

  it('returns 200 with scan:null when no completed scan exists for the repo', async () => {
    scanFindFirst.mockResolvedValue(null);

    const req = new NextRequest('http://localhost/api/scan?repoId=repo-1');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const body = await res.json() as { scan: null };
    expect(body.scan).toBeNull();
    expect(scanFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ repoId: 'repo-1' }),
      }),
    );
  });

  it('returns 200 with mapped scan and advisories when a completed scan exists', async () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const pubAt = new Date('2025-06-01T00:00:00Z');
    const mockScan = {
      id: 'scan-1',
      scannedAt: now,
      status: 'COMPLETED',
      riskScore: 7.5,
      cveCount: 1,
      criticalCount: 1,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      advisories: [
        {
          id: 'adv-1',
          ghsaId: 'GHSA-xxxx-yyyy-zzzz',
          cveId: 'CVE-2025-0001',
          source: 'dependabot',
          severity: 'CRITICAL',
          summary: 'A critical issue',
          packageName: 'lodash',
          ecosystem: 'npm',
          vulnerableRange: '< 4.17.21',
          fixedVersion: '4.17.21',
          publishedAt: pubAt,
          url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz',
        },
        {
          id: 'adv-2',
          ghsaId: 'PYSEC-2025-0002',
          cveId: null,
          source: 'osv',
          severity: 'HIGH',
          summary: 'An OSV-sourced issue',
          packageName: 'requests',
          ecosystem: 'pip',
          vulnerableRange: null,
          fixedVersion: null,
          publishedAt: null,
          url: null,
        },
      ],
    };
    scanFindFirst.mockResolvedValue(mockScan);

    const req = new NextRequest('http://localhost/api/scan?repoId=repo-1');
    const res = await GET(req);

    expect(res.status).toBe(200);
    const body = await res.json() as {
      scan: {
        id: string;
        status: string;
        riskScore: number;
        counts: { total: number; critical: number };
        advisories: Array<{ id: string; severity: string; source: string }>;
      };
    };
    expect(body.scan).not.toBeNull();
    expect(body.scan.id).toBe('scan-1');
    expect(body.scan.status).toBe('COMPLETED');
    expect(body.scan.riskScore).toBe(7.5);
    expect(body.scan.counts.total).toBe(1);
    expect(body.scan.counts.critical).toBe(1);
    expect(body.scan.advisories).toHaveLength(2);
    expect(body.scan.advisories[0].id).toBe('adv-1');
    expect(body.scan.advisories[0].severity).toBe('CRITICAL');
    // Advisory.source (PR #76) must be serialized so the AdvisoryList UI and
    // the depsight MCP (which passes this response through unchanged) can
    // surface where each CVE came from.
    expect(body.scan.advisories[0].source).toBe('dependabot');
    expect(body.scan.advisories[1].source).toBe('osv');
  });

  it('attaches the stored triage state to the matching advisory and leaves the counts alone', async () => {
    const setAt = new Date('2026-02-01T00:00:00Z');
    const advisory = (id: string, ghsaId: string, packageName: string) => ({
      id,
      ghsaId,
      cveId: null,
      source: 'dependabot',
      severity: 'CRITICAL',
      summary: 's',
      packageName,
      ecosystem: 'npm',
      vulnerableRange: null,
      fixedVersion: null,
      publishedAt: null,
      url: null,
    });
    scanFindFirst.mockResolvedValue({
      id: 'scan-1',
      scannedAt: new Date('2026-01-01T00:00:00Z'),
      status: 'COMPLETED',
      degradedReason: null,
      riskScore: 20,
      cveCount: 2,
      criticalCount: 2,
      highCount: 0,
      mediumCount: 0,
      lowCount: 0,
      advisories: [
        advisory('a1', 'GHSA-1', 'lodash'),
        advisory('a2', 'GHSA-1', 'minimist'),
      ],
    });
    stateFindMany.mockResolvedValue([
      {
        ghsaId: 'GHSA-1',
        packageName: 'lodash',
        status: 'IGNORED',
        note: 'dev only',
        updatedAt: setAt,
        setBy: { githubLogin: 'octocat' },
      },
    ]);

    const res = await GET(new NextRequest('http://localhost/api/scan?repoId=repo-1'));

    expect(res.status).toBe(200);
    const body = await res.json() as {
      scan: {
        riskScore: number;
        counts: { total: number; critical: number };
        advisories: Array<{ id: string; state: null | { status: string; note: string; setBy: string; setAt: string } }>;
      };
    };
    // Only the package the state was set for carries it: same advisory id, other package stays open.
    expect(body.scan.advisories[0].state).toEqual({
      status: 'IGNORED',
      note: 'dev only',
      setBy: 'octocat',
      setAt: setAt.toISOString(),
    });
    expect(body.scan.advisories[1].state).toBeNull();
    // An ignored finding still counts.
    expect(body.scan.counts.total).toBe(2);
    expect(body.scan.counts.critical).toBe(2);
    expect(body.scan.riskScore).toBe(20);
    expect(stateFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { repoId: 'repo-1' } }));
  });

  it('sanitizes each stored advisory url through safeHttpUrl in the GET answer', async () => {
    // The GET answer is a reader of stored Advisory rows (depsight_get_cves
    // reads it), so a row written before the ingestion guard must not go out
    // with its raw url: javascript: drops to null, a mixed-case https row is
    // normalized to its parsed href.
    scanFindFirst.mockResolvedValueOnce({
      id: 'scan-url',
      scannedAt: new Date('2026-01-01T00:00:00Z'),
      status: 'COMPLETED',
      degradedReason: null,
      riskScore: 0,
      cveCount: 2,
      criticalCount: 0,
      highCount: 1,
      mediumCount: 0,
      lowCount: 1,
      advisories: [
        {
          id: 'adv-evil',
          ghsaId: 'GHSA-evil-0000-0000',
          cveId: null,
          source: 'osv',
          severity: 'HIGH',
          summary: 'stored before the guard',
          packageName: 'lodash',
          ecosystem: 'npm',
          vulnerableRange: null,
          fixedVersion: null,
          publishedAt: null,
          url: 'javascript:alert(1)',
        },
        {
          id: 'adv-mixed',
          ghsaId: 'GHSA-mixed-0000-0000',
          cveId: null,
          source: 'osv',
          severity: 'LOW',
          summary: 'mixed-case stored url',
          packageName: 'requests',
          ecosystem: 'pip',
          vulnerableRange: null,
          fixedVersion: null,
          publishedAt: null,
          url: 'HTTPS://Example.Test/A',
        },
      ],
    });

    const res = await GET(new NextRequest('http://localhost/api/scan?repoId=repo-1'));

    expect(res.status).toBe(200);
    const body = await res.json() as {
      scan: { advisories: Array<{ id: string; url: string | null }> };
    };
    expect(body.scan.advisories[0].url).toBeNull();
    expect(body.scan.advisories[1].url).toBe('https://example.test/A');
  });
});

describe('POST /api/scan: per-user rate limit', () => {
  const WINDOW_MS = 60 * 60 * 1000;

  function asUser(id: string) {
    resolveRequestUserMock.mockResolvedValue({
      id,
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'WRITE',
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    scanRateLimiter.reset();
    resolveRequestUserMock.mockReset();
    scanRepositoryMock.mockReset();
    scanRepositoryMock.mockResolvedValue({ scanId: 'scan-1', alreadyRunning: false });
    asUser('me');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers 429 with Retry-After once the user is over the limit, without starting a scan', async () => {
    for (let i = 0; i < SCAN_LIMIT_PER_HOUR; i++) {
      const ok = await POST(makeRequest({ repoId: 'repo-1' }));
      expect(ok.status).toBe(200);
    }
    expect(scanRepositoryMock).toHaveBeenCalledTimes(SCAN_LIMIT_PER_HOUR);

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe(String(WINDOW_MS / 1000));
    const body = await res.json() as { error: string; retryAfterSeconds: number };
    expect(body.error).toBe('Rate limit exceeded');
    expect(body.retryAfterSeconds).toBe(WINDOW_MS / 1000);
    expect(scanRepositoryMock).toHaveBeenCalledTimes(SCAN_LIMIT_PER_HOUR);
  });

  it('limits per user: another user is not affected by the first user hitting the limit', async () => {
    for (let i = 0; i < SCAN_LIMIT_PER_HOUR; i++) {
      await POST(makeRequest({ repoId: 'repo-1' }));
    }
    expect((await POST(makeRequest({ repoId: 'repo-1' }))).status).toBe(429);

    asUser('someone-else');
    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
  });

  it('allows scans again after the window has elapsed, and Retry-After shrinks as the window runs down', async () => {
    for (let i = 0; i < SCAN_LIMIT_PER_HOUR; i++) {
      await POST(makeRequest({ repoId: 'repo-1' }));
    }
    vi.advanceTimersByTime(WINDOW_MS - 30_000);
    const blocked = await POST(makeRequest({ repoId: 'repo-1' }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('30');

    vi.advanceTimersByTime(30_000);
    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
  });

  it('does not count a request that fails authentication or the write-scope check', async () => {
    resolveRequestUserMock.mockResolvedValue(null);
    for (let i = 0; i < SCAN_LIMIT_PER_HOUR + 5; i++) {
      expect((await POST(makeRequest({ repoId: 'repo-1' }))).status).toBe(401);
    }
    asUser('me');

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
  });

  it('does not count a READ-token request (403) against the budget', async () => {
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'READ',
    });
    for (let i = 0; i < SCAN_LIMIT_PER_HOUR + 3; i++) {
      expect((await POST(makeRequest({ repoId: 'repo-1' }))).status).toBe(403);
    }
    asUser('me');

    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
  });
});

describe('POST /api/scan: request body cap', () => {
  beforeEach(() => {
    scanRateLimiter.reset();
    resolveRequestUserMock.mockReset();
    scanRepositoryMock.mockReset();
    resolveRequestUserMock.mockResolvedValue({
      id: 'me',
      githubLogin: 'octocat',
      githubToken: 'gh_tok',
      scope: 'WRITE',
    });
    scanRepositoryMock.mockResolvedValue({ scanId: 'scan-1', alreadyRunning: false });
  });

  it('answers 413 for a body over the cap and never starts a scan', async () => {
    const res = await POST(
      makeRequest({ repoId: 'repo-1', padding: 'x'.repeat(DEFAULT_JSON_BODY_BYTES) }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request body too large' });
    expect(scanRepositoryMock).not.toHaveBeenCalled();
  });

  it('answers 413 from the declared Content-Length alone', async () => {
    const req = new NextRequest('http://localhost/api/scan', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(DEFAULT_JSON_BODY_BYTES + 1),
      },
      body: JSON.stringify({ repoId: 'repo-1' }),
    });

    const res = await POST(req);

    expect(res.status).toBe(413);
    expect(scanRepositoryMock).not.toHaveBeenCalled();
  });

  it('still scans for a normal body', async () => {
    const res = await POST(makeRequest({ repoId: 'repo-1' }));

    expect(res.status).toBe(200);
    expect(scanRepositoryMock).toHaveBeenCalledTimes(1);
  });
});
