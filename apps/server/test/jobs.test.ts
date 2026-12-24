import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';
import type { Db } from '../src/db';
import { startJobs } from '../src/jobs';

it('requests a distinct advisory lock for every background job', async () => {
  const locks: number[] = [];
  // Deny all acquisitions so no job body runs or contacts external services.
  const client = {
    async query(sql: string, [id]: number[]) {
      if (sql.includes('pg_try_advisory_lock') && id !== undefined) locks.push(id);
      return { rows: [{ ok: false }] };
    },
    release() {},
  };
  const db = { connect: async () => client } as unknown as Db;
  const config = loadConfig({ weeklyEnabled: true, translatorUrl: 'https://example.invalid' });
  vi.useFakeTimers();
  const stop = startJobs(db, config);
  try {
    const scheduled = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduled).toBeGreaterThanOrEqual(7);
    expect(locks).toHaveLength(scheduled);
    expect(new Set(locks).size).toBe(locks.length);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
