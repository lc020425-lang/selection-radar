/**
 * 供专用爬数机影刀 CDP 采集器（rpa/cdp_collect.mjs）注入比特浏览器页面使用。
 * 直接复用 @radar/adapters 的 4 大平台解析器（Temu / Walmart / eBay / Mercado Libre），全程免装浏览器扩展。
 */
import { ALL_ADAPTERS, findAdapter } from './index';
import { buildContext, detectRisk } from './registry';

(() => {
  const g = globalThis as unknown as {
    window: Window & typeof globalThis & Record<string, unknown>;
    document: Document;
    location: Location;
    fetch: typeof fetch;
    XMLHttpRequest: typeof XMLHttpRequest;
  };
  const w = g.window;
  if (!w || w.__radarProbe) return;

  const networkBatches: Array<{ platform: string; site: string; source: string; pageUrl: string; items: unknown[] }> = [];
  const getAdapter = () => findAdapter(ALL_ADAPTERS, new URL(g.location.href));

  const captureJson = (url: string, json: unknown) => {
    try {
      const adapter = getAdapter();
      if (!adapter) return;
      const c = buildContext(adapter, new URL(g.location.href), g.document, w);
      const res = adapter.fromNetwork(url, json, c);
      if (res?.items.length) {
        networkBatches.push({
          platform: adapter.platform,
          site: c.site,
          source: res.source,
          pageUrl: g.location.href.split('#')[0]!,
          items: res.items,
        });
      }
    } catch {
      /* ignore */
    }
  };

  const origFetch = w.fetch;
  w.fetch = async function (this: unknown, ...args: Parameters<typeof fetch>) {
    const resp = await origFetch.apply(this, args);
    try {
      const adapter = getAdapter();
      const input = args[0];
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (adapter?.wantsResponse(url)) {
        resp
          .clone()
          .json()
          .then(
            (j) => captureJson(url, j),
            () => undefined,
          );
      }
    } catch {
      /* ignore */
    }
    return resp;
  };

  const origOpen = g.XMLHttpRequest.prototype.open;
  const origSend = g.XMLHttpRequest.prototype.send;
  const xhrUrls = new WeakMap<XMLHttpRequest, string>();
  g.XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    xhrUrls.set(this, String(url));
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  g.XMLHttpRequest.prototype.send = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['send']>) {
    const url = xhrUrls.get(this);
    const adapter = getAdapter();
    if (url && adapter?.wantsResponse(url)) {
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') {
            const t = this.responseText;
            if (t && (t[0] === '{' || t[0] === '[')) captureJson(url, JSON.parse(t));
          } else if (this.responseType === 'json' && this.response) {
            captureJson(url, this.response);
          }
        } catch {
          /* ignore */
        }
      });
    }
    return origSend.apply(this, args);
  };

  w.__radarProbe = {
    step(riskKeywords: string[] = []) {
      const adapter = getAdapter();
      if (!adapter) return { supported: false };
      const urlObj = new URL(g.location.href);
      const risk = detectRisk(adapter, urlObj, g.document, riskKeywords);
      if (risk) return { supported: true, risk };
      const c = buildContext(adapter, urlObj, g.document, w);
      const pageRes = adapter.fromPage(c);
      const batches = networkBatches.splice(0);
      if (pageRes?.items.length) {
        batches.push({
          platform: adapter.platform,
          site: c.site,
          source: pageRes.source,
          pageUrl: g.location.href.split('#')[0]!,
          items: pageRes.items,
        });
      }
      const doc = g.document.scrollingElement ?? g.document.documentElement;
      const atBottom = w.scrollY + w.innerHeight >= doc.scrollHeight - 300;
      const nextPageUrl = adapter.findNextPageUrl?.(g.document, urlObj) ?? null;
      return { supported: true, risk: null, site: c.site, batches, atBottom, nextPageUrl };
    },
    clickLoadMore() {
      const adapter = getAdapter();
      const more = adapter?.findLoadMore?.(g.document);
      if (!more) return false;
      more.scrollIntoView({ block: 'center', behavior: 'smooth' });
      more.click();
      return true;
    },
    pageUrl(rawTaskUrl: string, page: number) {
      const adapter = getAdapter();
      return adapter?.pageUrl(new URL(rawTaskUrl), page) ?? rawTaskUrl;
    },
  };
})();
