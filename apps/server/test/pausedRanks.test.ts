import { afterEach, beforeEach, expect, it } from 'vitest';
import { completeScrapeRun } from '../src/services/runs';
import { processMetricQueue, recomputeProduct } from '../src/services/metrics';
import { DEFAULT_SETTINGS } from '../src/services/settings';
import { obs, setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv, track: number;
const ids = Array.from({ length: 10 }, (_, i) => 'item-' + i);
const drain = () => processMetricQueue(env.db, DEFAULT_SETTINGS, 'UTC', 100);
async function publish(items: string[], trackId = track) {
  const run = await completeScrapeRun(env.db, {
    trackId, items: items.map((id, i) => obs(id, 1, i, { sponsored: i === 3 })),
  }, 'UTC');
  expect(run.status).toBe(items.length === 10 ? 'succeeded' : 'partial');
  return run.runId;
}
async function product(id: string) {
  const res = await env.app.inject({ url: '/api/products?view=all', headers: { cookie: env.cookie } });
  expect(res.statusCode).toBe(200);
  return res.json().items.find((p: { externalId: string }) => p.externalId === id);
}
beforeEach(async () => {
  env = await setupTestEnv({ timeZone: 'UTC' });
  track = (await env.db.query(
    "INSERT INTO tracks(platform,site,name,url,target_count) VALUES('walmart','US','fixture','https://example.invalid/a',10) RETURNING id",
  )).rows[0].id;
  await publish(ids);
  await drain();
});
afterEach(async () => { await env?.close(); });

it('keeps the successful rank and daily history when a later partial list put the same item first', async () => {
  const archive = await product('item-9');
  expect(archive).toMatchObject({ inTop: true, rank: { best: 10, natural: 9 } });
  await publish(['item-9', 'partial-only']);
  const daily = () => env.db.query('SELECT * FROM product_daily WHERE product_id=$1 ORDER BY day', [archive.id]);
  const before = await daily();
  expect(before.rowCount).toBeGreaterThan(0);
  env.config.pausedTargets = ['walmart:US'];
  await drain();
  expect(await product('item-9')).toMatchObject({
    inTop: true, rank: { best: 10, natural: 9 }, score: archive.score, sales7d: archive.sales7d,
  });
  expect(await product('partial-only')).toMatchObject({ inTop: false, rank: null });
  expect((await daily()).rows).toEqual(before.rows);
});

it('applies a queued drop even if the prior product metrics were newer than its own last observation', async () => {
  const prior = await product('item-0');
  expect(prior.inTop).toBe(true);
  await publish([...ids.slice(1), 'replacement']);
  env.config.pausedTargets = ['WALMART'];
  expect(await drain()).toBeGreaterThan(0);
  expect(await product('item-0')).toMatchObject({ inTop: false, rank: { best: 1 }, score: prior.score });
  expect(await product('replacement')).toMatchObject({ inTop: true, rank: { best: 10 } });
});

it('uses the most recent complete run on a given day and prefers membership on a second track', async () => {
  const other = (await env.db.query(
    "INSERT INTO tracks(platform,site,name,url,target_count) VALUES('walmart','US','second','https://example.invalid/b',10) RETURNING id",
  )).rows[0].id;
  await publish([...ids.slice(1), 'replacement']);
  await publish([...ids.slice(1), 'item-0'], other);
  env.config.pausedTargets = ['walmart:us'];
  await drain();
  expect(await product('item-0')).toMatchObject({ inTop: true, rank: { best: 10, trackId: other } });
  expect(await product('item-1')).toMatchObject({ inTop: true, rank: { best: 1 } });
});

it('retains the last successful appearance despite a partial report many weeks later', async () => {
  await env.db.query("UPDATE runs SET leased_at=now()-interval '100 days',finished_at=now()-interval '100 days'");
  await env.db.query('UPDATE run_ranks SET rank_date=current_date-100');
  await publish(['item-9']);
  const p = await product('item-9');
  env.config.pausedTargets = ['walmart:US'];
  await recomputeProduct(env.db, p.id, DEFAULT_SETTINGS, 'UTC');
  expect(await product('item-9')).toMatchObject({ inTop: true, rank: { best: 10 } });
});

it('uses successful entries in the paused product chart and track count while retaining raw evidence', async () => {
  const p = await product('item-9');
  await publish(['item-9', 'partial-only']);
  env.config.pausedTargets = ['walmart:us'];
  await drain();
  const headers = { cookie: env.cookie };
  const detail = (await env.app.inject({ url: '/api/products/' + p.id, headers })).json();
  expect(detail.ranks).toMatchObject([{ rank: 10, naturalRank: 9 }]);
  expect(detail.observations).toHaveLength(2);
  const tr = (await env.app.inject({ url: '/api/tracks/' + track, headers })).json();
  expect(tr.productCount).toBe(10);
  expect(tr.lastRun.status).toBe('partial');
  expect((await env.db.query('SELECT FROM run_ranks')).rowCount).toBe(12);
});
