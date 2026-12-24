import type { PlatformAdapter } from '../types';
import { scanTemuDetail } from './detail';
import { normalizeTemuGoods, scanTemuList, temuFromNetwork, wantsTemuResponse } from './list';
import { matchesTemuHost, TEMU_MATCH_PATTERNS, temuProductUrl, temuSite } from './meta';
import { findTemuLoadMore, temuPageNumber, temuPageUrl } from './paging';
import { detectTemuRisk } from './risk';

export { normalizeTemuGoods, temuProductUrl, temuSite };

export const temu: PlatformAdapter = {
  platform: 'temu',
  label: 'Temu',
  matchPatterns: TEMU_MATCH_PATTERNS,
  matchesHost: matchesTemuHost,
  site: temuSite,
  pageNumber: temuPageNumber,
  pageUrl: temuPageUrl,
  detectRisk: detectTemuRisk,
  wantsResponse: wantsTemuResponse,
  fromNetwork: temuFromNetwork,
  fromPage: (ctx) => scanTemuDetail(ctx) ?? scanTemuList(ctx),
  findLoadMore: findTemuLoadMore,
};
