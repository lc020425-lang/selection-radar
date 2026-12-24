import { absUrl, isKnownSite, str } from '../util';

export const TEMU_MATCH_PATTERNS = ['*://*.temu.com/*'] as const;

export function matchesTemuHost(host: string): boolean {
  return /(^|\.)temu\.com$/i.test(host);
}

const LOCALE_RE = /^\/([a-z]{2})(?:-[a-z0-9]{2,8})*(?=\/|$)/i;

export function temuSite(url: URL, doc?: Document): string {
  const region = url.pathname.match(LOCALE_RE)?.[1]?.toUpperCase();
  if (region) {
    const code = region === 'UK' ? 'GB' : region;
    if (isKnownSite(code)) return code;
  }
  const lang = doc?.documentElement?.lang ?? '';
  const fromLang = lang.match(/-([A-Z]{2})\b/i)?.[1]?.toUpperCase();
  if (fromLang && isKnownSite(fromLang)) return fromLang;
  return 'US';
}

function localePrefix(url: URL): string {
  return url.pathname.match(LOCALE_RE)?.[0] ?? '';
}

/** 生成商品详情页链接：优先用平台给的 seo 链接并校验 goods_id，且自动保留非美区国家站点前缀，否则回退标准 goods.html。 */
export function temuProductUrl(goodsId: string, pageUrl: URL, ...candidates: unknown[]): string | null {
  if (!/^\d{6,22}$/.test(goodsId)) return null;
  const pageLocale = localePrefix(pageUrl);
  for (const c of candidates) {
    const href = absUrl(str(c), pageUrl.href);
    if (!href) continue;
    const u = new URL(href);
    if (!/^(?:www\.|m\.)?temu\.com$/i.test(u.hostname)) continue;
    const slugId = u.pathname.match(/-g-(\d+)\.html$/i)?.[1];
    const queryIds = u.searchParams.getAll('goods_id');
    if (slugId === goodsId || (queryIds.length === 1 && queryIds[0] === goodsId && /\/goods\.html$/i.test(u.pathname))) {
      u.hostname = 'www.temu.com';
      u.protocol = 'https:';
      u.hash = '';
      if (pageLocale && !LOCALE_RE.test(u.pathname)) {
        u.pathname = `${pageLocale}${u.pathname.startsWith('/') ? '' : '/'}${u.pathname}`;
      }
      const keep = new URLSearchParams();
      if (queryIds.length) keep.set('goods_id', goodsId);
      const sku = u.searchParams.get('sku_id');
      if (sku && /^\d+$/.test(sku)) keep.set('sku_id', sku);
      u.search = keep.toString();
      return u.href;
    }
  }
  return `https://www.temu.com${pageLocale}/goods.html?goods_id=${goodsId}`;
}
