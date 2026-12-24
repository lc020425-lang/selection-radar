import { absUrl } from '../util';

export const MERCADOLIBRE_MATCH_PATTERNS = [
  '*://*.mercadolibre.com.mx/*',
  '*://*.mercadolivre.com.br/*',
  '*://*.mercadolibre.com.ar/*',
  '*://*.mercadolibre.cl/*',
  '*://*.mercadolibre.com.co/*',
  '*://*.mercadolibre.com.pe/*',
  '*://*.mercadolibre.com.uy/*',
] as const;

export function matchesMercadoLibreHost(host: string): boolean {
  return /(^|\.)mercadoli[bv]re\.(com\.mx|com\.br|com\.ar|cl|com\.co|com\.pe|com\.uy)$/i.test(host);
}

const SITE_BY_HOST: Array<[RegExp, string]> = [
  [/\.com\.mx$/i, 'MX'],
  [/\.com\.br$/i, 'BR'],
  [/\.com\.ar$/i, 'AR'],
  [/\.cl$/i, 'CL'],
  [/\.com\.co$/i, 'CO'],
  [/\.com\.pe$/i, 'PE'],
  [/\.com\.uy$/i, 'UY'],
];

export function mercadoLibreSite(url: URL): string {
  return SITE_BY_HOST.find(([re]) => re.test(url.hostname))?.[1] ?? 'MX';
}

/** 从美客多各站点商品 URL 提取唯一 ID（兼容 MLM / MLMU / MLB / MLA / MLC / MCO / MPE / MLU）。 */
export function mercadoLibreId(href: string | null | undefined): string | null {
  if (!href) return null;
  const m =
    href.match(/\/(?:p|up)\/((?:ML[A-Z]{1,2}|MCOU?|MPEU?)\d{5,})/i) ??
    href.match(/[?&]wid=((?:ML[A-Z]{1,2}|MCOU?|MPEU?)\d{5,})/i) ??
    href.match(/\b((?:ML[A-Z]{1,2}|MCOU?|MPEU?)-?\d{6,})\b/i);
  return m?.[1] ? m[1].replace(/-/g, '').toUpperCase() : null;
}

export function cleanMercadoLibreUrl(href: string | null | undefined, base: string): string | null {
  const full = absUrl(href, base);
  if (!full) return null;
  const u = new URL(full);
  u.hash = '';
  u.searchParams.delete('tracking_id');
  u.searchParams.delete('sid');
  return u.href;
}
