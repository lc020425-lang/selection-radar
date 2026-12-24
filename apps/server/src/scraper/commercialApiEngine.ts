import { ALL_ADAPTERS, buildContext, detectRisk, findAdapter } from '@radar/adapters';
import {
  buildMercadoLibreFallbackCbtUrl,
  isMercadoLibreInternationalUrl,
  type FinishReason,
  type Observation,
  type ObservationSource,
  type Platform,
} from '@radar/contracts';
import { Window } from 'happy-dom';
import { isCommercialApiConfigured, type StoredScraperConfig } from './config';
import type { ScrapeExecutionResult, ScrapeProgressPayload } from './patchrightEngine';

/** 通过商业抓取 API（ScraperAPI / ScrapingBee / Bright Data / Decodo / 自定义网关）拉取渲染后的完整 HTML。 */
export async function fetchHtmlViaCommercialApi(
  cfg: StoredScraperConfig,
  opts: { url: string; country: string },
): Promise<{ html: string; finalUrl: string; status: number }> {
  if (!isCommercialApiConfigured(cfg)) {
    throw new Error('尚未配置商业抓取 API Key 或端点地址');
  }
  const country = (opts.country || 'US').toLowerCase();

  if (cfg.apiProvider === 'scraperapi') {
    const u = new URL('https://api.scraperapi.com/');
    u.searchParams.set('api_key', cfg.apiKey);
    u.searchParams.set('url', opts.url);
    u.searchParams.set('country_code', country);
    if (cfg.renderJs) u.searchParams.set('render', 'true');
    if (cfg.premiumProxy) u.searchParams.set('premium', 'true');
    const resp = await fetch(u.toString(), { signal: AbortSignal.timeout(75_000) });
    const html = await resp.text();
    if (!resp.ok) throw new Error(`ScraperAPI 返回 HTTP ${resp.status}：${html.slice(0, 180)}`);
    return { html, finalUrl: opts.url, status: resp.status };
  }

  if (cfg.apiProvider === 'scrapingbee') {
    const u = new URL('https://app.scrapingbee.com/api/v1/');
    u.searchParams.set('api_key', cfg.apiKey);
    u.searchParams.set('url', opts.url);
    u.searchParams.set('country_code', country);
    u.searchParams.set('render_js', cfg.renderJs ? 'true' : 'false');
    if (cfg.premiumProxy) u.searchParams.set('premium_proxy', 'true');
    const resp = await fetch(u.toString(), { signal: AbortSignal.timeout(75_000) });
    const html = await resp.text();
    if (!resp.ok) throw new Error(`ScrapingBee 返回 HTTP ${resp.status}：${html.slice(0, 180)}`);
    return { html, finalUrl: opts.url, status: resp.status };
  }

  if (cfg.apiProvider === 'brightdata') {
    const resp = await fetch('https://api.brightdata.com/request', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        zone: cfg.brightDataZone || 'web_unlocker1',
        url: opts.url,
        format: 'raw',
        country: country.toUpperCase(),
      }),
      signal: AbortSignal.timeout(75_000),
    });
    const html = await resp.text();
    if (!resp.ok) throw new Error(`Bright Data 返回 HTTP ${resp.status}：${html.slice(0, 180)}`);
    return { html, finalUrl: opts.url, status: resp.status };
  }

  if (cfg.apiProvider === 'decodo') {
    const authHeader = cfg.apiKey.includes(':')
      ? `Basic ${Buffer.from(cfg.apiKey).toString('base64')}`
      : cfg.apiKey.startsWith('Basic ') || cfg.apiKey.startsWith('Bearer ')
        ? cfg.apiKey
        : `Basic ${cfg.apiKey}`;
    const resp = await fetch('https://scraper-api.decodo.com/v2/scrape', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({
        url: opts.url,
        headless: cfg.renderJs ? 'html' : undefined,
        geo: country.toUpperCase(),
      }),
      signal: AbortSignal.timeout(75_000),
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`Decodo API 返回 HTTP ${resp.status}：${text.slice(0, 180)}`);
    let html = text;
    try {
      const json = JSON.parse(text) as { results?: Array<{ content?: string }>; content?: string };
      html = json.results?.[0]?.content ?? json.content ?? text;
    } catch {
      /* raw html */
    }
    return { html, finalUrl: opts.url, status: resp.status };
  }

  // custom_http：支持模板变量 {{url}} / {{country}} / {{apiKey}}，否则默认把 url/country 当 query 参数
  let endpoint = cfg.apiEndpoint.trim();
  if (endpoint.includes('{{url}}')) {
    endpoint = endpoint
      .replaceAll('{{url}}', encodeURIComponent(opts.url))
      .replaceAll('{{country}}', encodeURIComponent(country))
      .replaceAll('{{apiKey}}', encodeURIComponent(cfg.apiKey));
  } else {
    const u = new URL(endpoint);
    u.searchParams.set('url', opts.url);
    u.searchParams.set('country', country);
    if (cfg.renderJs) u.searchParams.set('render', 'true');
    endpoint = u.toString();
  }
  const resp = await fetch(endpoint, {
    headers: cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : undefined,
    signal: AbortSignal.timeout(75_000),
  });
  const html = await resp.text();
  if (!resp.ok) throw new Error(`自定义采集 API 返回 HTTP ${resp.status}：${html.slice(0, 180)}`);
  return { html, finalUrl: opts.url, status: resp.status };
}

/** 将商业抓取 API 返回的 HTML 喂给 @radar/adapters，零浏览器解析 4 大平台商品数据。 */
export function parseHtmlWithAdapters(
  html: string,
  pageUrl: string,
  riskKeywords: string[],
  pageNum: number,
  explicitNextOnly = false,
): {
  supported: boolean;
  platform: Platform | null;
  risk: string | null;
  site: string | null;
  source: ObservationSource;
  items: Observation[];
  nextPageUrl: string | null;
} {
  const urlObj = new URL(pageUrl);
  const adapter = findAdapter(ALL_ADAPTERS, urlObj);
  if (!adapter) {
    return { supported: false, platform: null, risk: null, site: null, source: 'dom', items: [], nextPageUrl: null };
  }
  const win = new Window({
    url: pageUrl,
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableIframePageLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  try {
    win.document.write(html);
    const risk = detectRisk(adapter, urlObj, win.document as unknown as Document, riskKeywords);
    if (risk) {
      return { supported: true, platform: adapter.platform, risk, site: null, source: 'dom', items: [], nextPageUrl: null };
    }
    const ctx = buildContext(adapter, urlObj, win.document as unknown as Document, win as unknown as globalThis.Window);
    const extracted = adapter.fromPage(ctx);
    const items = (extracted?.items ?? []).map((it) => ({
      ...it,
      position: it.position ? { ...it.position, page: pageNum } : null,
    }));
    const nextPageUrl = adapter.findNextPageUrl?.(win.document as unknown as Document, urlObj, explicitNextOnly) ?? null;
    return {
      supported: true,
      platform: adapter.platform,
      risk: null,
      site: ctx.site,
      source: extracted?.source ?? 'dom',
      items,
      nextPageUrl,
    };
  } finally {
    void win.close();
  }
}

export async function runCommercialApiScrape(input: {
  platform: Platform;
  site: string;
  url: string;
  targetCount: number;
  maxPages: number;
  riskKeywords: string[];
  config: StoredScraperConfig;
  isCancelled?: () => Promise<boolean>;
  onProgress?: (info: ScrapeProgressPayload) => Promise<void>;
  onBatch?: (batch: { source: ObservationSource; pageUrl: string; items: Observation[] }) => Promise<void>;
}): Promise<ScrapeExecutionResult> {
  const collected = new Map<string, Observation>();
  const latestPreview = () =>
    [...collected.values()]
      .slice(-4)
      .reverse()
      .map((it) => ({
        id: it.externalId,
        title: it.title.slice(0, 72),
        price: it.price ? `${it.price.currency} ${it.price.amount}` : null,
      }));
  let primarySource: ObservationSource = 'ssr';
  let pageNum = 1;
  const wantMlInternational = input.platform === 'mercadolibre' && isMercadoLibreInternationalUrl(input.url);
  let currentUrl = (wantMlInternational && buildMercadoLibreFallbackCbtUrl(input.url)) || input.url;
  let finishReason: FinishReason = 'list_exhausted';
  let finishMessage: string | null = null;

  for (pageNum = 1; pageNum <= Math.max(1, input.maxPages); pageNum++) {
    if (input.isCancelled && (await input.isCancelled())) {
      finishReason = 'aborted';
      finishMessage = '已在看板中手动停止';
      break;
    }

    await input
      .onProgress?.({
        state: pageNum === 1 ? 'opening' : 'collecting',
        page: pageNum,
        scrolls: 0,
        observed: collected.size,
        message: `正在通过商业 API 拉取第 ${pageNum} 页（当前已抓 ${collected.size} / ${input.targetCount} 条）…`,
        recentItems: latestPreview(),
      })
      .catch(() => undefined);

    const fetched = await fetchHtmlViaCommercialApi(input.config, { url: currentUrl, country: input.site });
    const parsed = parseHtmlWithAdapters(fetched.html, fetched.finalUrl, input.riskKeywords, pageNum);
    if (!parsed.supported) {
      finishReason = 'error';
      finishMessage = '目标网址不在当前支持的平台范围内';
      break;
    }
    if (parsed.risk) {
      finishReason = 'blocked';
      finishMessage = parsed.risk;
      break;
    }
    primarySource = parsed.source;
    const freshBatch: Observation[] = [];
    for (const item of parsed.items) {
      if (!collected.has(item.externalId)) {
        collected.set(item.externalId, item);
        freshBatch.push(item);
      }
      if (collected.size >= input.targetCount) {
        finishReason = 'target_reached';
        break;
      }
    }
    if (freshBatch.length > 0) {
      await input.onBatch?.({ source: parsed.source, pageUrl: fetched.finalUrl, items: freshBatch }).catch(() => undefined);
      await input
        .onProgress?.({
          state: 'collecting',
          page: pageNum,
          scrolls: 0,
          observed: collected.size,
          message: `第 ${pageNum} 页解析完成，已抓取 ${collected.size} / ${input.targetCount} 条`,
          recentItems: latestPreview(),
        })
        .catch(() => undefined);
    }
    if (collected.size >= input.targetCount) break;
    if (parsed.items.length === 0) break;

    const adapter = findAdapter(ALL_ADAPTERS, new URL(input.url));
    const nextUrl = parsed.nextPageUrl || adapter?.pageUrl(new URL(input.url), pageNum + 1) || null;
    if (!nextUrl || nextUrl === currentUrl) break;
    currentUrl = nextUrl;
  }

  return {
    items: [...collected.values()],
    source: primarySource,
    pages: Math.min(pageNum, Math.max(1, input.maxPages)),
    reason: finishReason,
    message: finishMessage,
  };
}
