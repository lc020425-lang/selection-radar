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
    ext: z.object({ international: z.boolean().optional() }).strict(),
  })
  .strict();
export const snapshot = lease.extend({
  platform: platformSchema,
  site: siteSchema,
  pageUrl: link,
  source: observationSourceSchema,
  complete: z.literal(true),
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
    items.length !== s.expected ||
    unique.size !== items.length ||
    pages.size !== Math.max(...pages) ||
    positions.size !== items.length ||
    items.some((o) => o.position.page > s.maxPages || (s.kind === 'shop' && s.shopKey && o.shop?.id !== s.shopKey))
  );
}
