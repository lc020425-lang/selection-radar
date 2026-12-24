import { intParam } from '../util';

export function walmartPageNumber(url: URL): number {
  return intParam(url, 'page');
}

export function walmartPageUrl(url: URL, page: number): string {
  const u = new URL(url.href);
  u.hash = '';
  if (page <= 1) u.searchParams.delete('page');
  else u.searchParams.set('page', String(page));
  return u.href;
}
