import { createHash, randomBytes } from 'node:crypto';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { setupTestEnv, obs, type TestEnv } from './helpers';
import { planWeek } from '../src/weekly';
import { runWeeklyAgent } from '../src/weeklyAgent';
import type { ScrapeExecutionResult } from '../src/scraper/patchrightEngine';

let env: TestEnv, hub: string;
const token = randomBytes(32).toString('hex');
const calls: string[] = [];
const complete = (): ScrapeExecutionResult => ({
  items: [obs('one', 1, 0), obs('two', 1, 1)],
  reason: 'target_reached',
  source: 'dom',
  pages: 1,
  message: null,
});
beforeEach(async () => {
  env = await setupTestEnv({
    weeklyEnabled: true,
    weeklyWorkers: JSON.stringify([
      { id: 'fixture', executor: 'agent', sha256: createHash('sha256').update(token).digest('hex') },
    ]),
  });
  const address = await env.app.listen({ host: 'localhost', port: 0 });
  hub = 'http://localhost:' + new URL(address).port;
  env.app.server.on('request', (req) => calls.push(req.url ?? ''));
});
afterEach(async () => {
  await env?.close();
});

async function prepare(name: string) {
  await env.db.query('UPDATE tracks SET enabled=false WHERE weekly_executor IS NOT NULL');
  const { rows } = await env.db.query(
    `INSERT INTO tracks(platform,site,name,url,target_count,weekly_worker,weekly_executor,weekly_size)
 VALUES ('walmart','US',$1,$2,10,'fixture','agent',2) RETURNING id`,
    [name, 'https://example.invalid/' + name],
  );
  await planWeek(env.db, env.config.timeZone);
  calls.length = 0;
  return rows[0].id;
}

it('weekly agent renews during collection and publishes one complete snapshot over HTTP', async () => {
  const track = await prepare('valid');
  let batchHook = false;
  let expected = 0;
  const status = await runWeeklyAgent(
    hub,
    token,
    async (input) => {
      batchHook = 'onBatch' in input;
      expected = input.targetCount;
      await vi.waitFor(
        () => expect(calls.filter((path) => path.endsWith('/heartbeat')).length).toBeGreaterThan(1),
        { timeout: 3000, interval: 10 },
      );
      return complete();
    },
    30,
  );
  expect(status).toBe('published');
  expect(expected).toBe(2);
  expect(batchHook).toBe(false);
  expect(calls[0]).toBe('/api/weekly/agent/claim');
  expect(calls.at(-1)).toBe('/api/weekly/agent/ingest');
  expect(calls.slice(1, -1).every((path) => path === '/api/weekly/agent/heartbeat')).toBe(true);
  expect((await env.db.query('SELECT rank FROM run_ranks WHERE track_id=$1', [track])).rows).toHaveLength(2);
  expect(await runWeeklyAgent(hub, token, async () => complete())).toBe('idle');
});

it('weekly agent retains previous ranks on partial results, unknown fields and exceptions', async () => {
  const track = await prepare('partial');
  expect(await runWeeklyAgent(hub, token, async () => complete())).toBe('published');
  const previous = await env.db.query('SELECT run_id,rank FROM run_ranks WHERE track_id=$1 ORDER BY rank', [
    track,
  ]);
  expect(previous.rows).toHaveLength(2);
  for (const [index, reason] of [
    'invalid-count-position-or-shop',
    'invalid-field: items.0.ext',
    'collector-error',
    'incomplete',
  ].entries()) {
    await env.db.query(
      'UPDATE weekly_tasks SET week_start=week_start-7*($2::int+1) WHERE track_id=$1 AND week_start=(SELECT max(week_start) FROM weekly_tasks WHERE track_id=$1)',
      [track, index],
    );
    await planWeek(env.db, env.config.timeZone);
    calls.length = 0;
    const status = await runWeeklyAgent(hub, token, async () => {
      const r = complete();
      if (index === 0) r.items.pop();
      if (index === 1) r.items[0]!.ext = { unknownProbeField: 1 };
      if (index === 2) throw Error('synthetic');
      if (index === 3) r.reason = 'blocked';
      return r;
    });
    expect(status).toBe(reason);
    expect(calls.at(-1)).toBe('/api/weekly/agent/fail');
    expect(calls.some((path) => path.endsWith('/ingest'))).toBe(false);
    expect(
      (await env.db.query('SELECT run_id,rank FROM run_ranks WHERE track_id=$1 ORDER BY rank', [track])).rows,
    ).toEqual(previous.rows);
  }
});

it('weekly agent stops on expiry or invalid credentials without switching identity or protocol', async () => {
  const track = await prepare('expiry');
  const collector = vi.fn(async () => complete());
  await expect(runWeeklyAgent(hub, randomBytes(32).toString('hex'), collector)).rejects.toThrow('401');
  expect(collector).not.toHaveBeenCalled();
  expect(calls).toEqual(['/api/weekly/agent/claim']);
  const status = await runWeeklyAgent(hub, token, async () => {
    await env.db.query("UPDATE weekly_tasks SET expires_at=now()-interval '1 minute' WHERE track_id=$1", [track]);
    return complete();
  });
  expect(status).toBe('lease-lost');
  expect(calls.every((path) => ['/api/weekly/agent/claim', '/api/weekly/agent/heartbeat'].includes(path))).toBe(
    true,
  );
  expect((await env.db.query('SELECT FROM runs WHERE track_id=$1', [track])).rowCount).toBe(0);
});

it('weekly agent CLI uses the final collector result without legacy callbacks', async () => {
  const track = await prepare('entry');
  const engine = await import('../src/scraper/patchrightEngine');
  const adapter = vi.spyOn(engine, 'runPatchrightScrape').mockResolvedValue(complete());
  const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.stubEnv('WEEKLY_AGENT_ENABLED', 'true');
  vi.stubEnv('WEEKLY_AGENT_TOKEN', token);
  vi.stubEnv('WORKER_HUB_URL', hub);
  vi.stubEnv('WORKER_TOKEN', '');
  try {
    await import('../src/workerCli');
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith('[weekly]', 'published'), { timeout: 5000 });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0]![0].onBatch).toBeUndefined();
    expect(calls.every((path) => path.startsWith('/api/weekly/agent/'))).toBe(true);
    expect((await env.db.query('SELECT FROM run_ranks WHERE track_id=$1', [track])).rowCount).toBe(2);
  } finally {
    vi.unstubAllEnvs();
    adapter.mockRestore();
    logged.mockRestore();
  }
});
