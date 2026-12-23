/**
 * The advisories the Packagist security advisory API lists for the PHP packages
 * a CVE scan collected.
 *
 * The answer is a foreign server's. `readRecord` is the one place a record of it
 * is read: what leaves it holds checked values only, apart from the range text,
 * which only `parsePackagistRange` reads. What cannot be read marks the scan
 * degraded with a fixed reason that never quotes the answer.
 *
 * `fetchPackagistAdvisories` bounds what one scan spends on the lookup as a
 * whole: the findings it keeps, the steps of matching and the time for all
 * requests. Whichever ends first, the scan keeps what it has and is degraded.
 */
import type { GitHubAdvisory, Severity } from './github-advisories';
import {
  MAX_AFFECTED_VERSIONS_CHARS,
  matchParsedRange,
  parseInstalledVersion,
  parsePackagistRange,
  type Version,
} from './packagist-range';
import {
  fetchRegistryBody,
  PACKAGIST_ADVISORIES_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';
import { noteDegraded, type WorkSteps } from '@/lib/scan/degraded';
import { scanWork, spendWork } from '@/lib/scan/work-budget';
import { safeHttpUrl } from '@/lib/url/safe-http-url';

const ADVISORIES_URL = 'https://packagist.org/api/security-advisories/';
/**
 * The endpoint answers about the first 1000 or so names of a request and says
 * nothing about the rest.
 */
const NAMES_PER_REQUEST = 500;
/** The longest title Packagist sends today has 255 characters. */
const MAX_TITLE_CHARS = 1000;
const MAX_URL_CHARS = 2048;
/** The whole catalogue has about 11,500 records, its largest package 437. */
const MAX_FINDINGS = 5000;
/** Time for all requests of one scan. */
const LOOKUP_DEADLINE_MS = 60_000;
/**
 * Steps of the scan's work budget one character of a range costs: reading it
 * takes far longer than one comparison of a version.
 */
const STEPS_PER_RANGE_CHAR = 8;
/** The label the step budget notes. */
const WORK_LABEL = 'Packagist advisories';

const ADVISORY_ID = /^[A-Za-z0-9-]{1,64}$/;
const GHSA_ID = /^GHSA(-[0-9a-z]{4}){3}$/;
/** A GitHub advisory page, of a repository or of the database, as a whole link. */
const ADVISORY_PAGE = /^https:\/\/github\.com\/(?:[^/?#]+\/[^/?#]+\/security\/)?advisories\/([^/?#]+)$/;
const CVE_ID = /^CVE-\d{4}-\d{4,19}$/;
/** `2012-11-29 00:00:00`, in UTC. */
const REPORTED_AT = /^([1-9]\d{3}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/;
// NUL and unpaired surrogates, which the database does not store.
const UNSTORABLE = /[\0\uD800-\uDFFF]/gu;
// Control, bidirectional and line separator characters, which would change how
// the text around a title reads.
const CONTROL = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu;

const SEVERITIES = new Map<unknown, Severity>([
  ['critical', 'CRITICAL'],
  ['high', 'HIGH'],
  ['medium', 'MEDIUM'],
  ['low', 'LOW'],
]);

export interface PackagistFinding {
  /** `ghsaId` is the record's one GHSA id, `advisoryId` where it has none. */
  advisory: GitHubAdvisory;
  /** The Packagist id of the record. */
  advisoryId: string;
}

interface InstalledPackage {
  name: string;
  version: string;
}

interface InstalledVersion {
  name: string;
  version: Version;
}

interface AdvisoryRecord {
  advisory: Omit<GitHubAdvisory, 'packageName' | 'vulnerableRange' | 'fixedVersion'>;
  advisoryId: string;
  affectedVersions: string;
}

function degraded(reason: string): void {
  noteDegraded('Packagist advisories', reason);
}

/** The Packagist page of an advisory, by its Packagist or GHSA id. */
export function packagistAdvisoryUrl(id: string): string {
  return `https://packagist.org/security-advisories/${encodeURIComponent(id)}`;
}

function ghsaIdOf(value: unknown): string | null {
  return typeof value === 'string' && GHSA_ID.test(value) ? value : null;
}

function readUtcTime(value: unknown): Date | null {
  const match = typeof value === 'string' ? REPORTED_AT.exec(value) : null;
  if (!match) return null;
  const written = `${match[1]}T${match[2]}`;
  const time = new Date(`${written}Z`);
  // A day past the end of its month rolls over instead of failing.
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(written) ? time : null;
}

/**
 * One record of the answer, listed under the package `name`. `faulty` when a
 * field is missing or wrong; `record` is null when no row can be built from it.
 */
function readRecord(value: unknown, name: string): { record: AdvisoryRecord | null; faulty: boolean } {
  const { advisoryId, packageName, affectedVersions, title, link, cve, severity, reportedAt, remoteId, sources } =
    (value ?? {}) as Record<string, unknown>;
  if (
    typeof advisoryId !== 'string' ||
    !ADVISORY_ID.test(advisoryId) ||
    typeof packageName !== 'string' ||
    packageName.toLowerCase() !== name ||
    typeof affectedVersions !== 'string'
  ) {
    return { record: null, faulty: true };
  }

  const text = typeof title === 'string' ? title.replace(UNSTORABLE, '') : '';
  // The second pass drops the half of a surrogate pair the cut may leave. A
  // control character is no fault: titles of the catalogue hold line breaks.
  const shown = text.slice(0, MAX_TITLE_CHARS).replace(UNSTORABLE, '').replace(CONTROL, ' ');
  const summary = shown.trim() || advisoryId;

  const safeLink = safeHttpUrl(link);
  const url = safeLink && safeLink.length <= MAX_URL_CHARS ? safeLink : packagistAdvisoryUrl(advisoryId);

  const cveId = typeof cve === 'string' && CVE_ID.test(cve) ? cve : null;
  const publishedAt = readUtcTime(reportedAt);

  const listed = Array.isArray(sources) ? (sources as Array<{ name?: unknown; remoteId?: unknown } | null>) : [];
  // A record stands for one GHSA id. Where the GitHub Advisory Database and the
  // package's repository name different ones, a CVE ties the former to the
  // record; without one the repository's own advisory is the one meant.
  const idOf = (sourceName: string) =>
    listed.map((source) => (source?.name === sourceName ? ghsaIdOf(source.remoteId) : null)).find(Boolean);
  const github = idOf('GitHub');
  const repository = idOf('GitHubRepository');
  // With neither a CVE nor a repository id, a link to the page of another
  // advisory says that the listed GitHub id is not the one of this record.
  const linked = !cveId && !repository && github ? ghsaIdOf(ADVISORY_PAGE.exec(url)?.[1]) : null;
  const ownId = linked ?? (cveId ? (github ?? repository) : (repository ?? github)) ?? ghsaIdOf(remoteId);

  const faulty =
    !text ||
    text !== title ||
    typeof link !== 'string' ||
    // Packagist sends null, and in one record an empty text, for "no CVE".
    (cveId === null && cve !== null && cve !== '') ||
    publishedAt === null ||
    typeof remoteId !== 'string' ||
    !Array.isArray(sources) ||
    listed.some((source) => typeof source?.remoteId !== 'string');

  return {
    faulty,
    record: {
      affectedVersions,
      advisoryId,
      advisory: {
        ghsaId: ownId ?? advisoryId,
        cveId,
        severity: SEVERITIES.get(severity) ?? 'UNKNOWN',
        summary,
        ecosystem: 'php',
        publishedAt,
        url,
        source: 'packagist',
      },
    },
  };
}

/**
 * The finding of a record for the first installed version its range holds;
 * `'spent'` when the steps of the scan do not reach that far.
 */
function findingOf(
  record: AdvisoryRecord,
  installed: InstalledVersion[],
  work: WorkSteps,
): PackagistFinding | 'spent' | null {
  const { advisory, advisoryId, affectedVersions } = record;
  // A longer text is turned away unread.
  const length = Math.min(affectedVersions.length, MAX_AFFECTED_VERSIONS_CHARS);
  if (!spendWork(work, length * STEPS_PER_RANGE_CHAR, WORK_LABEL)) return 'spent';
  const runs = parsePackagistRange(affectedVersions);
  if (!runs) {
    degraded('an affected version range could not be read');
    return null;
  }
  for (const { name, version } of installed) {
    // One comparison per run of the range and part of the version.
    if (!spendWork(work, runs.length * version.length, WORK_LABEL)) return 'spent';
    const match = matchParsedRange(version, runs);
    if (match.status === 'affected') {
      const { vulnerableRange, fixedVersion } = match;
      return { advisory: { ...advisory, packageName: name, vulnerableRange, fixedVersion }, advisoryId };
    }
  }
  return null;
}

/** The packages an answer lists; null for a text that is no JSON or not in the form of an answer. */
function readAnswer(body: string): Array<[string, unknown]> | null {
  let advisories: unknown;
  try {
    // The JSON text `null` throws here too.
    advisories = (JSON.parse(body) as { advisories?: unknown }).advisories;
  } catch {
    return null;
  }
  // Without a hit the endpoint answers an empty array, not an empty object.
  if (Array.isArray(advisories)) return advisories.length === 0 ? [] : null;
  return typeof advisories === 'object' && advisories !== null ? Object.entries(advisories) : null;
}

/**
 * One request. `answer` is null, and the scan noted as degraded, when it gives
 * no readable answer; `timedOut` says that no further request is to be made.
 */
async function requestAdvisories(
  names: string[],
  timeoutMs: number,
): Promise<{ answer: Array<[string, unknown]> | null; timedOut?: boolean }> {
  let body: string | null;
  try {
    body = await fetchRegistryBody(ADVISORIES_URL, {
      method: 'POST',
      body: new URLSearchParams(names.map((name) => ['packages[]', name])),
      headers: { Accept: 'application/json', 'User-Agent': 'depsight/1.0' },
      redirect: 'manual',
      maxBytes: PACKAGIST_ADVISORIES_MAX_BYTES,
      timeoutMs,
    });
  } catch (err) {
    console.warn('[packagist] advisory request failed:', err);
    const timedOut = (err as { name?: unknown } | null)?.name === 'TimeoutError';
    degraded(timedOut ? 'a request timed out, the rest was not read' : 'a request failed');
    return { answer: null, timedOut };
  }
  if (body === null) {
    degraded(`a request got a status that is not ok, or an answer over ${PACKAGIST_ADVISORIES_MAX_BYTES} bytes`);
    return { answer: null };
  }
  const answer = readAnswer(body);
  if (answer === null) degraded('an answer was not in the expected form');
  return { answer };
}

/**
 * The advisories whose range holds an installed version of `packages`, one per
 * record and package name (letter case aside). Never throws: a part that cannot
 * be read, or that is past a limit of the scan, is reported through
 * `noteDegraded`, and the rest is kept.
 */
export async function fetchPackagistAdvisories(packages: InstalledPackage[]): Promise<PackagistFinding[]> {
  // Packagist matches names without regard to case and answers in lower case.
  const byName = new Map<string, InstalledVersion[]>();
  for (const entry of packages) {
    const name = entry.name.toLowerCase();
    let installed = byName.get(name);
    if (!installed) byName.set(name, (installed = []));
    // A version that is not read (a branch) is in no range, and no fault of the answer.
    const version = parseInstalledVersion(entry.version);
    if (version) installed.push({ name: entry.name, version });
  }

  const names = [...byName.keys()];
  const findings: PackagistFinding[] = [];
  const work = scanWork();
  const deadline = Date.now() + LOOKUP_DEADLINE_MS;
  for (let start = 0; start < names.length; start += NAMES_PER_REQUEST) {
    const timeLeft = deadline - Date.now();
    if (timeLeft <= 0) {
      degraded('the lookup ran past its deadline, the rest was not read');
      break;
    }
    const asked = names.slice(start, start + NAMES_PER_REQUEST);
    const askedSet = new Set(asked);
    const { answer, timedOut } = await requestAdvisories(asked, Math.min(timeLeft, REGISTRY_TIMEOUT_MS));
    if (timedOut) break;
    for (const [key, records] of answer ?? []) {
      const name = key.toLowerCase();
      if (!askedSet.has(name)) {
        degraded('an answer named a package that was not asked for');
        continue;
      }
      if (!Array.isArray(records)) {
        degraded('an answer was not in the expected form');
        continue;
      }
      for (const value of records) {
        const { record, faulty } = readRecord(value, name);
        if (faulty) degraded('a record with a missing or wrong field');
        const finding = record && findingOf(record, byName.get(name)!, work);
        // The step budget has noted itself.
        if (finding === 'spent') return findings;
        if (!finding) continue;
        if (findings.length === MAX_FINDINGS) {
          degraded(`more than ${MAX_FINDINGS} findings, the rest was not kept`);
          return findings;
        }
        findings.push(finding);
      }
    }
  }
  return findings;
}
