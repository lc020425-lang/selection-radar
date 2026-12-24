import type { PlatformAdapter } from '../types';
import { scanWalmartDetail } from './detail';
import { normalizeWalmartItem, scanWalmartList, walmartFromNetwork, wantsWalmartResponse } from './list';
import { matchesWalmartHost, WALMART_MATCH_PATTERNS, walmartSite } from './meta';
import { walmartPageNumber, walmartPageUrl } from './paging';
import { detectWalmartRisk } from './risk';

export { normalizeWalmartItem };

export const walmart: PlatformAdapter = {
  platform: 'walmart',
  label: 'Walmart',
  matchPatterns: WALMART_MATCH_PATTERNS,
  matchesHost: matchesWalmartHost,
  site: walmartSite,
  pageNumber: walmartPageNumber,
  pageUrl: walmartPageUrl,
  detectRisk: detectWalmartRisk,
  wantsResponse: wantsWalmartResponse,
  fromNetwork: walmartFromNetwork,
  fromPage: (ctx) => scanWalmartDetail(ctx) ?? scanWalmartList(ctx),
};
