import { MIN_ITEMS_FOR_EXHAUSTED_LIST } from '@radar/domain';
import type { Observation } from '@radar/contracts';
import { observationSchema, observationSourceSchema, platformSchema, siteSchema } from '@radar/contracts';
import { z } from 'zod';
export const lease = z
  .object({
    runId: z.string().uuid(),
    trackId: z.number().int().positive().safe(),
    weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    leaseId: z.string().uuid(),
  })
  .strict();
const link = z
  .string()
  .url()
  .max(2000)
  .refine((s) => {
    const u = URL.parse(s);
    return !!u && ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password;
  });
const shape = observationSchema.shape;
const money = shape.price
  .unwrap()
  .extend({ amount: z.number().nonnegative().max(999999999999) })
  .strict()
  .nullable();
const count = z.number().int().nonnegative().max(2147483647);
export const weeklyExtSchema = z
  .object({
    international: z.boolean().optional(),
    officialStore: z.boolean().optional(),
    fullShipping: z.boolean().optional(),
    freeShipping: z.boolean().optional(),
    installments: z.string().max(200).optional(),
    bsrRank: z.number().int().positive().max(100_000_000).optional(),
    prime: z.boolean().optional(),
    monthlyBought: count.optional(),
    fba: z.boolean().optional(),
    watchers: count.optional(),
    listingType: z.enum(['auction_bin', 'fixed_price']).optional(),
    salesTip: z.string().max(200).optional(),
    inCarts: count.optional(),
    fulfillment: z.string().max(64).optional(),
    fulfillmentText: z.string().max(200).optional(),
  })
  .strict();
const item = observationSchema
  .extend({
    externalId: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(1000),
    depth: z.literal('list'),
    position: shape.position.unwrap().strict(),
    url: link.nullable(),
    image: link.nullable(),
    price: money,
    listPrice: money,
    reviews: count.nullable(),
    stock: count.nullable(),
    sold: shape.sold.unwrap().extend({ value: count }).strict().nullable(),
    recentSold: shape.recentSold.unwrap().extend({ value: count }).strict().nullable(),
    shop: shape.shop.unwrap().strict().nullable(),
    ext: weeklyExtSchema,
  })
  .strict();
export const snapshot = lease.extend({
  platform: platformSchema,
  site: siteSchema,
  pageUrl: link,
  source: observationSourceSchema,
  complete: z.literal(true),
  exhausted: z.boolean().default(false),
  items: z.array(item).min(1).max(1000),
});
export type Snapshot = z.infer<typeof snapshot>;

export const specSchema = z
  .object({
    platform: platformSchema,
    site: siteSchema,
    url: link,
    targetCount: z.number().int().positive().max(1000),
    expected: z.number().int().positive().max(1000),
    maxPages: z.number().int().positive().max(50),
    kind: z.enum(['shop', 'list']),
    shopKey: z.string().nullable(),
  })
  .strict();
export type Spec = z.infer<typeof specSchema>;
export function matchesSpec(s: Spec, data: Snapshot) {
  const { platform, site, pageUrl, items } = data;
  const unique = new Set(items.map((o) => o.externalId));
  const pages = new Set(items.map((o) => o.position.page));
  const positions = new Set(items.map((o) => o.position.page + ':' + o.position.index));
  return !(
    platform !== s.platform ||
    site !== s.site ||
    pageUrl !== s.url ||
    items.length > s.expected ||
    items.length < (data.exhausted ? minimumCount(s) : s.expected) ||
    unique.size !== items.length ||
    pages.size !== Math.max(...pages) ||
    positions.size !== items.length ||
    items.some((o) => o.position.page > s.maxPages || (s.kind === 'shop' && s.shopKey && o.shop?.id !== s.shopKey))
  );
}

export function minimumCount(s: Spec) {
  return s.kind === 'shop' ? 1 : Math.min(MIN_ITEMS_FOR_EXHAUSTED_LIST, s.expected);
}

export function trimAndValidateWeeklyItems(items: Observation[], expected: number) {
  if (items.some((o) => !o.position)) return items;
  const seen = new Set<string>();
  return [...items]
    .sort((a, b) => a.position!.page - b.position!.page || a.position!.index - b.position!.index)
    .filter((o) => {
      const id = o.externalId.trim();
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .slice(0, expected);
}
