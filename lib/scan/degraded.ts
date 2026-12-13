// Degraded-source tracking for the three scanners.
//
// A source (GitHub, OSV) that answers "nothing here" (404, an empty repository)
// is a normal empty result. A source that could not be read at all (401, 403,
// 5xx, a network error, a timeout) must not look the same: the scanner still
// completes with whatever it found, but its run is recorded as degraded so the
// per-scanner failure marker shows and its last-success time does not advance.
//
// Sources report through `noteDegraded`, a no-op outside a tracking scope, so
// readers that never call a noting source are unaffected (PR scanning via
// fetchRepoAdvisories, SBOM, the export bundle reader); the export route's
// on-demand scans are tracked like any other scan. A scanner opens a scope
// with `trackDegraded` around its source reads. The scope
// is an AsyncLocalStorage store so the leaf readers (manifest discovery, the
// per-ecosystem manifest readers) need no signature change, and the three
// scanners the cron runs in parallel each see only their own reads.
//
// Server-only: uses node:async_hooks, so client components import the pure
// helpers from ./freshness instead.
import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_REASONS = 5;

interface Tracker {
  reasons: string[];
  omitted: number;
  /** Bytes of manifest and lockfile content the run has taken in so far (`chargeScanContent`). */
  contentBytes: number;
  /** Set once the content budget has refused a file: the run takes no more content in (`chargeScanContent`). */
  contentFull?: boolean;
  /** Memoized whole-repository check: at most one probe per tracking scope. */
  repoCheck?: Promise<void>;
  /** Declarations the parsers of the run have read so far (`grantScanDeclarations`). */
  declarations?: number;
  /** JSON containers the pre-parse structure count has taken for the files of the run (`grantJsonContainers`). */
  jsonContainers?: number;
  /** JSON members the pre-parse structure count has taken for the files of the run (`grantJsonMembers`). */
  jsonMembers?: number;
  /** Steps of pairwise work the run has left (`scanWorkSteps`). */
  work?: WorkSteps;
  /** Paths of the `*.lock` files in the git tree, when the walk saw all of it (`rememberTreeLockPaths`). */
  treeLockPaths?: ReadonlySet<string>;
}

/** A count of steps that the code spending them decrements in place. */
export interface WorkSteps {
  remaining: number;
}

const storage = new AsyncLocalStorage<Tracker>();

function statusOf(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * True when the source answered "there is nothing at this path": a missing
 * file or manifest or license (404), or the git tree of a repository that has
 * no commit yet (409, "Git Repository is empty"). Anything else (401, 403,
 * 5xx, network, timeout, rate limit) means the source could not be read.
 */
export function isNothingThere(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 404) return true;
  if (status === 409) return /empty/i.test((err as { message?: unknown }).message?.toString() ?? '');
  return false;
}

function describeDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail;
  const status = statusOf(detail);
  const message = detail instanceof Error ? detail.message : String(detail);
  return status !== undefined ? `HTTP ${status}: ${message}` : message;
}

/** Record that `source` could not be read. No-op outside a `trackDegraded` scope. */
export function noteDegraded(source: string, detail: unknown): void {
  const tracker = storage.getStore();
  if (!tracker) return;
  const reason = `${source}: ${describeDetail(detail)}`;
  if (tracker.reasons.includes(reason)) return;
  if (tracker.reasons.length >= MAX_REASONS) {
    tracker.omitted += 1;
    return;
  }
  tracker.reasons.push(reason);
}

/**
 * Take `bytes` of repository file content into the run's content budget.
 * False, and the run closed to further content, when that would take it past
 * `limit` bytes in all (a file already refused counts as one refusal); the
 * caller then does not read the file. So the run asks for nothing more after
 * the first file that did not fit, even a small file that still would: a
 * reader that was refused once does not request or decode what comes after.
 * Always true outside a tracking scope, which has no run to count for (the
 * per-file limit of the caller still applies there).
 */
export function chargeScanContent(bytes: number, limit: number): boolean {
  const tracker = storage.getStore();
  if (!tracker) return true;
  if (tracker.contentFull || tracker.contentBytes + bytes > limit) {
    tracker.contentFull = true;
    return false;
  }
  tracker.contentBytes += bytes;
  return true;
}

/**
 * Can the run still take in file content? True outside a tracking scope, which
 * has no budget, and otherwise while the bytes it has taken in are below
 * `limit` and its budget has refused no file yet: at the limit no file with a
 * byte of its own fits, and a refusal closes the run even when the count stops
 * short of the limit and a smaller file could still fit (`chargeScanContent`).
 * A reader asks this before it starts a batch of reads, so a run closed that
 * way neither requests nor decodes what it is going to turn away anyway
 * (`chargeScanContent` is what turns the individual file away).
 */
export function hasScanContentRoom(limit: number): boolean {
  const tracker = storage.getStore();
  if (!tracker) return true;
  return !tracker.contentFull && tracker.contentBytes < limit;
}

/**
 * Take up to `count` declarations into the run's count, which never passes
 * `limit`: returns how many of them the run still had room for. All of them
 * outside a tracking scope, which has no run to count for.
 */
export function grantScanDeclarations(count: number, limit: number): number {
  const tracker = storage.getStore();
  if (!tracker) return count;
  const taken = tracker.declarations ?? 0;
  const granted = Math.min(count, limit - taken);
  tracker.declarations = taken + granted;
  return granted;
}

/**
 * Take up to `count` JSON containers (objects and arrays a `JSON.parse` is
 * about to build) into the run's count, which never passes `limit`: returns
 * how many of them the run still had room for. All of them outside a tracking
 * scope, which has no run to count for. Every parse allocates again, so a file
 * a run parses twice is counted twice (`jsonStructureFits`).
 */
export function grantJsonContainers(count: number, limit: number): number {
  const tracker = storage.getStore();
  if (!tracker) return count;
  const taken = tracker.jsonContainers ?? 0;
  const granted = Math.min(count, limit - taken);
  tracker.jsonContainers = taken + granted;
  return granted;
}

/**
 * Take up to `count` JSON members (object keys a `JSON.parse` is about to
 * keep, counted as the `:` that separates them from their values) into the
 * run's count, which never passes `limit`: returns how many of them the run
 * still had room for. All of them outside a tracking scope, which has no run
 * to count for. Every parse allocates again, so a file a run parses twice is
 * counted twice (`jsonStructureFits`), as with the containers.
 */
export function grantJsonMembers(count: number, limit: number): number {
  const tracker = storage.getStore();
  if (!tracker) return count;
  const taken = tracker.jsonMembers ?? 0;
  const granted = Math.min(count, limit - taken);
  tracker.jsonMembers = taken + granted;
  return granted;
}

/**
 * The step counter of the run, created with `initial` steps on the first call.
 * Outside a tracking scope every call returns a new counter, so a caller there
 * is still bounded, per call instead of per run.
 */
export function scanWorkSteps(initial: number): WorkSteps {
  const tracker = storage.getStore();
  if (!tracker) return { remaining: initial };
  tracker.work ??= { remaining: initial };
  return tracker.work;
}

/**
 * Keep the paths of the lock files a complete git tree walk saw, for readers
 * that would otherwise probe every directory for one. No-op outside a scope.
 */
export function rememberTreeLockPaths(paths: ReadonlySet<string>): void {
  const tracker = storage.getStore();
  if (tracker) tracker.treeLockPaths = paths;
}

/** The paths kept by `rememberTreeLockPaths`, or null when the run has no complete tree walk. */
export function knownTreeLockPaths(): ReadonlySet<string> | null {
  return storage.getStore()?.treeLockPaths ?? null;
}

/**
 * A 404 on the git tree or the root listing is ambiguous: the repository may
 * exist and simply have nothing there, or it may be gone (or invisible to the
 * token) so that every read answers 404. `probe` reads the repository itself
 * (`repos.get`); when that also answers 404 the whole repository is unreadable
 * and is noted as degraded ("repository not readable"). A probe failure other
 * than 404 is noted like any unreadable source. The probe runs at most once per
 * tracking scope, however many 404 paths ask, and not at all outside a scope.
 */
export async function confirmRepositoryReadable(probe: () => Promise<unknown>): Promise<void> {
  const tracker = storage.getStore();
  if (!tracker) return;
  tracker.repoCheck ??= (async () => {
    try {
      await probe();
    } catch (err) {
      if (statusOf(err) === 404) noteDegraded('repository not readable', err);
      else if (!isNothingThere(err)) noteDegraded('GitHub repository check', err);
    }
  })();
  await tracker.repoCheck;
}

/**
 * Run `fn` and report every source it could not read. `degraded` is null when
 * every source was read (an empty result counts as read) and otherwise one
 * line naming the unreadable sources.
 */
export async function trackDegraded<T>(fn: () => Promise<T>): Promise<{ value: T; degraded: string | null }> {
  const tracker: Tracker = { reasons: [], omitted: 0, contentBytes: 0 };
  const value = await storage.run(tracker, fn);
  if (tracker.reasons.length === 0) return { value, degraded: null };
  const more = tracker.omitted > 0 ? `; +${tracker.omitted} more` : '';
  return { value, degraded: `${tracker.reasons.join('; ')}${more}` };
}
