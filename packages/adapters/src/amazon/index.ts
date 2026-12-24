import type { PlatformAdapter } from '../types';
import { scanAmazonDetail } from './detail';
import { scanAmazonList } from './list';
import { AMAZON_MATCH_PATTERNS, amazonAsin, amazonProductUrl, amazonSite, matchesAmazonHost } from './meta';
import { amazonPageNumber, amazonPageUrl, findAmazonNextPageUrl } from './paging';
import { detectAmazonRisk } from './risk';

export { amazonAsin, amazonProductUrl, amazonSite };

export const amazon: PlatformAdapter = {
  platform: 'amazon',
  label: 'Amazon',
  matchPatterns: AMAZON_MATCH_PATTERNS,
  matchesHost: matchesAmazonHost,
  site: amazonSite,
  pageNumber: amazonPageNumber,
  pageUrl: amazonPageUrl,
  findNextPageUrl: findAmazonNextPageUrl,
  detectRisk: detectAmazonRisk,
  wantsResponse: () => false,
  fromNetwork: () => null,
  fromPage: (ctx) => scanAmazonDetail(ctx) ?? scanAmazonList(ctx),
};
