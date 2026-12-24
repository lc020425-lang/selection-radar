import dayjs from 'dayjs';

const intFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const dec1Fmt = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const moneyFmts = new Map<string, Intl.NumberFormat>();

export const DASH = '—';

/** 千分位整数。 */
export function fmtInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  return intFmt.format(Math.round(n));
}

/** 1 位小数。 */
export function fmtDec1(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return DASH;
  return dec1Fmt.format(n);
}

function moneyFormatter(currency: string): Intl.NumberFormat {
  let f = moneyFmts.get(currency);
  if (!f) {
    try {
      // 小数位按币种默认（KRW / JPY 不保留小数，其余 2 位）
      f = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'symbol' });
    } catch {
      f = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    moneyFmts.set(currency, f);
  }
  return f;
}

/** 按币种格式化金额，例如 $12.34、₩12,000、€9.99。 */
export function fmtMoney(amount: number | null | undefined, currency: string | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return DASH;
  if (!currency) return amount.toFixed(2);
  return moneyFormatter(currency).format(amount);
}

export function fmtUsd(amount: number | null | undefined): string {
  return fmtMoney(amount, 'USD');
}

export function fmtCny(amount: number | null | undefined): string {
  if (amount == null || !Number.isFinite(amount)) return DASH;
  return `¥${amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** 0~1 的比例 → 百分比（1 位小数）。 */
export function fmtPct(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return DASH;
  return `${(ratio * 100).toFixed(1)}%`;
}

export function fmtRating(r: number | null | undefined): string {
  if (r == null || !Number.isFinite(r)) return DASH;
  return r.toFixed(1);
}

export function fmtRelative(iso: string | null | undefined): string {
  if (!iso) return DASH;
  return dayjs(iso).fromNow();
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  const d = dayjs(iso);
  return d.year() === dayjs().year() ? d.format('MM-DD HH:mm') : d.format('YYYY-MM-DD HH:mm');
}

export function fmtFullTime(iso: string | null | undefined): string {
  if (!iso) return DASH;
  return dayjs(iso).format('YYYY-MM-DD HH:mm:ss');
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return DASH;
  return dayjs(iso).format('YYYY-MM-DD');
}

/** 距今是否超过 days 天。 */
export function isStale(iso: string | null | undefined, days = 3): boolean {
  if (!iso) return false;
  return dayjs().diff(dayjs(iso), 'hour') > days * 24;
}

export function fmtDuration(fromIso: string, toIso?: string | null): string {
  const ms = dayjs(toIso ?? undefined).diff(dayjs(fromIso));
  if (ms < 0) return DASH;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

export function fmtHours(h: number): string {
  if (h % 24 === 0) return h === 24 ? '每天' : `每 ${h / 24} 天`;
  return `每 ${h} 小时`;
}

/** 把对象转成 querystring，跳过空值。 */
export function toQueryString(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    sp.set(k, String(v));
  }
  return sp.toString();
}
