import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { createPool } from '../src/db';
import { planWeek } from '../src/weekly';
import { runWeeklyAgentDrain } from '../src/weeklyAgent';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
const token = randomBytes(32).toString('hex');
const worker = { id: 'agent', executor: 'agent', sha256: createHash('sha256').update(token).digest('hex') };
const headers = { authorization: 'Bearer ' + token };
const web = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
const post = (action: string, payload: object = {}, app = env.app) => app.inject({
  method: 'POST', url: '/api/weekly/agent/' + action, headers, payload,
});
const admin = (action: string, payload?: object) => env.app.inject({
  method: payload ? 'POST' : 'GET', url: '/api/weekly/' + action, headers: web(), payload,
});
const claim = async () => (await post('claim')).json().task;
const key = (t: any) => ({ runId: t.runId, trackId: t.trackId, weekStart: t.weekStart, leaseId: t.leaseId });
async function addTrack(site = 'MX') {
  await env.db.query(
    `INSERT INTO tracks(platform,site,name,url,target_count,weekly_size,weekly_executor,weekly_worker)
     VALUES('mercadolibre',$1,'fixture',$2,10,1,'agent','agent')`,
    [site, 'https://example.invalid/' + randomUUID()],
  );
  await planWeek(env.db, 'UTC');
}
beforeEach(async () => {
  env = await setupTestEnv({ weeklyEnabled: true, weeklyWorkers: JSON.stringify([worker]), timeZone: 'UTC' });
  await addTrack();
  await addTrack();
});
afterEach(async () => { await env?.close(); });

it.each([403, 429] as const)('signals %i even on the last claim, and a fresh hub cannot issue another lease', async (code) => {
  const url = await env.app.listen({ host: 'localhost', port: 0 });
  const hub = 'http://localhost:' + new URL(url).port;
  const blocked = vi.fn(async () => ({
    items: [], source: 'dom' as const, pages: 1, reason: 'blocked' as const, httpStatus: code, message: null,
  }));
  expect(await runWeeklyAgentDrain(hub, token, blocked, { limit: 1 })).toBe('drain-paused');
  const otherDb = createPool(env.config.databaseUrl);
  const other = await buildApp({ db: otherDb, config: env.config });
  try {
    expect((await post('claim', {}, other)).json()).toMatchObject({ task: null, paused: true });
    expect(await runWeeklyAgentDrain(hub, token, blocked, { limit: 1 })).toBe('drain-paused');
    expect(blocked).toHaveBeenCalledTimes(1);
  } finally {
    await other.close();
    await otherDb.end();
  }
});

it('persists a challenge across a new week, without blocking BR or allowing a stale resume', async () => {
  const t = await claim();
  const failure = { ...key(t), reasonCode: 'challenge' };
  expect((await post('fail', failure)).statusCode).toBe(200);
  expect((await post('fail', failure)).statusCode).toBe(200);
  const state = (await admin('status')).json();
  expect(state.counts).toMatchObject({ failed: 1, paused: 1 });
  expect(state.pausedMarkets).toHaveLength(1);
  const pause = state.pausedMarkets[0];
  expect(pause).toMatchObject({ platform: 'mercadolibre', site: 'MX', reasonCode: 'challenge', retryAt: null });
  expect((await admin('tasks/' + t.runId + '/retry', {})).statusCode).toBe(409);
  await env.db.query('UPDATE weekly_tasks SET week_start=week_start-7');
  await addTrack('BR');
  expect((await claim()).spec.site).toBe('BR');
  expect(await claim()).toBeNull();
  const resume = { platform: 'mercadolibre', site: 'MX', pauseId: pause.pauseId, confirm: true };
  expect((await env.app.inject({ method: 'POST', url: '/api/weekly/markets/resume', payload: resume })).statusCode).toBe(401);
  expect((await admin('markets/resume', { ...resume, pauseId: randomUUID() })).statusCode).toBe(409);
  expect(await claim()).toBeNull();
  expect((await admin('markets/resume', resume)).statusCode).toBe(200);
  expect((await claim()).spec.site).toBe('MX');
  expect((await admin('status')).json().pausedMarkets).toEqual([]);
});

it('fences other outstanding leases in a restricted market, including late publication', async () => {
  const a = await claim(), b = await claim();
  expect((await post('fail', { ...key(a), reasonCode: 'http_403' })).statusCode).toBe(200);
  expect((await post('heartbeat', key(b))).statusCode).toBe(409);
  const data = { ...key(b), platform: b.spec.platform, site: b.spec.site, pageUrl: b.spec.url,
    complete: true, source: 'dom', items: [obs('old', 1, 0)] };
  expect((await post('ingest', data)).statusCode).toBe(409);
  expect((await env.db.query('SELECT FROM products')).rowCount).toBe(0);
  const pause = (await admin('status')).json().pausedMarkets[0];
  expect((await admin('markets/resume', {
    platform: pause.platform, site: pause.site, pauseId: pause.pauseId, confirm: true,
  })).statusCode).toBe(409);
});

it('enforces Retry-After on the whole market and never lets a reset shorten it', async () => {
  const t = await claim();
  expect((await post('fail', { ...key(t), reasonCode: 'http_429', retryAfterSeconds: 5200 })).json().retrying).toBe(true);
  expect(await claim()).toBeNull();
  const pause = (await admin('status')).json().pausedMarkets[0];
  expect(Date.parse(pause.retryAt) - Date.now()).toBeGreaterThan(5_190_000);
  expect((await admin('markets/resume', {
    platform: pause.platform, site: pause.site, pauseId: pause.pauseId, confirm: true,
  })).statusCode).toBe(409);
  expect((await admin('tasks/' + t.runId + '/retry', {})).statusCode).toBe(409);
  await env.db.query(`UPDATE settings SET value=jsonb_set(value,'{retryAt}',to_jsonb(now()-interval '1 second'))
    WHERE key LIKE 'weekly.pause.%'`);
  expect((await claim()).trackId).not.toBe(t.trackId);
});

it('keeps a restricted market closed to legacy leases, passive writes and default cleanup during a switch', async () => {
  const { completeScrapeRun } = await import('../src/services/runs');
  await completeScrapeRun(env.db, { platform: 'mercadolibre', site: 'MX', items: [obs('existing', 1, 0)] }, 'UTC');
  const a = await claim();
  expect((await post('fail', { ...key(a), reasonCode: 'http_403' })).statusCode).toBe(200);
  const cfg = await env.app.inject({ method: 'PUT', url: '/api/scraper/config', headers: web(),
    payload: { autoSchedule: true, engine: 'remote_worker' } });
  await env.db.query("UPDATE tracks SET weekly_executor=NULL,weekly_worker=NULL,weekly_size=NULL");
  const lease = await env.app.inject({ method: 'POST', url: '/api/worker/lease',
    headers: { authorization: 'Bearer ' + cfg.json().hubWorkerToken },
    payload: { workerId: 'test-old', workerLabel: 'test' } });
  expect(lease.json().leased).toBe(false);
  await expect(completeScrapeRun(env.db, {
    platform: 'mercadolibre', site: 'MX', items: [obs('unexpected', 1, 0)],
  }, 'UTC')).rejects.toMatchObject({ statusCode: 409 });
  const purge = await env.app.inject({method: 'POST', url: '/api/maintenance/purge', headers: web(),
    payload: { confirm: '清空采集数据' } });
  expect(purge.statusCode).toBe(200);
  expect((await env.db.query('SELECT external_id FROM products')).rows).toEqual([{ external_id: 'existing' }]);
});

it('persists a stricter 403 received while a concurrent worker has just started a timed 429 pause', async () => {
  const url = await env.app.listen({ host: 'localhost', port: 0 });
  const a = await claim();
  const status = await runWeeklyAgentDrain('http://localhost:' + new URL(url).port, token, async () => {
    const timed = await post('fail', { ...key(a), reasonCode: 'http_429', retryAfterSeconds: 3600 });
    expect(timed.json().retrying).toBe(true);
    return { items: [], reason: 'blocked', source: 'dom', pages: 1, message: null, httpStatus: 403 };
  }, { limit: 1 });
  expect(status).toBe('drain-paused');
  expect((await admin('status')).json().pausedMarkets).toMatchObject([
    { platform: 'mercadolibre', site: 'MX', reasonCode: 'http_403', retryAt: null },
  ]);
});

it('continues an independent site during the same drain, while never collecting a second blocked page', async () => {
  const url = await env.app.listen({ host: 'localhost', port: 0 });
  await addTrack('BR');
  let time = 0;
  const sites: string[] = [];
  const result = await runWeeklyAgentDrain('http://localhost:' + new URL(url).port, token, async (input) => {
    sites.push(input.site);
    return input.site === 'MX'
      ? { items: [], reason: 'blocked', source: 'dom', pages: 1, message: null, httpStatus: 403 }
      : { items: [obs('legitimate', 1, 0)], reason: 'target_reached', source: 'dom', pages: 1, message: null };
  }, { limit: 3, pace: 8, now: () => time, sleep: async (ms) => { time += ms; } });
  expect(result).toBe('drain-paused');
  expect(sites).toEqual(['MX', 'BR']);
  expect(time).toBeGreaterThanOrEqual(8000);
});

it('protects the original held market and receipts after the last track is reassigned to another site', async () => {
  const a = await claim();
  expect((await post('ingest', { ...key(a), platform: a.spec.platform, site: a.spec.site, pageUrl: a.spec.url,
    complete: true, source: 'dom', items: [obs('original-mx', 1, 0)] })).statusCode).toBe(200);
  const other = await claim();
  expect((await post('fail', { ...key(other), reasonCode: 'challenge' })).statusCode).toBe(200);
  await env.db.query("UPDATE tracks SET site='BR'");
  const purge = await env.app.inject({ method: 'POST', url: '/api/maintenance/purge', headers: web(),
    payload: { confirm: '清空采集数据' } });
  expect(purge.statusCode).toBe(200);
  for (const table of ['products','observations','run_ranks','runs']) {
    expect((await env.db.query('SELECT FROM ' + table)).rowCount).toBe(1);
  }
  expect((await env.db.query('SELECT FROM weekly_tasks')).rowCount).toBe(2);
});
