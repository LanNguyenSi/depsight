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
 * One PyPI package JSON, the same 64 MiB as the npm packument cap. Largest
 * measured response: 41,508,776 bytes
 * (`curl --compressed https://pypi.org/pypi/ddtrace/json`, decoded), about 1.6x
 * under the cap; the next largest were pydantic-core at 13,350,200 and
 * grpcio-tools at 10,251,396. A PyPI package JSON lists every release, so the
 * biggest ones keep growing: re-measure before lowering this.
 */
export const PYPI_PACKAGE_JSON_MAX_BYTES = 64 * 1024 * 1024;

/**
 * One Packagist `p2` metadata document. Largest measured response: 1,653,552
 * bytes (`curl --compressed https://repo.packagist.org/p2/aws/aws-sdk-php.json`,
 * decoded), about 5x under the cap, with laravel/framework at 1,025,767.
 */
export const PACKAGIST_P2_MAX_BYTES = 8 * 1024 * 1024;

/**
 * One crates.io crate document. Largest measured response: 4,615,091 bytes
 * (`curl --compressed -A <ua> https://crates.io/api/v1/crates/web-sys`,
 * decoded), about 3.6x under the cap, with windows at 1,488,739 and aws-sdk-ec2
 * at 676,857.
 */
export const CRATES_IO_CRATE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * One Go proxy response (a `@v/list` body or a `@v/<version>.info` body).
 * Largest measured response: 16,281 bytes
 * (`curl --compressed https://proxy.golang.org/github.com/aws/aws-sdk-go/@v/list`),
 * with k8s.io/kubernetes at 14,433; the version lists grow by about 20 bytes
 * per release.
 */
export const GO_PROXY_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One Maven Central answer: a `solrsearch` document (`rows=1`) or a POM.
 * Largest measured responses: 136,483 bytes for a POM
 * (`curl --compressed https://repo1.maven.org/maven2/org/apache/spark/spark-parent_2.12/3.5.1/spark-parent_2.12-3.5.1.pom`)
 * and 882 bytes for a search document.
 */
export const MAVEN_CENTRAL_MAX_BYTES = 1 * 1024 * 1024;

/**
 * One npm `/latest` manifest (the license lookup in lib/license/detector.ts).
 * Largest measured response: 4,990 bytes
 * (`curl --compressed https://registry.npmjs.org/aws-sdk/latest`), about 200x
 * under the cap.
 */
export const NPM_LATEST_MAX_BYTES = 1 * 1024 * 1024;

/**
 * One Packagist security advisory answer (lib/cve/packagist.ts, at most 500
 * names). Largest measured response: 6,773,699 bytes, the list of every package
 * with an advisory, 1,806 of them
 * (`curl --compressed 'https://packagist.org/api/security-advisories/?updatedSince=100'`,
 * decoded), so an answer about 500 names stays below the cap. That list grows:
 * re-measure when it nears the cap.
 */
export const PACKAGIST_ADVISORIES_MAX_BYTES = 8 * 1024 * 1024;

export interface RegistryFetchOptions {
  /** Decoded body bytes accepted; above it the reader is cancelled. */
  maxBytes: number;
  /** Deadline for the whole lookup, passed as an abort signal to `fetch`. */
  timeoutMs: number;
  headers?: Record<string, string>;
  /** A lookup is a GET unless it sends its question in a body. */
  method?: 'POST';
  body?: URLSearchParams;
  /** With `manual` a redirect is not followed; it counts as a status that is not ok. */
  redirect?: 'manual';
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
  { maxBytes, timeoutMs, headers, method, body, redirect }: RegistryFetchOptions,
): Promise<string | null> {
  const resp = await fetch(url, {
    method,
    body,
    redirect,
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
  // A TextDecoder drops a leading BOM, as `Response.text()` does.
  return new TextDecoder('utf-8').decode(buf);
}
