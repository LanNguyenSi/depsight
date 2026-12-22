/**
 * `fetchRegistryBody`, the shared deadline and byte cap of every non-npm
 * registry lookup. A declared length past the cap is refused unread, a body
 * that streams past the cap is cancelled, a non-ok status returns null without
 * reading, and the abort signal of the timeout is passed to every fetch. The
 * caller turns a null and a throw into the unknown result it already gives for
 * a failed lookup.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import {
  fetchRegistryBody,
  REGISTRY_TIMEOUT_MS,
  PYPI_PACKAGE_JSON_MAX_BYTES,
  PACKAGIST_P2_MAX_BYTES,
  CRATES_IO_CRATE_MAX_BYTES,
  GO_PROXY_MAX_BYTES,
  MAVEN_CENTRAL_MAX_BYTES,
  NPM_LATEST_MAX_BYTES,
} from '@/lib/deps/registry-fetch';

const PYPI_URL = 'https://pypi.org/pypi/example/json';

const encode = (s: string) => new TextEncoder().encode(s);

/** A streamed response; `pulled` counts chunks read, `cancelled` the reader cancel. */
function streamed(chunks: Uint8Array[], headers: Record<string, string> = {}, status = 200) {
  const state = { pulled: 0, cancelled: false };
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) return controller.close();
      state.pulled += 1;
      controller.enqueue(chunks[i++]);
    },
    cancel() {
      state.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { state, response: new Response(body, { status, headers }) };
}

let fetchMock: ReturnType<typeof vi.fn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchRegistryBody', () => {
  it('returns the decoded body of a normal answer', async () => {
    fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBe('{"ok":true}');
  });

  // Against the real fetch on a loopback server: `manual` must not request the target.
  it('sends a POST body and does not follow a redirect with redirect: manual', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push(`${req.method} ${req.url} ${body}`);
        res.writeHead(302, { location: '/elsewhere' }).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ask`;

      const answer = await fetchRegistryBody(url, {
        method: 'POST',
        body: new URLSearchParams([['packages[]', 'a']]),
        redirect: 'manual',
        maxBytes: 1024,
        timeoutMs: 5000,
      });

      expect(answer).toBeNull();
      expect(seen).toEqual(['POST /ask packages%5B%5D=a']);
    } finally {
      server.close();
    }
  });

  it('forwards the caller headers', async () => {
    fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await fetchRegistryBody(PYPI_URL, {
      maxBytes: 1024,
      timeoutMs: 1000,
      headers: { Accept: 'application/json', 'User-Agent': 'ua/1.0' },
    });
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual({
      Accept: 'application/json',
      'User-Agent': 'ua/1.0',
    });
  });

  it('refuses a declared length past the cap without reading the body', async () => {
    const { state, response } = streamed([encode('x'.repeat(10))], { 'content-length': '2000' });
    vi.stubGlobal('fetch', vi.fn(async () => response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBeNull();
    expect(state.pulled).toBe(0);
    expect(state.cancelled).toBe(false);
  });

  it('warns once, naming the host and the cap, for a body past the cap', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamed([encode('x'.repeat(2000))]).response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pypi.org'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('exceeds 1024 bytes'));
  });

  it('cancels a body that streams past the cap without a content-length', async () => {
    const chunk = new Uint8Array(40);
    const { state, response } = streamed([chunk, chunk, chunk, chunk, chunk, chunk]);
    vi.stubGlobal('fetch', vi.fn(async () => response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 100, timeoutMs: 1000 })).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBe(3);
  });

  it('accepts a body exactly at the cap', async () => {
    const bytes = encode('x'.repeat(100));
    vi.stubGlobal('fetch', vi.fn(async () => streamed([bytes]).response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 100, timeoutMs: 1000 })).toBe('x'.repeat(100));
  });

  it('returns null for a non-ok status and never reads its body', async () => {
    const { state, response } = streamed([encode('boom')], {}, 500);
    vi.stubGlobal('fetch', vi.fn(async () => response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBeNull();
    expect(state.pulled).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads a body-less ok response as text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBe('');
  });

  it('passes an AbortSignal with the caller deadline to the fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1234 });
    expect(timeout).toHaveBeenCalledWith(1234);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('aborts a lookup that never answers (the signal reaches the caller as a throw)', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        });
      });
    }));
    const settled = fetchRegistryBody(PYPI_URL, {
      maxBytes: 1024,
      timeoutMs: 20,
    }).then(() => 'resolved', (err: Error) => `rejected:${err.name}`);
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => setTimeout(() => resolve('never-aborted'), 1000)),
    ]);
    expect(outcome).toBe('rejected:TimeoutError');
  });

  it('decodes a multi-byte UTF-8 character split across two chunks exactly', async () => {
    // U+00E9 is 0xC3 0xA9 and U+20AC is 0xE2 0x82 0xAC: split inside both.
    const bytes = encode('caf\u00e9 \u20ac');
    const cut = bytes.indexOf(0xc3) + 1;
    const cut2 = bytes.indexOf(0xe2) + 2;
    const chunks = [bytes.slice(0, cut), bytes.slice(cut, cut2), bytes.slice(cut2)];
    vi.stubGlobal('fetch', vi.fn(async () => streamed(chunks).response));
    expect(await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 })).toBe('caf\u00e9 \u20ac');
  });

  it('strips a leading UTF-8 BOM like Response.text(), so a JSON body still parses', async () => {
    const body = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('{"license":"MIT"}')]);
    vi.stubGlobal('fetch', vi.fn(async () => streamed([body]).response));
    const text = await fetchRegistryBody(PYPI_URL, { maxBytes: 1024, timeoutMs: 1000 });
    expect(text).toBe('{"license":"MIT"}');
    expect(JSON.parse(text as string)).toEqual({ license: 'MIT' });
  });

  it('rejects when the deadline fires during the body read', async () => {
    // The headers arrive at once; the body then stalls until the signal aborts.
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encode('{"partial":'));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    }));
    const settled = fetchRegistryBody(PYPI_URL, {
      maxBytes: 1024,
      timeoutMs: 20,
    }).then((text) => `resolved:${text}`, (err: Error) => `rejected:${err.name}`);
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => setTimeout(() => resolve('never-aborted'), 1000)),
    ]);
    expect(outcome).toBe('rejected:TimeoutError');
  });

  it('keeps the 30 s production deadline and the per-ecosystem caps as exported constants', () => {
    expect(REGISTRY_TIMEOUT_MS).toBe(30_000);
    expect(PYPI_PACKAGE_JSON_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(CRATES_IO_CRATE_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(PACKAGIST_P2_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(GO_PROXY_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(MAVEN_CENTRAL_MAX_BYTES).toBe(1024 * 1024);
    expect(NPM_LATEST_MAX_BYTES).toBe(1024 * 1024);
  });
});
