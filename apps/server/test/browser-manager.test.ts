import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page } from 'patchright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HttpError } from '../src/http';
import {
  _resetBrowserManagerForTest,
  acquireProfileLock,
  cleanStaleProfileLocks,
  closeManagedWindow,
  ensureWindowVisible,
  focusManagedWindow,
  isExecutableMissingError,
  isProcessAlive,
  isProfileLockError,
  isProfileLocked,
  isTargetClosedError,
  launchManagedBrowserWindow,
  listManagedWindows,
  minimizeBrowserWindow,
  registerManagedWindow,
  resolveBrowserChannelCandidates,
  resolveBrowserProcessPid,
  sanitizeOffscreenWindowPlacement,
  shouldStartWindowMinimized,
  withSingleFlight,
} from '../src/scraper/browserManager';
import { isOnExpectedTargetPage } from '../src/scraper/patchrightEngine';
import {
  _resetInteractiveSessionsForTest,
  captureInteractiveFrame,
  dispatchInteractiveAction,
  registerInteractiveSession,
} from '../src/scraper/interactive';
import { isProxyNavigationError, pickCleanViewerProxy, probeLoopbackTcp } from '../src/scraper/cleanViewer';
import { createLocalSocksBridge } from '../src/scraper/socksBridge';
import { resolveMihomoBinary, resolveMihomoWorkDir } from '../src/scraper/subscriptions';
import { setupTestEnv, type TestEnv } from './helpers';

// ---------------------------------------------------------------- Mock Patchright Page & Context

interface MockCdpCall {
  method: string;
  params?: Record<string, unknown>;
}

function createMockPage(initialUrl = 'https://www.temu.com/goods.html', initialTitle = 'Temu Goods') {
  const ee = new EventEmitter();
  let closed = false;
  let currentUrl = initialUrl;
  let currentTitle = initialTitle;
  const calls: string[] = [];

  const page = Object.assign(ee, {
    url: () => currentUrl,
    title: async () => currentTitle,
    isClosed: () => closed,
    bringToFront: async () => {
      calls.push('bringToFront');
    },
    screenshot: async () => Buffer.from('fake-jpeg-bytes'),
    goto: async (u: string) => {
      calls.push(`goto:${u}`);
      currentUrl = u;
    },
    reload: async () => {
      calls.push('reload');
    },
    goBack: async () => {
      calls.push('goBack');
      return null;
    },
    goForward: async () => {
      calls.push('goForward');
      return null;
    },
    close: async () => {
      if (closed) return;
      closed = true;
      ee.emit('close');
    },
    mouse: {
      move: async (x: number, y: number) => {
        calls.push(`move:${x},${y}`);
      },
      click: async (x: number, y: number) => {
        calls.push(`click:${x},${y}`);
      },
      down: async () => {
        calls.push('down');
      },
      up: async () => {
        calls.push('up');
      },
      wheel: async (dx: number, dy: number) => {
        calls.push(`wheel:${dx},${dy}`);
      },
    },
    keyboard: {
      insertText: async (text: string) => {
        calls.push(`type:${text}`);
      },
      press: async (key: string) => {
        calls.push(`press:${key}`);
      },
    },
    _calls: calls,
    _setClosed: () => {
      if (closed) return;
      closed = true;
      ee.emit('close');
    },
    _setTitle: (t: string) => {
      currentTitle = t;
    },
    context: () => mockCtxRef,
  });

  let mockCtxRef: unknown = null;
  const bindContext = (ctx: unknown) => {
    mockCtxRef = ctx;
  };

  return { page: page as unknown as Page & { _calls: string[]; _setClosed: () => void; _setTitle: (t: string) => void }, bindContext };
}

function createMockContext(opts?: {
  initialPages?: Array<ReturnType<typeof createMockPage>>;
  initialBounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string };
  closeDelayMs?: number;
}) {
  const ee = new EventEmitter();
  const pagesList: Page[] = [];
  const cdpCalls: MockCdpCall[] = [];
  let windowBounds = {
    left: -2400,
    top: -2400,
    width: 1320,
    height: 860,
    windowState: 'minimized',
    ...opts?.initialBounds,
  };
  let ctxClosed = false;

  const ctx = Object.assign(ee, {
    pages: () => pagesList,
    browser: () => null,
    clearCookies: async () => undefined,
    newCDPSession: async () => ({
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({ method, params });
        if (method === 'Browser.getWindowForTarget') {
          return { windowId: 42, bounds: { ...windowBounds } };
        }
        if (method === 'Browser.setWindowBounds' && params?.bounds) {
          windowBounds = { ...windowBounds, ...(params.bounds as Record<string, unknown>) };
        }
        return {};
      },
      detach: async () => undefined,
    }),
    close: async () => {
      if (opts?.closeDelayMs) {
        await new Promise((r) => setTimeout(r, opts.closeDelayMs));
      }
      if (ctxClosed) return;
      ctxClosed = true;
      for (const p of pagesList) {
        (p as unknown as { _setClosed?: () => void })._setClosed?.();
      }
      ee.emit('close');
    },
    _addPopupPage: (url: string) => {
      const created = createMockPage(url, 'Popup');
      created.bindContext(ctx);
      pagesList.push(created.page);
      ee.emit('page', created.page);
      return created.page;
    },
    _cdpCalls: cdpCalls,
  });

  const initial = opts?.initialPages ?? [createMockPage()];
  for (const item of initial) {
    item.bindContext(ctx);
    pagesList.push(item.page);
  }

  return {
    context: ctx as unknown as BrowserContext & { _addPopupPage: (url: string) => Page; _cdpCalls: MockCdpCall[] },
    pages: initial.map((x) => x.page),
  };
}

// ---------------------------------------------------------------- Unit Tests (Pure Lifecycle, Locks, CDP, Bridge)

describe('browserManager stability & window control unit tests', () => {
  afterEach(() => {
    _resetInteractiveSessionsForTest();
    _resetBrowserManagerForTest();
  });

  it('enforces per-profile async locks (409 on contention, waits when configured) and deduplicates via withSingleFlight', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'radar-bm-lock-'));
    try {
      const release1 = await acquireProfileLock(tmpDir, '纯净看品窗 · US');
      expect(isProfileLocked(tmpDir)).toBe(true);

      await expect(acquireProfileLock(tmpDir, '采集 · Temu', { waitMs: 0 })).rejects.toMatchObject({
        statusCode: 409,
      });

      // Acquire with waitMs succeeds right after holder releases
      setTimeout(() => release1(), 120);
      const release2 = await acquireProfileLock(tmpDir, '采集 · Temu', { waitMs: 1000 });
      expect(isProfileLocked(tmpDir)).toBe(true);
      release2();
      expect(isProfileLocked(tmpDir)).toBe(false);

      // Single-flight collapses concurrent launches into 1 call
      let invocations = 0;
      const [a, b, c] = await Promise.all([
        withSingleFlight('viewer:US', async () => {
          invocations++;
          await new Promise((r) => setTimeout(r, 60));
          return 'win_shared';
        }),
        withSingleFlight('viewer:US', async () => {
          invocations++;
          return 'win_other';
        }),
        withSingleFlight('viewer:US', async () => {
          invocations++;
          return 'win_other2';
        }),
      ]);
      expect(invocations).toBe(1);
      expect([a, b, c]).toEqual(['win_shared', 'win_shared', 'win_shared']);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('safely cleans stale top-level Singleton* lock files without touching Default/*, and skips when OS process is alive', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'radar-bm-stale-'));
    try {
      const defaultDir = path.join(tmpDir, 'Default');
      await mkdir(defaultDir, { recursive: true });
      await writeFile(path.join(tmpDir, 'SingletonLock'), 'stale');
      await writeFile(path.join(tmpDir, 'SingletonCookie'), 'stale');
      await writeFile(path.join(tmpDir, 'DevToolsActivePort'), '9222');
      await writeFile(path.join(defaultDir, 'LOCK'), 'leveldb-must-stay');

      // When OS process is alive -> refuse to clean
      const liveCheck = await cleanStaleProfileLocks(tmpDir, { checkOsProcess: async () => true });
      expect(liveCheck).toEqual({ cleaned: [], blockedByLiveProcess: true });
      expect(existsSync(path.join(tmpDir, 'SingletonLock'))).toBe(true);

      // When no OS process is alive -> clean ONLY top-level lock files, preserve Default/LOCK
      const cleanRes = await cleanStaleProfileLocks(tmpDir, { checkOsProcess: async () => false });
      expect(cleanRes.blockedByLiveProcess).toBe(false);
      expect(cleanRes.cleaned.sort()).toEqual(['DevToolsActivePort', 'SingletonCookie', 'SingletonLock']);
      expect(existsSync(path.join(tmpDir, 'SingletonLock'))).toBe(false);
      expect(existsSync(path.join(defaultDir, 'LOCK'))).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('repairs historical offscreen (-2400,-2400) window_placement in Default/Preferences', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'radar-bm-prefs-'));
    try {
      const defaultDir = path.join(tmpDir, 'Default');
      await mkdir(defaultDir, { recursive: true });
      const prefsPath = path.join(defaultDir, 'Preferences');
      await writeFile(
        prefsPath,
        JSON.stringify({
          browser: {
            window_placement: { left: -2400, top: -2400, right: -1080, bottom: -1540, maximized: false },
          },
        }),
        'utf8',
      );

      expect(await sanitizeOffscreenWindowPlacement(tmpDir)).toBe(true);
      const updated = JSON.parse(await readFile(prefsPath, 'utf8'));
      expect(updated.browser.window_placement).toMatchObject({ left: 80, top: 60, right: 1440, bottom: 920, maximized: false });

      // Already on-screen -> returns false (no rewrite needed)
      expect(await sanitizeOffscreenWindowPlacement(tmpDir)).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies browser launch errors accurately and orders channel fallbacks sensibly', () => {
    expect(isExecutableMissingError(new Error("Executable doesn't exist at C:\\ms-playwright\\chromium-1248"))).toBe(true);
    expect(isExecutableMissingError(new Error('Chromium distribution "chrome" is not found'))).toBe(true);
    expect(isExecutableMissingError(new Error('Failed to create a ProcessSingleton for your profile directory'))).toBe(false);
    expect(isProfileLockError(new Error('Failed to create a ProcessSingleton for your profile directory'))).toBe(true);
    expect(isTargetClosedError(new Error('Target page, context or browser has been closed'))).toBe(true);

    const autoChannels = resolveBrowserChannelCandidates('auto');
    if (process.platform === 'linux') {
      expect(autoChannels).toEqual(['chrome', undefined]);
    } else {
      expect(autoChannels).toEqual(['chrome', 'msedge', undefined]);
    }
  });

  it('matches Mercado Libre _Tienda_ <-> /tienda/ store redirects and keeps temu & mercadolibre visible on launch', () => {
    // _Tienda_ -> /tienda/ redirect (e.g. Mascotimundo)
    expect(
      isOnExpectedTargetPage(
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo',
        'https://www.mercadolibre.com.mx/tienda/mascotimundo/',
      ),
    ).toBe(true);
    expect(
      isOnExpectedTargetPage(
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo_NoIndex_True',
        'https://www.mercadolibre.com.mx/tienda/mascotimundo',
      ),
    ).toBe(true);
    // Reverse: /tienda/ -> _Tienda_ or tienda subdomain
    expect(
      isOnExpectedTargetPage(
        'https://www.mercadolibre.com.mx/tienda/mascotimundo',
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo',
      ),
    ).toBe(true);
    expect(
      isOnExpectedTargetPage(
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo',
        'https://tienda.mercadolibre.com.mx/mascotimundo',
      ),
    ).toBe(true);
    // Negative: redirected to homepage or different store MUST fail
    expect(
      isOnExpectedTargetPage(
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo',
        'https://www.mercadolibre.com.mx/',
      ),
    ).toBe(false);
    expect(
      isOnExpectedTargetPage(
        'https://listado.mercadolibre.com.mx/_Tienda_mascotimundo',
        'https://www.mercadolibre.com.mx/tienda/otherstore/',
      ),
    ).toBe(false);

    // Visibility policy on background launch: temu & mercadolibre stay visible, amazon/walmart/ebay minimize
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: false, platform: 'temu' })).toBe(false);
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: false, platform: 'mercadolibre' })).toBe(false);
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: false, platform: 'amazon' })).toBe(true);
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: false, platform: 'walmart' })).toBe(true);
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: false, platform: 'ebay' })).toBe(true);
    expect(shouldStartWindowMinimized({ backgroundWindow: true, headless: true, platform: 'amazon' })).toBe(false);
  });

  it('executes 2-step CDP ensureWindowVisible (normal first, then clamped visible bounds) and minimizeBrowserWindow', async () => {
    const { context, pages } = createMockContext({
      initialBounds: { left: -2400, top: -2400, width: 1320, height: 860, windowState: 'minimized' },
    });
    const page = pages[0]!;

    const moved = await ensureWindowVisible(context, page);
    expect(moved).toBe(true);
    expect(context._cdpCalls).toEqual([
      { method: 'Browser.getWindowForTarget', params: undefined },
      { method: 'Browser.setWindowBounds', params: { windowId: 42, bounds: { windowState: 'normal' } } },
      { method: 'Browser.setWindowBounds', params: { windowId: 42, bounds: { left: 100, top: 60, width: 1320, height: 860 } } },
    ]);
    expect(page._calls).toContain('bringToFront');

    context._cdpCalls.length = 0;
    expect(await minimizeBrowserWindow(context, page)).toBe(true);
    expect(context._cdpCalls).toEqual([
      { method: 'Browser.getWindowForTarget', params: undefined },
      { method: 'Browser.setWindowBounds', params: { windowId: 42, bounds: { windowState: 'minimized' } } },
    ]);
  });

  it('handles popup tab failover, immediate cleanup on user close (X), and HTTP 410 session_closed on interactive APIs', async () => {
    const { context, pages } = createMockContext();
    const page1 = pages[0]!;
    let lockReleased = false;
    let bridgeClosed = false;
    let closedCallbackFired = false;

    const win = registerManagedWindow({
      kind: 'viewer',
      label: '纯净看品窗 · US',
      platform: 'temu',
      site: 'US',
      profileKey: 'clean-viewer-US',
      headless: false,
      context,
      socksBridge: {
        localProxyUrl: 'http://127.0.0.1:59999',
        close: async () => {
          bridgeClosed = true;
        },
      },
      initialPage: page1,
      releaseProfileLock: () => {
        lockReleased = true;
      },
    });
    win.onClosed(() => {
      closedCallbackFired = true;
    });

    const session = registerInteractiveSession({
      purpose: 'preview',
      platform: 'temu',
      site: 'US',
      page: page1,
      window: win,
      viewport: { width: 1440, height: 900 },
      ttlMs: 60_000,
    });

    // Opening a popup switches activePage to popup and reports pageCount=2
    const popup = context._addPopupPage('https://www.temu.com/popup-item.html');
    expect(win.getLivePage()).toBe(popup);
    const frame2 = await captureInteractiveFrame(session.sessionId);
    expect(frame2.windowId).toBe(win.windowId);
    expect(frame2.pageCount).toBe(2);
    expect(frame2.session.currentUrl).toBe('https://www.temu.com/popup-item.html');

    // Closing popup falls back to page1 without killing the window
    await popup.close();
    expect(win.state).toBe('open');
    expect(win.getLivePage()).toBe(page1);
    expect(listManagedWindows()).toHaveLength(1);

    // Closing the final page (simulating user clicking X) immediately cleans up & turns interactive calls into 410
    await page1.close();
    expect(win.state).toBe('closed');
    expect(listManagedWindows()).toHaveLength(0);
    expect(lockReleased).toBe(true);
    expect(bridgeClosed).toBe(true);
    expect(closedCallbackFired).toBe(true);

    await expect(captureInteractiveFrame(session.sessionId)).rejects.toMatchObject({
      statusCode: 410,
      code: 'session_closed',
    });
    await expect(dispatchInteractiveAction(session.sessionId, { kind: 'reload' })).rejects.toMatchObject({
      statusCode: 410,
      code: 'session_closed',
    });
  });

  it('serializes interactive actions, preserves HttpError 400 on invalid goto, and supports back/forward/focus', async () => {
    const { context, pages } = createMockContext();
    const page = pages[0]!;
    const order: string[] = [];

    // Slow down click slightly so concurrent calls must wait in actionChain
    const origClick = page.mouse.click;
    page.mouse.click = async (x: number, y: number) => {
      order.push(`start:${x}`);
      await new Promise((r) => setTimeout(r, 80));
      await origClick(x, y);
      order.push(`end:${x}`);
    };

    const win = registerManagedWindow({
      kind: 'viewer',
      label: '交互序列化测试窗',
      platform: 'temu',
      site: 'US',
      profileKey: 'serial-test',
      headless: false,
      context,
      initialPage: page,
    });
    const session = registerInteractiveSession({
      purpose: 'preview',
      platform: 'temu',
      site: 'US',
      page,
      window: win,
      viewport: { width: 1440, height: 900 },
      ttlMs: 60_000,
    });

    await Promise.all([
      dispatchInteractiveAction(session.sessionId, { kind: 'click', x: 100, y: 100 }),
      dispatchInteractiveAction(session.sessionId, { kind: 'click', x: 200, y: 200 }),
    ]);
    expect(order).toEqual(['start:100', 'end:100', 'start:200', 'end:200']);

    // Invalid goto URL must NOT be swallowed (must reject with 400 HttpError)
    const err = await dispatchInteractiveAction(session.sessionId, { kind: 'goto', url: 'https://evil.example.com/x' }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).statusCode).toBe(400);

    // back / forward / focus actions invoke Playwright page & CDP ensureWindowVisible
    await dispatchInteractiveAction(session.sessionId, { kind: 'back' });
    await dispatchInteractiveAction(session.sessionId, { kind: 'forward' });
    await dispatchInteractiveAction(session.sessionId, { kind: 'focus' });
    expect(page._calls).toContain('goBack');
    expect(page._calls).toContain('goForward');
    expect(context._cdpCalls.some((c) => c.method === 'Browser.setWindowBounds')).toBe(true);
  });

  it('invokes force kill fallback on closeManagedWindow(force=true) and tears down active TCP sockets in socksBridge.close()', async () => {
    const { context, pages } = createMockContext();
    const killFn = vi.fn(async (_pid: number) => true);
    let lockReleased = false;

    const bridge = await createLocalSocksBridge('socks5://user:pass@127.0.0.1:65432');
    const port = Number(new URL(bridge.localProxyUrl).port);

    // Hold an open keep-alive TCP client connection against the local bridge
    const sock = net.createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => sock.once('connect', () => resolve()));

    const win = registerManagedWindow({
      kind: 'scrape',
      label: '强杀测试窗',
      platform: 'ebay',
      site: 'US',
      profileKey: 'force-kill-test',
      headless: true,
      context,
      socksBridge: bridge,
      initialPage: pages[0]!,
      pidOverride: 987654,
      releaseProfileLock: () => {
        lockReleased = true;
      },
    });

    const t0 = Date.now();
    const res = await closeManagedWindow(win.windowId, { force: true, killFn });
    const elapsed = Date.now() - t0;

    expect(res).toEqual({ ok: true, closed: true, forced: true });
    expect(killFn).toHaveBeenCalledWith(987654);
    expect(lockReleased).toBe(true);
    expect(elapsed).toBeLessThan(2000);
    sock.destroy();
  });

  it('isolates Mihomo workDir in NODE_ENV=test and honors explicit nonexistent MIHOMO_BIN without touching workspace .mihomo', () => {
    const prevWorkDir = process.env.MIHOMO_WORK_DIR;
    const prevProfiles = process.env.SCRAPER_PROFILES_DIR;
    const prevBin = process.env.MIHOMO_BIN;
    try {
      delete process.env.MIHOMO_WORK_DIR;
      delete process.env.SCRAPER_PROFILES_DIR;
      const workDir = resolveMihomoWorkDir();
      expect(workDir.startsWith(path.resolve(os.tmpdir()))).toBe(true);
      expect(workDir).not.toBe(path.resolve(process.cwd(), '.mihomo'));

      process.env.MIHOMO_BIN = '__nonexistent_sentinel_binary__';
      expect(resolveMihomoBinary()).toBeNull();
      process.env.MIHOMO_BIN = '';
      expect(resolveMihomoBinary()).toBeNull();
    } finally {
      if (prevWorkDir === undefined) delete process.env.MIHOMO_WORK_DIR;
      else process.env.MIHOMO_WORK_DIR = prevWorkDir;
      if (prevProfiles === undefined) delete process.env.SCRAPER_PROFILES_DIR;
      else process.env.SCRAPER_PROFILES_DIR = prevProfiles;
      if (prevBin === undefined) delete process.env.MIHOMO_BIN;
      else process.env.MIHOMO_BIN = prevBin;
    }
  });

  it('skips unreachable loopback proxies in pickCleanViewerProxy, selects live loopback ports, and falls back to direct when all are dead', async () => {
    expect(isProxyNavigationError(new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://www.amazon.com/dp/B0'))).toBe(true);
    expect(isProxyNavigationError(new Error('Timeout 28000ms exceeded'))).toBe(false);

    // Real TCP probe against a live ephemeral server vs a closed port
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const livePort = (server.address() as net.AddressInfo).port;
    const deadServer = net.createServer();
    await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', () => resolve()));
    const deadPort = (deadServer.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));

    try {
      expect(await probeLoopbackTcp('127.0.0.1', livePort, 500)).toBe(true);
      expect(await probeLoopbackTcp('127.0.0.1', deadPort, 250)).toBe(false);

      // Mock DB with 2 dead loopback proxies + 1 live fallback loopback proxy
      let mihomoEnsureCalls = 0;
      const fakeDbWithLive = {
        query: async () => ({
          rows: [
            {
              id: 1,
              label: '[kitty] Dead US',
              proxy_url: `http://127.0.0.1:${deadPort}`,
              masked_label: `vless → 127.0.0.1:${deadPort}`,
              country: 'US',
              status: 'idle',
              health_score: 100,
              subscription_id: 1,
              last_error: null,
            },
            {
              id: 2,
              label: 'Live Local Proxy',
              proxy_url: `http://127.0.0.1:${livePort}`,
              masked_label: `http://127.0.0.1:${livePort}`,
              country: 'US',
              status: 'idle',
              health_score: 90,
              subscription_id: null,
              last_error: null,
            },
          ],
          rowCount: 2,
        }),
      };
      const pickedLive = await pickCleanViewerProxy(fakeDbWithLive as unknown as Parameters<typeof pickCleanViewerProxy>[0], 'US', {
        ensureMihomo: async () => {
          mihomoEnsureCalls++;
        },
      });
      expect(mihomoEnsureCalls).toBe(1);
      expect(pickedLive.proxyUrl).toBe(`http://127.0.0.1:${livePort}`);

      // When ALL enabled loopback proxies are unreachable -> cleanly falls back to direct (proxyUrl: null)
      const fakeDbAllDead = {
        query: async () => ({
          rows: [
            {
              id: 1,
              label: '[kitty] Dead US',
              proxy_url: `http://127.0.0.1:${deadPort}`,
              masked_label: `vless → 127.0.0.1:${deadPort}`,
              country: 'US',
              status: 'idle',
              health_score: 100,
              subscription_id: 1,
              last_error: null,
            },
          ],
          rowCount: 1,
        }),
      };
      const pickedFallback = await pickCleanViewerProxy(
        fakeDbAllDead as unknown as Parameters<typeof pickCleanViewerProxy>[0],
        'US',
        { ensureMihomo: async () => undefined },
      );
      expect(pickedFallback.proxyUrl).toBeNull();
      expect(pickedFallback.proxyLabel).toContain('自动回退直连');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('resolves live Chromium OS PID via Browser CDP SystemInfo.getProcessInfo (unit mock + real Patchright launch)', async () => {
    // 1) Unit mock: persistent context (browser=null) resolves via context.browser().newBrowserCDPSession()
    const detachSpy = vi.fn(async () => undefined);
    const mockBrowser = {
      newBrowserCDPSession: async () => ({
        send: async (method: string) => {
          expect(method).toBe('SystemInfo.getProcessInfo');
          return {
            processInfo: [
              { type: 'renderer', id: 44442 },
              { type: 'gpu-process', id: 44443 },
              { type: 'browser', id: 44441 },
            ],
          };
        },
        detach: detachSpy,
      }),
    };
    const mockCtx = { browser: () => mockBrowser } as unknown as BrowserContext;
    expect(await resolveBrowserProcessPid(mockCtx, null)).toBe(44441);
    expect(detachSpy).toHaveBeenCalledTimes(1);

    // Graceful null fallback when CDP throws
    const brokenCtx = {
      browser: () => ({
        newBrowserCDPSession: async () => {
          throw new Error('cdp unsupported');
        },
      }),
    } as unknown as BrowserContext;
    expect(await resolveBrowserProcessPid(brokenCtx, null)).toBeNull();

    // 2) Real headless Patchright launch: verifies non-null positive live OS PID & clean exit after close
    const win = await launchManagedBrowserWindow({
      config: {
        engine: 'patchright',
        autoSchedule: false,
        maxConcurrency: 2,
        headless: true,
        browserChannel: 'auto',
        timeoutSec: 60,
        persistProfile: false,
        manualIntervention: false,
        manualTimeoutSec: 60,
        governorEnabled: true,
        paceStartSec: 45,
        paceFloorSec: 15,
        paceCeilSec: 240,
        restAfterRuns: 3,
        circuitBreakOnGate: true,
        sessionWarmup: false,
        gateWebhookUrl: '',
        workerBridgeEnabled: false,
        workerHubUrl: '',
        workerToken: '',
        workerLabel: 'test',
        hubWorkerToken: 'srw_test',
        apiProvider: 'scraperapi',
        apiKey: '',
        apiEndpoint: '',
        brightDataZone: 'web_unlocker1',
        renderJs: true,
        premiumProxy: true,
        temuCdpEnabled: false,
        temuCdpScope: 'shop_only',
        temuCdpEndpoint: 'http://127.0.0.1:9222',
      },
      kind: 'viewer',
      label: 'PID 实测窗',
      site: 'US',
      proxyUrl: null,
      profileKey: 'pid-live-test',
      forcePersist: false,
    });

    try {
      expect(typeof win.pid).toBe('number');
      expect(win.pid!).toBeGreaterThan(0);
      expect(isProcessAlive(win.pid!)).toBe(true);
    } finally {
      const closedPid = win.pid;
      await closeManagedWindow(win.windowId);
      if (closedPid) {
        let exited = !isProcessAlive(closedPid);
        for (let i = 0; i < 20 && !exited; i++) {
          await new Promise((r) => setTimeout(r, 100));
          exited = !isProcessAlive(closedPid);
        }
        expect(exited).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------- Fastify HTTP Route Integration Tests

describe('Managed Browser Windows HTTP routes & role scoping', () => {
  let env: TestEnv;
  let userCookie = '';
  const adminWeb = () => ({ cookie: env.cookie, 'x-radar-client': 'web' });
  const userWeb = () => ({ cookie: userCookie, 'x-radar-client': 'web' });

  beforeAll(async () => {
    env = await setupTestEnv();
    await env.app.inject({
      method: 'POST',
      url: '/api/admin/users',
      headers: adminWeb(),
      payload: { username: 'win_member', password: 'MemberPassword123', role: 'user' },
    });
    const loginRes = await env.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'win_member', password: 'MemberPassword123' },
    });
    userCookie = String(loginRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  });

  afterEach(() => {
    _resetInteractiveSessionsForTest();
    _resetBrowserManagerForTest();
  });

  afterAll(async () => {
    await env?.close();
  });

  it('scopes /api/browser/windows by role (non-admin sees & controls only viewer windows; admin controls all)', async () => {
    const viewerMock = createMockContext();
    const loginMock = createMockContext();

    const viewerWin = registerManagedWindow({
      kind: 'viewer',
      label: '纯净看品窗 · US',
      platform: 'temu',
      site: 'US',
      profileKey: 'clean-viewer-US',
      headless: false,
      context: viewerMock.context,
      initialPage: viewerMock.pages[0]!,
    });
    const loginWin = registerManagedWindow({
      kind: 'login',
      label: '账号登录 · TEMU-01',
      platform: 'temu',
      site: 'US',
      profileKey: 'acc-temu-01',
      headless: false,
      context: loginMock.context,
      initialPage: loginMock.pages[0]!,
      accountId: 1,
    });

    // Admin sees both windows; non-admin sees only viewer
    const adminList = await env.app.inject({ method: 'GET', url: '/api/browser/windows', headers: adminWeb() });
    expect(adminList.statusCode).toBe(200);
    expect(adminList.json().windows).toHaveLength(2);

    const userList = await env.app.inject({ method: 'GET', url: '/api/browser/windows', headers: userWeb() });
    expect(userList.statusCode).toBe(200);
    expect(userList.json().windows).toHaveLength(1);
    expect(userList.json().windows[0].windowId).toBe(viewerWin.windowId);

    // Non-admin can focus viewer, but gets 403 on login window
    const userFocusOk = await env.app.inject({
      method: 'POST',
      url: `/api/browser/windows/${viewerWin.windowId}/focus`,
      headers: userWeb(),
    });
    expect(userFocusOk.statusCode).toBe(200);
    expect(userFocusOk.json()).toMatchObject({ ok: true, window: { windowId: viewerWin.windowId, state: 'open' } });

    const userFocusForbidden = await env.app.inject({
      method: 'POST',
      url: `/api/browser/windows/${loginWin.windowId}/focus`,
      headers: userWeb(),
    });
    expect(userFocusForbidden.statusCode).toBe(403);

    const userDeleteForbidden = await env.app.inject({
      method: 'DELETE',
      url: `/api/browser/windows/${loginWin.windowId}`,
      headers: userWeb(),
    });
    expect(userDeleteForbidden.statusCode).toBe(403);

    // Non-admin close-all ONLY closes viewer windows and leaves login window alive
    const userCloseAll = await env.app.inject({
      method: 'POST',
      url: '/api/browser/windows/close-all',
      headers: userWeb(),
      payload: {},
    });
    expect(userCloseAll.statusCode).toBe(200);
    expect(userCloseAll.json()).toEqual({ ok: true, closed: 1 });
    expect(listManagedWindows()).toHaveLength(1);
    expect(listManagedWindows()[0]!.windowId).toBe(loginWin.windowId);

    // Admin can close remaining login window
    const adminDel = await env.app.inject({
      method: 'DELETE',
      url: `/api/browser/windows/${loginWin.windowId}?force=0`,
      headers: adminWeb(),
    });
    expect(adminDel.statusCode).toBe(200);
    expect(adminDel.json()).toEqual({ ok: true, closed: true, forced: false });
    expect(listManagedWindows()).toHaveLength(0);
  });

  it('returns HTTP 410 session_closed on /api/browser/sessions/:id/frame and /action after window closes', async () => {
    const mock = createMockContext();
    const win = registerManagedWindow({
      kind: 'viewer',
      label: '看品窗 · 410 测试',
      platform: 'temu',
      site: 'US',
      profileKey: 'clean-viewer-410',
      headless: false,
      context: mock.context,
      initialPage: mock.pages[0]!,
    });
    const session = registerInteractiveSession({
      purpose: 'preview',
      platform: 'temu',
      site: 'US',
      page: mock.pages[0]!,
      window: win,
      viewport: { width: 1440, height: 900 },
      ttlMs: 60_000,
    });

    // Live frame works with 200
    const liveFrame = await env.app.inject({
      method: 'GET',
      url: `/api/browser/sessions/${session.sessionId}/frame`,
      headers: userWeb(),
    });
    expect(liveFrame.statusCode).toBe(200);
    expect(liveFrame.json().windowId).toBe(win.windowId);

    // User closes native browser window (X) -> frame & action immediately return 410
    await mock.pages[0]!.close();

    const closedFrame = await env.app.inject({
      method: 'GET',
      url: `/api/browser/sessions/${session.sessionId}/frame`,
      headers: userWeb(),
    });
    expect(closedFrame.statusCode).toBe(410);
    expect(closedFrame.json().error).toBe('session_closed');

    const closedAction = await env.app.inject({
      method: 'POST',
      url: `/api/browser/sessions/${session.sessionId}/action`,
      headers: userWeb(),
      payload: { kind: 'reload' },
    });
    expect(closedAction.statusCode).toBe(410);
    expect(closedAction.json().error).toBe('session_closed');
  });

  it('reflects active managed window count in /api/overview', async () => {
    const mock = createMockContext();
    const win = registerManagedWindow({
      kind: 'viewer',
      label: '看品窗 · Overview',
      platform: 'walmart',
      site: 'US',
      profileKey: 'clean-viewer-ov',
      headless: false,
      context: mock.context,
      initialPage: mock.pages[0]!,
    });

    const ov = await env.app.inject({ method: 'GET', url: '/api/overview', headers: adminWeb() });
    expect(ov.statusCode).toBe(200);
    expect(ov.json().activeWindows).toBe(1);

    await focusManagedWindow(win.windowId);
    await closeManagedWindow(win.windowId);
  });
});
