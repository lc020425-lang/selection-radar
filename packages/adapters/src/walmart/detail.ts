/** Walmart 单品详情页解析区域（/ip/... 页面 __NEXT_DATA__ initialData.data.product）。 */
import type { Extraction, PageContext } from '../types';
import { count, first, get, isObj, rating, str, type Json } from '../util';
import { normalizeWalmartItem } from './list';

export function scanWalmartDetail(ctx: PageContext): Extraction | null {
  if (!/^\/ip\//i.test(ctx.url.pathname)) return null;
  const script = ctx.doc.getElementById('__NEXT_DATA__');
  if (!script?.textContent) return null;
  let json: unknown;
  try {
    json = JSON.parse(script.textContent);
  } catch {
    return null;
  }
  const product = first(
    get(json, 'props.pageProps.initialData.data.product'),
    get(json, 'props.pageProps.initialData.product'),
  );
  if (!isObj(product)) return null;
  const o = normalizeWalmartItem(product, ctx);
  if (!o) return null;
  o.depth = 'detail';
  const reviewsBlock = get(json, 'props.pageProps.initialData.data.reviews') as Json | undefined;
  o.reviews = o.reviews ?? count(reviewsBlock?.totalReviewCount);
  o.rating = o.rating ?? rating(reviewsBlock?.averageOverallRating);
  const crumbs = get(product, 'category.path');
  if (Array.isArray(crumbs)) {
    const names = crumbs.map((c) => str(get(c, 'name'))).filter(Boolean);
    if (names.length) o.categoryPath = names.join(' > ').slice(0, 500);
  }
  return { source: 'ssr', zone: 'detail', items: [o] };
}
