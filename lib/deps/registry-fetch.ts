// One place for the deadline and the byte cap of every non-npm registry lookup
// (and of the npm `/latest` license lookup). A registry that answers slowly, or
// with an answer far bigger than any real one, must not stall or exhaust a scan:
// every lookup runs under `REGISTRY_TIMEOUT_MS` (the abort signal covers the
// header wait and the body read) and reads at most `maxBytes` of body.
//
// The npm packument lookup (`fetchNpmPackument` in ./age-checker.ts) keeps its
// own bounds and is not routed through here.
import { readBodyCapped } from '@/lib/pr/webhook-security';

/**
 * Time allowed for one registry lookup, headers and body read together. Same
 * bound as the npm lookup (NPM_REGISTRY_TIMEOUT_MS in ./age-checker.ts).
 */
export const REGISTRY_TIMEOUT_MS = 30_000;

/**
 * One PyPI package JSON. Largest measured response: 3,901,681 bytes
 * (`curl --compressed https://pypi.org/pypi/botocore/json`, decoded), with
 * numpy at 3,785,289 and boto3 at 3,354,009.
 */
export const PYPI_PACKAGE_JSON_MAX_BYTES = 16 * 1024 * 1024;

/**
 * One Packagist `p2` metadata document. Largest measured response: 1,025,767
 * bytes (`curl --compressed https://repo.packagist.org/p2/laravel/framework.json`,
 * decoded), with phpunit/phpunit at 760,285.
 */
export const PACKAGIST_P2_MAX_BYTES = 8 * 1024 * 1024;

/**
 * One crates.io crate document. Largest measured response: 1,488,739 bytes
 * (`curl --compressed -A <ua> https://crates.io/api/v1/crates/windows`, decoded),
 * with syn at 594,125 and serde at 440,993.
 */
export const CRATES_IO_CRATE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * One Go proxy response (a `@v/list` body or a `@v/<version>.info` body).
 * Largest measured response: 14,433 bytes
 * (`curl --compressed https://proxy.golang.org/k8s.io/kubernetes/@v/list`), the
 * version lists growing by about 20 bytes per release.
 */
export const GO_PROXY_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One Maven Central answer: a `solrsearch` document (`rows=1`) or a POM.
 * Largest measured responses: 136,483 bytes for a POM
 * (`curl --compressed https://repo1.maven.org/maven2/org/apache/spark/spark-parent_2.12/3.5.1/spark-parent_2.12-3.5.1.pom`)
 * and 735 bytes for a search document.
 */
export const MAVEN_CENTRAL_MAX_BYTES = 1 * 1024 * 1024;

/**
 * One npm `/latest` manifest (the license lookup in lib/license/detector.ts).
 * Largest measured response: 4,833 bytes
 * (`curl --compressed https://registry.npmjs.org/typescript/latest`), well under
 * the packument cap of the age scan.
 */
export const NPM_LATEST_MAX_BYTES = 1 * 1024 * 1024;

export interface RegistryFetchOptions {
  /** Decoded body bytes accepted; above it the reader is cancelled. */
  maxBytes: number;
  /** Deadline for the whole lookup, passed as an abort signal to `fetch`. */
  timeoutMs: number;
  headers?: Record<string, string>;
}

/**
 * One registry lookup with a deadline and a byte cap; the caller parses the
 * text (JSON, XML or a plain list). Returns null when the status is not ok or
 * the body is above `maxBytes`: a declared `content-length` past the cap is
 * refused unread, a streamed body past the cap is cancelled at the chunk that
 * crosses it (see `readBodyCapped`), and one warning naming the host and the
 * cap is logged. A network error or a timeout (the abort signal also covers the
 * body read) throws; the caller turns a null and a throw into the same unknown
 * result it already gives for a failed lookup.
 */
export async function fetchRegistryBody(
  url: string,
  { maxBytes, timeoutMs, headers }: RegistryFetchOptions,
): Promise<string | null> {
  const resp = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) return null;
  // Only duck-typed mocks and empty bodies (204/205) lack a body stream.
  if (!resp.body) return await resp.text();
  const buf = await readBodyCapped(resp, maxBytes);
  if (buf === null) {
    console.warn(
      `registry response from ${new URL(url).host} exceeds ${maxBytes} bytes; treated as unknown`,
    );
    return null;
  }
  return buf.toString('utf8');
}
