/** Temu 单品详情页解析区域（window.rawData.store 精确 SKU 销量与店铺信息）。 */
import type { Observation } from '@radar/contracts';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, first, get, money, moneyFromMinor, rating, soldFigure, str, type Json } from '../util';
import { temuProductUrl } from './meta';

function sumPreciseSkuSold(store: Json): number | null {
  const skuTrack = first(
    get(store, 'skuModuleMap.priceModule.data.skuTrackInfo'),
    get(store, 'sku_module_map.price_module.data.sku_track_info'),
    get(store, 'moduleMap.priceModule.data.skuTrackInfo'),
    get(store, 'module_map.price_module.data.sku_track_info'),
  );
  if (!skuTrack || typeof skuTrack !== 'object') return null;
  let sum = 0;
  let n = 0;
  for (const item of Object.values(skuTrack as object)) {
    const q = Array.isArray(item) ? Number(item[1]) : Number(get(item, 'sold_quantity') ?? get(item, 'soldQuantity'));
    if (Number.isFinite(q) && q >= 0) {
      sum += q;
      n++;
    }
  }
  return n > 0 ? sum : null;
}

export function scanTemuDetail(ctx: PageContext): Extraction | null {
  const store = get(ctx.win, 'rawData.store') as Json | undefined;
  if (store?.isErrorPage === true) return null;
  const g = store?.goods as Json | undefined;
  if (!g) return null;
  // status=5 为 Temu 环境/高频软风控返回的假售罄状态，绝不能当作有效观测污染库内商品数据
  if (Number(g.status) === 5) return null;
  const id = str(first(g.goodsId, g.goods_id, store?.goodsId));
  const title = str(first(g.goodsName, g.title)) ?? ctx.doc.querySelector('h1')?.textContent?.trim() ?? ctx.doc.title;
  if (!id || !title) return null;

  const currency =
    str(first(get(store, 'skuModuleMap.priceModule.data.priceFormat.currencyCode'), g.currency))?.toUpperCase() ?? ctx.currency;
  const exact = sumPreciseSkuSold(store!);
  const o: Observation = blankObservation(id, title);
  o.depth = 'detail';
  o.url = temuProductUrl(id, ctx.url, ctx.doc.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href, ctx.url.href);
  o.image = absUrl(str(first(g.hdThumbUrl, g.thumbUrl, get(g, 'gallery.0.url'))), ctx.url.href);
  o.price = first(money(g.minOnSalePriceStr, currency), moneyFromMinor(g.minOnSalePrice, currency));
  const listPrice = first(money(g.marketPriceStr, currency), moneyFromMinor(g.marketPrice, currency));
  o.listPrice = listPrice && o.price && listPrice.amount > o.price.amount ? listPrice : null;
  o.sold =
    exact != null
      ? soldFigure(exact, { forceExact: true })
      : soldFigure(first(get(g, 'saleInfo.goodsSoldTip'), get(g, 'saleInfo.sideSalesTip'), g.sideSalesTip, g.soldQuantity));
  o.reviews = count(first(get(store, 'review.reviewData.reviewNum'), get(store, 'reviewStore.reviewNum'), g.reviewNum));
  o.rating = rating(first(get(store, 'review.reviewData.goodsScore'), get(store, 'reviewStore.showScore'), g.goodsScore));
  const mallId = str(first(get(store, 'mall.mallId'), g.mallId, get(store, 'mallDetailInfoData.mallId')));
  const mallName = str(first(get(store, 'mall.mallName'), get(g, 'saleInfo.mallName'), get(store, 'mallDetailInfoData.mallName')));
  o.shop = mallId || mallName ? { id: mallId, name: mallName, sellerType: 'full_managed' } : null;
  return { source: 'ssr', zone: 'detail', items: [o] };
}
