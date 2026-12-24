import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { Observation, ObservationBatch } from '@radar/contracts';
import { buildApp } from '../src/app';
import { ensureAdmin } from '../src/auth/guards';
import { loadConfig, type Config } from '../src/config';
import { createPool, migrate, type Db } from '../src/db';
import { seedDefaults } from '../src/services/settings';

process.env.NODE_ENV = 'test';

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://radar:radar@127.0.0.1:5440/radar';

export interface TestEnv {
  app: FastifyInstance;
  db: Db;
  config: Config;
  cookie: string;
  close: () => Promise<void>;
}

export async function setupTestEnv(overrides: Partial<Config> = {}): Promise<TestEnv> {
  const name = `radar_test_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const config = loadConfig({
    databaseUrl: url.toString(),
    adminUsername: 'admin',
    adminPassword: 'test-password-123',
    disableJobs: true,
    publicDir: '/nonexistent',
    ...overrides,
  });
  const db = createPool(config.databaseUrl);
  await migrate(db);
  await seedDefaults(db);
  await ensureAdmin(db, config);
  const app = await buildApp({ db, config });

  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'test-password-123' } });
  const setCookie = res.headers['set-cookie'];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(';')[0]!;

  return {
    app,
    db,
    config,
    cookie,
    close: async () => {
      await app.close();
      await db.end();
      const c = new pg.Client({ connectionString: ADMIN_URL });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

export function obs(id: string, page: number, index: number, extra: Partial<Observation> = {}): Observation {
  return {
    externalId: id,
    title: `Product ${id}`,
    url: `https://www.walmart.com/ip/${id}`,
    image: null,
    price: { amount: 10, currency: 'USD' },
    listPrice: null,
    sold: null,
    recentSold: null,
    reviews: 100,
    rating: 4.5,
    stock: null,
    sponsored: false,
    position: { page, index },
    depth: 'list',
    listedAt: null,
    shop: null,
    categoryPath: null,
    badges: [],
    ext: {},
    ...extra,
  };
}

export function batch(runId: string | null, items: Observation[], extra: Partial<ObservationBatch> = {}): ObservationBatch {
  return {
    runId,
    platform: 'walmart',
    site: 'US',
    source: 'ssr',
    pageUrl: 'https://www.walmart.com/browse/pets/5440',
    capturedAt: new Date().toISOString(),
    items,
    ...extra,
  };
}
