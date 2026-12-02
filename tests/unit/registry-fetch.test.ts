/**
 * `fetchRegistryBody`, the shared deadline and byte cap of every non-npm
 * registry lookup. A declared length past the cap is refused unread, a body
 * that streams past the cap is cancelled, a non-ok status returns null without
 * reading, and the abort signal of the timeout is passed to every fetch. The
 * caller turns a null and a throw into the unknown result it already gives for
 * a failed lookup.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  fetchRegistryBody,
  REGISTRY_TIMEOUT_MS,
  PYPI_PACKAGE_JSON_MAX_BYTES,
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

  it('keeps the 30 s production deadline and the PyPI cap as exported constants', () => {
    expect(REGISTRY_TIMEOUT_MS).toBe(30_000);
    expect(PYPI_PACKAGE_JSON_MAX_BYTES).toBe(16 * 1024 * 1024);
  });
});
