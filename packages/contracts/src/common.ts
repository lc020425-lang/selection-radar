import { z } from 'zod';

/** 已有适配器的平台。新增平台：在这里加一项，再在 packages/adapters 里加一个适配器。 */
export const PLATFORMS = ['temu', 'walmart', 'ebay', 'mercadolibre', 'amazon'] as const;
export const platformSchema = z.enum(PLATFORMS);
export type Platform = z.infer<typeof platformSchema>;

export const PLATFORM_LABELS: Record<Platform, string> = {
  temu: 'Temu',
  walmart: 'Walmart',
  ebay: 'eBay',
  mercadolibre: '美客多',
  amazon: '亚马逊',
};

/** ISO 3166-1 alpha-2，大写。英国用 GB。 */
export const siteSchema = z.string().regex(/^[A-Z]{2}$/, 'site must be ISO 3166-1 alpha-2');
/** ISO 4217，大写。 */
export const currencySchema = z.string().regex(/^[A-Z]{3}$/, 'currency must be ISO 4217');

export const moneySchema = z.object({
  amount: z.number().finite().nonnegative(),
  currency: currencySchema,
});
export type Money = z.infer<typeof moneySchema>;

/**
 * exact：平台给出的精确数；approx：平台给出的区间/约数（如 1.2K+）；estimated：我们推算的。
 */
export const soldPrecisionSchema = z.enum(['exact', 'approx', 'estimated']);
export type SoldPrecision = z.infer<typeof soldPrecisionSchema>;

/**
 * platform：平台自营（Walmart 1P）；full_managed / semi_managed：Temu 全托管 / 半托管；
 * fulfilled：平台仓配送（WFS 等）；third_party：普通第三方卖家。
 */
export const sellerTypeSchema = z.enum(['platform', 'full_managed', 'semi_managed', 'fulfilled', 'third_party']);
export type SellerType = z.infer<typeof sellerTypeSchema>;

export const SELLER_TYPE_LABELS: Record<SellerType, string> = {
  platform: '平台自营',
  full_managed: '全托管',
  semi_managed: '半托管',
  fulfilled: '平台仓',
  third_party: '第三方',
};

export const isoDateTime = z.string().datetime({ offset: true });
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
