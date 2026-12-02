/**
 * The npm registry lookups of the dependency age scan carry a deadline and a
 * byte cap. A body past the cap or a lookup that times out gives an unknown
 * row; a normal packument parses as before.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/github', async () => (await import('./helpers/npm-repo-fixture')).githubMockModule());

import { analyzeDepAge, fetchNpmPackument, NPM_PACKUMENT_MAX_BYTES, NPM_REGISTRY_TIMEOUT_MS } from '@/lib/deps/age-checker';
import { loadRepo, pkg } from './helpers/npm-repo-fixture';

const NOW = new Date('2026-10-26T00:00:00Z');
const PACKUMENT = {
  'dist-tags': { latest: '4.17.21' },
  time: { '4.17.0': '2020-01-01T00:00:00Z', '4.17.21': '2021-02-20T00:00:00Z' },
};

const encode = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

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

async function lodashRow(respond: () => Promise<Response> | Response) {
  loadRepo({ files: { 'package.json': pkg({ name: 'app', dependencies: { lodash: '4.17.0' } }) } });
  fetchMock = vi.fn(async () => respond());
  vi.stubGlobal('fetch', fetchMock);
  const result = await analyzeDepAge('t', 'o', 'r', 'main');
  return result.dependencies.filter((d) => d.name === 'lodash');
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('npm registry limits in the dependency age scan', () => {
  it('parses a normal packument as before', async () => {
    const rows = await lodashRow(() => new Response(JSON.stringify(PACKUMENT), { status: 200 }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      installedVersion: '4.17.0',
      latestVersion: '4.17.21',
      status: 'OUTDATED',
      ageInDays: 2490,
    });
    expect(rows[0].publishedAt?.toISOString()).toBe('2020-01-01T00:00:00.000Z');
  });

  it('gives an unknown row for a declared length above the cap without reading the body', async () => {
    const { state, response } = streamed([encode(PACKUMENT)], { 'content-length': String(NPM_PACKUMENT_MAX_BYTES + 1) });
    const rows = await lodashRow(() => response);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'UNKNOWN', ageInDays: -1, latestVersion: '' });
    expect(state.pulled).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`lodash exceeds ${NPM_PACKUMENT_MAX_BYTES} bytes`));
  });

  it('cancels a body that streams past the cap without a content-length', async () => {
    const chunk = new Uint8Array(40);
    const { state, response } = streamed([chunk, chunk, chunk, chunk, chunk, chunk]);
    fetchMock = vi.fn(async () => response);
    vi.stubGlobal('fetch', fetchMock);
    const result = await fetchNpmPackument('lodash', 100);
    expect(result).toBeNull();
    expect(state.cancelled).toBe(true);
    expect(state.pulled).toBe(3);
  });

  it('accepts a body exactly at the cap', async () => {
    const bytes = encode(PACKUMENT);
    vi.stubGlobal('fetch', vi.fn(async () => streamed([bytes]).response));
    expect(await fetchNpmPackument('lodash', bytes.byteLength)).toEqual(PACKUMENT);
  });

  it('gives an unknown row when the lookup times out', async () => {
    const rows = await lodashRow(() => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'UNKNOWN', ageInDays: -1 });
  });

  it('passes an AbortSignal with the production deadline to every registry fetch', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await lodashRow(() => new Response(JSON.stringify(PACKUMENT), { status: 200 }));
    expect(fetchMock).toHaveBeenCalled();
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    }
    expect(timeout).toHaveBeenCalledWith(NPM_REGISTRY_TIMEOUT_MS);
  });

  it('keeps the unknown row for a non-ok status and never reads its body', async () => {
    const { state, response } = streamed([encode(PACKUMENT)], {}, 500);
    const rows = await lodashRow(() => response);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'UNKNOWN', ageInDays: -1, latestVersion: '' });
    expect(state.pulled).toBe(0);
  });
});
