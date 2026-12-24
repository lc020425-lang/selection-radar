/** 各站点默认币种（ISO 3166 → ISO 4217）。 */
export const SITE_CURRENCY: Record<string, string> = {
  US: 'USD', GB: 'GBP', CA: 'CAD', AU: 'AUD', NZ: 'NZD', MX: 'MXN', BR: 'BRL', CL: 'CLP', CO: 'COP',
  AR: 'ARS', PE: 'PEN', UY: 'UYU',
  DE: 'EUR', FR: 'EUR', IT: 'EUR', ES: 'EUR', NL: 'EUR', BE: 'EUR', AT: 'EUR', IE: 'EUR', PT: 'EUR',
  FI: 'EUR', GR: 'EUR', LU: 'EUR', SK: 'EUR', SI: 'EUR', EE: 'EUR', LV: 'EUR', LT: 'EUR', HR: 'EUR', CY: 'EUR', MT: 'EUR',
  PL: 'PLN', SE: 'SEK', NO: 'NOK', DK: 'DKK', CH: 'CHF', CZ: 'CZK', HU: 'HUF', RO: 'RON', BG: 'BGN',
  JP: 'JPY', KR: 'KRW', CN: 'CNY', HK: 'HKD', TW: 'TWD', SG: 'SGD', MY: 'MYR', PH: 'PHP', TH: 'THB', VN: 'VND', ID: 'IDR', IN: 'INR',
  AE: 'AED', SA: 'SAR', QA: 'QAR', KW: 'KWD', IL: 'ILS', TR: 'TRY', ZA: 'ZAR',
};

/** 小数位数不是 2 的币种。 */
const MINOR_UNIT_EXCEPTIONS: Record<string, number> = {
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, HUF: 0, IDR: 0, TWD: 0, COP: 0,
  KWD: 3, BHD: 3, OMR: 3, JOD: 3,
};

export function currencyForSite(site: string): string {
  return SITE_CURRENCY[site.toUpperCase()] ?? 'USD';
}

export function minorUnits(currency: string): number {
  return MINOR_UNIT_EXCEPTIONS[currency.toUpperCase()] ?? 2;
}

/** 把「最小货币单位」的整数（如美分）换成主单位金额。 */
export function fromMinorUnits(value: number, currency: string): number {
  const digits = minorUnits(currency);
  return roundTo(value / 10 ** digits, digits);
}

export function roundTo(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** 首次安装时写入的参考汇率（1 单位外币 = 多少美元），可在设置页修改。 */
export const DEFAULT_USD_RATES: Record<string, number> = {
  USD: 1, EUR: 1.08, GBP: 1.27, CAD: 0.73, AUD: 0.66, NZD: 0.6, MXN: 0.055, BRL: 0.18, CLP: 0.00105, COP: 0.00025,
  ARS: 0.001, PEN: 0.27, UYU: 0.024,
  PLN: 0.25, SEK: 0.095, NOK: 0.093, DKK: 0.145, CHF: 1.13, CZK: 0.043, HUF: 0.0027, RON: 0.22, BGN: 0.55,
  JPY: 0.0067, KRW: 0.00072, CNY: 0.138, HKD: 0.128, TWD: 0.031, SGD: 0.75, MYR: 0.22, PHP: 0.017, THB: 0.029,
  VND: 0.00004, IDR: 0.000062, INR: 0.012, AED: 0.272, SAR: 0.267, QAR: 0.275, KWD: 3.25, ILS: 0.27, TRY: 0.029, ZAR: 0.055,
};

export type RateTable = ReadonlyMap<string, number>;

export function toUsd(amount: number | null | undefined, currency: string | null | undefined, rates: RateTable): number | null {
  if (amount == null || !Number.isFinite(amount) || !currency) return null;
  const rate = rates.get(currency.toUpperCase());
  if (rate == null) return null;
  return roundTo(amount * rate, 2);
}

export function usdToCny(usd: number | null | undefined, rates: RateTable): number | null {
  if (usd == null) return null;
  const cnyRate = rates.get('CNY');
  if (!cnyRate) return null;
  return roundTo(usd / cnyRate, 2);
}

interface SymbolRule {
  pattern: RegExp;
  currency: string | ((fallback: string) => string);
}

const DOLLAR_CURRENCIES = new Set(['USD', 'CAD', 'AUD', 'NZD', 'MXN', 'SGD', 'HKD', 'TWD', 'CLP', 'COP', 'ARS', 'UYU']);

/** 顺序重要：更具体的写法在前。 */
const SYMBOL_RULES: SymbolRule[] = [
  { pattern: /\bUS\s?\$|\bUSD\b/i, currency: 'USD' },
  { pattern: /\bC\s?\$|\bCA\$|\bCAD\b/i, currency: 'CAD' },
  { pattern: /\bAU?\s?\$|\bAUD\b/i, currency: 'AUD' },
  { pattern: /\bNZ\$|\bNZD\b/i, currency: 'NZD' },
  { pattern: /\bMX\$|\bMXN\b/i, currency: 'MXN' },
  { pattern: /\bS\$|\bSGD\b/i, currency: 'SGD' },
  { pattern: /\bHK\$|\bHKD\b/i, currency: 'HKD' },
  { pattern: /R\$|\bBRL\b/i, currency: 'BRL' },
  { pattern: /£|\bGBP\b/i, currency: 'GBP' },
  { pattern: /€|\bEUR\b/i, currency: 'EUR' },
  { pattern: /₩|\bKRW\b|원/i, currency: 'KRW' },
  { pattern: /\bJPY\b|円/i, currency: 'JPY' },
  { pattern: /\bCNY\b|\bRMB\b|元/i, currency: 'CNY' },
  { pattern: /¥|￥/, currency: (fb) => (fb === 'CNY' ? 'CNY' : 'JPY') },
  { pattern: /zł|\bPLN\b/i, currency: 'PLN' },
  { pattern: /\bCHF\b/i, currency: 'CHF' },
  { pattern: /\bSEK\b|\bkr\b/i, currency: (fb) => (['SEK', 'NOK', 'DKK'].includes(fb) ? fb : 'SEK') },
  { pattern: /\bRM\b|\bMYR\b/i, currency: 'MYR' },
  { pattern: /₱|\bPHP\b/i, currency: 'PHP' },
  { pattern: /฿|\bTHB\b/i, currency: 'THB' },
  { pattern: /₫|\bVND\b/i, currency: 'VND' },
  { pattern: /₹|\bINR\b/i, currency: 'INR' },
  { pattern: /₺|\bTRY\b/i, currency: 'TRY' },
  { pattern: /₪|\bILS\b/i, currency: 'ILS' },
  { pattern: /\$/, currency: (fb) => (DOLLAR_CURRENCIES.has(fb) ? fb : 'USD') },
];

/** 从价格文本里识别币种；识别不出时返回 null。fallback 用来消解 $、¥ 这类多义符号。 */
export function detectCurrency(text: string, fallback: string): string | null {
  for (const rule of SYMBOL_RULES) {
    if (rule.pattern.test(text)) {
      return typeof rule.currency === 'function' ? rule.currency(fallback.toUpperCase()) : rule.currency;
    }
  }
  return null;
}
