/** Amazon 单品详情页解析（/dp/ASIN 与 /gp/product/ASIN）。 */
import type { SellerType } from '@radar/contracts';
import { parseCount } from '@radar/domain';
import type { Extraction, PageContext } from '../types';
import { absUrl, blankObservation, count, flatExt, money, rating, str, text } from '../util';
import { amazonAsin, amazonProductUrl } from './meta';

export function scanAmazonDetail(ctx: PageContext): Extraction | null {
  const asin =
    amazonAsin(ctx.url.pathname) ??
    amazonAsin(ctx.doc.querySelector<HTMLInputElement>('input#ASIN, input[name="ASIN"]')?.value);
  if (!asin) return null;

  const title = text(ctx.doc.querySelector('#productTitle, #title span'));
  if (!title) return null;

  const priceStr =
    text(
      ctx.doc.querySelector(
        '#corePriceDisplay_desktop_feature_div .a-price:not([data-a-strike="true"]) .a-offscreen, #corePrice_feature_div .a-price .a-offscreen, #priceblock_ourprice, #priceblock_dealprice',
      ),
    ) || null;
  const wasStr = text(ctx.doc.querySelector('#corePriceDisplay_desktop_feature_div .basisPrice .a-offscreen')) || null;

  const boughtRaw = text(ctx.doc.querySelector('#social-proofing-faceout-title-tk_bought, [id*="social-proofing"] span'));
  const boughtMatch = boughtRaw.match(/([\d.,]+\s*[KkMm]?\+?)\s+bought in past month/i);
  const boughtParsed = boughtMatch?.[1] ? parseCount(boughtMatch[1]) : null;

  const imgEl = ctx.doc.querySelector('#landingImage, #imgBlkFront, #main-image');
  const imgUrl =
    absUrl(imgEl?.getAttribute('data-old-hires') || imgEl?.getAttribute('src'), ctx.url.href) ?? null;

  const sellerProfile = text(ctx.doc.querySelector('#sellerProfileTriggerId'));
  const byline = text(ctx.doc.querySelector('#bylineInfo'))
    .replace(/^(?:Visit the|Brand:)\s+/i, '')
    .replace(/\s+Store$/i, '')
    .trim();
  const shipsFrom = text(ctx.doc.querySelector('#tabular-buybox, #merchant-info'));
  const isAmzSeller = /^amazon\.com$/i.test(sellerProfile) || /ships from and sold by amazon/i.test(shipsFrom);
  const isFba = !isAmzSeller && /ships from\s+amazon|fulfilled by amazon/i.test(shipsFrom);
  const st: SellerType = isAmzSeller ? 'platform' : isFba ? 'fulfilled' : 'third_party';
  const effectiveSeller = str(sellerProfile) ?? str(byline);

  const o = blankObservation(asin, title);
  o.depth = 'detail';
  o.url = amazonProductUrl(asin, ctx.url);
  o.image = imgUrl;
  const price = money(priceStr, ctx.currency);
  const listPrice = money(wasStr, price?.currency ?? ctx.currency);
  o.price = price;
  o.listPrice = listPrice && price && listPrice.amount > price.amount ? listPrice : null;
  o.recentSold =
    boughtParsed && boughtParsed.value > 0
      ? { value: boughtParsed.value, precision: 'approx', days: 30, raw: boughtRaw.slice(0, 120) }
      : null;
  o.reviews = count(text(ctx.doc.querySelector('#acrCustomerReviewText')).match(/[\d.,]+/)?.[0]);
  o.rating = rating(
    (ctx.doc.querySelector('#acrPopover')?.getAttribute('title') || text(ctx.doc.querySelector('#acrPopover .a-icon-alt'))).match(
      /([0-5](?:[.,]\d)?)/,
    )?.[1],
  );
  o.shop = effectiveSeller ? { id: effectiveSeller.toLowerCase(), name: effectiveSeller, sellerType: st } : null;
  o.ext = flatExt({ fba: isFba });
  return { source: 'dom', zone: 'detail', items: [o] };
}
