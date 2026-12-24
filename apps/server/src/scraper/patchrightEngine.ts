import { ALL_ADAPTERS, buildContext, findAdapter } from '@radar/adapters';
import {
  buildMercadoLibreFallbackCbtUrl,
  isMercadoLibreInternationalUrl,
  stripMercadoLibreClientFlags,
  type FinishReason,
  type Observation,
  type ObservationSource,
  type Pacing,
  type Platform,
} from '@radar/contracts';
import { Window } from 'happy-dom';
import type { BrowserContext, Page } from 'patchright';
import type { Queryable } from '../db';
import {
  closeManagedWindow,
  ensureWindowVisible,
  isTargetClosedError,
  launchManagedBrowserWindow,
  minimizeBrowserWindow,
} from './browserManager';
import { parseHtmlWithAdapters } from './commercialApiEngine';
import type { StoredScraperConfig } from './config';
import { registerInteractiveSession, unregisterVerifySession } from './interactive';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (min: number, max: number) => Math.floor(min + Math.random() * Math.max(1, max - min));

export const OBSERVATION_SOURCE_PRIORITY: Record<ObservationSource, number> = {
  api: 4,
  ssr: 3,
  fiber: 2,
  dom: 1,
};

function mergeShopInfo(
  primary: Observation['shop'],
  secondary: Observation['shop'],
): Observation['shop'] {
  if (!primary) return secondary ?? null;
  if (!secondary) return primary;
  return {
    id: primary.id ?? secondary.id,
    name: primary.name ?? secondary.name,
    sellerType: primary.sellerType ?? secondary.sellerType,
  };
}

/**
 * 按数据来源可信度（api > ssr > fiber > dom）无损合并同一商品：
 * - 高优先级来源（如 XHR API JSON）升级覆盖低优先级来源（如 DOM 卡片）的空缺/粗糙字段（尤其是 shop.id、rating、reviews、sold）
 * - 低优先级来源（DOM）绝不覆盖高优先级来源已采集的有效字段，仅做空字段兜底补齐
 */
export function mergeObservationWithPriority(
  prev: Observation,
  prevSource: ObservationSource,
  incoming: Observation,
  incomingSource: ObservationSource,
): { merged: Observation; source: ObservationSource; upgraded: boolean } {
  const prevRank = OBSERVATION_SOURCE_PRIORITY[prevSource] ?? 1;
  const nextRank = OBSERVATION_SOURCE_PRIORITY[incomingSource] ?? 1;
  const incomingHigher = nextRank > prevRank;
  const primary = incomingHigher ? incoming : prev;
  const secondary = incomingHigher ? prev : incoming;

  const merged: Observation = {
    ...secondary,
    ...Object.fromEntries(Object.entries(primary).filter(([, v]) => v != null)),
    title: primary.title || secondary.title,
    url: primary.url ?? secondary.url,
    image: primary.image ?? secondary.image,
    price: primary.price ?? secondary.price,
    listPrice: primary.listPrice ?? secondary.listPrice,
    sold: primary.sold ?? secondary.sold,
    recentSold: primary.recentSold ?? secondary.recentSold,
    reviews: primary.reviews ?? secondary.reviews,
    rating: primary.rating ?? secondary.rating,
    stock: primary.stock ?? secondary.stock,
    shop: mergeShopInfo(primary.shop, secondary.shop),
    categoryPath: primary.categoryPath ?? secondary.categoryPath,
    badges: primary.badges.length > 0 ? primary.badges : secondary.badges,
    ext: { ...secondary.ext, ...primary.ext },
    position: prev.position ?? incoming.position,
  };

  return {
    merged,
    source: incomingHigher ? incomingSource : prevSource,
    upgraded: incomingHigher,
  };
}

export interface ScrapeProgressPayload {
  state: 'opening' | 'collecting';
  page: number;
  scrolls: number;
  observed: number;
  message: string;
  recentItems: Array<{ id: string; title: string; price: string | null }>;
}

export interface GateCapturePayload {
  triggerUrl: string;
  pageTitle: string;
  htmlSnippet: string;
  message: string;
  jpegBuffer: Buffer | null;
}

export interface ScrapeExecutionInput {
  weekly?: boolean;
  db?: Queryable;
  platform: Platform;
  site: string;
  url: string;
  targetCount: number;
  maxPages: number;
  riskKeywords: string[];
  pacing: Pacing;
  proxyUrl: string | null;
  profileKey: string;
  config: StoredScraperConfig;
  runId?: string | null;
  trackName?: string | null;
  accountId?: number | null;
  accountLabel?: string | null;
  backgroundWindow?: boolean;
  isCancelled?: () => Promise<boolean>;
  onProgress?: (info: ScrapeProgressPayload) => Promise<void>;
  onBatch?: (batch: { source: ObservationSource; pageUrl: string; items: Observation[] }) => Promise<void>;
  onManualWait?: (info: { sessionId: string; message: string; waitUntil: string }) => Promise<void>;
  onManualResumed?: (info: { page: number; observed: number }) => Promise<void>;
  onGateDetected?: (gate: GateCapturePayload) => Promise<void>;
}

export interface ScrapeExecutionResult {
  items: Observation[];
  source: ObservationSource;
  pages: number;
  reason: FinishReason;
  message: string | null;
  /** 本次失败由代理 IP 限流/断连/空壳页触发（非人工验证码），调用方可立即换新 IP 自动重试 */
  transientIpBlock?: boolean;
  httpStatus?: 403 | 429;
  retryAfterSeconds?: number;
}

interface SoftBlockInfo {
  message: string;
  /** 纯限流/500 错误页（无滑块或登录框，自动刷新重试后直接判定风控，不弹人工过码窗） */
  transientError?: boolean;
}

function detectSoftBlock(url: string, title: string, html: string): SoftBlockInfo | null {
  const lowUrl = url.toLowerCase();
  const lowTitle = title.toLowerCase();
  let lowHost = '';
  let lowPath = lowUrl;
  try {
    const parsedUrl = new URL(url);
    lowHost = parsedUrl.hostname.toLowerCase();
    lowPath = parsedUrl.pathname.toLowerCase();
  } catch {
    // 非法 URL 退回全串判断
  }

  // 1) 优先识别纯 IP 限流/断连错误页（无验证码可点 -> 立即走模式 A 自动换 IP，绝不卡 3 分钟弹窗）
  if (lowTitle.includes('error page | ebay') || (html.length < 4000 && html.includes('Something went wrong on our end'))) {
    return {
      message: 'eBay 返回临时限流错误页（当前出口 IP 被拒，正在自动切换新 IP 重试）',
      transientError: true,
    };
  }
  if (
    lowTitle.includes('access denied') ||
    (html.length < 3000 && /you don['’]t have permission to access|errors\.edgesuite\.net/i.test(html))
  ) {
    return {
      message: '站点 WAF 返回 Access Denied（当前代理 IP 被拒，自动切换新 IP）',
      transientError: true,
    };
  }
  if (lowHost.includes('amazon.') && lowTitle.includes('sorry! something went wrong')) {
    return {
      message: 'Amazon 返回临时 503 限流页（自动切换新 IP 重试）',
      transientError: true,
    };
  }
  if (lowHost.includes('temu.com') && html.length < 180_000 && /the system is busy\.?\s*please try again later/i.test(html)) {
    return {
      message: 'Temu 返回「The system is busy. Please try again later」高频限流提示，自动切换 IP / 退避冷却',
      transientError: true,
    };
  }

  // 2) 真实需要人工操作的验证码/滑块/登录墙 -> 严格只按 pathname/host 判定（绝不误伤 mall.html?refer_page_name=bgn_verification 等回跳参数！）
  if (lowPath.includes('bgn_verification') || lowPath.includes('bgn_no_access') || lowPath.includes('/verification')) {
    return { message: 'Temu 触发滑块/安全验证，请手动完成验证' };
  }
  if (lowHost.includes('temu.com') && /\/(?:[a-z]{2}(?:-[a-z0-9]+)*\/)?login\.html$/i.test(lowPath)) {
    return { message: 'Temu 要求登录买家账号后继续浏览，请在窗口中完成登录' };
  }
  if (lowPath.includes('/captcha/wall') || lowTitle.includes('seguridad — mercado libre')) {
    return { message: '美客多新环境安全验证，请在弹窗中完成一次人机验证（通过后全站复用）' };
  }
  if (
    lowPath.includes('account-verification') ||
    lowPath.includes('/gz/account-verification') ||
    lowPath.includes('/jms/mlb/lgz/login') ||
    lowPath.includes('/jms/mlm/lgz/login') ||
    (lowHost.includes('mercadoli') && /\/login(?:$|\/|\?)/i.test(lowPath))
  ) {
    return { message: '美客多要求登录账号，请在窗口中完成登录' };
  }
  if (
    lowHost.startsWith('signin.ebay.') ||
    lowPath.includes('splashui/captcha') ||
    lowTitle.includes('sign in or register | ebay') ||
    lowTitle.includes('pardon our interruption')
  ) {
    return { message: 'eBay 要求登录买家账号或完成人机验证' };
  }
  if (lowHost.includes('walmart.com') && (lowPath.startsWith('/account/login') || lowPath.startsWith('/blocked'))) {
    return { message: 'Walmart 触发身份验证或要求登录，请在窗口中长按验证或登录' };
  }
  if (
    lowPath.includes('/errors/validatecaptcha') ||
    lowPath.includes('/ap/signin') ||
    lowPath.includes('/ap/cvf') ||
    lowTitle.includes('robot check')
  ) {
    return { message: 'Amazon 触发字符验证码或要求买家账号登录，请在窗口中完成验证' };
  }
  return null;
}

/** 校验当前页面是否仍停留在预期目标页（特别是过完滑块后防止 Temu 跳回全站首页把首页推荐商品误抓进店铺）。 */
export function isOnExpectedTargetPage(targetUrl: string, liveUrl: string): boolean {
  try {
    const t = new URL(targetUrl);
    const l = new URL(liveUrl);
    const tMall = t.searchParams.get('mall_id');
    if (tMall) {
      return /\/mall\.html/i.test(l.pathname) && l.searchParams.get('mall_id') === tMall;
    }
    const tSeller = t.pathname.match(/\/seller\/([a-z0-9_-]+)/i)?.[1]?.toLowerCase();
    if (tSeller) {
      return l.pathname.toLowerCase().includes(`/seller/${tSeller}`);
    }
    const rawTienda =
      t.pathname.match(/\/_tienda_([^/?#]+)/i)?.[1] ??
      t.pathname.match(/\/(?:tienda|loja)\/([^/?#]+)/i)?.[1] ??
      (t.hostname.toLowerCase().startsWith('tienda.mercadoli') ? t.pathname.match(/^\/([^/?#]+)/i)?.[1] : null);
    const tTienda = rawTienda
      ?.replace(/_(?:noindex|desde|orderid|shippingorigin|display|price|condition).*$/i, '')
      .toLowerCase();
    if (tTienda) {
      const livePath = l.pathname.toLowerCase();
      const liveHost = l.hostname.toLowerCase();
      return (
        livePath.includes(`_tienda_${tTienda}`) ||
        livePath.includes(`/tienda/${tTienda}`) ||
        livePath.includes(`/loja/${tTienda}`) ||
        (liveHost.startsWith('tienda.mercadoli') && livePath.startsWith(`/${tTienda}`))
      );
    }
    const tStr = t.pathname.match(/\/str\/([^/?#]+)/i)?.[1]?.toLowerCase();
    if (tStr) {
      return l.pathname.toLowerCase().includes(`/str/${tStr}`);
    }
    // 非首页任务如果被重定向回站点根首页（如 temu.com/ 或 amazon.com/），判定为偏离目标页
    const targetClean = t.pathname.replace(/\/+$/, '');
    const liveClean = l.pathname.replace(/\/+$/, '');
    if (targetClean.length > 3 && (liveClean === '' || /^\/(?:us|mx|br|uk|en|zh-hans)$/i.test(liveClean))) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

function buildPlatformHomeUrl(platform: Platform, site: string, targetUrl: string): string {
  try {
    const u = new URL(targetUrl);
    if (platform === 'mercadolibre') {
      const rootHost = u.hostname.replace(/^(?:listado|articulo|produto)\./i, 'www.');
      return `${u.protocol}//${rootHost}/`;
    }
    return `${u.protocol}//${u.hostname}/`;
  } catch {
    const s = site.trim().toUpperCase();
    if (platform === 'mercadolibre') return s === 'BR' ? 'https://www.mercadolivre.com.br/' : 'https://www.mercadolibre.com.mx/';
    if (platform === 'amazon') return 'https://www.amazon.com/';
    if (platform === 'ebay') return 'https://www.ebay.com/';
    if (platform === 'walmart') return 'https://www.walmart.com/';
    return 'https://www.temu.com/';
  }
}

async function warmupPlatformHomepageIfNeeded(
  context: BrowserContext,
  page: Page,
  platform: Platform,
  site: string,
  targetUrl: string,
  enabled: boolean,
): Promise<string | undefined> {
  const homeUrl = buildPlatformHomeUrl(platform, site, targetUrl);
  if (!enabled || process.env.NODE_ENV === 'test') return homeUrl;

  try {
    const hostKey = new URL(homeUrl).hostname.replace(/^www\./i, '').toLowerCase();
    const cookies = await context.cookies().catch(() => []);
    const domainCookies = cookies.filter((c) => c.domain.toLowerCase().includes(hostKey));
    const needsColdWarmup =
      domainCookies.length < 4 &&
      (platform === 'temu' ||
        platform === 'mercadolibre' ||
        platform === 'ebay' ||
        (platform === 'amazon' && /\/s\?/i.test(targetUrl)));

    if (needsColdWarmup) {
      await page.goto(homeUrl, { waitUntil: 'commit', timeout: 18_000 }).catch(() => undefined);
      await page.waitForLoadState('domcontentloaded', { timeout: 4500 }).catch(() => undefined);
      await sleep(rand(1300, 2200));
      await page.evaluate((dy: number) => window.scrollBy({ top: dy, behavior: 'smooth' }), rand(160, 340)).catch(() => undefined);
      await sleep(rand(500, 900));
    }
  } catch {
    /* warm-up best-effort */
  }
  return homeUrl;
}

async function applyMercadoLibreInternationalFilter(
  page: Page,
): Promise<{ status: 'already_active' } | { status: 'goto'; href: string } | { status: 'clicked' } | { status: 'not_found' }> {
  return page
    .evaluate(() => {
      if (/_ShippingOrigin_10215069\b/i.test(window.location.href)) {
        return { status: 'already_active' as const };
      }

      const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
      const appliedTags = [...document.querySelectorAll('.andes-tag, .ui-search-applied-filters a, [class*="applied-filter"]')];
      if (appliedTags.some((el) => /\binternacional\b/i.test(norm(el.textContent)) && !/local|nacional/i.test(norm(el.textContent)))) {
        return { status: 'already_active' as const };
      }

      const checkedControls = [
        ...document.querySelectorAll(
          'aside [aria-checked="true"], aside input[type="checkbox"]:checked, aside .andes-switch--checked, .ui-search-sidebar [aria-checked="true"]',
        ),
      ];
      if (
        checkedControls.some((el) => {
          const box = el.closest('a, label, li, div');
          const txt = norm(box?.textContent);
          return /\binternacional\b/i.test(txt) && !/env[íi]o local|nacional/i.test(txt);
        })
      ) {
        return { status: 'already_active' as const };
      }

      const roots = [...document.querySelectorAll('aside, .ui-search-sidebar, [class*="search-sidebar"]')];
      const searchScope = roots.length > 0 ? roots : [document.body];
      for (const root of searchScope) {
        const candidates = [...root.querySelectorAll('a, label, li, div')].filter((el) => {
          if (el.closest('header, nav, footer, .poly-card, li.ui-search-layout__item, .ui-search-result')) return false;
          const txt = norm(el.textContent);
          if (!txt || txt.length > 160) return false;
          if (!/\binternacional\b|compra internacional/i.test(txt)) return false;
          if (/env[íi]o local|produtos? nacionais|envio nacional/i.test(txt)) return false;
          return true;
        });

        // 优先找直接带真实筛选跳转链接的 <a>
        for (const el of candidates) {
          const anchor = (
            el.tagName === 'A' ? el : el.closest('a[href]') || el.querySelector('a[href]')
          ) as HTMLAnchorElement | null;
          const rawHref = anchor?.href || anchor?.getAttribute('href') || '';
          if (rawHref && /^https?:\/\/[^/]*mercadoli[bv]re\./i.test(rawHref) && !/\/ayuda|\/help/i.test(rawHref)) {
            return { status: 'goto' as const, href: rawHref };
          }
        }

        // 其次点击开关控件（role="switch" / checkbox / andes-switch）
        for (const el of candidates) {
          const sw = (el.querySelector('[role="switch"], input[type="checkbox"], .andes-switch, button') ||
            (el.matches('[role="switch"], button, label') ? el : null)) as HTMLElement | null;
          if (sw) {
            sw.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
            sw.click();
            return { status: 'clicked' as const };
          }
        }
      }

      return { status: 'not_found' as const };
    })
    .catch(() => ({ status: 'not_found' as const }));
}

/** 快速检测内置 Patchright 反指纹引擎是否可用。 */
export async function verifyPatchrightEngine(
  config: StoredScraperConfig,
  opts?: { db?: Queryable; proxyUrl?: string | null; testUrl?: string; country?: string },
): Promise<{ ok: boolean; browserInfo: string; latencyMs: number; message: string }> {
  const t0 = Date.now();
  const win = await launchManagedBrowserWindow({
    db: opts?.db,
    config: { ...config, persistProfile: false },
    kind: 'scrape',
    label: '引擎连通性测试',
    site: opts?.country || 'US',
    proxyUrl: opts?.proxyUrl ?? null,
    profileKey: 'verify-smoke',
    forcePersist: false,
    autoDismissDialogs: true,
  });
  try {
    const page = win.getLivePage() ?? (await win.context.newPage());
    if (opts?.testUrl) {
      await page.goto(opts.testUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      const title = (await page.title()).trim();
      return {
        ok: true,
        browserInfo: win.browserLabel,
        latencyMs: Date.now() - t0,
        message: `${win.browserLabel} 启动并访问测试页成功（标题：${title.slice(0, 60) || '无'}）`,
      };
    }
    const ua = await page.evaluate(() => navigator.userAgent);
    const webdriver = await page.evaluate(() => navigator.webdriver);
    const isHeadlessUa = ua.includes('HeadlessChrome');
    return {
      ok: true,
      browserInfo: win.browserLabel,
      latencyMs: Date.now() - t0,
      message: `${win.browserLabel} 就绪！webdriver=${String(webdriver)}${isHeadlessUa ? '（当前为纯无头模式，若 eBay/Temu 拦截建议关闭纯无头）' : '（真浏览器指纹）'} · ${ua.slice(0, 65)}`,
    };
  } finally {
    await closeManagedWindow(win.windowId).catch(() => undefined);
  }
}

/** A visible, unresolved continuation is not evidence of a natural end. */
async function advanceList(page: Page, allowClick: boolean, checkPager: boolean) {
  return page.evaluate(({ allowClick, checkPager }) => {
    const usable = (el: Element) =>
      !el.matches(':disabled,[aria-disabled="true"],.s-pagination-disabled') &&
      !el.closest('.a-disabled,.andes-pagination__button--disabled') &&
      el.getClientRects().length > 0;
    const more = [...document.querySelectorAll<HTMLElement>('button, a')].find((el) =>
      usable(el) && /^\s*(see more|show more|load more|view more|ver más|cargar más)\s*$/i.test(el.textContent ?? ''));
    if (more) {
      if (!allowClick) return 'unconfirmed';
      more.scrollIntoView({ block: 'center', behavior: 'smooth' });
      more.click();
      return 'clicked';
    }
    if (checkPager) {
      const possibleNext = document.querySelectorAll(
        'a.pagination__next, a[type="next"], .s-pagination-next, ul.a-pagination li.a-last a,' +
        ' .andes-pagination [data-andes-pagination-control="next"], [rel="next"], button[aria-label="Next"]',
      );
      if ([...possibleNext].some(usable)) return 'unconfirmed';
      const mlNext = [...document.querySelectorAll('.andes-pagination a, .andes-pagination button')].some((el) =>
        usable(el) && /siguiente|seguinte|next/i.test([el.textContent, el.getAttribute('title'), el.getAttribute('aria-label')].join(' ')));
      if (mlNext) return 'unconfirmed';
    }
    return 'end';
  }, { allowClick, checkPager }).catch(() => 'unconfirmed');
}

/**
 * 使用内置 Patchright 反指纹内核执行完整多页滚动提取：
 * - 零脚本注入（完全不篡改目标页 window.fetch / XHR，对 Akamai / PerimeterX 完全隐身）
 * - Node 侧原生 page.on('response') 捕获 JSON 接口 + page.content() 走 @radar/adapters 解析（零 CSP 拦截）
 * - 统一托管窗口生命周期 + 硬超时 + 人工关窗立即中止 + finally 强制回收进程树与代理隧道
 */
export async function runPatchrightScrape(input: ScrapeExecutionInput): Promise<ScrapeExecutionResult> {
  let hardDeadline = Date.now() + Math.max(25, input.config.timeoutSec) * 1000;

  await input
    .onProgress?.({
      state: 'opening',
      page: 1,
      scrolls: 0,
      observed: 0,
      message: '正在启动反指纹浏览器与代理通道…',
      recentItems: [],
    })
    .catch(() => undefined);

  const win = await launchManagedBrowserWindow({
    db: input.db,
    config: input.config,
    kind: 'scrape',
    label: input.trackName ? `采集 · ${input.trackName}` : `采集 · ${input.platform.toUpperCase()}`,
    platform: input.platform,
    site: input.site,
    proxyUrl: input.proxyUrl,
    profileKey: input.profileKey,
    targetUrl: input.url,
    backgroundWindow: input.backgroundWindow,
    accountId: input.accountId ?? null,
    runId: input.runId ?? null,
    lockWaitMs: 4000,
    autoDismissDialogs: true,
  });

  const collected = new Map<string, Observation>();
  const collectedSource = new Map<string, ObservationSource>();
  const latestPreview = () =>
    [...collected.values()]
      .slice(-4)
      .reverse()
      .map((it) => ({
        id: it.externalId,
        title: it.title.slice(0, 72),
        price: it.price ? `${it.price.currency} ${it.price.amount}` : null,
      }));
  const networkQueue: Array<{ source: ObservationSource; items: Observation[] }> = [];
  let primarySource: ObservationSource = 'dom';
  let pageNum = 1;
  let finishReason: FinishReason = input.weekly ? 'error' : 'list_exhausted';
  const visited = new Set<string>();
  let finishMessage: string | null = null;

  try {
    const page = win.getLivePage() ?? (await win.context.newPage());
    const checkWindowClosed = () => win.isClosed() || page.isClosed();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(Math.min(45_000, Math.max(15_000, input.pacing.pageLoadTimeoutSec * 1000)));

    const wantMlInternational = input.platform === 'mercadolibre' && isMercadoLibreInternationalUrl(input.url);
    let mlInternationalApplied = /_ShippingOrigin_10215069\b/i.test(input.url);
    let mlInternationalFallbackTried = false;
    let currentUrl = wantMlInternational ? stripMercadoLibreClientFlags(input.url) : input.url;
    const maxPages = Math.max(1, input.maxPages);
    const targetCount = Math.max(1, input.targetCount);
    const idleLimit = Math.max(2, Math.min(8, input.pacing.idleScrollsBeforeEnd || 4));
    let gateCapturedForRun = false;
    let transientIpBlock = false;
    let stopStatus: 403 | 429 | undefined;
    let retryAfterSeconds: number | undefined;
    if (input.weekly) page.on('response', (response) => {
      const status = response.status();
      if (!['document', 'xhr', 'fetch'].includes(response.request().resourceType())) return;
      if (status !== 403 && status !== 429) return;
      if (stopStatus === 403) return;
      const previous = stopStatus;
      stopStatus = status;
      const raw = response.headers()['retry-after']?.trim();
      const seconds = raw && /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw ?? '') - Date.now()) / 1000);
      const delay = seconds >= 0 && seconds <= 604800 ? seconds : undefined;
      retryAfterSeconds = previous === 429
        ? delay == null || retryAfterSeconds == null ? undefined : Math.max(delay, retryAfterSeconds)
        : delay;
    });

    const captureGateOnce = async (curUrl: string, title: string, html: string, message: string) => {
      if (gateCapturedForRun || !input.onGateDetected || checkWindowClosed()) return;
      gateCapturedForRun = true;
      // Windows 最小化状态下 Chromium 挂起合成渲染，page.screenshot() 会拍出纯白屏；跳过截图避免风控监控台出现空白卡片
      const canCaptureVisual = win.state !== 'minimized';
      const jpegBuffer = canCaptureVisual
        ? await page.screenshot({ type: 'jpeg', quality: 78, timeout: 5000 }).catch(() => null)
        : null;
      await input
        .onGateDetected({
          triggerUrl: curUrl || currentUrl,
          pageTitle: title,
          htmlSnippet: html.slice(0, 8000),
          message,
          jpegBuffer,
        })
        .catch(() => undefined);
    };

    // 先完成首页预热，再挂接 API 监听，防止首页推荐流商品混入目标榜单/店铺队列
    const warmupReferer = await warmupPlatformHomepageIfNeeded(
      win.context,
      page,
      input.platform,
      input.site,
      currentUrl,
      input.config.sessionWarmup,
    );

    // 1. Node 侧原生静默监听 API JSON 响应（不修改页面内任何 JS 对象，反爬零痕迹）
    page.on('response', (res) => {
      void (async () => {
        try {
          const resUrl = res.url();
          const pageHref = page.url();
          if (!pageHref || !pageHref.startsWith('http')) return;
          const adapter = findAdapter(ALL_ADAPTERS, new URL(pageHref));
          if (!adapter || !adapter.wantsResponse(resUrl)) return;
          const ct = (res.headers()['content-type'] || '').toLowerCase();
          if (!ct.includes('json')) return;
          const json = (await res.json().catch(() => null)) as unknown;
          if (!json) return;
          const win = new Window({
            url: pageHref,
            settings: {
              disableJavaScriptEvaluation: true,
              disableJavaScriptFileLoading: true,
              disableCSSFileLoading: true,
              disableIframePageLoading: true,
              handleDisabledFileLoadingAsSuccess: true,
            },
          });
          try {
            const ctx = buildContext(adapter, new URL(pageHref), win.document as unknown as Document, win as unknown as globalThis.Window);
            const parsed = adapter.fromNetwork(resUrl, json, ctx);
            if (parsed?.items.length) {
              networkQueue.push({ source: parsed.source, items: parsed.items });
            }
          } finally {
            win.close();
          }
        } catch {
          /* 单次响应忽略 */
        }
      })();
    });

    for (pageNum = 1; pageNum <= maxPages; pageNum++) {
      if (input.weekly) visited.add(currentUrl);
      if (checkWindowClosed()) {
        finishReason = 'aborted';
        finishMessage = '浏览器窗口已被手动关闭';
        break;
      }
      if (Date.now() >= hardDeadline) {
        finishReason = collected.size > 0 ? 'list_exhausted' : 'error';
        finishMessage = `达到单次抓取超时上限（${input.config.timeoutSec}秒）`;
        break;
      }

      await input
        .onProgress?.({
          state: pageNum === 1 ? 'opening' : 'collecting',
          page: pageNum,
          scrolls: 0,
          observed: collected.size,
          message:
            pageNum === 1
              ? '浏览器已就绪，正在打开目标页面…'
              : `正在翻至第 ${pageNum} 页（当前累计已抓 ${collected.size} / ${targetCount} 条）…`,
          recentItems: latestPreview(),
        })
        .catch(() => undefined);

      // 导航到目标页：使用 commit 立即接管控制权，避免验证页静态资源阻塞 domcontentloaded 达 35 秒才弹出过码窗
      let navOk = false;
      let navErr = '';
      let navWindowClosed = false;
      for (let attempt = 0; attempt < (input.weekly ? 1 : 2); attempt++) {
        if (checkWindowClosed()) {
          navWindowClosed = true;
          break;
        }
        try {
          const response = await page.goto(currentUrl, {
            waitUntil: 'commit',
            timeout: 25_000,
            ...(pageNum === 1 && warmupReferer ? { referer: warmupReferer } : {}),
          });
          if (input.weekly && (!response || response.status() >= 400)) {
            if (!stopStatus) finishMessage = '榜单页面未成功加载';
            break;
          }
          await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined);
          await sleep(1600);
          if (checkWindowClosed()) {
            navWindowClosed = true;
            break;
          }
          const title = (await page.title().catch(() => '')).toLowerCase();
          if (!input.weekly && attempt === 0 && title.includes('error page | ebay')) {
            await sleep(1800);
            continue;
          }
          navOk = true;
          break;
        } catch (err) {
          if (checkWindowClosed() || isTargetClosedError(err)) {
            navWindowClosed = true;
            break;
          }
          navErr = (err as Error).message;
          await sleep(1500);
        }
      }
      if (navWindowClosed) {
        finishReason = 'aborted';
        finishMessage = '浏览器窗口已被手动关闭';
        break;
      }
      if (!navOk) {
        finishReason = 'error';
        finishMessage = `页面加载失败（请检查代理网络是否畅通）：${navErr.slice(0, 180)}`;
        transientIpBlock = !input.weekly && collected.size === 0;
        break;
      }

      await input
        .onProgress?.({
          state: 'collecting',
          page: pageNum,
          scrolls: 0,
          observed: collected.size,
          message: `第 ${pageNum} 页已打开，正在解析页面商品列表…`,
          recentItems: latestPreview(),
        })
        .catch(() => undefined);

      let observedOnPage = 0;
      let idleScrolls = 0;
      let unsupportedStreak = 0;
      let transientRetried = false;
      let mlAutoRiskWaited = false;
      let targetRedirectRetried = false;
      let scrolls = 0;
      let loadMoreClicks = 0;
      let sizeBeforeClick = -1;
      let nextUrl: string | null = null;
      let abortedOrDone = false;

      let reachedEnd = false;
      for (let loop = 0; loop < 35; loop++) {
        if (checkWindowClosed()) {
          finishReason = 'aborted';
          finishMessage = '浏览器窗口已被手动关闭';
          abortedOrDone = true;
          break;
        }
        if (Date.now() >= hardDeadline) {
          finishReason = collected.size > 0 ? 'list_exhausted' : 'error';
          finishMessage = `达到单次抓取超时上限（${input.config.timeoutSec}秒）`;
          abortedOrDone = true;
          break;
        }
        if (input.isCancelled && (await input.isCancelled())) {
          finishReason = 'aborted';
          finishMessage = '已在看板中手动停止';
          abortedOrDone = true;
          break;
        }

        if (stopStatus) { finishReason='blocked'; abortedOrDone=true; break; }
        const curUrl = page.url();
        const title = await page.title().catch(() => '');
        const html = await page.content().catch(() => '');

        const softBlock = detectSoftBlock(curUrl, title, html);
        if (input.weekly && softBlock) { finishReason='blocked'; abortedOrDone=true; break; }
        if (softBlock?.transientError && collected.size === 0) {
          if (!transientRetried) {
            transientRetried = true;
            await input
              .onProgress?.({
                state: 'collecting',
                page: pageNum,
                scrolls,
                observed: collected.size,
                message: '站点返回临时限流页，正在快速刷新验证…',
                recentItems: latestPreview(),
              })
              .catch(() => undefined);
            await sleep(1600);
            await page.goto(currentUrl, { waitUntil: 'commit', timeout: 22_000 }).catch(() => undefined);
            await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
            await sleep(1400);
            continue;
          }
          finishReason = 'blocked';
          finishMessage = softBlock.message;
          transientIpBlock = true;
          await captureGateOnce(curUrl, title, html, softBlock.message);
          abortedOrDone = true;
          break;
        }

        const parsed = parseHtmlWithAdapters(html, curUrl, input.riskKeywords, pageNum, input.weekly);
        // 仅当 API 截包与 SSR 均未命中（仅剩 DOM 卡片）时，再尝试读取页面内存 React Fiber 兜底补齐
        if (input.platform === 'temu' && !softBlock && !parsed.risk && networkQueue.length === 0 && parsed.source === 'dom') {
          const fiberGoods = await page
            .evaluate(() => {
              const sels = ['.js-search-goodsList', '.js-category-goodsList', '.js-mall-goodsList', '.autoFitGoodsList', '.autoFitList'];
              let best: unknown[] | null = null;
              for (const sel of sels) {
                for (const el of document.querySelectorAll(sel)) {
                  const fk = Object.getOwnPropertyNames(el).find((k) => k.startsWith('__reactFiber$'));
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  let fiber: any = fk ? (el as any)[fk] : null;
                  for (let d = 0; fiber && d < 25; d++, fiber = fiber.return) {
                    const p = fiber.memoizedProps ?? fiber.pendingProps;
                    if (!p) continue;
                    for (const arr of [p.goodsList, p.datasource, p.dataSource, p?.data?.goodsList, p?.store?.categoryStore?.goodsList]) {
                      if (Array.isArray(arr) && arr.length > (best?.length ?? 0)) best = arr;
                    }
                  }
                }
              }
              if (!best?.length) return null;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              return best.slice(0, 250).map((raw: any) => {
                const g = raw?.data ?? raw?.goods ?? raw?.goodsInfo ?? raw?.goods_info ?? raw;
                if (!g || typeof g !== 'object') return null;
                return {
                  goodsId: g.goodsId ?? g.goods_id ?? g.goodsIdStr ?? null,
                  title: g.title ?? g.goodsName ?? g.goods_name ?? null,
                  hdThumbUrl: g.hdThumbUrl ?? g.hd_thumb_url ?? g.thumbUrl ?? g.thumb_url ?? g.image?.url ?? null,
                  seoLinkUrl: g.seoLinkUrl ?? g.seo_link_url ?? g.linkUrl ?? g.link_url ?? null,
                  priceInfo: g.priceInfo ?? g.price_info ?? null,
                  minOnSalePrice: g.minOnSalePrice ?? null,
                  salesTip: g.salesTip ?? g.sales_tip ?? null,
                  soldQuantity: g.soldQuantity ?? null,
                  comment: g.comment ?? null,
                  reviewNum: g.reviewNum ?? g.review_num ?? null,
                  goodsScore: g.goodsScore ?? g.goods_score ?? null,
                  mallId: g.mallId ?? g.mall_id ?? null,
                  mallName: g.mallName ?? g.mall_name ?? null,
                  adType: g.adType ?? g.isAd ?? null,
                  tagsInfo: g.tagsInfo ?? g.tags_info ?? null,
                };
              });
            })
            .catch(() => null);
          if (Array.isArray(fiberGoods) && fiberGoods.length > 0) {
            const temuAdapter = findAdapter(ALL_ADAPTERS, new URL(curUrl));
            if (temuAdapter) {
              const win = new Window({ url: curUrl, settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true } });
              try {
                const ctx = buildContext(temuAdapter, new URL(curUrl), win.document as unknown as Document, win as unknown as globalThis.Window);
                const fiberParsed = temuAdapter.fromNetwork('https://www.temu.com/api/poppy/v1/search', { goods_list: fiberGoods.filter(Boolean) }, ctx);
                if (fiberParsed?.items.length) {
                  networkQueue.push({ source: 'fiber', items: fiberParsed.items });
                }
              } finally {
                win.close();
              }
            }
          }
        }
        const queuedNet = networkQueue.splice(0);
        const blockPrompt = (softBlock && collected.size === 0 ? softBlock.message : null) ?? parsed.risk ?? null;

        if (input.weekly && blockPrompt) { finishReason='blocked'; abortedOrDone=true; break; }
        // 美客多自动安全过检页（/captcha/wall/web-risk-verification）通常 6~10 秒自动放行回跳目标页，先静默等待避免误报风控或打断批量队列
        if (
          blockPrompt &&
          input.platform === 'mercadolibre' &&
          curUrl.toLowerCase().includes('/captcha/wall/web-risk-verification') &&
          !mlAutoRiskWaited
        ) {
          mlAutoRiskWaited = true;
          await input
            .onProgress?.({
              state: 'collecting',
              page: pageNum,
              scrolls,
              observed: collected.size,
              message: '美客多自动安全校验中（约 6~10 秒自动跳转），等待放行…',
              recentItems: latestPreview(),
            })
            .catch(() => undefined);
          for (let w = 0; w < 9; w++) {
            await sleep(1500);
            if (checkWindowClosed()) break;
            if (input.isCancelled && (await input.isCancelled())) break;
            const afterUrl = page.url().toLowerCase();
            if (!afterUrl.includes('/captcha/wall')) {
              await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
              await sleep(1200);
              break;
            }
          }
          continue;
        }

        if (blockPrompt) {
          if (input.config.manualIntervention) {
            const waitStart = Date.now();
            win.kind = 'verify';
            win.autoDismissDialogs = false;
            // 先通过 2-step CDP 将最小化窗口可靠恢复到主桌面可见区再截图，避免 Windows 挂起渲染拍出纯白屏
            const wasMinimized = win.state === 'minimized';
            if (win.cdpAttached) {
              await page.bringToFront().catch(() => undefined);
            } else {
              await ensureWindowVisible(win.context, page);
            }
            win.state = 'open';
            if (wasMinimized) {
              await sleep(700);
            }
            // 若验证页在最小化期间加载成空白页（常见于 Temu bgn_verification.html），在可见态下重载一次确保滑块正常渲染
            const appearsBlank = await page
              .evaluate(() => {
                const txtLen = (document.body?.innerText || '').trim().length;
                const widgets = document.querySelectorAll('iframe, canvas, img, input, button, svg').length;
                return txtLen < 5 && widgets === 0;
              })
              .catch(() => false);
            if (appearsBlank && !checkWindowClosed()) {
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined);
              await sleep(1600);
            }
            const visibleUrl = page.url();
            const visibleTitle = await page.title().catch(() => title);
            const visibleHtml = await page.content().catch(() => html);
            await captureGateOnce(visibleUrl, visibleTitle, visibleHtml, blockPrompt);
            const ttlMs = Math.max(30, input.config.manualTimeoutSec || 180) * 1000;
            const session = registerInteractiveSession({
              purpose: 'verify',
              platform: input.platform,
              site: input.site,
              promptMessage: blockPrompt,
              runId: input.runId ?? null,
              trackName: input.trackName ?? null,
              accountId: input.accountId ?? null,
              accountLabel: input.accountLabel ?? null,
              page,
              window: win,
              viewport: win.viewport,
              ttlMs,
            });
            await input
              .onManualWait?.({
                sessionId: session.sessionId,
                message: blockPrompt,
                waitUntil: new Date(session.expiresAtMs).toISOString(),
              })
              .catch(() => undefined);

            let resolved = false;
            let manuallyAborted = false;
            try {
              while (Date.now() < session.expiresAtMs) {
                await sleep(1500);
                if (checkWindowClosed()) {
                  manuallyAborted = true;
                  finishReason = 'aborted';
                  finishMessage = '验证期间浏览器窗口已被手动关闭';
                  break;
                }
                if (input.isCancelled && (await input.isCancelled())) {
                  manuallyAborted = true;
                  finishReason = 'aborted';
                  finishMessage = '已在看板中手动停止';
                  break;
                }
                if (session.manualOutcome === 'aborted') {
                  manuallyAborted = true;
                  finishReason = 'blocked';
                  finishMessage = `已跳过人工验证：${blockPrompt}`;
                  break;
                }
                const livePage = win.getLivePage() ?? page;
                if (livePage.isClosed()) {
                  manuallyAborted = true;
                  finishReason = 'aborted';
                  finishMessage = '验证期间浏览器窗口已被手动关闭';
                  break;
                }
                const liveUrl = livePage.url();
                const liveTitle = await livePage.title().catch(() => '');
                const liveHtml = await livePage.content().catch(() => '');
                const liveSoft = detectSoftBlock(liveUrl, liveTitle, liveHtml);
                // 若页面从验证页跳变成了纯 IP 限流页（如 Error Page | eBay），立刻结束空等并交由外层换 IP 重试
                if (liveSoft?.transientError && collected.size === 0) {
                  manuallyAborted = true;
                  transientIpBlock = true;
                  finishReason = 'blocked';
                  finishMessage = liveSoft.message;
                  break;
                }
                const liveParsed = parseHtmlWithAdapters(liveHtml, liveUrl, input.riskKeywords, pageNum);
                const onTarget = isOnExpectedTargetPage(currentUrl, liveUrl);
                const autoClearedOnTarget = onTarget && !liveSoft && !liveParsed.risk && liveParsed.supported && liveParsed.items.length > 0;
                const passedToOtherPage = !onTarget && !liveSoft && !liveParsed.risk && liveUrl.startsWith('http');
                if (autoClearedOnTarget || passedToOtherPage || session.manualOutcome === 'resumed') {
                  resolved = true;
                  // 若人工过码/登录后被平台跳回了全站首页（如 temu.com/），清空期间捕获的首页推荐流并强制跳回原目标店铺/榜单页！
                  if (!autoClearedOnTarget) {
                    networkQueue.splice(0);
                    await page.goto(currentUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => undefined);
                    await sleep(2500);
                    networkQueue.splice(0);
                  }
                  break;
                }
              }
            } finally {
              unregisterVerifySession(session.sessionId);
              win.kind = 'scrape';
              win.autoDismissDialogs = true;
            }

            // 人工操作耗时不计入常规抓取超时时间
            hardDeadline += Date.now() - waitStart;

            if (resolved) {
              // 过码成功后，使用 CDP 原生最小化回退后台（Temu / 美客多保持可见以防白屏冻结或筛选卡死）
              if (
                !win.cdpAttached &&
                input.backgroundWindow &&
                !input.config.headless &&
                input.platform !== 'temu' &&
                input.platform !== 'mercadolibre' &&
                !win.isClosed()
              ) {
                if (await minimizeBrowserWindow(win.context, page)) {
                  win.state = 'minimized';
                }
              }
              await input.onManualResumed?.({ page: pageNum, observed: collected.size }).catch(() => undefined);
              idleScrolls = 0;
              unsupportedStreak = 0;
              continue;
            }
            if (!manuallyAborted) {
              finishReason = 'blocked';
              finishMessage = `等待人工过验证超时（${input.config.manualTimeoutSec}秒）：${blockPrompt}`;
            }
            abortedOrDone = true;
            break;
          }

          await captureGateOnce(curUrl, title, html, blockPrompt);
          finishReason = 'blocked';
          finishMessage = blockPrompt;
          abortedOrDone = true;
          break;
        }

        if (!parsed.supported && queuedNet.length === 0) {
          unsupportedStreak++;
          if (unsupportedStreak >= 4) {
            finishReason = 'error';
            finishMessage = `页面未加载目标站点或被重定向（当前地址：${curUrl.slice(0, 120)}）`;
            abortedOrDone = true;
            break;
          }
          await sleep(1600);
          continue;
        }
        unsupportedStreak = 0;

        if (input.weekly && parsed.platform !== input.platform) {
          finishReason = 'error';
          finishMessage = '页面平台与周任务不一致';
          abortedOrDone = true;
          break;
        }
        if (parsed.platform === input.platform && parsed.site && parsed.site !== input.site) {
          finishReason = 'error';
          finishMessage = `页面站点（${parsed.site}）与任务站点（${input.site}）不一致，请检查所用代理 IP 地区`;
          abortedOrDone = true;
          break;
        }

        // 防偏航保护：若页面被平台静默跳回全站首页或偏离目标店铺/榜单页，绝不把首页推荐商品误写入当前店铺
        if (!isOnExpectedTargetPage(currentUrl, curUrl)) {
          networkQueue.splice(0);
          if (!targetRedirectRetried) {
            targetRedirectRetried = true;
            await page.goto(currentUrl, { waitUntil: 'commit', timeout: 25_000 }).catch(() => undefined);
            await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined);
            await sleep(2000);
            continue;
          }
          finishReason = 'error';
          finishMessage = `页面被站点重定向偏离目标页（当前地址：${curUrl.slice(0, 120)}），已中止入库防止污染数据`;
          transientIpBlock = collected.size === 0;
          abortedOrDone = true;
          break;
        }

        // 美客多「✈️ Internacional（跨境店直发）」筛选：首屏加载通过后，自动勾选左侧 Internacional 开关并跳转至跨境结果列表
        if (wantMlInternational && !mlInternationalApplied && pageNum === 1) {
          await input
            .onProgress?.({
              state: 'collecting',
              page: pageNum,
              scrolls,
              observed: collected.size,
              message: '正在开启美客多左侧「✈️ Internacional（跨境店 / 中国直发）」筛选开关…',
              recentItems: latestPreview(),
            })
            .catch(() => undefined);

          const filterRes = await applyMercadoLibreInternationalFilter(page);
          if (filterRes.status === 'already_active') {
            mlInternationalApplied = true;
          } else if (filterRes.status === 'goto') {
            networkQueue.splice(0);
            await page.goto(filterRes.href, { waitUntil: 'commit', timeout: 25_000 }).catch(() => undefined);
            await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined);
            await sleep(1800);
            currentUrl = page.url();
            mlInternationalApplied = true;
            idleScrolls = 0;
            continue;
          } else if (filterRes.status === 'clicked') {
            networkQueue.splice(0);
            await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined);
            await sleep(2200);
            currentUrl = page.url();
            mlInternationalApplied = true;
            idleScrolls = 0;
            continue;
          } else if (!mlInternationalFallbackTried) {
            const fallbackCbt = buildMercadoLibreFallbackCbtUrl(curUrl);
            mlInternationalFallbackTried = true;
            if (fallbackCbt && fallbackCbt !== curUrl) {
              networkQueue.splice(0);
              await page.goto(fallbackCbt, { waitUntil: 'commit', timeout: 25_000 }).catch(() => undefined);
              await page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => undefined);
              await sleep(1800);
              currentUrl = page.url();
              mlInternationalApplied = true;
              idleScrolls = 0;
              continue;
            }
            finishReason = 'list_exhausted';
            finishMessage = '当前美客多类目下未找到「✈️ Internacional（跨境店）」筛选选项或暂无跨境商品';
            abortedOrDone = true;
            break;
          }
        }

        if (wantMlInternational && mlInternationalFallbackTried && parsed.items.length === 0 && queuedNet.length === 0 && collected.size === 0) {
          finishReason = 'list_exhausted';
          finishMessage = '当前美客多细分小类下暂无「✈️ Internacional（跨境直发）」在售商品';
          abortedOrDone = true;
          break;
        }

        let freshCount = 0;
        const freshBatch: Observation[] = [];
        let batchSource: ObservationSource | null = null;
        const promoteSource = (cur: ObservationSource | null, next: ObservationSource): ObservationSource => {
          if (!cur) return next;
          return OBSERVATION_SOURCE_PRIORITY[next] > OBSERVATION_SOURCE_PRIORITY[cur] ? next : cur;
        };
        const mergeItems = (src: ObservationSource, items: Observation[]) => {
          if (items.length > 0) {
            primarySource = promoteSource(primarySource, src);
          }
          for (const item of items) {
            if (!item?.externalId) continue;
            item.position = item.position ? { ...item.position, page: pageNum } : { page: pageNum, index: observedOnPage };
            if (wantMlInternational && mlInternationalApplied) {
              if (!item.badges.some((b) => /internacional/i.test(b))) {
                item.badges = [...item.badges, 'Compra Internacional'];
              }
              item.ext = { ...item.ext, international: true };
            }
            const prev = collected.get(item.externalId);
            if (!prev) {
              collected.set(item.externalId, item);
              collectedSource.set(item.externalId, src);
              freshBatch.push(item);
              batchSource = promoteSource(batchSource, src);
              freshCount++;
              observedOnPage++;
            } else {
              const prevSrc = collectedSource.get(item.externalId) ?? 'dom';
              const { merged, source: bestSrc, upgraded } = mergeObservationWithPriority(prev, prevSrc, item, src);
              collected.set(item.externalId, merged);
              collectedSource.set(item.externalId, bestSrc);
              if (upgraded) {
                freshBatch.push(merged);
                batchSource = promoteSource(batchSource, bestSrc);
              }
            }
          }
        };

        for (const nb of queuedNet) mergeItems(nb.source, nb.items);
        if (parsed.items.length > 0) mergeItems(parsed.source, parsed.items);

        // 实时流式写入本轮新增或被 API 升级补齐的商品，保留最高可信度来源（api > ssr > fiber > dom）
        if (freshBatch.length > 0) {
          await input
            .onBatch?.({
              source: batchSource ?? primarySource,
              pageUrl: curUrl,
              items: freshBatch,
            })
            .catch(() => undefined);
        }

        if (freshCount > 0 || loop === 0 || loop % 2 === 0) {
          const reached = collected.size >= targetCount;
          await input
            .onProgress?.({
              state: 'collecting',
              page: pageNum,
              scrolls,
              observed: collected.size,
              message: reached
                ? `已抓满 ${collected.size} / ${targetCount} 条，正在完成排名计算与收尾…`
                : `正在采集第 ${pageNum} 页：已抓取 ${collected.size} / ${targetCount} 条${scrolls > 0 ? `（滚动 ${scrolls} 次）` : ''}`,
              recentItems: latestPreview(),
            })
            .catch(() => undefined);
        }

        if (collected.size >= targetCount) {
          finishReason = 'target_reached';
          abortedOrDone = true;
          await sleep(500);
          break;
        }

        nextUrl = parsed.nextPageUrl || nextUrl;
        const atBottom = await page
          .evaluate(() => {
            const doc = document.scrollingElement || document.documentElement;
            return window.scrollY + window.innerHeight >= doc.scrollHeight - 300;
          })
          .catch(() => !input.weekly);

        idleScrolls = freshCount === 0 && atBottom ? idleScrolls + 1 : freshCount > 0 ? 0 : idleScrolls;

        if (idleScrolls >= Math.min(3, idleLimit)) {
          if (input.weekly && sizeBeforeClick === collected.size) {
            finishMessage = '加载更多后没有新增商品，无法确认榜单结束';
            break;
          }
          const more = await advanceList(page, loadMoreClicks < 6, !!input.weekly && !nextUrl);
          if (more === 'clicked') {
            sizeBeforeClick = collected.size;
            loadMoreClicks++;
            idleScrolls = 0;
            await sleep(rand(1400, 2400));
            continue;
          }
          reachedEnd = more === 'end';
          break;
        }

        const scrollDist = rand(
          Math.max(450, input.pacing.scrollMinPx || 650),
          Math.max(850, input.pacing.scrollMaxPx || 1100),
        );
        await page.evaluate((dy: number) => window.scrollBy({ top: dy, behavior: 'smooth' }), scrollDist).catch(() => undefined);
        scrolls++;
        await sleep(rand(Math.max(800, input.pacing.waitMinMs || 1100), Math.max(1500, Math.min(4000, input.pacing.waitMaxMs || 2200))));
      }

      if (abortedOrDone || stopStatus) break;
      if (input.weekly) {
        // An explicit next link must be resolved. No speculative URLs or short
        // publication after a duplicate/empty page, a loop or a traversal limit.
        if (!reachedEnd || observedOnPage === 0) {
          finishMessage ??= '分页没有进展，无法确认榜单结束';
          break;
        }
        if (!nextUrl) {
          finishReason = 'list_exhausted';
          break;
        }
        const next = URL.parse(nextUrl);
        const adapter = next && findAdapter(ALL_ADAPTERS, next);
        if (!next || !adapter || next.username || next.password || next.protocol !== new URL(input.url).protocol ||
            adapter.platform !== input.platform || adapter.site(next) !== input.site ||
            !isOnExpectedTargetPage(input.url, next.href)) {
          finishMessage = '下一页与已授权的榜单、平台或站点不一致';
          break;
        }
        next.hash = '';
        if (pageNum >= maxPages || visited.has(next.href)) {
          finishMessage = '分页已达上限或发生循环，仍有下一页';
          break;
        }
        currentUrl = next.href;
        continue;
      }
      if (pageNum >= maxPages || observedOnPage === 0) {
        if (pageNum >= maxPages && nextUrl) finishMessage = '已到任务设置的最大页数';
        break;
      }

      const adapter = findAdapter(ALL_ADAPTERS, new URL(input.url));
      const computedNext = nextUrl || adapter?.pageUrl(new URL(input.url), pageNum + 1) || null;
      if (!computedNext || computedNext === currentUrl) break;
      currentUrl = computedNext;
    }

    return {
      items: [...collected.values()],
      source: primarySource,
      pages: Math.min(pageNum, maxPages),
      // Legacy code also reports timeout and page limits as list_exhausted.
      // Never accept those partial observations as natural weekly endings.
      reason: stopStatus ? 'blocked' :
        input.weekly && finishReason === 'list_exhausted' && finishMessage ? 'error' : finishReason,
      ...(stopStatus ? { httpStatus: stopStatus, retryAfterSeconds } : {}),
      message: finishMessage,
      ...(transientIpBlock ? { transientIpBlock: true } : {}),
    };
  } finally {
    // 统一通过 browserManager 关闭上下文、按需强杀僵尸进程树、回收 SOCKS5 隧道并释放 profile 锁
    await closeManagedWindow(win.windowId).catch(() => undefined);
  }
}
