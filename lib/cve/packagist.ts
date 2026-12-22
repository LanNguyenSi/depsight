/**
 * The advisories the Packagist security advisory API lists for the PHP packages
 * a CVE scan collected.
 *
 * The answer is a foreign server's. `readRecord` is the one place a record of it
 * is read: what leaves it holds checked values only, apart from the range text,
 * which only `matchPackagistRange` reads. What cannot be read marks the scan
 * degraded with a fixed reason that never quotes the answer.
 */
import type { GitHubAdvisory, Severity } from './github-advisories';
import { matchPackagistRange } from './packagist-range';
import {
  fetchRegistryBody,
  PACKAGIST_ADVISORIES_MAX_BYTES,
  REGISTRY_TIMEOUT_MS,
} from '@/lib/deps/registry-fetch';
import { noteDegraded } from '@/lib/scan/degraded';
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

const ADVISORY_ID = /^[A-Za-z0-9-]{1,64}$/;
const GHSA_ID = /^GHSA(-[0-9a-z]{4}){3}$/;
const CVE_ID = /^CVE-\d{4}-\d{4,19}$/;
/** `2012-11-29 00:00:00`, in UTC. */
const REPORTED_AT = /^([1-9]\d{3}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/;
// NUL and unpaired surrogates, which the database does not store.
const UNSTORABLE = /[\0\uD800-\uDFFF]/gu;

const SEVERITIES = new Map<unknown, Severity>([
  ['critical', 'CRITICAL'],
  ['high', 'HIGH'],
  ['medium', 'MEDIUM'],
  ['low', 'LOW'],
]);

export interface PackagistFinding {
  advisory: GitHubAdvisory;
  /** GHSA ids of the advisory besides `advisory.ghsaId`. */
  otherGhsaIds: string[];
}

interface InstalledPackage {
  name: string;
  version: string;
}

interface AdvisoryRecord {
  advisory: Omit<GitHubAdvisory, 'packageName' | 'vulnerableRange' | 'fixedVersion'>;
  otherGhsaIds: string[];
  affectedVersions: string;
}

function degraded(reason: string): void {
  noteDegraded('Packagist advisories', reason);
}

/** The Packagist page of an advisory, by its Packagist or GHSA id. */
export function packagistAdvisoryUrl(id: string): string {
  return `https://packagist.org/security-advisories/${encodeURIComponent(id)}`;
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
  // The second pass drops the half of a surrogate pair the cut may leave.
  const summary = text.slice(0, MAX_TITLE_CHARS).replace(UNSTORABLE, '') || advisoryId;

  const safeLink = safeHttpUrl(link);
  const url = safeLink && safeLink.length <= MAX_URL_CHARS ? safeLink : packagistAdvisoryUrl(advisoryId);

  const cveId = typeof cve === 'string' && CVE_ID.test(cve) ? cve : null;
  const publishedAt = readUtcTime(reportedAt);

  const listed = Array.isArray(sources) ? (sources as Array<{ name?: unknown; remoteId?: unknown } | null>) : [];
  // The GitHub Advisory Database's own id first: it is the one Dependabot and OSV use.
  const ids = [...listed]
    .sort((a, b) => Number(b?.name === 'GitHub') - Number(a?.name === 'GitHub'))
    .map((source) => source?.remoteId)
    .concat(remoteId);
  const ghsaIds = [...new Set(ids.filter((id): id is string => typeof id === 'string' && GHSA_ID.test(id)))];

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
      otherGhsaIds: ghsaIds.slice(1),
      advisory: {
        ghsaId: ghsaIds[0] ?? advisoryId,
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

/** The finding of a record for the first installed version its range holds. */
function findingOf(record: AdvisoryRecord, installed: InstalledPackage[]): PackagistFinding | null {
  for (const { name, version } of installed) {
    const match = matchPackagistRange(version, record.affectedVersions);
    if (match.status === 'affected') {
      const { vulnerableRange, fixedVersion } = match;
      return {
        advisory: { ...record.advisory, packageName: name, vulnerableRange, fixedVersion },
        otherGhsaIds: record.otherGhsaIds,
      };
    }
    // An installed version that is not read (a branch) is no fault of the answer.
    if (match.status === 'unreadable' && match.what === 'range') {
      degraded('an affected version range could not be read');
      return null;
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

/** One request; null, and the scan noted as degraded, when it gives no readable answer. */
async function requestAdvisories(names: string[]): Promise<Array<[string, unknown]> | null> {
  let body: string | null;
  try {
    body = await fetchRegistryBody(ADVISORIES_URL, {
      method: 'POST',
      body: new URLSearchParams(names.map((name) => ['packages[]', name])),
      headers: { Accept: 'application/json', 'User-Agent': 'depsight/1.0' },
      redirect: 'manual',
      maxBytes: PACKAGIST_ADVISORIES_MAX_BYTES,
      timeoutMs: REGISTRY_TIMEOUT_MS,
    });
  } catch (err) {
    console.warn('[packagist] advisory request failed:', err);
    degraded('a request failed or timed out');
    return null;
  }
  if (body === null) {
    degraded(`a request got a status that is not ok, or an answer over ${PACKAGIST_ADVISORIES_MAX_BYTES} bytes`);
    return null;
  }
  const answer = readAnswer(body);
  if (answer === null) degraded('an answer was not in the expected form');
  return answer;
}

/**
 * The advisories whose range holds an installed version of `packages`, one per
 * record and package name (letter case aside). Never throws: a part that cannot
 * be read is reported through `noteDegraded`, and the rest is kept.
 */
export async function fetchPackagistAdvisories(packages: InstalledPackage[]): Promise<PackagistFinding[]> {
  // Packagist matches names without regard to case and answers in lower case.
  const byName = new Map<string, InstalledPackage[]>();
  for (const entry of packages) {
    const name = entry.name.toLowerCase();
    const list = byName.get(name);
    if (list) list.push(entry);
    else byName.set(name, [entry]);
  }

  const names = [...byName.keys()];
  const findings: PackagistFinding[] = [];
  for (let start = 0; start < names.length; start += NAMES_PER_REQUEST) {
    const asked = names.slice(start, start + NAMES_PER_REQUEST);
    const askedSet = new Set(asked);
    for (const [key, records] of (await requestAdvisories(asked)) ?? []) {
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
        const finding = record && findingOf(record, byName.get(name)!);
        if (finding) findings.push(finding);
      }
    }
  }
  return findings;
}
