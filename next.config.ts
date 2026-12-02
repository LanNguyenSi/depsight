import type { NextConfig } from 'next';

// The one origin that is meant to frame depsight: the project dashboard embeds the security page.
export const DEFAULT_FRAME_ANCESTOR = 'https://project-pilot.opentriologue.ai';

// `headers()` is baked into the routes manifest by `next build`, so the extra origins must be known
// when the build runs (the Docker build stage included), not only when the server starts.
export function parseFrameAncestors(raw: string | undefined): string[] {
  const entries = (raw ?? '').split(/\s+/).filter(Boolean);
  for (const entry of entries) {
    let origin: string | null = null;
    try {
      const url = new URL(entry);
      if (url.protocol === 'https:') origin = url.origin;
    } catch {
      // falls through to the error below
    }
    if (origin === null || origin !== entry.toLowerCase() || entry.includes('*')) {
      throw new Error(
        `DEPSIGHT_FRAME_ANCESTORS: "${entry}" is not an https origin (expected space-separated values like https://app.example.com, no path, no wildcard)`,
      );
    }
  }
  return entries;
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
