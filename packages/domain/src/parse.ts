import type { Money } from '@radar/contracts';
import { detectCurrency, minorUnits, roundTo } from './currency';

/**
 * 解析带格式的金额/小数：「1,299.50」「19,99 €」「4.6 out of 5」「$19.99 - $24.99」（取第一个）。
 */
export function parseDecimal(input: unknown): number | null {
  if (input == null || input === '') return null;
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  const token = String(input).match(/-?\d[\d.,\s\u00a0\u202f']*/)?.[0];
  if (!token) return null;
  let s = token.replace(/[\s\u00a0\u202f']/g, '').replace(/[.,]+$/, '');
  if (!s) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // 两种分隔符都有：靠后的那个是小数点
    s = lastDot > lastComma ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else if (lastComma >= 0) {
    // 只有逗号：逗号后正好 1~2 位视为小数（19,99），否则是千分位（1,299）
    const commas = s.split(',').length - 1;
    s = commas === 1 && /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (lastDot >= 0) {
    // 只有点：多个点视为千分位（1.234.567）；单个点按小数处理（价格里 1.299 有歧义，不猜）
    const dots = s.split('.').length - 1;
    if (dots > 1) s = s.replace(/\./g, '');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface ParsedCount {
  value: number;
  approx: boolean;
}

const UNIT_MULTIPLIERS: Array<[RegExp, number]> = [
  [/(\d+(?:[.,]\d+)?)\s*(?:万|萬|만)/, 10_000],
  [/(\d+(?:[.,]\d+)?)\s*(?:千|천)/, 1_000],
  [/(\d+(?:[.,]\d+)?)\s*(?:m|mio)\b\+?/i, 1_000_000],
  [/(\d+(?:[.,]\d+)?)\s*(?:k|mil)\b\+?/i, 1_000],
];

/**
 * 解析数量文本：「1,243 sold」「1.2K+」「10万+」「1.2만+」「+100mil vendidos」「100+ bought」「1.234 verkauft」。
 * 带 + 号（前置或后置）、K/M/mil/万 单位或「over/超过」等字样时 approx = true。
 */
export function parseCount(input: unknown): ParsedCount | null {
  if (input == null || input === '') return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return { value: Math.trunc(input), approx: false };
  }
  const text = String(input).trim();
  if (!text) return null;
  const hasPlus = /\d\s*\+|\+\s*\d/.test(text);
  const hasApproxWord = /\b(?:over|more than|about|approx|around)\b|超过|超過|以上|约|約|이상/i.test(text);

  for (const [pattern, multiplier] of UNIT_MULTIPLIERS) {
    const m = text.match(pattern);
    if (m?.[1]) {
      const base = Number(m[1].replace(',', '.'));
      if (!Number.isFinite(base)) return null;
      return { value: Math.round(base * multiplier), approx: true };
    }
  }

  const token = text.match(/\d[\d.,\s\u00a0\u202f']*/)?.[0];
  if (!token) return null;
  const compact = token.replace(/[\s\u00a0\u202f']/g, '').replace(/[.,]+$/, '');
  // 整数计数：. 或 , 后跟 3 位数字都是千分位
  let digits: string;
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(compact)) digits = compact.replace(/[.,]/g, '');
  else if (/^\d+$/.test(compact)) digits = compact;
  else {
    const n = parseDecimal(compact);
    if (n == null || n < 0) return null;
    return { value: Math.trunc(n), approx: hasPlus || hasApproxWord };
  }
  const value = Number(digits);
  if (!Number.isFinite(value) || value < 0) return null;
  return { value, approx: hasPlus || hasApproxWord };
}

/**
 * 解析价格文本成 Money。识别不出币种时用 fallbackCurrency（通常是站点默认币种）。
 */
export function parseMoney(input: unknown, fallbackCurrency: string): Money | null {
  if (input == null || input === '') return null;
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return { amount: roundTo(input, minorUnits(fallbackCurrency)), currency: fallbackCurrency.toUpperCase() };
  }
  const text = String(input);
  const currency = detectCurrency(text, fallbackCurrency) ?? fallbackCurrency.toUpperCase();
  const amount = parseDecimal(text);
  if (amount == null || amount < 0) return null;
  return { amount: roundTo(amount, minorUnits(currency)), currency };
}

/** 评分：只接受 0~5。 */
export function parseRating(input: unknown): number | null {
  const n = parseDecimal(input);
  if (n == null || n < 0 || n > 5) return null;
  return roundTo(n, 2);
}
