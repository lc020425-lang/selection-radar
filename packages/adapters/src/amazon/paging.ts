import { absUrl, intParam } from '../util';

function isBestSellersPath(pathname: string): boolean {
  return /\/(?:zgbs|bestsellers|new-releases|movers-and-shakers|most-wished-for)(?:\/|$)/i.test(pathname);
}

export function amazonPageNumber(url: URL): number {
  if (isBestSellersPath(url.pathname)) return intParam(url, 'pg');
  return intParam(url, 'page');
}

export function amazonPageUrl(url: URL, page: number): string {
  const u = new URL(url.href);
  u.hash = '';
  const key = isBestSellersPath(u.pathname) ? 'pg' : 'page';
  if (page <= 1) u.searchParams.delete(key);
  else u.searchParams.set(key, String(page));
  return u.href;
}

export function findAmazonNextPageUrl(doc: Document, currentUrl: URL): string | null {
  const next = doc.querySelector<HTMLAnchorElement>(
    'a.s-pagination-next:not(.s-pagination-disabled)[href], ul.a-pagination li.a-last:not(.a-disabled) a[href]',
  );
  if (!next || next.getAttribute('aria-disabled') === 'true') return null;
  const rawHref = next.getAttribute('href');
  if (!rawHref || rawHref === '#') return null;
  const full = absUrl(rawHref, currentUrl.href);
  return full && full !== currentUrl.href ? full : null;
}
