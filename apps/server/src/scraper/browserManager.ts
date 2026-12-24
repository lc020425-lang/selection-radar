import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type {
  BrowserChannel,
  BrowserWindowKind,
  BrowserWindowState,
  CdpTestResponse,
  ManagedBrowserWindow,
  Platform,
} from '@radar/contracts';
import { chromium, type Browser, type BrowserContext, type Dialog, type Page } from 'patchright';
import type { Queryable } from '../db';
import { conflict, gone, notFound } from '../http';
import { policy } from '../config';
import { parseProxySpec } from '../services/proxySpec';
import type { StoredScraperConfig } from './config';
import { createLocalSocksBridge, type LocalProxyBridge } from './socksBridge';
import { ensureMihomoAliveForProxy } from './subscriptions';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const SITE_LOCALE_MAP: Record<string, { locale: string; timezoneId: string }> = {
  US: { locale: 'en-US', timezoneId: 'America/New_York' },
  CA: { locale: 'en-CA', timezoneId: 'America/Toronto' },
  GB: { locale: 'en-GB', timezoneId: 'Europe/London' },
  MX: { locale: 'es-MX', timezoneId: 'America/Mexico_City' },
  BR: { locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' },
  DE: { locale: 'de-DE', timezoneId: 'Europe/Berlin' },
  FR: { locale: 'fr-FR', timezoneId: 'Europe/Paris' },
  ES: { locale: 'es-ES', timezoneId: 'Europe/Madrid' },
  IT: { locale: 'it-IT', timezoneId: 'Europe/Rome' },
  AU: { locale: 'en-AU', timezoneId: 'Australia/Sydney' },
  JP: { locale: 'ja-JP', timezoneId: 'Asia/Tokyo' },
  KR: { locale: 'ko-KR', timezoneId: 'Asia/Seoul' },
};

const TOP_LEVEL_LOCK_FILES = [
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'DevToolsActivePort',
  'lockfile',
] as const;

export interface ManagedWindowRecord {
  windowId: string;
  kind: BrowserWindowKind;
  label: string;
  platform: Platform | null;
  site: string | null;
  profileKey: string;
  profileDir: string | null;
  headless: boolean;
  state: BrowserWindowState;
  browserLabel: string;
  viewport: { width: number; height: number };
  context: BrowserContext;
  browser: Browser | null;
  socksBridge: LocalProxyBridge | null;
  activePage: Page | null;
  pid: number | null;
  /** true 表示通过 CDP 附着在用户日常 Chrome 上，关闭时只关单标签并断连，绝不杀进程或关用户原有标签。 */
  cdpAttached: boolean;
  sessionId: string | null;
  accountId: number | null;
  runId: string | null;
  startedAtMs: number;
  lastActiveAtMs: number;
  lastError: string | null;
  autoDismissDialogs: boolean;
  releaseProfileLock: (() => void) | null;
  closingPromise: Promise<{ closed: boolean; forced: boolean }> | null;
  onClosedCallbacks: Set<() => void | Promise<void>>;
  isClosed: () => boolean;
  getLivePage: () => Page | null;
  onClosed: (cb: () => void | Promise<void>) => void;
}

interface ProfileLockEntry {
  owner: string;
  acquiredAt: number;
}

const windows = new Map<string, ManagedWindowRecord>();
const profileLocks = new Map<string, ProfileLockEntry>();
const singleFlightMap = new Map<string, Promise<unknown>>();

export function normalizeDirKey(dir: string): string {
  const abs = path.resolve(dir);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export function profileDirOfKey(profileKey: string): string {
  const rootDir = process.env.SCRAPER_PROFILES_DIR || path.resolve(process.cwd(), '.scraper-profiles');
  return path.join(rootDir, createHash('sha256').update(profileKey).digest('hex').slice(0, 16));
}

export function resolveBrowserChannelCandidates(preferred: BrowserChannel): Array<'chrome' | 'msedge' | undefined> {
  if (preferred === 'chrome') return process.platform === 'linux' ? ['chrome', undefined] : ['chrome', 'msedge', undefined];
  if (preferred === 'msedge') return ['msedge', 'chrome', undefined];
  if (preferred === 'chromium') return [undefined];
  // auto：Windows 优先本机官方 Chrome / Edge（避免缺失 Patchright 内置 chromium 导致多余失败），Linux 优先 Chrome 后回退 Chromium
  return process.platform === 'linux' ? ['chrome', undefined] : ['chrome', 'msedge', undefined];
}

export function isExecutableMissingError(err: unknown): boolean {
  const msg = String((err as Error | undefined)?.message ?? err ?? '');
  return /(?:executable doesn['’]?t exist|failed to find|cannot find|not found|enoent|channel .* is not installed|install chromium|distribution .* is not found|looks like patchright)/i.test(
    msg,
  );
}

export function isTargetClosedError(err: unknown): boolean {
  const msg = String((err as Error | undefined)?.message ?? err ?? '');
  return /(?:target page, context or browser has been closed|browser has been closed|context has been closed|page has been closed|execution context was destroyed|session closed|connection closed|detached)/i.test(
    msg,
  );
}

export function isProfileLockError(err: unknown): boolean {
  const msg = String((err as Error | undefined)?.message ?? err ?? '');
  return /(?:singletonlock|processsingleton|profile appears to be in use|user data directory is already in use|failed to create a processsingleton)/i.test(
    msg,
  );
}

/** 串行化同 key 的并发首次拉起（如双击纯净看品窗），避免同时启动两个 Chromium 抢同一 profileDir。 */
export async function withSingleFlight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = singleFlightMap.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = fn().finally(() => {
    if (singleFlightMap.get(key) === promise) singleFlightMap.delete(key);
  });
  singleFlightMap.set(key, promise);
  return promise;
}

export async function acquireProfileLock(
  profileDir: string,
  owner: string,
  opts?: { waitMs?: number },
): Promise<() => void> {
  const key = normalizeDirKey(profileDir);
  const waitMs = Math.max(0, opts?.waitMs ?? 0);
  const deadline = Date.now() + waitMs;

  while (profileLocks.has(key)) {
    const holder = profileLocks.get(key)!;
    if (Date.now() >= deadline) {
      throw conflict(`该浏览器配置目录正被「${holder.owner}」使用中，请稍候或先在「浏览器窗口」面板关闭占用窗口`);
    }
    await sleep(120);
  }

  const entry: ProfileLockEntry = { owner, acquiredAt: Date.now() };
  profileLocks.set(key, entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (profileLocks.get(key) === entry) {
      profileLocks.delete(key);
    }
  };
}

export function isProfileLocked(profileDir: string): boolean {
  return profileLocks.has(normalizeDirKey(profileDir));
}

function isManagedWindowUsingProfileDir(profileDir: string): boolean {
  const key = normalizeDirKey(profileDir);
  for (const w of windows.values()) {
    if (w.state !== 'closed' && w.profileDir && normalizeDirKey(w.profileDir) === key) {
      return true;
    }
  }
  return false;
}

function execFileQuick(cmd: string, args: string[], timeoutMs = 2000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout ?? '') });
    });
  });
}

async function hasLiveOsProcessUsingProfileDir(profileDir: string): Promise<boolean> {
  if (process.env.NODE_ENV === 'test' && process.env.RADAR_CHECK_OS_PROFILE_PROCS !== '1') {
    return false;
  }
  const absDir = path.resolve(profileDir);
  if (process.platform === 'win32') {
    const escaped = absDir.replace(/'/g, "''");
    const ps = `$p = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='chromium.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${escaped}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 }; if ($p) { 'FOUND' }`;
    const res = await execFileQuick('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 2500);
    return res.ok && res.stdout.includes('FOUND');
  }
  const res = await execFileQuick('pgrep', ['-f', absDir], 1500);
  return res.ok && res.stdout.trim().length > 0;
}

/**
 * 仅在确认没有任何托管窗口或存活 OS Chromium 进程占用该目录时，清理顶层遗留的 Chromium Singleton* 锁文件。
 * 严禁触碰 Default/* 内的 LevelDB 文件。
 */
export async function cleanStaleProfileLocks(
  profileDir: string,
  opts?: { checkOsProcess?: (dir: string) => Promise<boolean> },
): Promise<{ cleaned: string[]; blockedByLiveProcess: boolean }> {
  if (!existsSync(profileDir)) return { cleaned: [], blockedByLiveProcess: false };
  if (isManagedWindowUsingProfileDir(profileDir)) {
    return { cleaned: [], blockedByLiveProcess: true };
  }

  const hasAnyLock = TOP_LEVEL_LOCK_FILES.some((name) => existsSync(path.join(profileDir, name)));
  if (!hasAnyLock) return { cleaned: [], blockedByLiveProcess: false };

  const osCheck = opts?.checkOsProcess ?? hasLiveOsProcessUsingProfileDir;
  const liveOs = await osCheck(profileDir).catch(() => false);
  if (liveOs) {
    return { cleaned: [], blockedByLiveProcess: true };
  }

  const cleaned: string[] = [];
  for (const name of TOP_LEVEL_LOCK_FILES) {
    const target = path.join(profileDir, name);
    if (!existsSync(target)) continue;
    try {
      await unlink(target);
      cleaned.push(name);
    } catch {
      /* file may be actively locked by OS */
    }
  }
  return { cleaned, blockedByLiveProcess: false };
}

/**
 * 修复历史 `-2400,-2400` 写入 Chromium Preferences 导致的离屏窗口坐标，确保新开可见窗始终落在主桌面内。
 */
export async function sanitizeOffscreenWindowPlacement(profileDir: string): Promise<boolean> {
  const prefsPath = path.join(profileDir, 'Default', 'Preferences');
  if (!existsSync(prefsPath)) return false;
  try {
    const raw = await readFile(prefsPath, 'utf8');
    const json = JSON.parse(raw) as {
      browser?: {
        window_placement?: {
          left?: number;
          top?: number;
          right?: number;
          bottom?: number;
          maximized?: boolean;
        };
      };
    };
    const wp = json?.browser?.window_placement;
    if (!wp) return false;
    const left = Number(wp.left ?? 0);
    const top = Number(wp.top ?? 0);
    const right = Number(wp.right ?? 0);
    const bottom = Number(wp.bottom ?? 0);
    const offscreen = left < -50 || top < -50 || right - left < 300 || bottom - top < 240;
    if (!offscreen) return false;
    json.browser!.window_placement = {
      ...wp,
      left: 80,
      top: 60,
      right: 1440,
      bottom: 920,
      maximized: false,
    };
    await writeFile(prefsPath, JSON.stringify(json), 'utf8');
    return true;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Windows 使用 `taskkill /PID <pid> /T /F` 整树强杀残留 Chromium 子进程；POSIX 使用 SIGKILL。 */
export async function forceKillProcessTree(pid: number | null | undefined): Promise<boolean> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (!isProcessAlive(pid)) return false;
  if (process.platform === 'win32') {
    const res = await execFileQuick('taskkill', ['/PID', String(pid), '/T', '/F'], 4000);
    return res.ok || !isProcessAlive(pid);
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return !isProcessAlive(pid);
    }
  }
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(val)));
}

/**
 * 2-step CDP 可靠恢复与置顶窗口：
 * 1) 若窗口处于 minimized / maximized / fullscreen，先单独发送 `{ windowState: 'normal' }`；
 * 2) 再将窗口坐标钳制在主桌面可见区域（>= 40,40）并执行 `page.bringToFront()`。
 */
export async function ensureWindowVisible(
  context: BrowserContext,
  page: Page,
  desired?: { left?: number; top?: number; width?: number; height?: number },
): Promise<boolean> {
  if (page.isClosed()) return false;
  let moved = false;
  if (process.platform !== 'linux' || Boolean(process.env.DISPLAY)) {
    let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | null = null;
    try {
      cdp = await context.newCDPSession(page);
      const info = (await cdp.send('Browser.getWindowForTarget')) as {
        windowId?: number;
        bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string };
      };
      if (typeof info?.windowId === 'number') {
        const curBounds = info.bounds ?? {};
        const curState = curBounds.windowState ?? 'normal';
        // Chromium CDP 规定：从 minimized/maximized 切回 normal 必须与设置 left/top/width/height 分两步发送
        if (curState !== 'normal') {
          await cdp.send('Browser.setWindowBounds', {
            windowId: info.windowId,
            bounds: { windowState: 'normal' },
          });
        }
        const left = desired?.left ?? (curBounds.left != null && curBounds.left >= 40 && curBounds.left <= 640 ? curBounds.left : 100);
        const top = desired?.top ?? (curBounds.top != null && curBounds.top >= 40 && curBounds.top <= 300 ? curBounds.top : 60);
        const width = clamp(desired?.width ?? curBounds.width ?? 1320, 1100, 1440);
        const height = clamp(desired?.height ?? curBounds.height ?? 860, 760, 920);
        await cdp.send('Browser.setWindowBounds', {
          windowId: info.windowId,
          bounds: {
            left: clamp(left, 40, 640),
            top: clamp(top, 40, 300),
            width,
            height,
          },
        });
        moved = true;
      }
    } catch {
      /* headless or non-Chromium target */
    } finally {
      await cdp?.detach().catch(() => undefined);
    }
  }
  await page.bringToFront().catch(() => undefined);
  return moved;
}

/** 使用 CDP 原生最小化替代 `-2400,-2400` 离屏坐标，彻底避免污染持久化配置文件的窗口位置。 */
export async function minimizeBrowserWindow(context: BrowserContext, page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  if (process.platform === 'linux' && !process.env.DISPLAY) return false;
  let cdp: Awaited<ReturnType<BrowserContext['newCDPSession']>> | null = null;
  try {
    cdp = await context.newCDPSession(page);
    const info = (await cdp.send('Browser.getWindowForTarget')) as { windowId?: number };
    if (typeof info?.windowId === 'number') {
      await cdp.send('Browser.setWindowBounds', {
        windowId: info.windowId,
        bounds: { windowState: 'minimized' },
      });
      return true;
    }
  } catch {
    /* ignore */
  } finally {
    await cdp?.detach().catch(() => undefined);
  }
  return false;
}

function extractProcessPid(context: BrowserContext, browser: Browser | null): number | null {
  try {
    const b = browser ?? context.browser();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const proc = (b as any)?.process?.();
    return typeof proc?.pid === 'number' && proc.pid > 0 ? proc.pid : null;
  } catch {
    return null;
  }
}

/**
 * 通过 Browser CDP `SystemInfo.getProcessInfo` 获取真实 Chromium 主进程 OS PID（兼容 launch 与 launchPersistentContext）。
 * Patchright/Playwright 的 Browser 对象不暴露 `.process()`，因此必须经 CDP 读取主进程 PID 才能确保 `force=1` 强杀生效。
 */
export async function resolveBrowserProcessPid(
  context: BrowserContext,
  browser: Browser | null,
): Promise<number | null> {
  const syncPid = extractProcessPid(context, browser);
  if (syncPid) return syncPid;

  let b: Browser | null = browser;
  if (!b) {
    try {
      b = context.browser();
    } catch {
      b = null;
    }
  }
  if (!b || typeof (b as unknown as { newBrowserCDPSession?: unknown }).newBrowserCDPSession !== 'function') {
    return null;
  }

  let bcdp: Awaited<ReturnType<Browser['newBrowserCDPSession']>> | null = null;
  try {
    bcdp = await Promise.race([
      b.newBrowserCDPSession(),
      sleep(2000).then(() => null),
    ]);
    if (!bcdp) return null;
    const info = (await Promise.race([
      bcdp.send('SystemInfo.getProcessInfo'),
      sleep(2000).then(() => null),
    ])) as { processInfo?: Array<{ type?: string; id?: number }> } | null;
    const browserProc = info?.processInfo?.find((p) => p.type === 'browser' && typeof p.id === 'number' && p.id > 0);
    return browserProc?.id ? Math.trunc(browserProc.id) : null;
  } catch {
    return null;
  } finally {
    await bcdp?.detach().catch(() => undefined);
  }
}

function pickLivePages(context: BrowserContext): Page[] {
  try {
    return context.pages().filter((p) => !p.isClosed());
  } catch {
    return [];
  }
}

export function toPublicManagedWindow(w: ManagedWindowRecord): ManagedBrowserWindow {
  const livePages = w.state === 'closed' ? [] : pickLivePages(w.context);
  const active = w.activePage && !w.activePage.isClosed() ? w.activePage : (livePages[livePages.length - 1] ?? null);
  let currentUrl: string | null = null;
  if (active) {
    try {
      currentUrl = active.url() || null;
    } catch {
      currentUrl = null;
    }
  }
  return {
    windowId: w.windowId,
    kind: w.kind,
    label: w.label,
    platform: w.platform,
    site: w.site,
    profileKey: w.profileKey,
    headless: w.headless,
    state: w.state,
    currentUrl,
    pageCount: livePages.length,
    sessionId: w.sessionId,
    accountId: w.accountId,
    runId: w.runId,
    pid: w.pid,
    startedAt: new Date(w.startedAtMs).toISOString(),
    lastActiveAt: new Date(w.lastActiveAtMs).toISOString(),
    lastError: w.lastError,
  };
}

function finalizeWindowClosed(w: ManagedWindowRecord): void {
  if (w.state === 'closed') return;
  w.state = 'closed';
  w.activePage = null;
  windows.delete(w.windowId);

  const release = w.releaseProfileLock;
  w.releaseProfileLock = null;
  if (release) {
    try {
      release();
    } catch {
      /* ignore */
    }
  }

  const bridge = w.socksBridge;
  w.socksBridge = null;
  if (bridge) {
    void bridge.close().catch(() => undefined);
  }

  const callbacks = [...w.onClosedCallbacks];
  w.onClosedCallbacks.clear();
  for (const cb of callbacks) {
    try {
      void Promise.resolve(cb()).catch(() => undefined);
    } catch {
      /* ignore */
    }
  }
}

function attachPageListeners(w: ManagedWindowRecord, page: Page): void {
  page.on('dialog', (dialog: Dialog) => {
    if (w.autoDismissDialogs || w.state === 'closing') {
      void dialog.dismiss().catch(() => undefined);
    }
  });

  page.on('close', () => {
    if (w.state === 'closed' || w.state === 'closing') return;
    if (w.cdpAttached) {
      // CDP 附着模式仅关注我们创建的独立标签页，关掉即回收会话，绝不接管用户其他标签页
      finalizeWindowClosed(w);
      return;
    }
    const remaining = pickLivePages(w.context);
    if (remaining.length > 0) {
      w.activePage = remaining[remaining.length - 1]!;
      w.lastActiveAtMs = Date.now();
      return;
    }
    // 最后一个标签页被用户关闭 -> 立即判定原生窗口已关闭并清理资源（不留僵尸会话）
    finalizeWindowClosed(w);
  });
}

function attachLifecycleListeners(w: ManagedWindowRecord): void {
  if (w.cdpAttached) {
    if (w.activePage && !w.activePage.isClosed()) {
      attachPageListeners(w, w.activePage);
    }
    w.browser?.on('disconnected', () => {
      finalizeWindowClosed(w);
    });
    return;
  }
  for (const p of pickLivePages(w.context)) {
    attachPageListeners(w, p);
  }
  w.context.on('page', (newPage: Page) => {
    if (w.state === 'closed' || w.state === 'closing') return;
    w.activePage = newPage;
    w.lastActiveAtMs = Date.now();
    attachPageListeners(w, newPage);
  });
  w.context.on('close', () => {
    finalizeWindowClosed(w);
  });
  w.browser?.on('disconnected', () => {
    finalizeWindowClosed(w);
  });
  try {
    const ctxBrowser = w.context.browser();
    if (ctxBrowser && ctxBrowser !== w.browser) {
      ctxBrowser.on('disconnected', () => {
        finalizeWindowClosed(w);
      });
    }
  } catch {
    /* ignore */
  }
}

export interface RegisterManagedWindowOptions {
  kind: BrowserWindowKind;
  label: string;
  platform?: Platform | null;
  site?: string | null;
  profileKey: string;
  profileDir?: string | null;
  headless: boolean;
  browserLabel?: string;
  viewport?: { width: number; height: number };
  context: BrowserContext;
  browser?: Browser | null;
  socksBridge?: LocalProxyBridge | null;
  initialPage?: Page | null;
  accountId?: number | null;
  runId?: string | null;
  autoDismissDialogs?: boolean;
  initialState?: BrowserWindowState;
  releaseProfileLock?: (() => void) | null;
  pidOverride?: number | null;
  cdpAttached?: boolean;
}

/** 注册已打开的浏览器上下文进入统一托管注册表（也便于单元测试直接注入模拟上下文）。 */
export function registerManagedWindow(opts: RegisterManagedWindowOptions): ManagedWindowRecord {
  const windowId = `win_${randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const cdpAttached = Boolean(opts.cdpAttached);
  const livePages = cdpAttached ? [] : pickLivePages(opts.context);
  const activePage = opts.initialPage && !opts.initialPage.isClosed() ? opts.initialPage : (livePages[0] ?? null);

  const record: ManagedWindowRecord = {
    windowId,
    kind: opts.kind,
    label: opts.label,
    platform: opts.platform ?? null,
    site: opts.site ? opts.site.trim().toUpperCase() : null,
    profileKey: opts.profileKey,
    profileDir: opts.profileDir ?? null,
    headless: opts.headless,
    state: opts.initialState ?? 'open',
    browserLabel: opts.browserLabel ?? 'Patchright',
    viewport: opts.viewport ?? { width: 1440, height: 900 },
    context: opts.context,
    browser: opts.browser ?? null,
    socksBridge: opts.socksBridge ?? null,
    activePage,
    pid: cdpAttached ? null : (opts.pidOverride ?? extractProcessPid(opts.context, opts.browser ?? null)),
    cdpAttached,
    sessionId: null,
    accountId: opts.accountId ?? null,
    runId: opts.runId ?? null,
    startedAtMs: now,
    lastActiveAtMs: now,
    lastError: null,
    autoDismissDialogs: opts.autoDismissDialogs ?? opts.kind === 'scrape',
    releaseProfileLock: opts.releaseProfileLock ?? null,
    closingPromise: null,
    onClosedCallbacks: new Set(),
    isClosed: () => {
      if (record.state === 'closed') return true;
      if (record.cdpAttached) {
        return (!record.activePage || record.activePage.isClosed()) && record.state !== 'launching';
      }
      const pages = pickLivePages(record.context);
      return pages.length === 0 && record.state !== 'launching';
    },
    getLivePage: () => {
      if (record.state === 'closed') return null;
      if (record.activePage && !record.activePage.isClosed()) return record.activePage;
      if (record.cdpAttached) return null;
      const pages = pickLivePages(record.context);
      record.activePage = pages[pages.length - 1] ?? null;
      return record.activePage;
    },
    onClosed: (cb) => {
      if (record.state === 'closed') {
        void Promise.resolve(cb()).catch(() => undefined);
        return;
      }
      record.onClosedCallbacks.add(cb);
    },
  };

  windows.set(windowId, record);
  attachLifecycleListeners(record);
  return record;
}

export interface LaunchManagedBrowserOptions {
  db?: Queryable;
  config: StoredScraperConfig;
  kind: BrowserWindowKind;
  label: string;
  platform?: Platform | null;
  site: string;
  proxyUrl: string | null;
  profileKey: string;
  targetUrl?: string | null;
  forcePersist?: boolean;
  forceVisible?: boolean;
  backgroundWindow?: boolean;
  accountId?: number | null;
  runId?: string | null;
  lockWaitMs?: number;
  autoDismissDialogs?: boolean;
}

export function isHighRiskTemuShopUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /\/mall\.html|[?&]mall_id=/i.test(url);
}

export function shouldUseTemuCdp(
  config: Pick<StoredScraperConfig, 'temuCdpEnabled' | 'temuCdpScope'>,
  platform?: Platform | null,
  targetUrl?: string | null,
): boolean {
  if (!config.temuCdpEnabled || platform !== 'temu') return false;
  if (config.temuCdpScope === 'all_temu') return true;
  return isHighRiskTemuShopUrl(targetUrl);
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function fetchLocalJson(urlStr: string, timeoutMs = 2500): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
        res.resume();
        resolve(null);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 65_536) body += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(body) as Record<string, unknown>);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

function candidateDevToolsActivePortFiles(): string[] {
  const out: string[] = [];
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    out.push(
      path.join(localApp, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort'),
      path.join(localApp, 'Microsoft', 'Edge', 'User Data', 'DevToolsActivePort'),
    );
  } else if (process.platform === 'darwin') {
    out.push(
      path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort'),
      path.join(os.homedir(), 'Library', 'Application Support', 'Microsoft Edge', 'DevToolsActivePort'),
    );
  } else {
    out.push(
      path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort'),
      path.join(os.homedir(), '.config', 'chromium', 'DevToolsActivePort'),
    );
  }
  return out;
}

/**
 * 解析本机 Chrome CDP WebSocket 地址：
 * 1) 仅允许回环地址（127.0.0.1 / localhost / ::1）防止 SSRF
 * 2) 兼容传统 `--remote-debugging-port` 的 `/json/version`
 * 3) 自动兼容 Chrome 136+ 原生 `chrome://inspect/#remote-debugging` 的 `DevToolsActivePort` 文件
 */
export async function resolveCdpWsEndpoint(
  rawEndpoint: string,
): Promise<{ wsUrl: string; browserVersion: string | null }> {
  const cleaned = (rawEndpoint || 'http://127.0.0.1:9222').trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`CDP 地址格式无效：${cleaned}`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error('出于安全限制，CDP 仅支持连接本机回环地址（127.0.0.1 / localhost）');
  }
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return { wsUrl: parsed.href, browserVersion: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`不支持的 CDP 协议：${parsed.protocol}`);
  }

  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const origin = `${parsed.protocol}//${parsed.hostname}:${port}`;
  const verJson = await fetchLocalJson(`${origin}/json/version`, 2500);
  if (verJson && typeof verJson.webSocketDebuggerUrl === 'string' && verJson.webSocketDebuggerUrl.startsWith('ws')) {
    return {
      wsUrl: verJson.webSocketDebuggerUrl,
      browserVersion: typeof verJson.Browser === 'string' ? verJson.Browser : null,
    };
  }

  for (const file of candidateDevToolsActivePortFiles()) {
    if (!existsSync(file)) continue;
    try {
      const lines = (await readFile(file, 'utf8'))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const filePort = lines[0];
      const wsPath = lines[1];
      if (filePort === port && wsPath && wsPath.startsWith('/')) {
        return { wsUrl: `ws://127.0.0.1:${filePort}${wsPath}`, browserVersion: 'Chrome (DevToolsActivePort)' };
      }
    } catch {
      /* ignore */
    }
  }

  throw new Error(
    `未检测到本机端口 ${port} 上的 Chrome 调试服务（请在 Chrome 打开 chrome://inspect/#remote-debugging 或以 --remote-debugging-port=${port} 启动）`,
  );
}

/** 轻量检测本机 Chrome CDP 是否可连通（只读状态，不新建也不关闭用户任何标签页）。 */
export async function testCdpChromeConnection(rawEndpoint: string): Promise<CdpTestResponse> {
  const endpoint = (rawEndpoint || 'http://127.0.0.1:9222').trim().replace(/\/+$/, '');
  try {
    const { wsUrl, browserVersion } = await resolveCdpWsEndpoint(endpoint);
    const browser = await chromium.connectOverCDP(wsUrl, { timeout: 8000 });
    try {
      const ctxs = browser.contexts();
      const openTabs = ctxs.reduce((sum, c) => sum + pickLivePages(c).length, 0);
      const version = browser.version() || browserVersion;
      return {
        ok: true,
        endpoint,
        resolvedWsUrl: wsUrl,
        browserVersion: version,
        openTabs,
        message: `已成功连通本机日常 Chrome（${version || 'Chromium'}，当前 ${openTabs} 个标签页，接管时只会开关独立临时标签，不碰原有标签）`,
      };
    } finally {
      await browser.close().catch(() => undefined);
    }
  } catch (err) {
    return {
      ok: false,
      endpoint,
      resolvedWsUrl: null,
      browserVersion: null,
      openTabs: 0,
      message: (err as Error).message || '连接本机 Chrome CDP 失败',
    };
  }
}

/**
 * 统一反指纹浏览器启动入口：
 * - 自动确保 Mihomo 托管代理存活
 * - 强制 per-profile 异步锁 + 安全清理遗留 SingletonLock + 修正历史离屏坐标
 * - 30s 启动硬超时 + 智能通道回退（仅缺失可执行文件时切换 Chrome/Edge/Chromium，绝不对锁/代理错误盲重试）
 * - 自动挂接窗口/标签页生命周期监听并注册进全局托管窗口池
 */
/** Temu 与美客多在 Windows 最小化（document.hidden === true）下易触发风控或卡住筛选/验证，启动时保持可见加载。 */
export function shouldStartWindowMinimized(opts: {
  backgroundWindow?: boolean;
  headless: boolean;
  platform?: Platform | null;
}): boolean {
  return Boolean(
    opts.backgroundWindow &&
      !opts.headless &&
      opts.platform !== 'temu' &&
      opts.platform !== 'mercadolibre',
  );
}

export async function launchManagedBrowserWindow(opts: LaunchManagedBrowserOptions): Promise<ManagedWindowRecord> {
  if (opts.db && policy(opts.db).disableLocalScraper) throw conflict('本机采集已禁用');
  // 方案 2：Temu 高风控页面（默认仅 mall.html 店铺页，可选全部 Temu）优先通过 CDP 接管本机日常 Chrome
  // 只新建 1 个临时标签页，任务结束只关该标签并断开 CDP，绝不碰用户原有标签或进程；若本机 Chrome 未开则自动平滑回退到常规 Patchright
  if (opts.kind === 'scrape' && shouldUseTemuCdp(opts.config, opts.platform, opts.targetUrl)) {
    try {
      const { wsUrl, browserVersion } = await resolveCdpWsEndpoint(opts.config.temuCdpEndpoint);
      const browser = await chromium.connectOverCDP(wsUrl, { timeout: 10_000 });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => undefined);
        throw new Error('本机 Chrome 未暴露默认上下文');
      }
      const dedicatedPage = await context.newPage();
      const record = registerManagedWindow({
        kind: opts.kind,
        label: `${opts.label} [本机Chrome接管]`,
        platform: opts.platform ?? null,
        site: opts.site,
        profileKey: `cdp:${opts.config.temuCdpEndpoint}`,
        profileDir: null,
        headless: false,
        browserLabel: `本机 Chrome CDP${browserVersion ? ` (${browserVersion})` : ''}`,
        viewport: { width: 1440, height: 900 },
        context,
        browser,
        socksBridge: null,
        initialPage: dedicatedPage,
        accountId: opts.accountId ?? null,
        runId: opts.runId ?? null,
        autoDismissDialogs: opts.autoDismissDialogs ?? true,
        initialState: 'open',
        releaseProfileLock: null,
        pidOverride: null,
        cdpAttached: true,
      });
      return record;
    } catch (cdpErr) {
      console.warn(
        `[browserManager] Temu CDP 接管失败（${(cdpErr as Error).message}），自动回退到 Patchright 独立环境`,
      );
    }
  }

  if (opts.db && opts.proxyUrl) {
    await ensureMihomoAliveForProxy(opts.db, opts.proxyUrl);
  }

  let socksBridge: LocalProxyBridge | null = null;
  let proxyOpt: { server: string; username?: string; password?: string } | undefined;

  if (opts.proxyUrl) {
    const parsed = parseProxySpec(opts.proxyUrl);
    if (parsed.proxyType === 'socks5') {
      if (parsed.username || parsed.password) {
        socksBridge = await createLocalSocksBridge(opts.proxyUrl);
        proxyOpt = { server: socksBridge.localProxyUrl };
      } else {
        proxyOpt = { server: `socks5://${parsed.host}:${parsed.port}` };
      }
    } else {
      proxyOpt = {
        server: `${parsed.proxyType}://${parsed.host}:${parsed.port}`,
        ...(parsed.username ? { username: parsed.username } : {}),
        ...(parsed.password ? { password: parsed.password } : {}),
      };
    }
  }

  const localeMeta = SITE_LOCALE_MAP[opts.site.toUpperCase()] ?? SITE_LOCALE_MAP.US!;
  const channels = resolveBrowserChannelCandidates(opts.config.browserChannel);
  const canShowWindow = process.platform !== 'linux' || Boolean(process.env.DISPLAY);
  const headless =
    !canShowWindow || (process.env.NODE_ENV === 'test' && opts.config.headless)
      ? true
      : opts.forceVisible
        ? false
        : opts.config.headless;
  const shouldPersist = opts.forcePersist ?? opts.config.persistProfile;
  const viewport = { width: 1440, height: 900 };

  let profileDir: string | null = null;
  let releaseLock: (() => void) | null = null;

  try {
    if (shouldPersist) {
      profileDir = profileDirOfKey(opts.profileKey);
      releaseLock = await acquireProfileLock(profileDir, opts.label, { waitMs: opts.lockWaitMs ?? 0 });
      await mkdir(profileDir, { recursive: true });

      const lockCheck = await cleanStaleProfileLocks(profileDir);
      if (lockCheck.blockedByLiveProcess) {
        throw conflict(`检测到后台仍有未关闭的浏览器进程占用配置目录（${opts.profileKey}），请先在「浏览器窗口」面板强制关闭或清理`);
      }
      if (!headless) {
        await sanitizeOffscreenWindowPlacement(profileDir);
      }
    }

    const launchArgs = [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      ...(!headless && process.platform !== 'linux' ? ['--window-position=80,60', '--window-size=1360,860'] : []),
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
    ];

    let lastErr: Error | null = null;
    for (const channel of channels) {
      try {
        let context: BrowserContext;
        let browser: Browser | null = null;
        const browserLabel = channel ? `Patchright (${channel})` : 'Patchright (Chromium)';

        if (shouldPersist && profileDir) {
          context = await chromium.launchPersistentContext(profileDir, {
            ...(channel ? { channel } : {}),
            headless,
            timeout: 30_000,
            ...(proxyOpt ? { proxy: proxyOpt } : {}),
            viewport,
            locale: localeMeta.locale,
            timezoneId: localeMeta.timezoneId,
            args: launchArgs,
          });
        } else {
          browser = await chromium.launch({
            ...(channel ? { channel } : {}),
            headless,
            timeout: 30_000,
            ...(proxyOpt ? { proxy: proxyOpt } : {}),
            args: launchArgs,
          });
          context = await browser.newContext({
            viewport,
            locale: localeMeta.locale,
            timezoneId: localeMeta.timezoneId,
          });
        }

        const initialPage = pickLivePages(context)[0] ?? (await context.newPage());
        const resolvedPid = await resolveBrowserProcessPid(context, browser);
        let initialState: BrowserWindowState = 'open';
        const shouldStartMinimized = shouldStartWindowMinimized({
          backgroundWindow: opts.backgroundWindow,
          headless,
          platform: opts.platform,
        });
        if (shouldStartMinimized) {
          const minimized = await minimizeBrowserWindow(context, initialPage);
          if (minimized) initialState = 'minimized';
        }

        const record = registerManagedWindow({
          kind: opts.kind,
          label: opts.label,
          platform: opts.platform ?? null,
          site: opts.site,
          profileKey: opts.profileKey,
          profileDir,
          headless,
          browserLabel,
          viewport,
          context,
          browser,
          socksBridge,
          initialPage,
          accountId: opts.accountId ?? null,
          runId: opts.runId ?? null,
          autoDismissDialogs: opts.autoDismissDialogs ?? opts.kind === 'scrape',
          initialState,
          releaseProfileLock: releaseLock,
          pidOverride: resolvedPid,
        });
        return record;
      } catch (err) {
        lastErr = err as Error;
        // 仅在浏览器可执行文件缺失时尝试下一个 channel；目录锁/代理/超时错误立即失败，避免连启 3 个进程
        if (!isExecutableMissingError(err)) {
          break;
        }
      }
    }

    if (lastErr && isProfileLockError(lastErr)) {
      throw conflict(`浏览器配置目录被占用（${opts.profileKey}），请先在「浏览器窗口」面板强制关闭冲突窗口后再试`);
    }
    throw new Error(
      `启动内置反指纹浏览器失败：${lastErr?.message ?? '未检测到 Chrome/Edge/Chromium'}（如在 Linux 服务器运行，请执行 npx patchright install chromium）`,
    );
  } catch (err) {
    if (releaseLock) releaseLock();
    if (socksBridge) await socksBridge.close().catch(() => undefined);
    throw err;
  }
}

export function getManagedWindowRecord(windowId: string): ManagedWindowRecord | null {
  return windows.get(windowId) ?? null;
}

export function getManagedWindowCount(): number {
  let count = 0;
  for (const w of windows.values()) {
    if (w.state !== 'closed') count++;
  }
  return count;
}

export function listManagedWindows(opts?: { kinds?: BrowserWindowKind[] }): ManagedBrowserWindow[] {
  const allowed = opts?.kinds ? new Set(opts.kinds) : null;
  const out: ManagedBrowserWindow[] = [];
  for (const w of [...windows.values()]) {
    if (w.state === 'closed') {
      windows.delete(w.windowId);
      continue;
    }
    if (w.isClosed()) {
      finalizeWindowClosed(w);
      continue;
    }
    if (allowed && !allowed.has(w.kind)) continue;
    out.push(toPublicManagedWindow(w));
  }
  out.sort((a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt));
  return out;
}

export async function focusManagedWindow(windowId: string): Promise<ManagedBrowserWindow> {
  const w = windows.get(windowId);
  if (!w) throw notFound('该浏览器窗口不存在或已关闭');
  if (w.state === 'closed' || w.isClosed()) {
    finalizeWindowClosed(w);
    throw gone('该浏览器窗口已被关闭');
  }
  const page = w.getLivePage();
  if (!page) {
    finalizeWindowClosed(w);
    throw gone('该浏览器窗口已无活跃标签页');
  }
  if (w.cdpAttached) {
    await page.bringToFront().catch(() => undefined);
  } else {
    await ensureWindowVisible(w.context, page);
  }
  w.state = 'open';
  w.lastActiveAtMs = Date.now();
  return toPublicManagedWindow(w);
}

export async function closeManagedWindow(
  windowId: string,
  opts?: { force?: boolean; killFn?: (pid: number) => Promise<boolean> },
): Promise<{ ok: true; closed: boolean; forced: boolean }> {
  const w = windows.get(windowId);
  if (!w) return { ok: true, closed: false, forced: false };
  if (w.closingPromise) {
    const res = await w.closingPromise;
    return { ok: true, ...res };
  }

  const doClose = async (): Promise<{ closed: boolean; forced: boolean }> => {
    w.state = 'closing';
    w.autoDismissDialogs = true;
    const pid = w.pid;
    let forced = false;

    if (w.cdpAttached) {
      // 安全保护：CDP 附着到用户日常 Chrome 时，只关我们创建的那个独立标签页并断连 WebSocket，绝不关 context 或杀 Chrome 进程！
      const tab = w.activePage;
      await Promise.race([
        Promise.allSettled([
          tab && !tab.isClosed() ? tab.close().catch(() => undefined) : Promise.resolve(),
          w.browser?.close().catch(() => undefined) ?? Promise.resolve(),
        ]),
        sleep(4000),
      ]);
      finalizeWindowClosed(w);
      return { closed: true, forced: false };
    }

    if (!opts?.force) {
      const graceful = Promise.allSettled([
        w.context.close().catch(() => undefined),
        w.browser?.close().catch(() => undefined) ?? Promise.resolve(),
      ]);
      const timedOut = await Promise.race([
        graceful.then(() => false),
        sleep(5000).then(() => true),
      ]);
      if (timedOut && pid && isProcessAlive(pid)) {
        const killer = opts?.killFn ?? forceKillProcessTree;
        forced = await killer(pid).catch(() => false);
      }
    } else {
      if (pid) {
        const killer = opts?.killFn ?? forceKillProcessTree;
        forced = await killer(pid).catch(() => false);
      }
      await Promise.race([
        Promise.allSettled([
          w.context.close().catch(() => undefined),
          w.browser?.close().catch(() => undefined) ?? Promise.resolve(),
        ]),
        sleep(1500),
      ]);
    }

    const bridge = w.socksBridge;
    w.socksBridge = null;
    if (bridge) {
      await Promise.race([bridge.close().catch(() => undefined), sleep(2500)]);
    }

    finalizeWindowClosed(w);
    return { closed: true, forced };
  };

  w.closingPromise = doClose();
  try {
    const res = await w.closingPromise;
    return { ok: true, ...res };
  } finally {
    w.closingPromise = null;
  }
}

export async function closeAllManagedWindows(opts?: {
  kinds?: BrowserWindowKind[];
  force?: boolean;
}): Promise<{ ok: true; closed: number }> {
  const allowed = opts?.kinds ? new Set(opts.kinds) : null;
  const targets = [...windows.values()].filter((w) => !allowed || allowed.has(w.kind));
  const results = await Promise.all(targets.map((w) => closeManagedWindow(w.windowId, { force: opts?.force })));
  return { ok: true, closed: results.filter((r) => r.closed).length };
}

export async function shutdownAllManagedWindows(): Promise<void> {
  await closeAllManagedWindows({ force: false });
  // 若仍有残留窗口未及时退出，做一次强制兜底回收
  if (windows.size > 0) {
    await closeAllManagedWindows({ force: true });
  }
}

/** 仅供测试重置内部状态使用。 */
export function _resetBrowserManagerForTest(): void {
  windows.clear();
  profileLocks.clear();
  singleFlightMap.clear();
}
