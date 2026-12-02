// Tests for safeHttpUrl, the one scheme guard for every advisory URL depsight
// renders, exports or sends. Table pins: both allowed schemes survive
// (normalized href, mixed-case scheme included); every other scheme, relative
// form, empty and non-string input is refused with null.
import { describe, it, expect } from 'vitest';
import { safeHttpUrl } from '@/lib/url/safe-http-url';

describe('safeHttpUrl keeps http and https', () => {
  it('keeps an https URL as its parsed href', () => {
    expect(safeHttpUrl('https://example.test/advisory')).toBe(
      'https://example.test/advisory',
    );
  });

  it('keeps an http URL', () => {
    expect(safeHttpUrl('http://example.test/advisory')).toBe(
      'http://example.test/advisory',
    );
  });

  it('normalizes the kept href (default port, empty path, lowercased host)', () => {
    expect(safeHttpUrl('https://Example.TEST')).toBe('https://example.test/');
    expect(safeHttpUrl('http://example.test:80/x')).toBe('http://example.test/x');
  });

  it('keeps a mixed-case scheme', () => {
    // The URL parser lowercases the protocol, so the verdict on the parsed URL
    // matches the lowercase spelling; the path's own case is preserved.
    expect(safeHttpUrl('HTTPS://Example.Test/Path')).toBe(
      'https://example.test/Path',
    );
    expect(safeHttpUrl('HtTp://example.test/x')).toBe('http://example.test/x');
  });

  it('trims leading and trailing whitespace before parsing', () => {
    expect(safeHttpUrl('  https://example.test/x  ')).toBe(
      'https://example.test/x',
    );
  });

  it('trims characters the URL parser does not strip (NBSP and BOM)', () => {
    // The explicit value.trim() also removes a leading NBSP (U+00A0) and a
    // leading BOM (U+FEFF). The URL parser strips only C0 controls and ASCII
    // space, so without that trim the parser would meet the leading U+00A0 or
    // U+FEFF, read a relative URL and refuse a value that is really https.
    expect(safeHttpUrl('\u00a0https://example.test/x')).toBe('https://example.test/x');
    expect(safeHttpUrl('\ufeffhttps://example.test/x')).toBe('https://example.test/x');
  });
});

describe('safeHttpUrl refuses every other scheme', () => {
  it('refuses javascript:', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
  });

  it('refuses a mixed-case javascript:', () => {
    expect(safeHttpUrl('JavaScript:alert(1)')).toBeNull();
    expect(safeHttpUrl('JAVASCRIPT:alert(1)')).toBeNull();
  });

  it('refuses javascript: padded with leading whitespace', () => {
    expect(safeHttpUrl('  javascript:alert(1)')).toBeNull();
  });

  it('refuses javascript: split by control characters', () => {
    // The URL parser strips tabs and newlines from the input, so these all
    // parse as the javascript: scheme and must be refused.
    expect(safeHttpUrl('java\tscript:alert(1)')).toBeNull();
    expect(safeHttpUrl('java\nscript:alert(1)')).toBeNull();
    expect(safeHttpUrl('java\rscript:alert(1)')).toBeNull();
    expect(safeHttpUrl('javascript:\talert(1)')).toBeNull();
  });

  it('refuses a URL-encoded colon (a relative URL, not a scheme)', () => {
    expect(safeHttpUrl('javascript%3Aalert(1)')).toBeNull();
  });

  it('refuses data:', () => {
    expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
  });

  it('refuses vbscript:', () => {
    expect(safeHttpUrl('vbscript:msgbox(1)')).toBeNull();
  });
});

describe('safeHttpUrl refuses relative, empty and non-string input', () => {
  it('refuses a scheme-relative URL', () => {
    expect(safeHttpUrl('//example.com/x')).toBeNull();
  });

  it('refuses a root-relative path', () => {
    expect(safeHttpUrl('/path')).toBeNull();
  });

  it('refuses the empty string and whitespace only', () => {
    expect(safeHttpUrl('')).toBeNull();
    expect(safeHttpUrl('   ')).toBeNull();
  });

  it('refuses null and undefined', () => {
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl(undefined)).toBeNull();
  });

  it('refuses a number', () => {
    expect(safeHttpUrl(42)).toBeNull();
  });

  it('refuses a URL object (only strings are accepted)', () => {
    // Without the string check this would coerce to its href and be kept.
    expect(safeHttpUrl(new URL('https://example.test/x'))).toBeNull();
  });
});
