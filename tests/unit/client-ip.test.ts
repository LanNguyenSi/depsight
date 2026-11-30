// Unit tests for the trusted-proxy client address helper.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  clientIpFromForwardedFor,
  parseTrustedProxyHops,
  trustedProxyHops,
  DEFAULT_TRUSTED_PROXY_HOPS,
} from '@/lib/client-ip';

describe('clientIpFromForwardedFor', () => {
  it('returns the last entry for one trusted hop', () => {
    expect(clientIpFromForwardedFor('203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIpFromForwardedFor('6.6.6.6, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIpFromForwardedFor('6.6.6.6,7.7.7.7,203.0.113.9', 1)).toBe('203.0.113.9');
  });

  it('counts from the right for several trusted hops', () => {
    expect(clientIpFromForwardedFor('6.6.6.6, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9');
    expect(clientIpFromForwardedFor('203.0.113.9, 10.0.0.2, 10.0.0.3', 3)).toBe('203.0.113.9');
  });

  it('is null when there is nothing to trust', () => {
    expect(clientIpFromForwardedFor(null, 1)).toBeNull();
    expect(clientIpFromForwardedFor('', 1)).toBeNull();
    expect(clientIpFromForwardedFor('203.0.113.9', 0)).toBeNull();
    expect(clientIpFromForwardedFor('203.0.113.9', 2)).toBeNull();
  });

  it('is null when the trusted entry is not an address', () => {
    expect(clientIpFromForwardedFor('203.0.113.9, not-an-ip', 1)).toBeNull();
    expect(clientIpFromForwardedFor('203.0.113.9, ', 1)).toBeNull();
    expect(clientIpFromForwardedFor('203.0.113.9:443', 1)).toBeNull();
    expect(clientIpFromForwardedFor('x'.repeat(5000), 1)).toBeNull();
  });

  it('accepts IPv6 and normalises its case', () => {
    expect(clientIpFromForwardedFor('2001:DB8::1', 1)).toBe('2001:db8::1');
  });

  it('refuses an IPv6 zone id of any length, so the limiter key stays short', () => {
    expect(clientIpFromForwardedFor('fe80::1%eth0', 1)).toBeNull();
    expect(clientIpFromForwardedFor('fe80::1%' + 'a'.repeat(15000), 1)).toBeNull();
    expect(clientIpFromForwardedFor('fe80::1%25eth0', 1)).toBeNull();
  });

  it('still accepts a full-length IPv6 address, with or without an embedded IPv4 tail', () => {
    const full = '2001:0db8:85a3:0000:0000:8a2e:0370:7334';
    expect(full).toHaveLength(39);
    expect(clientIpFromForwardedFor(full, 1)).toBe(full);
    const mapped = '0000:0000:0000:0000:0000:ffff:255.255.255.255';
    expect(mapped).toHaveLength(45);
    expect(clientIpFromForwardedFor(mapped, 1)).toBe(mapped);
  });
});

// parseTrustedProxyHops is the startup check (instrumentation.ts); the rule it
// pins is also what trustedProxyHops applies per request. Each input is its
// own case; the default wins only when the variable is absent or the empty
// string (compose's `${VAR:-0}` replaces only those two), a value of only
// whitespace is unusable like any other bad text, and the value itself decides
// otherwise.
describe('parseTrustedProxyHops', () => {
  it('returns the default when unset', () => {
    expect(parseTrustedProxyHops(undefined)).toBe(DEFAULT_TRUSTED_PROXY_HOPS);
  });

  it('returns the default for the empty string', () => {
    expect(parseTrustedProxyHops('')).toBe(DEFAULT_TRUSTED_PROXY_HOPS);
  });

  // Not blank: `WEBHOOK_TRUSTED_PROXY_HOPS="  "` in `.env` or the shell
  // reaches the app (compose's `:-` only replaces unset or empty), and the
  // default trusts one hop, which is the failure this variable guards.
  it.each([
    ['spaces', '   '],
    ['a tab', '\t'],
    ['a newline', '\n'],
  ])('throws for %s only, naming the variable and the accepted range', (_label, value) => {
    const bad = () => parseTrustedProxyHops(value);
    expect(bad).toThrow(/WEBHOOK_TRUSTED_PROXY_HOPS/);
    expect(bad).toThrow(/between 0 and 8/);
  });

  it('returns 0 as given (the header is not trusted at all)', () => {
    expect(parseTrustedProxyHops('0')).toBe(0);
  });

  it('returns a padded value as the number it holds', () => {
    expect(parseTrustedProxyHops(' 3 ')).toBe(3);
  });

  it('returns the upper bound as given', () => {
    expect(parseTrustedProxyHops('8')).toBe(8);
  });

  // The message names the variable and the accepted range and quotes the value
  // (not secret here, as in parseScanIntervalMinutes).
  it.each(['9', '-1', '1.5', 'true', '0 # c'])(
    'throws for %s, naming the variable and the accepted range',
    (value) => {
      const bad = () => parseTrustedProxyHops(value);
      expect(bad).toThrow(/WEBHOOK_TRUSTED_PROXY_HOPS/);
      expect(bad).toThrow(/between 0 and 8/);
    },
  );
});

describe('trustedProxyHops', () => {
  afterEach(() => {
    delete process.env.WEBHOOK_TRUSTED_PROXY_HOPS;
    vi.restoreAllMocks();
  });

  it('defaults to one hop when unset or empty', () => {
    expect(trustedProxyHops()).toBe(DEFAULT_TRUSTED_PROXY_HOPS);
    process.env.WEBHOOK_TRUSTED_PROXY_HOPS = '';
    expect(trustedProxyHops()).toBe(DEFAULT_TRUSTED_PROXY_HOPS);
  });

  // The value wins whenever it is a whole number from 0 to 8; unset and empty (not only
  // blank) fall to the default of one hop. docker-compose.yml passes its own default of 0
  // into the container, so this default only applies where nothing sets the variable.
  it.each([
    ['unset', undefined, DEFAULT_TRUSTED_PROXY_HOPS],
    ['empty', '', DEFAULT_TRUSTED_PROXY_HOPS],
    ['0', '0', 0],
    ['1', '1', 1],
    ['2', '2', 2],
  ])('value %s: the environment wins over the default only when set', (_label, value, expected) => {
    if (value === undefined) delete process.env.WEBHOOK_TRUSTED_PROXY_HOPS;
    else process.env.WEBHOOK_TRUSTED_PROXY_HOPS = value;
    expect(trustedProxyHops()).toBe(expected);
  });

  it('reads a whole number from 0 to 8', () => {
    process.env.WEBHOOK_TRUSTED_PROXY_HOPS = '0';
    expect(trustedProxyHops()).toBe(0);
    process.env.WEBHOOK_TRUSTED_PROXY_HOPS = ' 3 ';
    expect(trustedProxyHops()).toBe(3);
    process.env.WEBHOOK_TRUSTED_PROXY_HOPS = '8';
    expect(trustedProxyHops()).toBe(8);
  });

  // Defence in depth: startup refuses an unusable value, so reaching a request
  // with one means the check was bypassed; the safe answer then trusts no hop.
  it('trusts no hop for anything else, with one warning naming the variable', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const bad of ['9', '-1', '1.5', 'true', '0 # c']) {
      process.env.WEBHOOK_TRUSTED_PROXY_HOPS = bad;
      expect(trustedProxyHops()).toBe(0);
    }
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toContain('WEBHOOK_TRUSTED_PROXY_HOPS');
  });

  // The whitespace-only value that compose's `:-` lets through from `.env` or
  // the shell. On a fresh copy of the module so the one-time warning is
  // reachable: the case above already spent the flag on this file's copy.
  it('trusts no hop for a whitespace-only value, with exactly one warning', async () => {
    vi.resetModules();
    const fresh = await import('@/lib/client-ip');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.WEBHOOK_TRUSTED_PROXY_HOPS = '  ';
    expect(fresh.trustedProxyHops()).toBe(0);
    expect(fresh.trustedProxyHops()).toBe(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toContain('WEBHOOK_TRUSTED_PROXY_HOPS');
  });
});
