import { rm } from 'node:fs/promises';
import net from 'node:net';
import { adapterForUrl } from '@radar/adapters';
import type { CleanViewerOpenRequest, CleanViewerOpenResponse, Platform } from '@radar/contracts';
import type { BrowserContext, Page } from 'patchright';
import type { Db, Queryable } from '../db';
import { HttpError, badGateway, badRequest } from '../http';
import { parseProxySpec } from '../services/proxySpec';
import {
  closeManagedWindow,
  ensureWindowVisible,
  launchManagedBrowserWindow,
  profileDirOfKey,
  withSingleFlight,
  type ManagedWindowRecord,
} from './browserManager';
import { parseHtmlWithAdapters } from './commercialApiEngine';
import { loadScraperConfig } from './config';
import { registerInteractiveSession } from './interactive';
import { ensureMihomoAliveForProxy } from './subscriptions';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

interface ActiveCleanViewer {
  key: string;
  site: string;
  proxyUrl: string | null;
  proxyLabel: string;
  profileKey: string;
  window: ManagedWindowRecord;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const activeViewers = new Map<string, ActiveCleanViewer>();
const VIEWER_IDLE_TTL_MS = 45 * 60 * 1000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isLoopbackHost(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

export function isProxyNavigationError(err: unknown): boolean {
  const msg = String((err as Error | undefined)?.message ?? err ?? '');
  return /ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_SOCKS_CONNECTION_FAILED|ERR_NO_SUPPORTED_PROXIES|ERR_PROXY_AUTH_REQUESTED|ERR_CONNECTION_REFUSED/i.test(
    msg,
  );
}

/** 快速检测本机回环代理端口（如 Mihomo 42xxx / 本地代理客户端）是否真正在监听，避免把死端口传给 Chromium 导致 500。 */
export function probeLoopbackTcp(host: string, port: number, timeoutMs = 350): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    const sock = net.createConnection({ host: host === 'localhost' ? '127.0.0.1' : host, port });
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

function normalizeTargetUrlForSite(rawUrl: string, platform: Platform, site: string): string {
  const u = new URL(rawUrl);
  if (platform === 'temu') {
    const cleanSite = site.trim().toUpperCase();
    // 非美区商品若历史 URL 丢失了国家路径前缀（如 /goods.html），自动补回对应站点前缀，防止跳回默认站点报假售罄
    const hasLocalePrefix = /^\/([a-z]{2})(?:-[a-z0-9]{2,8})*(?=\/|$)/i.test(u.pathname);
    if (cleanSite && cleanSite !== 'US' && !hasLocalePrefix) {
      const seg = cleanSite === 'GB' ? 'uk' : cleanSite.toLowerCase();
      u.pathname = `/${seg}${u.pathname.startsWith('/') ? '' : '/'}${u.pathname}`;
    }
  }
  return u.href;
}

/**
 * 为纯净看品窗口挑选最优出口代理（只读挑选，不占用 proxies.status='busy'，避免阻塞后台定时采集任务）：
 * - 对本机回环代理（127.0.0.1 / localhost）先尝试拉起 Mihomo 并做 350ms TCP 端口探测；
 * - 自动跳过未监听的死端口，若全部代理均不可达则平滑回退本机直连。
 */
export async function pickCleanViewerProxy(
  db: Queryable,
  site: string,
  opts?: {
    probeTcp?: (host: string, port: number, timeoutMs?: number) => Promise<boolean>;
    ensureMihomo?: (db: Queryable, proxyUrl: string) => Promise<void>;
  },
): Promise<{ proxyUrl: string | null; proxyLabel: string }> {
  const cleanSite = site.trim().toUpperCase();
  const { rows } = await db.query<Row>('SELECT * FROM proxies WHERE enabled = TRUE ORDER BY id ASC');

  if (rows.length === 0) {
    return { proxyUrl: null, proxyLabel: '本机直连（未配置代理池）' };
  }

  const probeTcp = opts?.probeTcp ?? probeLoopbackTcp;
  const ensureMihomo = opts?.ensureMihomo ?? ensureMihomoAliveForProxy;

  const scored = rows
    .map((p) => {
      const pCountry = p.country ? String(p.country).trim().toUpperCase() : null;
      const hasErr = p.status === 'error' || Boolean(p.last_error);
      const statusBonus = hasErr ? -80 : p.status === 'idle' ? 30 : p.status === 'busy' ? 18 : 8;
      const countryBonus = pCountry === cleanSite ? 60 : pCountry == null ? 15 : -10;
      const score = countryBonus + statusBonus + Number(p.health_score ?? 100) * 0.25;
      return { p, score };
    })
    .sort((a, b) => b.score - a.score);

  let mihomoEnsured = false;
  let skippedDeadLoopback = 0;

  for (const { p } of scored) {
    const rawProxyUrl = String(p.proxy_url ?? '').trim();
    if (!rawProxyUrl) continue;

    let parsed: ReturnType<typeof parseProxySpec> | null = null;
    try {
      parsed = parseProxySpec(rawProxyUrl);
    } catch {
      continue;
    }

    if (isLoopbackHost(parsed.host)) {
      if (!mihomoEnsured && (p.subscription_id != null || parsed.port >= 42000)) {
        mihomoEnsured = true;
        await ensureMihomo(db, rawProxyUrl).catch(() => undefined);
      }
      const alive = await probeTcp(parsed.host, parsed.port, 350).catch(() => false);
      if (!alive) {
        skippedDeadLoopback++;
        continue;
      }
    }

    return {
      proxyUrl: rawProxyUrl,
      proxyLabel: `${p.label} · ${p.masked_label}${p.country ? ` (${String(p.country).trim()})` : ''}`,
    };
  }

  return {
    proxyUrl: null,
    proxyLabel:
      skippedDeadLoopback > 0 ? '本机直连（代理节点未监听，已自动回退直连）' : '本机直连（未配置代理池）',
  };
}

async function closeViewerInstance(v: ActiveCleanViewer): Promise<void> {
  if (v.idleTimer) clearTimeout(v.idleTimer);
  v.idleTimer = null;
  activeViewers.delete(v.key);
  await closeManagedWindow(v.window.windowId);
}

function touchViewerIdleTimer(v: ActiveCleanViewer): void {
  if (v.idleTimer) clearTimeout(v.idleTimer);
  v.idleTimer = setTimeout(() => {
    void closeViewerInstance(v);
  }, VIEWER_IDLE_TTL_MS);
  v.idleTimer.unref?.();
}

/**
 * 零注入检测 Temu 页面是否落入 status=5 软风控假售罄；若是则自动清空站点 Cookie 并重开干净游客态自愈重试一次。
 */
async function navigateAndAutoHealTemu(
  context: BrowserContext,
  initialPage: Page,
  targetUrl: string,
  platform: Platform,
): Promise<{ finalPage: Page; autoRecovered: boolean }> {
  await initialPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 28_000 });
  if (platform !== 'temu') {
    return { finalPage: initialPage, autoRecovered: false };
  }

  await sleep(process.env.NODE_ENV === 'test' ? 150 : 950);
  if (initialPage.isClosed()) {
    return { finalPage: initialPage, autoRecovered: false };
  }
  const html = await initialPage.content().catch(() => '');
  if (!html) return { finalPage: initialPage, autoRecovered: false };

  const parsed = parseHtmlWithAdapters(html, initialPage.url() || targetUrl, [], 1);
  const isFakeSoldOut = Boolean(parsed.risk && (parsed.risk.includes('status=5') || parsed.risk.includes('isErrorPage')));
  if (!isFakeSoldOut) {
    return { finalPage: initialPage, autoRecovered: false };
  }

  // 检测到 Temu 软风控假售罄：自动清空 Cookie 建立全新游客会话并重刷一次
  await context.clearCookies().catch(() => undefined);
  const freshPage = await context.newPage();
  await initialPage.close().catch(() => undefined);
  await ensureWindowVisible(context, freshPage).catch(() => undefined);
  await freshPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 28_000 });
  return { finalPage: freshPage, autoRecovered: true };
}

function wrapNavigationError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const raw = String((err as Error | undefined)?.message ?? err ?? '未知网络错误')
    .split('\n')[0]!
    .slice(0, 180);
  if (isProxyNavigationError(err)) {
    return badGateway(`代理通道连接失败，请检查代理池状态或切换可用节点（${raw}）`, 'proxy_connection_failed');
  }
  return badGateway(`目标页面加载失败（${raw}）`, 'navigation_failed');
}

export async function openInCleanViewer(
  db: Db,
  rawInput: CleanViewerOpenRequest,
  opts: { isAdmin: boolean },
): Promise<CleanViewerOpenResponse> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawInput.url.trim());
  } catch {
    throw badRequest('商品或店铺链接格式不正确');
  }
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw badRequest('仅支持 http / https 协议链接');
  }

  const adapter = adapterForUrl(parsedUrl);
  if (!adapter) {
    throw badRequest('仅支持打开已适配的跨境电商平台链接（Temu / Walmart / eBay / 美客多 / Amazon）');
  }

  const platform: Platform = rawInput.platform ?? adapter.platform;
  const site = (rawInput.site?.trim() || adapter.site(parsedUrl) || 'US').toUpperCase();
  const targetUrl = normalizeTargetUrlForSite(parsedUrl.href, platform, site);

  const [scraperCfg, pickedProxy] = await Promise.all([loadScraperConfig(db), pickCleanViewerProxy(db, site)]);
  const formatPublicLabel = (label: string) => (opts.isAdmin ? label : `${site} 纯净出口`);

  const canShowDesktopWindow =
    (process.platform !== 'linux' || Boolean(process.env.DISPLAY)) && process.env.NODE_ENV !== 'test';
  const useNativeWindow = !rawInput.preferEmbedded && canShowDesktopWindow;

  if (useNativeWindow) {
    const openNativeWithProxy = async (
      proxyUrl: string | null,
      rawProxyLabel: string,
      allowDirectRetry: boolean,
    ): Promise<CleanViewerOpenResponse> => {
      const publicProxyLabel = formatPublicLabel(rawProxyLabel);
      const viewerKey = `${site}::${proxyUrl ?? 'direct'}`;
      const profileKey = `clean-viewer-v1-${site}`;

      // 同站点看品窗使用 single-flight 串行化，防止双击连点并发拉起两个 Chrome 抢同一 profileDir
      const attempt = await withSingleFlight(`clean-viewer::${viewerKey}`, async (): Promise<
        { ok: true; response: CleanViewerOpenResponse } | { ok: false; err: unknown; retryDirect: boolean }
      > => {
        let viewer = activeViewers.get(viewerKey) ?? null;

        if (viewer && (viewer.window.isClosed() || viewer.window.state === 'closed')) {
          await closeViewerInstance(viewer);
          viewer = null;
        }

        if (viewer && rawInput.resetCookies) {
          await closeViewerInstance(viewer);
          await rm(profileDirOfKey(profileKey), { recursive: true, force: true }).catch(() => undefined);
          viewer = null;
        }

        let page: Page | null = null;
        let reused = false;

        if (viewer) {
          try {
            const existingPages = viewer.window.context.pages().filter((p) => !p.isClosed());
            if (existingPages.length === 0) {
              await closeViewerInstance(viewer);
              viewer = null;
            } else if (existingPages.length === 1 && existingPages[0]!.url() === 'about:blank') {
              page = existingPages[0]!;
              reused = true;
            } else {
              if (existingPages.length >= 6) {
                await existingPages[0]!.close().catch(() => undefined);
              }
              page = await viewer.window.context.newPage();
              reused = true;
            }
          } catch {
            if (viewer) await closeViewerInstance(viewer);
            viewer = null;
          }
        }

        let createdFresh = false;
        if (!viewer || !page) {
          if (rawInput.resetCookies) {
            await rm(profileDirOfKey(profileKey), { recursive: true, force: true }).catch(() => undefined);
          }
          const win = await launchManagedBrowserWindow({
            db,
            config: scraperCfg,
            kind: 'viewer',
            label: `纯净看品窗 · ${site}`,
            platform,
            site,
            proxyUrl,
            profileKey,
            forcePersist: true,
            forceVisible: true,
          });
          viewer = {
            key: viewerKey,
            site,
            proxyUrl,
            proxyLabel: rawProxyLabel,
            profileKey,
            window: win,
            idleTimer: null,
          };
          activeViewers.set(viewerKey, viewer);
          win.onClosed(() => {
            if (activeViewers.get(viewerKey) === viewer) {
              if (viewer.idleTimer) clearTimeout(viewer.idleTimer);
              activeViewers.delete(viewerKey);
            }
          });
          page = win.getLivePage() ?? (await win.context.newPage());
          createdFresh = true;
        }

        touchViewerIdleTimer(viewer);
        viewer.window.platform = platform;
        viewer.window.lastActiveAtMs = Date.now();
        await ensureWindowVisible(viewer.window.context, page);
        viewer.window.state = 'open';

        try {
          const { finalPage, autoRecovered } = await navigateAndAutoHealTemu(viewer.window.context, page, targetUrl, platform);
          viewer.window.activePage = finalPage;
          return {
            ok: true,
            response: {
              ok: true,
              mode: 'native_window',
              sessionId: null,
              windowId: viewer.window.windowId,
              url: targetUrl,
              reused,
              platform,
              site,
              proxyLabel: publicProxyLabel,
              autoRecoveredFakeSoldOut: autoRecovered,
              message: autoRecovered
                ? `已在纯净 ${site} 反指纹窗口打开，并自动清除了 Temu 假售罄风控 Cookie（${publicProxyLabel}）`
                : reused
                  ? `已复用并置顶纯净 ${site} 看品窗口（${publicProxyLabel}）`
                  : `已在纯净 ${site} 反指纹窗口打开（零插件冲突 · 游客态 · ${publicProxyLabel}）`,
            },
          };
        } catch (err) {
          if (createdFresh && viewer) {
            await closeViewerInstance(viewer);
          } else if (viewer && proxyUrl != null && isProxyNavigationError(err)) {
            await closeViewerInstance(viewer);
          }
          const retryDirect = allowDirectRetry && proxyUrl != null && isProxyNavigationError(err);
          return { ok: false, err, retryDirect };
        }
      });

      if (attempt.ok) return attempt.response;
      if (attempt.retryDirect) {
        return openNativeWithProxy(null, '本机直连（代理断连已自动回退直连）', false);
      }
      throw wrapNavigationError(attempt.err);
    };

    return openNativeWithProxy(pickedProxy.proxyUrl, pickedProxy.proxyLabel, true);
  }

  // 云服务器无桌面环境（或指定内嵌预览）：启动无头反指纹内核并推流至看板内嵌交互窗口
  const openEmbeddedWithProxy = async (
    proxyUrl: string | null,
    rawProxyLabel: string,
    allowDirectRetry: boolean,
  ): Promise<CleanViewerOpenResponse> => {
    const publicProxyLabel = formatPublicLabel(rawProxyLabel);
    const win = await launchManagedBrowserWindow({
      db,
      config: { ...scraperCfg, headless: true, persistProfile: false },
      kind: 'viewer',
      label: `内嵌看品窗 · ${platform.toUpperCase()} (${site})`,
      platform,
      site,
      proxyUrl,
      profileKey: `clean-preview-${site}`,
      forcePersist: false,
      forceVisible: false,
    });

    try {
      const initialPage = win.getLivePage() ?? (await win.context.newPage());
      const { finalPage, autoRecovered } = await navigateAndAutoHealTemu(win.context, initialPage, targetUrl, platform);
      win.activePage = finalPage;
      const session = registerInteractiveSession({
        purpose: 'preview',
        platform,
        site,
        promptMessage: `当前通过「${publicProxyLabel}」零插件纯净游客环境访问 ${site} 站点。若遇平台偶发限流，可随时点上方「清缓存重刷」。`,
        page: finalPage,
        window: win,
        viewport: win.viewport,
        ttlMs: 10 * 60 * 1000,
        cleanup: async () => {
          await closeManagedWindow(win.windowId);
        },
      });

      return {
        ok: true,
        mode: 'embedded_modal',
        sessionId: session.sessionId,
        windowId: win.windowId,
        url: targetUrl,
        reused: false,
        platform,
        site,
        proxyLabel: publicProxyLabel,
        autoRecoveredFakeSoldOut: autoRecovered,
        message: autoRecovered
          ? `已打开内嵌纯净浏览窗，并自动恢复了 Temu 假售罄拦截（${publicProxyLabel}）`
          : `已打开内嵌纯净浏览窗（${publicProxyLabel}）`,
      };
    } catch (err) {
      await closeManagedWindow(win.windowId);
      if (allowDirectRetry && proxyUrl != null && isProxyNavigationError(err)) {
        return openEmbeddedWithProxy(null, '本机直连（代理断连已自动回退直连）', false);
      }
      throw wrapNavigationError(err);
    }
  };

  return openEmbeddedWithProxy(pickedProxy.proxyUrl, pickedProxy.proxyLabel, true);
}

export async function resetCleanViewerCache(site?: string): Promise<{ closedWindows: number; site: string }> {
  const cleanSite = (site?.trim() || 'ALL').toUpperCase();
  let closedWindows = 0;

  for (const v of [...activeViewers.values()]) {
    if (cleanSite === 'ALL' || v.site === cleanSite) {
      await closeViewerInstance(v);
      await rm(profileDirOfKey(v.profileKey), { recursive: true, force: true }).catch(() => undefined);
      closedWindows++;
    }
  }

  if (cleanSite !== 'ALL') {
    await rm(profileDirOfKey(`clean-viewer-v1-${cleanSite}`), { recursive: true, force: true }).catch(() => undefined);
  }
  return { closedWindows, site: cleanSite };
}

export async function shutdownAllCleanViewers(): Promise<void> {
  await Promise.all([...activeViewers.values()].map((v) => closeViewerInstance(v)));
}
