import { currencyForSite } from '@radar/domain';
import type { PageContext, PlatformAdapter } from './types';

export * from './types';
export { blankObservation, soldFigure } from './util';

export function findAdapter(adapters: readonly PlatformAdapter[], url: URL): PlatformAdapter | null {
  return adapters.find((a) => a.matchesHost(url.hostname)) ?? null;
}

export function buildContext(adapter: PlatformAdapter, url: URL, doc: Document, win: Window): PageContext {
  const site = adapter.site(url, doc);
  return { url, doc, win, site, currency: currencyForSite(site), page: adapter.pageNumber(url) };
}

/** 通用风控判断：平台自身的 risk.ts 规则 + 云端下发的关键词（匹配标题或路径）。 */
export function detectRisk(adapter: PlatformAdapter, url: URL, doc: Document, keywords: string[]): string | null {
  const own = adapter.detectRisk(url, doc);
  if (own) return own;
  const title = doc.title.toLowerCase();
  const path = url.pathname.toLowerCase();
  for (const kw of keywords) {
    const k = kw.toLowerCase().trim();
    if (k && (title.includes(k) || path.includes(k))) return `命中风控关键词：${kw}`;
  }
  return null;
}
