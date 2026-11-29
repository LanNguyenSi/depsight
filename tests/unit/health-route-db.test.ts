// Database test for GET /api/health: a reachable database without the schema is
// not ready. Needs a real Postgres, so it runs only when
// DEPSIGHT_TEST_DATABASE_URL points at a scratch server (for example
// postgresql://depsight:depsight@127.0.0.1:5432/depsight); CI provides one in
// the `Advisory dedupe (Postgres)` job. The case works in its own schema and
// drops it afterwards.
import { describe, it, expect, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';

const BASE_URL = process.env.DEPSIGHT_TEST_DATABASE_URL;

const { holder } = vi.hoisted(() => ({ holder: { client: null as unknown } }));
vi.mock('@/lib/prisma', () => ({
  get prisma() {
    return holder.client;
  },
}));

import { GET } from '@/app/api/health/route';

describe.skipIf(!BASE_URL)('GET /api/health against Postgres', () => {
  const schema = `health_${process.pid}_${Date.now()}`;
  // describe.skipIf still runs this body, so BASE_URL may be unset here.
  const urlFor = () => {
    const u = new URL(BASE_URL as string);
    u.searchParams.set('schema', schema);
    return u.toString();
  };

  afterAll(async () => {
    const admin = new PrismaClient({ datasourceUrl: BASE_URL });
    await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.$disconnect();
  });

  it('answers 503 schema-missing on an empty schema and 200 once the user table exists', async () => {
    const admin = new PrismaClient({ datasourceUrl: BASE_URL });
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    await admin.$disconnect();

    const client = new PrismaClient({ datasourceUrl: urlFor() });
    holder.client = client;
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const missing = await GET();
      expect(missing.status).toBe(503);
      expect(((await missing.json()) as { db: string }).db).toBe('schema-missing');

      await client.$executeRawUnsafe(`CREATE TABLE "User" (id text)`);
      const present = await GET();
      expect(present.status).toBe(200);
      const body = (await present.json()) as { status: string; db: string };
      expect(body.status).toBe('ok');
      expect(body.db).toBe('ok');
    } finally {
      errorLog.mockRestore();
      await client.$disconnect();
    }
  });
});
