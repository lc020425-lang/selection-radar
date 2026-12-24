import { absUrl, intParam } from '../util';

export function ebayPageNumber(url: URL): number {
  return intParam(url, '_pgn');
}

export function ebayPageUrl(url: URL, page: number): string {
  const u = new URL(url.href);
  u.hash = '';
  if (page <= 1) u.searchParams.delete('_pgn');
  else u.searchParams.set('_pgn', String(page));
  return u.href;
}

export function findEbayNextPageUrl(doc: Document, currentUrl: URL): string | null {
  const next = doc.querySelector<HTMLAnchorElement>('a.pagination__next[href], a[type="next"][href]');
  if (!next || next.getAttribute('aria-disabled') === 'true') return null;
  const rawHref = next.getAttribute('href');
  if (!rawHref || rawHref === '#') return null;
  const full = absUrl(rawHref, currentUrl.href);
  return full && full !== currentUrl.href ? full : null;
}
