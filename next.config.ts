import type { NextConfig } from 'next';

// The one origin that is meant to frame depsight: the project dashboard embeds the security page.
export const DEFAULT_FRAME_ANCESTOR = 'https://project-pilot.opentriologue.ai';

// The CSP host-source subset an entry must match, so characters the URL parser tolerates (`;`, `'`, `,`)
// cannot end up in the header and add a directive.
const HOST_SOURCE = /^https:\/\/([a-z0-9-]+(\.[a-z0-9-]+)*)(:\d{1,5})?$/i;

// `headers()` is baked into the routes manifest by `next build`, so the extra origins must be known
// when the build runs (the Docker build stage included), not only when the server starts.
export function parseFrameAncestors(raw: string | undefined): string[] {
  const entries = (raw ?? '').split(/\s+/).filter(Boolean);
  const normalised: string[] = [];
  for (const entry of entries) {
    let origin = '';
    try {
      origin = new URL(entry).origin;
    } catch {
      // falls through to the error below
    }
    if (!HOST_SOURCE.test(entry) || origin !== entry.toLowerCase()) {
      throw new Error(
        `DEPSIGHT_FRAME_ANCESTORS: "${entry}" is not an https origin (expected space-separated values like https://app.example.com, no path, no wildcard)`,
      );
    }
    normalised.push(origin);
  }
  return normalised;
}

export function buildHeaders() {
  const ancestors = [
    "'self'",
    DEFAULT_FRAME_ANCESTOR,
    ...parseFrameAncestors(process.env.DEPSIGHT_FRAME_ANCESTORS),
  ];
  return [
    {
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy', value: `frame-ancestors ${ancestors.join(' ')}` },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
      ],
    },
  ];
}

const nextConfig: NextConfig = {
  output: 'standalone',
  async headers() {
    return buildHeaders();
  },
};

export default nextConfig;
