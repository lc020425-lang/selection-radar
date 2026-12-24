import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
const market = { platform: 'walmart' as const, site: 'US', pageUrl: 'https://example.invalid/archive', source: 'dom' as const };
const items = [obs('archived', 1, 0, { price: { amount: 99, currency: 'USD' } })];
const web = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
async function legacy(action: string, payload: object) {
  const cfg = await env.app.inject({ url: '/api/scraper/config', headers: web() });
  return env.app.inject({
    method: 'POST', url: '/api/worker/' + action, payload,
    headers: { authorization: 'Bearer ' + cfg.json().hubWorkerToken },
  });
}
async function track() {
  const { rows } = await env.db.query(
    "INSERT INTO tracks(platform,site,name,url,target_count) VALUES('walmart','US','fixture',$1,10) RETURNING id",
    [market.pageUrl],
  );
  return rows[0].id as number;
}
async function report(action: string, runId: string, trackId: number, site = 'US') {
  return legacy(action, action === 'progress'
    ? { runId, state: 'collecting', page: 1, scrolls: 1, observed: 1, message: 'fixture', batchItems: { ...market, site, items } }
    : { runId, trackId, ...market, site, pages: 1, reason: 'target_reached', message: null, remainingItems: items,
        workerNodeSummary: 'late fixture', exitLabel: 'test' });
}
beforeEach(async () => { env = await setupTestEnv({ timeZone: 'UTC', trustProxy: true }); });
afterEach(async () => { await env?.close(); });

describe.each(['progress', 'finish'])('legacy worker %s', (action) => {
  it.each(['paused', 'expired', 'wrong-site', 'closed', 'weekly'])('rejects %s reports before writing any items or metadata', async (cause) => {
    const id = await track();
    const { rows } = await env.db.query(
      `INSERT INTO runs(track_id, platform, site, status, target_count, lease_expires_at)
       VALUES ($1, 'walmart','US','leased',10,now()+interval '5 minutes') RETURNING id`, [id],
    );
    if (cause === 'paused') env.config.pausedTargets = ['walmart:US'];
    if (cause === 'expired') await env.db.query("UPDATE runs SET lease_expires_at=now()-interval '1 second'");
    if (cause === 'closed') await env.db.query("UPDATE runs SET status='cancelled'");
    if (cause === 'weekly') await env.db.query("UPDATE tracks SET weekly_executor='agent',weekly_worker='lab'");
    const before = await env.db.query('SELECT * FROM runs');
    const response = await report(action, rows[0].id, id, cause === 'wrong-site' ? 'CA' : 'US');
    expect([403, 409]).toContain(response.statusCode);
    expect((await env.db.query('SELECT * FROM runs')).rows).toEqual(before.rows);
    expect((await env.db.query('SELECT FROM products')).rowCount).toBe(0);
    expect((await env.db.query('SELECT FROM observations')).rowCount).toBe(0);
  });

  it('rejects a delayed report without changing a paused snapshot or its completed run', async () => {
    const id = await track();
    const result = await completeScrapeRun(env.db, {
      trackId: id,
      items: Array.from({ length: 10 }, (_, i) => obs(i ? 'item' + i : 'archived', 1, i)),
    }, 'UTC');
    expect(result.status).toBe('succeeded');
    await env.db.query('UPDATE tracks SET enabled=false WHERE id=$1', [id]);
    await env.db.query('DELETE FROM metric_queue');
    env.config.pausedTargets = ['WALMART:us'];
    const snapshot = async () => (await env.db.query(
      `SELECT p.price, p.last_seen_at, r.status, r.bit_profile_name, r.exit_ip,
       (SELECT count(*) FROM observations) AS observations, (SELECT count(*) FROM run_ranks) AS ranks,
       (SELECT count(*) FROM metric_queue) AS queued FROM products p CROSS JOIN runs r WHERE p.external_id='archived'`,
    )).rows;
    const before = await snapshot();
    expect(before[0]).toMatchObject({ price: 10, observations: 10, ranks: 10, queued: 0 });
    const res = await report(action, result.runId!, id);
    expect(await snapshot()).toEqual(before);
    expect(res.statusCode).toBe(409);
  });
});

it('keeps the legacy remote queue and old report routes closed in hub mode even with stored auto scheduling', async () => {
  const id = await track();
  const cfg = await env.app.inject({
    method: 'PUT', url: '/api/scraper/config', headers: web(),
    payload: { engine: 'remote_worker', autoSchedule: true },
  });
  expect(cfg.statusCode).toBe(200);
  env.config.disableLocalScraper = true;
  for (const action of ['lease', 'progress', 'finish', 'gate', 'heartbeat']) {
    const res = await env.app.inject({
      method: 'POST', url: '/api/worker/' + action,
      headers: { authorization: 'Bearer ' + cfg.json().hubWorkerToken },
      payload: { workerId: 'legacy', workerLabel: 'fixture' },
    });
    expect(res.statusCode).toBe(403);
  }
  for (const path of [id + '/run-now', 'run-batch', 'resume-paused']) {
    const res = await env.app.inject({ method: 'POST', url: '/api/tracks/' + path, payload: {}, headers: web() });
    expect(res.statusCode).toBe(409);
  }
  expect((await env.app.inject({ url: '/api/scraper/config', headers: web() })).json().hubWorkerToken).toBe('');
  expect((await env.db.query('SELECT FROM runs')).rowCount).toBe(0);
});

it('forbids browser-only account actions on a hub before opening a profile', async () => {
  env.config.disableLocalScraper = true;
  for (const path of ['login-session','import-cookies']) {
    const res = await env.app.inject({
      method: 'POST', url: '/api/accounts/1/' + path, headers: web(), payload: {},
    });
    expect(res.statusCode).toBe(403);
  }
});
