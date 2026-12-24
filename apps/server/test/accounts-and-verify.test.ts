import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestEnv, type TestEnv } from './helpers';

let env: TestEnv;
let tmpProfilesDir: string;
let localWebServer: Server;
let localWebPort = 0;

const adminHeaders = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });

beforeAll(async () => {
  tmpProfilesDir = mkdtempSync(path.join(os.tmpdir(), 'radar-acct-test-'));
  process.env.SCRAPER_PROFILES_DIR = tmpProfilesDir;

  localWebServer = createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': 'local_test_sess=ok123; Path=/',
    });
    res.end('<html><head><title>Local Login Mock</title></head><body><input id="email" /><button>Login</button></body></html>');
  });
  await new Promise<void>((resolve) => {
    localWebServer.listen(0, '127.0.0.1', () => {
      const addr = localWebServer.address();
      if (addr && typeof addr === 'object') localWebPort = addr.port;
      resolve();
    });
  });

  env = await setupTestEnv();
});

afterAll(async () => {
  await env?.close();
  await new Promise<void>((resolve) => localWebServer.close(() => resolve()));
  rmSync(tmpProfilesDir, { recursive: true, force: true });
});

describe('platform buyer account pool, cookie import & interactive browser session', () => {
  let accountId: number;

  it('creates a platform buyer account, binds it to a track, and hides account details from regular users', async () => {
    const createRes = await env.app.inject({
      method: 'POST',
      url: '/api/accounts',
      headers: adminHeaders(),
      payload: {
        platform: 'temu',
        site: 'US',
        label: 'Temu 美区买家 01',
        accountHint: 'buyer01@example.com',
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json()).toMatchObject({
      platform: 'temu',
      site: 'US',
      label: 'Temu 美区买家 01',
      accountHint: 'buyer01@example.com',
      loginState: 'unverified',
      enabled: true,
    });
    accountId = createRes.json().id;

    const trackRes = await env.app.inject({
      method: 'POST',
      url: '/api/tracks',
      headers: adminHeaders(),
      payload: {
        kind: 'shop',
        platform: 'temu',
        name: 'Temu 测试店铺',
        url: '634418219283',
        accountId,
      },
    });
    expect(trackRes.statusCode).toBe(201);
    expect(trackRes.json()).toMatchObject({
      accountId,
      accountName: 'Temu 美区买家 01',
    });

    // Regular user cannot access /api/accounts and sees stripped accountId on /api/tracks
    await env.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminHeaders(),
      payload: { username: 'buyer_viewer', password: 'viewerPassword123', role: 'user' },
    });
    const loginUser = await env.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'buyer_viewer', password: 'viewerPassword123' },
    });
    const userCookie = (loginUser.headers['set-cookie'] as string).split(';')[0]!;
    const userHeaders = { cookie: userCookie, 'x-radar-client': 'web' };

    const forbiddenAccounts = await env.app.inject({ method: 'GET', url: '/api/accounts', headers: userHeaders });
    expect(forbiddenAccounts.statusCode).toBe(403);

    const userTracks = await env.app.inject({ method: 'GET', url: '/api/tracks', headers: userHeaders });
    expect(userTracks.statusCode).toBe(200);
    expect(userTracks.json()[0]).toMatchObject({ accountId: null, accountName: null });
  });

  it('imports Cookie-Editor JSON into persistent Chromium profile and activates logged_in state', async () => {
    const cookiesJson = JSON.stringify([
      { name: 'AccessToken', value: 'temu_tok_abc123', domain: '.temu.com', path: '/', secure: true },
      { name: 'region_code', value: 'US', domain: '.temu.com', path: '/' },
    ]);

    const impRes = await env.app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/import-cookies`,
      headers: adminHeaders(),
      payload: { cookiesRaw: cookiesJson },
    });
    expect(impRes.statusCode).toBe(200);
    expect(impRes.json().importedCount).toBe(2);
    expect(impRes.json().account).toMatchObject({
      id: accountId,
      loginState: 'logged_in',
    });
    expect(impRes.json().account.cookieCount).toBeGreaterThanOrEqual(2);
  }, 25_000);

  it('launches an interactive browser session, streams JPEG frames, accepts actions, and saves login state', async () => {
    // Enable headless in test DB so CI/test runs cleanly without flashing multiple windows
    await env.app.inject({
      method: 'PUT',
      url: '/api/scraper/config',
      headers: adminHeaders(),
      payload: { headless: true, manualIntervention: true, manualTimeoutSec: 120 },
    });

    const startRes = await env.app.inject({
      method: 'POST',
      url: `/api/accounts/${accountId}/login-session`,
      headers: adminHeaders(),
    });
    expect(startRes.statusCode).toBe(200);
    const sessionId = startRes.json().session.sessionId as string;
    expect(sessionId).toBeTruthy();

    // Navigate the interactive session to our fast local test server & type into input
    const gotoRes = await env.app.inject({
      method: 'POST',
      url: `/api/scraper/sessions/${sessionId}/action`,
      headers: adminHeaders(),
      payload: { kind: 'goto', url: `http://127.0.0.1:${localWebPort}/login` },
    });
    expect(gotoRes.statusCode).toBe(200);
    expect(gotoRes.json().jpegBase64).toBeTruthy();
    expect(gotoRes.json().session.currentUrl).toContain(`127.0.0.1:${localWebPort}`);

    const finishRes = await env.app.inject({
      method: 'POST',
      url: `/api/scraper/sessions/${sessionId}/finish-login`,
      headers: adminHeaders(),
      payload: { saveLogin: true },
    });
    expect(finishRes.statusCode).toBe(200);
    expect(finishRes.json().account).toMatchObject({
      id: accountId,
      loginState: 'logged_in',
      status: 'idle',
    });
  }, 35_000);
});
