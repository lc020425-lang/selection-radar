import type { PlatformAdapter } from '../types';
import { scanEbayDetail } from './detail';
import { scanEbayList } from './list';
import { EBAY_MATCH_PATTERNS, ebaySite, matchesEbayHost } from './meta';
import { ebayPageNumber, ebayPageUrl, findEbayNextPageUrl } from './paging';
import { detectEbayRisk } from './risk';

export { ebaySite };

export const ebay: PlatformAdapter = {
  platform: 'ebay',
  label: 'eBay',
  matchPatterns: EBAY_MATCH_PATTERNS,
  matchesHost: matchesEbayHost,
  site: ebaySite,
  pageNumber: ebayPageNumber,
  pageUrl: ebayPageUrl,
  findNextPageUrl: findEbayNextPageUrl,
  detectRisk: detectEbayRisk,
  wantsResponse: () => false,
  fromNetwork: () => null,
  fromPage: (ctx) => scanEbayDetail(ctx) ?? scanEbayList(ctx),
};
