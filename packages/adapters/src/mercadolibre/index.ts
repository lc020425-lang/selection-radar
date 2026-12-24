import type { PlatformAdapter } from '../types';
import { scanMercadoLibreDetail } from './detail';
import { scanMercadoLibreList } from './list';
import { matchesMercadoLibreHost, MERCADOLIBRE_MATCH_PATTERNS, mercadoLibreId, mercadoLibreSite } from './meta';
import { findMercadoLibreNextPageUrl, mercadoLibrePageNumber, mercadoLibrePageUrl } from './paging';
import { detectMercadoLibreRisk } from './risk';

export { mercadoLibreId, mercadoLibreSite };

export const mercadolibre: PlatformAdapter = {
  platform: 'mercadolibre',
  label: '美客多',
  matchPatterns: MERCADOLIBRE_MATCH_PATTERNS,
  matchesHost: matchesMercadoLibreHost,
  site: mercadoLibreSite,
  pageNumber: (url) => mercadoLibrePageNumber(url),
  pageUrl: mercadoLibrePageUrl,
  findNextPageUrl: findMercadoLibreNextPageUrl,
  detectRisk: detectMercadoLibreRisk,
  wantsResponse: () => false,
  fromNetwork: () => null,
  fromPage: (ctx) => scanMercadoLibreDetail(ctx) ?? scanMercadoLibreList(ctx),
};
