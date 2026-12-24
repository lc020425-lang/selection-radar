import { randomUUID } from 'node:crypto';
import { adapterForUrl } from '@radar/adapters';
import type {
  InteractiveActionInput,
  InteractiveFrame,
  InteractivePurpose,
  InteractiveSession,
  Platform,
} from '@radar/contracts';
import type { Page } from 'patchright';
import { HttpError, badRequest, gone, notFound } from '../http';
import {
  ensureWindowVisible,
  isTargetClosedError,
  type ManagedWindowRecord,
} from './browserManager';

export interface ManagedInteractiveSession {
  sessionId: string;
  purpose: InteractivePurpose;
  platform: Platform;
  site: string;
  promptMessage: string | null;
  runId: string | null;
  trackName: string | null;
  accountId: number | null;
  accountLabel: string | null;
  page: Page;
  window: ManagedWindowRecord | null;
  viewport: { width: number; height: number };
  expiresAtMs: number;
  manualOutcome: 'pending' | 'resumed' | 'aborted';
  inFlightShot: Promise<string | null> | null;
  actionChain: Promise<unknown>;
  cleanup?: () => Promise<void>;
  expiryTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
}

const sessions = new Map<string, ManagedInteractiveSession>();
const recentlyClosedSessions = new Set<string>();
const MAX_CLOSED_HISTORY = 250;

function recordRecentlyClosed(sessionId: string): void {
  recentlyClosedSessions.add(sessionId);
  if (recentlyClosedSessions.size > MAX_CLOSED_HISTORY) {
    const first = recentlyClosedSessions.values().next().value;
    if (first) recentlyClosedSessions.delete(first);
  }
}

function clampCoord(val: number | undefined, max: number): number {
  if (val == null || !Number.isFinite(val)) return Math.round(max / 2);
  return Math.max(0, Math.min(max - 1, Math.round(val)));
}

function resolveLivePage(s: ManagedInteractiveSession): Page | null {
  if (s.closed) return null;
  if (s.window) {
    if (s.window.state === 'closed') return null;
    const live = s.window.getLivePage();
    if (live) {
      s.page = live;
      return live;
    }
    return null;
  }
  return s.page.isClosed() ? null : s.page;
}

function resolvePageCount(s: ManagedInteractiveSession): number {
  if (s.closed) return 0;
  try {
    const ctx = s.window?.context ?? s.page.context();
    return ctx.pages().filter((p) => !p.isClosed()).length;
  } catch {
    return s.page.isClosed() ? 0 : 1;
  }
}

function requireActiveSession(sessionId: string): { session: ManagedInteractiveSession; page: Page } {
  const s = sessions.get(sessionId);
  if (!s) {
    if (recentlyClosedSessions.has(sessionId)) {
      throw gone('浏览器窗口已关闭，当前交互会话已结束', 'session_closed');
    }
    throw notFound('远程浏览器会话不存在或已超时');
  }
  const page = resolveLivePage(s);
  if (!page) {
    void markSessionExternallyClosed(sessionId);
    throw gone('浏览器窗口已被关闭，当前交互会话已结束', 'session_closed');
  }
  return { session: s, page };
}

async function markSessionExternallyClosed(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s || s.closed) return;
  s.closed = true;
  sessions.delete(sessionId);
  recordRecentlyClosed(sessionId);
  if (s.expiryTimer) clearTimeout(s.expiryTimer);
  if (s.window && s.window.sessionId === sessionId) {
    s.window.sessionId = null;
  }
  if (s.cleanup) {
    await s.cleanup().catch(() => undefined);
  }
}

export async function toPublicInteractiveSession(s: ManagedInteractiveSession): Promise<InteractiveSession> {
  const page = resolveLivePage(s);
  let currentUrl = '';
  let title = '';
  if (page) {
    try {
      currentUrl = page.url() || '';
      title = (await page.title().catch(() => '')) || '';
    } catch {
      /* page may be navigating */
    }
  }
  const pageCount = resolvePageCount(s);
  const state = s.closed ? 'closed' : (s.window?.state ?? 'open');
  return {
    sessionId: s.sessionId,
    purpose: s.purpose,
    platform: s.platform,
    site: s.site,
    title:
      title ||
      (s.purpose === 'login'
        ? `${s.platform.toUpperCase()} 账号登录`
        : s.purpose === 'preview'
          ? `${s.platform.toUpperCase()} · ${s.site} 纯净看品窗`
          : '安全验证'),
    currentUrl,
    promptMessage: s.promptMessage,
    runId: s.runId,
    trackName: s.trackName,
    accountId: s.accountId,
    accountLabel: s.accountLabel,
    expiresAt: new Date(s.expiresAtMs).toISOString(),
    viewport: s.viewport,
    windowId: s.window?.windowId ?? null,
    pageCount,
    state,
  };
}

export function registerInteractiveSession(opts: {
  purpose: InteractivePurpose;
  platform: Platform;
  site: string;
  promptMessage?: string | null;
  runId?: string | null;
  trackName?: string | null;
  accountId?: number | null;
  accountLabel?: string | null;
  page: Page;
  window?: ManagedWindowRecord | null;
  viewport?: { width: number; height: number };
  ttlMs: number;
  cleanup?: () => Promise<void>;
}): ManagedInteractiveSession {
  const sessionId = randomUUID();
  const entry: ManagedInteractiveSession = {
    sessionId,
    purpose: opts.purpose,
    platform: opts.platform,
    site: opts.site,
    promptMessage: opts.promptMessage ?? null,
    runId: opts.runId ?? null,
    trackName: opts.trackName ?? null,
    accountId: opts.accountId ?? null,
    accountLabel: opts.accountLabel ?? null,
    page: opts.page,
    window: opts.window ?? null,
    viewport: opts.viewport ?? { width: 1440, height: 900 },
    expiresAtMs: Date.now() + Math.max(15_000, opts.ttlMs),
    manualOutcome: 'pending',
    inFlightShot: null,
    actionChain: Promise.resolve(),
    cleanup: opts.cleanup,
    closed: false,
  };

  if (entry.window) {
    entry.window.sessionId = sessionId;
    entry.window.onClosed(() => {
      void markSessionExternallyClosed(sessionId);
    });
  } else {
    // 无 ManagedWindowRecord 时也挂接页面关闭监听，防止手动关窗留下僵尸会话
    opts.page.on('close', () => {
      try {
        const remaining = opts.page.context().pages().filter((p) => !p.isClosed());
        if (remaining.length > 0) {
          entry.page = remaining[remaining.length - 1]!;
          return;
        }
      } catch {
        /* ignore */
      }
      void markSessionExternallyClosed(sessionId);
    });
  }

  if ((opts.purpose === 'login' || opts.purpose === 'preview') && opts.cleanup) {
    entry.expiryTimer = setTimeout(() => {
      void closeInteractiveSession(sessionId);
    }, Math.max(30_000, opts.ttlMs));
    entry.expiryTimer.unref?.();
  }

  sessions.set(sessionId, entry);
  return entry;
}

export function getManagedSession(sessionId: string): ManagedInteractiveSession | null {
  const s = sessions.get(sessionId);
  if (!s) return null;
  if (s.closed || !resolveLivePage(s)) {
    void markSessionExternallyClosed(sessionId);
    return null;
  }
  return s;
}

export function isSessionRecentlyClosed(sessionId: string): boolean {
  return recentlyClosedSessions.has(sessionId);
}

export function findActiveLoginSessionForAccount(accountId: number): ManagedInteractiveSession | null {
  for (const s of [...sessions.values()]) {
    if (s.purpose === 'login' && s.accountId === accountId) {
      if (s.closed || !resolveLivePage(s)) {
        void markSessionExternallyClosed(s.sessionId);
        continue;
      }
      return s;
    }
  }
  return null;
}

export function findActiveVerifySessionForRun(runId: string): ManagedInteractiveSession | null {
  for (const s of [...sessions.values()]) {
    if (s.purpose === 'verify' && s.runId === runId) {
      if (s.closed || !resolveLivePage(s)) {
        void markSessionExternallyClosed(s.sessionId);
        continue;
      }
      return s;
    }
  }
  return null;
}

export async function listInteractiveSessions(): Promise<InteractiveSession[]> {
  const out: InteractiveSession[] = [];
  for (const s of [...sessions.values()]) {
    if (s.closed || !resolveLivePage(s)) {
      void markSessionExternallyClosed(s.sessionId);
      continue;
    }
    if (Date.now() > s.expiresAtMs && (s.purpose === 'login' || s.purpose === 'preview')) {
      void closeInteractiveSession(s.sessionId);
      continue;
    }
    out.push(await toPublicInteractiveSession(s));
  }
  return out;
}

export async function closeInteractiveSession(sessionId: string): Promise<boolean> {
  const s = sessions.get(sessionId);
  if (!s) return false;
  s.closed = true;
  sessions.delete(sessionId);
  recordRecentlyClosed(sessionId);
  if (s.expiryTimer) clearTimeout(s.expiryTimer);
  if (s.window && s.window.sessionId === sessionId) {
    s.window.sessionId = null;
  }
  if (s.cleanup) {
    await s.cleanup().catch(() => undefined);
  }
  return true;
}

export function unregisterVerifySession(sessionId: string): void {
  const s = sessions.get(sessionId);
  if (!s) return;
  s.closed = true;
  sessions.delete(sessionId);
  recordRecentlyClosed(sessionId);
  if (s.expiryTimer) clearTimeout(s.expiryTimer);
  if (s.window && s.window.sessionId === sessionId) {
    s.window.sessionId = null;
  }
}

export function markVerifySessionOutcome(sessionId: string, outcome: 'resumed' | 'aborted'): InteractiveSession | null {
  const { session } = requireActiveSession(sessionId);
  session.manualOutcome = outcome;
  return null;
}

export async function captureInteractiveFrame(sessionId: string): Promise<InteractiveFrame> {
  const { session: s, page } = requireActiveSession(sessionId);
  if (s.window) s.window.lastActiveAtMs = Date.now();

  if (!s.inFlightShot) {
    s.inFlightShot = page
      .screenshot({ type: 'jpeg', quality: 68, timeout: 4500 })
      .then((buf) => buf.toString('base64'))
      .catch((err) => {
        if (isTargetClosedError(err) || !resolveLivePage(s)) {
          void markSessionExternallyClosed(sessionId);
        }
        return null;
      })
      .finally(() => {
        s.inFlightShot = null;
      });
  }

  const [jpegBase64, pub] = await Promise.all([s.inFlightShot, toPublicInteractiveSession(s)]);
  if (s.closed || !resolveLivePage(s)) {
    throw gone('浏览器窗口已被关闭，当前交互会话已结束', 'session_closed');
  }
  return {
    session: pub,
    jpegBase64,
    windowId: pub.windowId ?? null,
    pageCount: pub.pageCount,
    state: pub.state,
  };
}

export async function dispatchInteractiveAction(sessionId: string, action: InteractiveActionInput): Promise<InteractiveFrame> {
  const { session: s } = requireActiveSession(sessionId);

  // 同会话动作严格串行排队，杜绝并发点击/导航竞争引发 Execution context destroyed
  const runTask = async (): Promise<InteractiveFrame> => {
    const { session, page } = requireActiveSession(sessionId);

    // 人工正在操作时自动顺延会话有效期（至少保留 120 秒），避免输验证码到一半超时
    session.expiresAtMs = Math.max(session.expiresAtMs, Date.now() + 120_000);
    if (session.window) session.window.lastActiveAtMs = Date.now();
    if (session.expiryTimer && (session.purpose === 'login' || session.purpose === 'preview')) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = setTimeout(() => {
        void closeInteractiveSession(session.sessionId);
      }, 180_000);
      session.expiryTimer.unref?.();
    }

    const x = clampCoord(action.x, session.viewport.width);
    const y = clampCoord(action.y, session.viewport.height);

    // 前置校验放在 try 之外，绝不吞掉 400 HttpError 校验报错
    let validatedGotoTarget: string | null = null;
    if (action.kind === 'goto') {
      if (!action.url?.trim()) throw badRequest('请输入要跳转的网址');
      const target = /^https?:\/\//i.test(action.url.trim()) ? action.url.trim() : `https://${action.url.trim()}`;
      let parsedTarget: URL;
      try {
        parsedTarget = new URL(target);
      } catch {
        throw badRequest('网址格式不正确');
      }
      if (!['http:', 'https:'].includes(parsedTarget.protocol)) {
        throw badRequest('仅支持 http:// 或 https:// 协议链接');
      }
      if (session.purpose === 'preview' && !adapterForUrl(parsedTarget)) {
        throw badRequest('纯净看品窗仅允许访问支持的电商平台链接');
      }
      validatedGotoTarget = parsedTarget.href;
    }

    try {
      switch (action.kind) {
        case 'click':
          await page.mouse.click(x, y);
          break;
        case 'pointerdown':
          await page.mouse.move(x, y);
          await page.mouse.down();
          break;
        case 'pointermove':
          await page.mouse.move(x, y, { steps: 2 });
          break;
        case 'pointerup':
          if (action.x != null && action.y != null) await page.mouse.move(x, y);
          await page.mouse.up();
          break;
        case 'wheel':
          if (action.x != null && action.y != null) await page.mouse.move(x, y);
          await page.mouse.wheel(action.deltaX ?? 0, action.deltaY ?? 0);
          break;
        case 'type': {
          const txt = action.text ?? '';
          if (txt) {
            if (/^[\x20-\x7E]+$/.test(txt) && txt.length <= 120) {
              await page.keyboard.type(txt, { delay: 14 });
            } else {
              await page.keyboard.insertText(txt);
            }
          }
          break;
        }
        case 'press':
          if (action.key) await page.keyboard.press(action.key);
          break;
        case 'goto':
          await page.goto(validatedGotoTarget!, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          break;
        case 'reload':
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
          break;
        case 'back':
          await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null);
          break;
        case 'forward':
          await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null);
          break;
        case 'clear_cookies_reload':
          await page.context().clearCookies();
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 25_000 });
          break;
        case 'bringToFront':
        case 'focus':
          if (session.window) {
            await ensureWindowVisible(session.window.context, page);
            session.window.state = 'open';
          } else {
            await page.bringToFront();
          }
          break;
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (isTargetClosedError(err) || !resolveLivePage(session)) {
        await markSessionExternallyClosed(sessionId);
        throw gone('浏览器窗口已被关闭，当前交互会话已结束', 'session_closed');
      }
      // 显式导航/重载异常明确抛出给前端，鼠标微交互异常则容错返回最新帧
      if (action.kind === 'goto' || action.kind === 'reload' || action.kind === 'clear_cookies_reload') {
        throw badRequest(`页面操作失败：${(err as Error).message.slice(0, 180)}`);
      }
    }

    if (action.kind !== 'pointermove') {
      await new Promise((r) => setTimeout(r, 120));
    }
    return captureInteractiveFrame(sessionId);
  };

  const next = s.actionChain.then(runTask, runTask);
  s.actionChain = next.catch(() => undefined);
  return next;
}

/** 仅供测试清理使用。 */
export function _resetInteractiveSessionsForTest(): void {
  for (const s of sessions.values()) {
    if (s.expiryTimer) clearTimeout(s.expiryTimer);
  }
  sessions.clear();
  recentlyClosedSessions.clear();
}
