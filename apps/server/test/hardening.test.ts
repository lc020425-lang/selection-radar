import { randomBytes, createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { setupTestEnv, obs, type TestEnv } from './helpers';
import { migrate } from '../src/db';
import { planWeek } from '../src/weekly';
import { runWeeklyAgent, runWeeklyAgentDrain } from '../src/weeklyAgent';
import { parseWorkerProxyMap, resolveWorkerProxy } from '../src/workerProxy';
import { recomputeProduct } from '../src/services/metrics';
import { DEFAULT_SETTINGS } from '../src/services/settings';
import { startJobs } from '../src/jobs';
import { enqueueRemoteBatchTracks } from '../src/scraper/remoteWorker';

let env: TestEnv, hub: string;
const tokens = { agent: randomBytes(32).toString('hex'), yingdao: randomBytes(32).toString('hex') };
const workers = Object.entries(tokens).map(([id, key]) => ({
  id,
  executor: id,
  sha256: createHash('sha256').update(key).digest('hex'),
}));
const plan = () => planWeek(env.db, env.config.timeZone);
const query = async (sql: string, args: unknown[] = []) => (await env.db.query(sql, args)).rows;
const post = (action: string, payload: object = {}, executor: keyof typeof tokens = 'agent') =>
  env.app.inject({
    method: 'POST',
    url: '/api/weekly/' + executor + '/' + action,
    headers: { authorization: 'Bearer ' + tokens[executor] },
    payload,
  });
const admin = (url: string, payload?: object) =>
  env.app.inject({
    method: payload ? 'POST' : 'GET',
    url: '/api/' + url,
    headers: { cookie: env.cookie, 'x-radar-client': 'web' },
    payload,
  });
const claim = async (executor: keyof typeof tokens = 'agent') => (await post('claim', {}, executor)).json().task;
const key = (t: any) => ({ runId: t.runId, trackId: t.trackId, weekStart: t.weekStart, leaseId: t.leaseId });
const makeItems = (n: number) => Array.from({ length: n }, (_, i) => obs('item' + i, 1, i, { url: null }));
const snap = (t: any, n = t.spec.expected) => ({
  ...key(t),
  site: t.spec.site,
  platform: t.spec.platform,
  pageUrl: t.spec.url,
  complete: true,
  source: 'dom',
  items: makeItems(n),
});
async function track(platform = 'amazon', size = 4, kind = 'list', executor = 'agent', site = 'US') {
  const id = (
    await query(
      `INSERT INTO tracks(platform,site,name,url,target_count,weekly_size,kind,weekly_executor,weekly_worker)
 VALUES($1,$2,'fixture',$3,30,$4,$5,$6,$6) RETURNING id`,
      [platform, site, 'https://example.invalid/' + randomBytes(6).toString('hex'), size, kind, executor],
    )
  )[0].id;
  await plan();
  return id;
}
beforeEach(async () => {
  env = await setupTestEnv({ weeklyEnabled: true, weeklyWorkers: JSON.stringify(workers), timeZone: 'UTC' });
  const url = await env.app.listen({ host: 'localhost', port: 0 });
  hub = 'http://localhost:' + new URL(url).port;
});
afterEach(async () => {
  await env?.close();
});

it('AC1 migrates empty and 018 databases without rewriting existing tasks', async () => {
  expect(await query('SELECT FROM schema_migrations')).toHaveLength(19);
  expect(await migrate(env.db)).toEqual([]);
  const upgrade = 'radar_upgrade_' + randomBytes(6).toString('hex');
  await query('CREATE DATABASE ' + upgrade);
  const url = new URL(env.config.databaseUrl);
  url.pathname = '/' + upgrade;
  const db = new pg.Pool({ connectionString: url.toString() });
  try {
    const dir = new URL('../migrations/', import.meta.url);
    await db.query('CREATE TABLE schema_migrations(name text PRIMARY KEY)');
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < '019').sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
      await db.query('INSERT INTO schema_migrations VALUES ($1)', [file]);
    }
    await db.query(
      "INSERT INTO tracks(platform,site,name,url) VALUES('amazon','US','test','https://example.invalid')",
    );
    await db.query(
      "INSERT INTO weekly_tasks(week_start,track_id,executor,worker,spec) VALUES(current_date,1,'agent','fixture','{}')",
    );
    expect(await migrate(db)).toEqual(['019_weekly_hardening.sql']);
    expect((await db.query('SELECT attempts,max_attempts FROM weekly_tasks')).rows).toEqual([
      { attempts: 0, max_attempts: 3 },
    ]);
    expect(await migrate(db)).toEqual([]);
  } finally {
    await db.end();
    await query('DROP DATABASE ' + upgrade);
  }
});

it('AC2 persists controlled ext from all adapters and rejects unknown fields', async () => {
  for (const [platform, ext] of Object.entries<Record<string, string | number | boolean>>({
    amazon: { bsrRank: 1, prime: true, monthlyBought: 120, fba: true },
    mercadolibre: {
      officialStore: true,
      fullShipping: false,
      international: true,
      freeShipping: true,
      installments: '3',
    },
    ebay: { watchers: 9, listingType: 'auction_bin', freeShipping: false },
    temu: { salesTip: '348 sold' },
    walmart: { inCarts: 2, fulfillment: 'WFS', fulfillmentText: 'test' },
  })) {
    await track(platform, 1);
    const task = await claim();
    const body = snap(task);
    body.items[0]!.ext = { unknownProbeField: 1 };
    expect((await post('ingest', body)).statusCode).toBe(400);
    body.items[0]!.ext = ext;
    expect((await post('ingest', body)).statusCode).toBe(200);
    expect((await query('SELECT ext FROM products WHERE platform=$1', [platform]))[0].ext).toEqual(ext);
  }
});

it('AC3 trims ordered unique items and applies different shop and list thresholds', async () => {
  for (const [kind, expected, n, accepted] of [
    ['list', 4, 6, true],
    ['shop', 4, 3, true],
    ['list', 4, 3, false],
    ['list', 30, 22, true],
    ['list', 30, 5, false],
  ] as const) {
    const id = await track('amazon', expected, kind);
    const items = makeItems(n).reverse();
    items.push({ ...items[0]! });
    items.forEach(
      (o) =>
        (o.ext = {
          bsrRank: 2,
          prime: true,
          officialStore: true,
          listingType: 'fixed_price',
          salesTip: '348 sold',
        }),
    );
    const status = await runWeeklyAgent(hub, tokens.agent, async () => ({
      items,
      source: 'dom',
      pages: 1,
      reason: n === 6 ? 'target_reached' : 'list_exhausted',
      message: null,
    }));
    expect(status).toBe(accepted ? 'published' : 'incomplete');
    const [task] = await query('SELECT * FROM weekly_tasks WHERE track_id=$1', [id]);
    expect(task.actual_count).toBe(accepted ? Math.min(n, expected) : null);
    expect(task.exhausted).toBe(accepted && n < expected);
    if (!accepted) expect(task.last_error_code).toBe('insufficient_items');
    if (n === 6)
      expect(
        (
          await query(
            'SELECT external_id FROM run_ranks JOIN products ON products.id=product_id WHERE track_id=$1 ORDER BY rank',
            [id],
          )
        ).map((x) => x.external_id),
      ).toEqual(['item0', 'item1', 'item2', 'item3']);
  }
});

it('AC4 backs off, fences stale requests and supports admin reset only before publication', async () => {
  await track();
  expect((await env.app.inject({ url: '/api/weekly/status' })).statusCode).toBe(401);
  let t = await claim();
  expect(Date.parse(t.expiresAt) - Date.now()).toBeCloseTo(300000, -4);
  const assign = { platform: 'amazon', executor: 'yingdao', worker: 'yingdao' };
  expect((await admin('weekly/tracks/assign', assign)).statusCode).toBe(409);
  const retry = 'weekly/tasks/' + t.runId + '/retry';
  for (let i = 1; i <= 3; i++) {
    const body = { ...key(t), reasonCode: 'network' };
    expect((await post('fail', body)).json()).toEqual({ ok: true, retrying: i < 3, attempts: i });
    const [row] = await query('SELECT * FROM weekly_tasks');
    expect(row.outcome).toBe(i === 3 ? 'failed' : null);
    expect(await claim()).toBeNull();
    if (i === 3) {
      expect((await post('fail', body)).json().ok).toBe(true);
      break;
    }
    expect(row.lease_id).toBeNull();
    expect(row.result_hash).toBeNull();
    expect(row.retry_after.getTime() - Date.now()).toBeCloseTo(i === 1 ? 1800000 : 7200000, -4);
    for (const [action, data] of [
      ['heartbeat', key(t)],
      ['ingest', snap(t)],
    ] as const)
      expect((await post(action, data)).statusCode).toBe(409);
    await query("UPDATE weekly_tasks SET retry_after=now()-interval '1 second'");
    const next = await claim();
    expect(next.leaseId).not.toBe(t.leaseId);
    t = next;
  }
  const status = await admin('weekly/status');
  expect(status.json().counts.failed).toBe(1);
  expect(status.body).not.toContain(t.leaseId);
  expect((await admin(retry, {})).statusCode).toBe(200);
  t = await claim();
  await post('fail', key(t));
  await query('UPDATE weekly_tasks SET retry_after=now()');
  t = await claim();
  expect((await post('ingest', snap(t))).statusCode).toBe(200);
  expect((await admin(retry, {})).statusCode).toBe(409);
  expect((await admin('weekly/tracks/assign', assign)).json().updated).toBe(1);
});

it('AC4 honors explicit permanent errors, access limits and Retry-After', async () => {
  for (const body of [
    { permanent: true },
    { reasonCode: 'http_403' },
    { reasonCode: 'challenge' },
    { reasonCode: 'http_429' },
    { reasonCode: 'http_429', retryAfterSeconds: 5000 },
  ]) {
    await track('temu', 1, 'list', 'yingdao');
    const task = await claim('yingdao');
    const hb = await post('heartbeat', key(task), 'yingdao');
    expect(Date.parse(hb.json().expiresAt) - Date.now()).toBeCloseTo(900000, -4);
    const result = await post('fail', { ...key(task), ...body }, 'yingdao');
    expect(result.json().retrying).toBe(body.retryAfterSeconds === 5000);
    if (body.retryAfterSeconds)
      expect(
        (
          await query('SELECT retry_after FROM weekly_tasks WHERE run_id=$1', [task.runId])
        )[0].retry_after.getTime() - Date.now(),
      ).toBeGreaterThan(4990000);
    if (body.reasonCode && !body.retryAfterSeconds) {
      const [pause] = (await admin('weekly/status')).json().pausedMarkets;
      expect(pause).toMatchObject({ platform: 'temu', site: 'US', reasonCode: body.reasonCode });
      const resume = { platform: 'temu', site: 'US', pauseId: pause.pauseId, confirm: true };
      expect((await admin('weekly/markets/resume', resume)).statusCode).toBe(200);
    }
  }
});

it('AC5 drains interleaved markets with a bounded wait and static proxy precedence', async () => {
  for (const p of ['amazon', 'amazon', 'ebay', 'mercadolibre']) await track(p, 1);
  const order: string[] = [];
  let clock = 0;
  const result = await runWeeklyAgentDrain(
    hub,
    tokens.agent,
    async (input) => {
      order.push(input.platform);
      return { items: makeItems(1), source: 'dom', pages: 1, message: null, reason: 'target_reached' };
    },
    {
      now: () => clock,
      sleep: async (ms) => {
        expect(ms).toBeLessThanOrEqual(15000);
        clock += ms;
      },
      pace: 20,
    },
  );
  expect(result).toBe('drain-complete');
  expect(order).toEqual(['amazon', 'ebay', 'mercadolibre', 'amazon']);
  expect(clock).toBe(40000);
  const map = parseWorkerProxyMap('{"amazon:US":null,"US":"https://site.invalid","*":"https://default.invalid"}');
  expect(resolveWorkerProxy('amazon', 'US', map)).toBeNull();
  expect(resolveWorkerProxy('ebay', 'US', map)).toBe('https://site.invalid');
  expect(resolveWorkerProxy('mercadolibre', 'BR', map)).toBe('https://default.invalid');
  expect(resolveWorkerProxy('mercadolibre', 'MX', {}, 'https://fallback.invalid')).toBe(
    'https://fallback.invalid',
  );
  expect(() => parseWorkerProxyMap('{')).toThrow();
});
it('AC6 drives the Python bridge through Fastify and PostgreSQL including automatic renewal', async () => {
  await track('temu', 2, 'list', 'yingdao');
  await track('temu', 2, 'list', 'yingdao');
  const code = `
import os,time
import radar_weekly_yingdao as r
r._HEARTBEAT_SECONDS=0.05
h,t=os.environ['HUB'],os.environ['TEST_KEY']
job=r.claim_temu_task(h,t)
initial=job['expiresAt']
for i in range(100):
    if job['expiresAt']!=initial: break
    time.sleep(0.02)
assert job['expiresAt']!=initial
items=[{'title':'One','link':'/demo-g-123.html','price':'$12.49','salesTip':'1.2K+ sold'},
       {'title':'Duplicate','goodsId':'123'},{'title':'Two','goods_id':456,'page':3},{'title':'Extra','externalId':'789','page':3}]
assert r.submit_temu_task(h,t,job,items)['action']=='published'
other=r.claim_temu_task(h,t,False)
assert r.submit_temu_task(h,t,other,items[:1])['action']=='failed'
`;
  await promisify(execFile)('python', ['-c', code], {
    cwd: new URL('../../../rpa/', import.meta.url),
    env: { ...process.env, HUB: hub, TEST_KEY: tokens.yingdao },
    timeout: 12000,
  });
  expect((await query('SELECT external_id FROM products ORDER BY external_id')).map((r) => r.external_id)).toEqual(
    ['123', '456'],
  );
  expect((await query('SELECT last_error_code FROM weekly_tasks WHERE outcome IS NULL'))[0].last_error_code).toBe(
    'insufficient_items',
  );
});

it('AC7 excludes paused targets from legacy and weekly dispatch, preserves paused and in-flight markets on purge', async () => {
  const id = await track('walmart', 2);
  expect((await post('ingest', snap(await claim()))).statusCode).toBe(200);
  await query("UPDATE observations SET obs_date=current_date-40,observed_at=now()-interval '40 days'");
  await query("UPDATE products SET last_seen_at=now()-interval '40 days'");
  await query('UPDATE run_ranks SET rank_date=current_date-40');
  await query("UPDATE runs SET leased_at=now()-interval '40 days',finished_at=now()-interval '40 days'");
  env.config.pausedTargets = ['WALMART:us'];
  const [product] = await query("SELECT id FROM products WHERE external_id='item0'");
  await recomputeProduct(env.db, product.id, DEFAULT_SETTINGS, 'UTC');
  const [before] = await query(
    'SELECT best_rank,best_natural_rank,in_top,score,sales_7d FROM products WHERE id=$1',
    [product.id],
  );
  expect(before).toMatchObject({ best_rank: 1, best_natural_rank: 1, in_top: true });
  expect((await admin('tracks/import-presets', { keys: ['walmart-us-pets'], enabled: true })).statusCode).toBe(
    200,
  );
  const [preset] = await query('SELECT id,enabled FROM tracks WHERE id<>$1', [id]);
  expect(preset.enabled).toBe(false);
  await query('UPDATE tracks SET enabled=true WHERE id=$1', [preset.id]);
  expect((await admin('tracks/' + preset.id + '/run-now', {})).statusCode).toBe(409);
  expect((await admin('tracks/run-batch', { trackIds: [preset.id] })).json().enqueued).toBe(0);
  expect((await enqueueRemoteBatchTracks(env.db, { trackIds: [preset.id] })).enqueued).toBe(0);
  await track('walmart', 1);
  expect(await query('SELECT FROM weekly_tasks')).toHaveLength(1);
  await track('amazon', 1);
  const active = await claim();
  await track('ebay', 1);
  expect((await post('ingest', snap(await claim()))).statusCode).toBe(200);
  expect((await admin('maintenance/purge', { confirm: '清空采集数据' })).statusCode).toBe(200);
  for (const table of ['products', 'observations', 'run_ranks'])
    expect(await query('SELECT FROM ' + table)).toHaveLength(2);
  expect(await query('SELECT FROM product_daily')).toHaveLength(1);
  expect(await query('SELECT FROM runs')).toHaveLength(1);
  expect(await query('SELECT FROM weekly_tasks')).toHaveLength(2);
  expect((await post('heartbeat', key(active))).statusCode).toBe(200);
  await recomputeProduct(env.db, product.id, DEFAULT_SETTINGS, 'UTC');
  expect(
    (
      await query('SELECT best_rank,best_natural_rank,in_top,score,sales_7d FROM products WHERE id=$1', [
        product.id,
      ])
    )[0],
  ).toEqual(before);
});

it.each([4, 11])('AC7 compares to a successful run %i days earlier and identifies new entries', async (gap) => {
  const id = await track('amazon', 2);
  const t = await claim();
  expect((await post('ingest', snap(t))).statusCode).toBe(200);
  const [old] = await query(
    `INSERT INTO runs(track_id,platform,site,status,target_count,leased_at,finished_at,lease_expires_at)
 VALUES($1,'amazon','US','succeeded',30,now()-$2::int*interval '1 day',now()-$2::int*interval '1 day',now()) RETURNING id`,
    [id, gap],
  );
  const products = await query('SELECT id FROM products ORDER BY external_id');
  await query(
    'INSERT INTO run_ranks(run_id,track_id,rank_date,product_id,rank,sponsored) VALUES($1,$2,current_date-$3::int,$4,9,false)',
    [old.id, id, gap, products[0].id],
  );
  await query("UPDATE observations SET sold=120,sold_precision='exact' WHERE product_id=$1", [products[0].id]);
  await query(
    `INSERT INTO observations(product_id,run_id,observed_at,obs_date,source,depth,sold,sold_precision)
    VALUES($1,$2,now()-$3::int*interval '1 day',current_date-$3::int,'dom','list',80,'exact')`,
    [products[0].id, old.id, gap],
  );
  for (const p of products) await recomputeProduct(env.db, p.id, DEFAULT_SETTINGS, 'UTC');
  expect(
    (await query('SELECT sales_7d_precision FROM products WHERE id=$1', [products[0].id]))[0].sales_7d_precision,
  ).toBe('approx');
  expect(
    await query('SELECT rank_interval_days,rank_delta_7d,rank_new_entry FROM products ORDER BY external_id'),
  ).toEqual([
    { rank_interval_days: gap, rank_delta_7d: 8, rank_new_entry: false },
    { rank_interval_days: gap, rank_delta_7d: 29, rank_new_entry: true },
  ]);
});

it('AC8 hub mode leaves only central jobs scheduled', async () => {
  vi.useFakeTimers();
  const stop = startJobs(env.db, {
    ...env.config,
    disableLocalScraper: true,
    translatorUrl: 'https://example.invalid',
  });
  try {
    expect(vi.getTimerCount()).toBe(5);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it('AC5 runs the opt-in CLI against the real queue and sends platform exclusions', async () => {
  await track('ebay', 1);
  await track('mercadolibre', 1, 'list', 'agent', 'MX');
  const engine = await import('../src/scraper/patchrightEngine');
  const collect = vi.spyOn(engine, 'runPatchrightScrape').mockImplementation(async () => ({
    items: makeItems(1),
    source: 'dom',
    pages: 1,
    reason: 'target_reached',
    message: null,
  }));
  const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
  const exclusions: string[][] = [];
  env.app.server.on('request', (req) => {
    if (req.url !== '/api/weekly/agent/claim') return;
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => exclusions.push(JSON.parse(body).excludePlatforms ?? []));
  });
  vi.stubEnv('WEEKLY_AGENT_DRAIN', 'true');
  vi.stubEnv('WORKER_PACE_SEC', '8');
  vi.stubEnv('WEEKLY_AGENT_TOKEN', tokens.agent);
  vi.stubEnv('WORKER_TOKEN', '');
  vi.stubEnv('WORKER_HUB_URL', hub);
  vi.stubEnv('WORKER_PROXY_MAP', '{"MX":null,"*":null}');
  try {
    await import('../src/workerCli');
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith('[weekly]', 'drain-complete'), { timeout: 18000 });
    expect(collect).toHaveBeenCalledTimes(2);
    expect(exclusions).toContainEqual(['ebay']);
    expect(exclusions.at(-1)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    logged.mockRestore();
    collect.mockRestore();
  }
}, 25000);

it('AC4/5 fences restricted responses without retrying through a second market', async () => {
  await track('amazon', 1);
  await track('amazon', 1);
  const blocked = vi.fn(async () => ({
    items: makeItems(1),
    source: 'dom' as const,
    pages: 1,
    reason: 'blocked' as const,
    httpStatus: 403 as const,
    message: null,
  }));
  expect(await runWeeklyAgentDrain(hub, tokens.agent, blocked)).toBe('drain-paused');
  expect(blocked).toHaveBeenCalledTimes(1);
  expect((await query("SELECT last_error_code FROM weekly_tasks WHERE outcome='failed'"))[0].last_error_code).toBe(
    'http_403',
  );
  expect(await query('SELECT FROM runs')).toHaveLength(0);
});

it('AC7 preserves a leased legacy market and refuses reassignment until completion', async () => {
  const id = await track('amazon');
  await query('UPDATE tracks SET weekly_executor=NULL,weekly_worker=NULL WHERE id=$1', [id]);
  await query(
    "INSERT INTO runs(track_id,platform,site,status,target_count,lease_expires_at) VALUES($1,'amazon','US','leased',30,now()+interval '5 minutes')",
    [id],
  );
  expect(
    (await admin('weekly/tracks/assign', { platform: 'amazon', site: 'US', executor: 'agent', worker: 'agent' }))
      .statusCode,
  ).toBe(409);
  expect((await admin('maintenance/purge', { confirm: '清空采集数据' })).statusCode).toBe(200);
  expect(await query('SELECT status,cancel_requested FROM runs')).toEqual([
    { status: 'leased', cancel_requested: false },
  ]);
});
