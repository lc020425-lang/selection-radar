import type { Platform } from '@radar/contracts';
import { amazon, amazonAsin, amazonProductUrl, amazonSite } from './amazon';
import { ebay, ebaySite } from './ebay';
import { mercadolibre, mercadoLibreId, mercadoLibreSite } from './mercadolibre';
import { buildContext, detectRisk, findAdapter } from './registry';
import { extractShopHintFromUrl, normalizeShopInputUrl, type NormalizedShopInput } from './shopUrl';
import { normalizeTemuGoods, temu, temuProductUrl, temuSite } from './temu';
import type { PlatformAdapter } from './types';
import { normalizeWalmartItem, walmart } from './walmart';

export * from './registry';
export {
  amazon,
  amazonAsin,
  amazonProductUrl,
  amazonSite,
  ebay,
  ebaySite,
  extractShopHintFromUrl,
  mercadolibre,
  mercadoLibreId,
  mercadoLibreSite,
  normalizeShopInputUrl,
  normalizeTemuGoods,
  normalizeWalmartItem,
  temu,
  temuProductUrl,
  temuSite,
  walmart,
  type NormalizedShopInput,
};

export const ADAPTERS: Record<Platform, PlatformAdapter> = { temu, walmart, ebay, mercadolibre, amazon };
export const ALL_ADAPTERS: readonly PlatformAdapter[] = Object.values(ADAPTERS);

export function adapterForUrl(url: URL): PlatformAdapter | null {
  return findAdapter(ALL_ADAPTERS, url);
}

export { buildContext, detectRisk };
