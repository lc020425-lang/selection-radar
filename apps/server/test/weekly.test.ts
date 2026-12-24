import { request } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { it, beforeAll, afterAll, expect } from 'vitest';
import { setupTestEnv, obs, type TestEnv } from './helpers';
import { planWeek } from '../src/weekly';

let env: TestEnv;
const keys = ['agent', 'yingdao', 'other'].map((id) => ({
  id,
  executor: id === 'agent' ? 'agent' : 'yingdao',
  secret: randomBytes(32).toString('hex'),
}));
const post = (path: string, payload: object = {}, index = 1) =>
  env.app.inject({
    method: 'POST',
    url: '/api/weekly/' + path,
    payload,
    headers: {
      'x-radar-client': 'worker',
      cookie: env.cookie,
      authorization: 'Bearer ' + (keys[index]?.secret ?? 'bad'),
    },
  });
const plan = () => planWeek(env.db, env.config.timeZone);
const claim = () => post('yingdao/claim');
const url = 'https://example.invalid/list';
beforeAll(async () => {
  env = await setupTestEnv({
    weeklyEnabled: true,
    trustProxy: false,
    weeklyWorkers: JSON.stringify(
      keys.map(({ secret, ...worker }) => ({
        ...worker,
        sha256: createHash('sha256').update(secret).digest('hex'),
      })),
    ),
  });
  await env.db.query(
    `INSERT INTO tracks(platform,site,name,url,target_count,weekly_worker,weekly_executor,weekly_size) VALUES
 ('walmart','US','A',$1,10,'yingdao','yingdao',2),
 ('walmart','US','B',$2,10,'agent','agent',NULL)`,
    [url, url + '2'],
  );
  await Promise.all([plan(), plan()]);
});
afterAll(async () => {
  await env?.close();
});

it('plans once and scopes identity independently of cookies and local worker headers', async () => {
  expect((await env.db.query('SELECT * FROM weekly_tasks')).rows).toHaveLength(2);
  expect((await post('yingdao/claim', {}, -1)).statusCode).toBe(401);
  expect((await post('yingdao/claim', {}, 0)).statusCode).toBe(403);
  expect((await post('yingdao/claim', {}, 2)).json()).toEqual({ task: null });
  expect(
    (
      await env.app.inject({
        method: 'POST',
        url: '/api/weekly/yingdao/ingest',
        headers: { cookie: env.cookie, 'x-radar-client': 'worker' },
        payload: {},
      })
    ).statusCode,
  ).toBe(401);
});
it('routes agent independently and refuses an unplanned short list', async () => {
  const { task } = (await post('agent/claim', {}, 0)).json();
  expect(task.spec.url).toBe(url + '2');
  const { spec, expiresAt, collector, ...lease } = task;
  const body = {
    ...lease,
    complete: true,
    source: 'dom',
    platform: 'walmart',
    site: 'US',
    pageUrl: spec.url,
    items: [obs('x', 1, 0)],
  };
  expect((await post('agent/ingest', body, 0)).statusCode).toBe(400);
  expect(
    (await post('agent/ingest', { ...body, items: Array.from({ length: 10 }, (_, i) => obs('a' + i, 1, i)) }, 0))
      .statusCode,
  ).toBe(200);
});
it('fences expired leases, validates the staged snapshot and publishes once under contention', async () => {
  const claims = await Promise.all([claim(), claim(), claim()]);
  const tasks = claims.map((r) => r.json().task).filter(Boolean);
  expect(tasks).toHaveLength(1);
  const { spec, expiresAt, ...old } = tasks[0];
  expect(spec.expected).toBe(2);
  expect((await post('yingdao/heartbeat', old)).statusCode).toBe(200);
  await env.db.query("UPDATE weekly_tasks SET expires_at=now()-interval '1 second' WHERE run_id=$1", [old.runId]);
  expect((await post('yingdao/heartbeat', old)).statusCode).toBe(409);
  const { task } = (await claim()).json();
  expect(task.runId).toBe(old.runId);
  expect(task.leaseId).not.toBe(old.leaseId);
  const lease = { ...old, leaseId: task.leaseId };
  const a = obs('first', 1, 0),
    b = obs('second', 1, 1);
  const body = {
    ...lease,
    complete: true,
    source: 'dom',
    platform: 'walmart',
    site: 'US',
    pageUrl: url,
    items: [a, b],
  };
  for (const edit of [old, { trackId: 999 }, { weekStart: '2000-01-03' }, { runId: task.leaseId }]) {
    expect((await post('yingdao/ingest', { ...body, ...edit })).statusCode).toBe(409);
  }
  expect((await post('yingdao/ingest', body, 2)).statusCode).toBe(409);
  for (const edit of [
    { items: [a] },
    { complete: false },
    { items: [a, a] },
    { items: [obs('second', 2, 0), obs('third', 2, 1)] },
    { items: [a, { ...b, position: a.position }] },
    { items: [a, { ...b, title: ' ' }] },
    { site: 'GB' },
    { platform: 'amazon' },
    { pageUrl: url + '2' },
    { worker: 'other' },
    { items: [a, { ...b, url: 'javascript:void(0)' }] },
  ]) {
    expect((await post('yingdao/ingest', { ...body, ...edit })).statusCode).toBe(400);
  }
  const legacy = await env.app.inject({
    method: 'POST',
    url: '/api/worker/progress',
    headers: { 'x-radar-client': 'worker' },
    payload: lease,
  });
  expect(legacy.statusCode).toBe(403);
  const results = await Promise.all([post('yingdao/ingest', body), post('yingdao/ingest', body)]);
  expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  expect((await post('yingdao/ingest', { ...body, source: 'api' })).statusCode).toBe(409);
  expect((await env.db.query('SELECT FROM observations WHERE run_id=$1', [old.runId])).rows).toHaveLength(2);
  expect((await env.db.query('SELECT FROM run_ranks WHERE run_id=$1', [old.runId])).rows).toHaveLength(2);
});
it('rolls back products and observations on late rank failure and preserves previous success on fail', async () => {
  const prior = (await env.db.query("SELECT outcome FROM weekly_tasks WHERE executor='yingdao'")).rows[0];
  if (!prior.outcome) {
    const { spec, expiresAt, ...old } = (await claim()).json().task;
    expect(
      (
        await post('yingdao/ingest', {
          ...old,
          complete: true,
          source: 'dom',
          platform: 'walmart',
          site: 'US',
          pageUrl: url,
          items: [obs('first', 1, 0), obs('second', 1, 1)],
        })
      ).statusCode,
    ).toBe(200);
  }
  await env.db.query("UPDATE weekly_tasks SET week_start=week_start-7 WHERE executor='yingdao'");
  await plan();
  const { spec, expiresAt, ...lease } = (await claim()).json().task;
  await env.db.query('ALTER TABLE run_ranks ADD CONSTRAINT injected_failure CHECK(false) NOT VALID');
  const body = {
    ...lease,
    complete: true,
    source: 'dom',
    platform: 'walmart',
    site: 'US',
    pageUrl: url,
    items: [obs('first', 1, 0, { title: 'overwrite' }), obs('new', 1, 1)],
  };
  expect((await post('yingdao/ingest', body)).statusCode).toBe(500);
  await env.db.query('ALTER TABLE run_ranks DROP CONSTRAINT injected_failure');
  expect((await env.db.query("SELECT title FROM products WHERE external_id IN ('first','new')")).rows).toEqual([
    { title: 'Product first' },
  ]);
  expect((await env.db.query('SELECT FROM observations WHERE run_id=$1', [lease.runId])).rows).toHaveLength(0);
  expect((await post('yingdao/fail', lease)).statusCode).toBe(200);
  expect((await post('yingdao/ingest', body)).statusCode).toBe(409);
  expect(
    (await env.db.query('SELECT status,accepted_count FROM runs WHERE track_id=$1', [lease.trackId])).rows,
  ).toEqual([{ status: 'succeeded', accepted_count: 2 }]);
});

it('serves authenticated HTTP locally and fences changed track specifications', async () => {
  const address = await env.app.listen({ host: '::1', port: 0 });
  const send = (action: string, body: object, token?: string) =>
    new Promise<{ status: number; json: () => any }>((resolve, reject) => {
      const req = request(
        address + '/api/weekly/yingdao/' + action,
        {
          method: 'POST',
          agent: false,
          headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve({ status: res.statusCode!, json: () => JSON.parse(data) }));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  await env.db.query(
    "INSERT INTO tracks(platform,site,name,url,weekly_worker,weekly_executor) VALUES ('walmart','US','C',$1,'other','yingdao')",
    [url + '3'],
  );
  await plan();
  expect((await send('claim', {})).status).toBe(401);
  const secret = keys[2]!.secret;
  const response = await send('claim', {}, secret);
  expect(response.status).toBe(200);
  const { spec, expiresAt, ...lease } = (await response.json()).task;
  expect(spec.url).toBe(url + '3');
  expect((await send('heartbeat', lease, secret)).status).toBe(200);
  await env.db.query('UPDATE tracks SET target_count=50 WHERE id=$1', [lease.trackId]);
  expect((await send('heartbeat', lease, secret)).status).toBe(409);
});
