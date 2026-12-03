import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PILOT = 'https://project-pilot.opentriologue.ai';

async function loadHeaders(env: string | undefined) {
  vi.resetModules();
  if (env === undefined) vi.stubEnv('DEPSIGHT_FRAME_ANCESTORS', undefined as unknown as string);
  else vi.stubEnv('DEPSIGHT_FRAME_ANCESTORS', env);
  const mod = (await import('../../next.config')).default;
  return mod.headers!();
}

function csp(rules: Awaited<ReturnType<typeof loadHeaders>>) {
  return rules[0].headers.find((h) => h.key === 'Content-Security-Policy')!.value;
}

describe('next.config headers', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sets exactly the four headers on every path, with HSTS and without X-Frame-Options', async () => {
    const rules = await loadHeaders(undefined);
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe('/:path*');
    expect(rules[0].headers).toEqual([
      { key: 'Content-Security-Policy', value: `frame-ancestors 'self' ${PILOT}` },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
    ]);
    const keys = rules[0].headers.map((h) => h.key.toLowerCase());
    expect(keys).toContain('strict-transport-security');
    expect(keys).not.toContain('x-frame-options');
  });

  it.each([undefined, '', 'https://a.example.com', 'https://a.example.com https://b.example.com:8443'])(
    'HSTS is present whatever DEPSIGHT_FRAME_ANCESTORS holds (%#)',
    async (env) => {
      const rules = await loadHeaders(env);
      const hsts = rules[0].headers.find((h) => h.key === 'Strict-Transport-Security');
      expect(hsts).toEqual({ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' });
    },
  );

  it('absent env: self and the pilot origin only', async () => {
    expect(csp(await loadHeaders(undefined))).toBe(`frame-ancestors 'self' ${PILOT}`);
  });

  it('empty or blank env counts as absent', async () => {
    expect(csp(await loadHeaders(''))).toBe(`frame-ancestors 'self' ${PILOT}`);
    expect(csp(await loadHeaders('  \n '))).toBe(`frame-ancestors 'self' ${PILOT}`);
  });

  it('one valid origin is appended', async () => {
    expect(csp(await loadHeaders('https://a.example.com'))).toBe(
      `frame-ancestors 'self' ${PILOT} https://a.example.com`,
    );
  });

  it('two valid origins are appended in order', async () => {
    expect(csp(await loadHeaders('https://a.example.com  https://b.example.com:8443'))).toBe(
      `frame-ancestors 'self' ${PILOT} https://a.example.com https://b.example.com:8443`,
    );
  });

  it.each(['http://x.example.com', '*', 'javascript:alert(1)', 'https://*.example.com', 'garbage', 'https://a.example.com/path', 'https://a.example.com/', 'https://a.com;script-src', 'https://a.com;', "https://a'b.com", 'https://a.com,https://b.com', 'https://a.example.com:443', 'https://[::1]', 'https://a.com:99999', 'https://[::::]'])(
    'invalid entry %s fails',
    async (bad) => {
      await expect(loadHeaders(bad)).rejects.toThrow(/DEPSIGHT_FRAME_ANCESTORS/);
    },
  );

  it('upper-case origins are accepted and emitted lower-cased', async () => {
    expect(csp(await loadHeaders('HTTPS://A.EXAMPLE.COM'))).toBe(
      `frame-ancestors 'self' ${PILOT} https://a.example.com`,
    );
  });

  it('one invalid entry among valid ones fails the whole value', async () => {
    await expect(loadHeaders('https://a.example.com http://b.example.com')).rejects.toThrow(
      /DEPSIGHT_FRAME_ANCESTORS/,
    );
  });
});
