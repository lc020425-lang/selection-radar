import type { Money, Observation, SoldFigure } from '@radar/contracts';
import { fromMinorUnits, parseCount, parseMoney, parseRating, SITE_CURRENCY } from '@radar/domain';

export function blankObservation(externalId: string, title: string): Observation {
  return {
    externalId,
    title,
    url: null,
    image: null,
    price: null,
    listPrice: null,
    sold: null,
    recentSold: null,
    reviews: null,
    rating: null,
    stock: null,
    sponsored: false,
    position: null,
    depth: 'list',
    listedAt: null,
    shop: null,
    categoryPath: null,
    badges: [],
    ext: {},
  };
}

export type Json = Record<string, unknown>;

export function isObj(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

export function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** 按路径取值：get(obj, 'a.b.0.c') */
export function get(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (cur == null) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

export function first<T>(...values: Array<T | null | undefined>): T | null {
  for (const v of values) if (v != null && v !== '') return v;
  return null;
}

export function absUrl(href: string | null | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href.replace(/&amp;/g, '&'), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

export function money(text: unknown, currency: string): Money | null {
  const m = parseMoney(text, currency);
  return m && m.amount > 0 ? m : null;
}

export function moneyFromMinor(value: unknown, currency: string): Money | null {
  const n = num(value);
  return n != null && n > 0 ? { amount: fromMinorUnits(n, currency), currency } : null;
}

/** 平台显示上限：10 万及以上的约数视为触顶。 */
export const SOLD_CAP = 100_000;

export function soldFigure(raw: unknown, opts: { forceExact?: boolean } = {}): SoldFigure | null {
  const parsed = parseCount(raw);
  if (!parsed) return null;
  const precision = opts.forceExact ? 'exact' : parsed.approx ? 'approx' : 'exact';
  return {
    value: parsed.value,
    precision,
    capped: precision === 'approx' && parsed.value >= SOLD_CAP,
    raw: typeof raw === 'string' ? raw.slice(0, 120) : raw == null ? null : String(raw).slice(0, 120),
  };
}

export function count(raw: unknown): number | null {
  return parseCount(raw)?.value ?? null;
}

export function rating(raw: unknown): number | null {
  return parseRating(raw);
}

export function isKnownSite(code: string): boolean {
  return code in SITE_CURRENCY;
}

export function text(el: Element | null | undefined): string {
  return (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function intParam(url: URL, name: string): number {
  const n = Number(url.searchParams.get(name));
  return Number.isInteger(n) && n > 0 ? n : 1;
}

/** 只保留可以放进 ext 的扁平值。 */
export function flatExt(obj: Record<string, unknown>): Observation['ext'] {
  const out: Observation['ext'] = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v == null) continue;
    if (typeof v === 'string') out[k] = v.slice(0, 500);
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}
