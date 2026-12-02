// One scheme guard for every advisory URL depsight renders, exports or sends.
// Advisory `url` values arrive from outside callers (OSV reference entries,
// Dependabot alerts) or sit in rows written before the guard existed, so every
// reader runs them through this helper before putting one in a link, an export
// or an SBOM: a `javascript:`, `data:` or other non-http(s) value must never
// reach a clickable or exported field.

/**
 * Returns the parsed href of `value` when it is an absolute `http:` or `https:`
 * URL, and null for everything else: a non-string, the empty string, a
 * relative URL, a URL the parser cannot read, and any other scheme. Leading
 * and trailing whitespace is trimmed before parsing. The protocol is compared
 * on the parsed URL, which the URL parser lowercases, so a mixed-case scheme
 * verdicts like its lowercase spelling.
 */
export function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Relative URL or unreadable input: no scheme to judge.
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return parsed.href;
}
