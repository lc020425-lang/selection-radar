export const AMAZON_MATCH_PATTERNS = [
  '*://*.amazon.com/*',
  '*://*.amazon.ca/*',
  '*://*.amazon.com.mx/*',
  '*://*.amazon.co.uk/*',
  '*://*.amazon.de/*',
  '*://*.amazon.fr/*',
  '*://*.amazon.it/*',
  '*://*.amazon.es/*',
  '*://*.amazon.co.jp/*',
  '*://*.amazon.com.au/*',
  '*://*.amazon.com.br/*',
] as const;

export function matchesAmazonHost(host: string): boolean {
  return /(^|\.)amazon\.(com|ca|com\.mx|co\.uk|de|fr|it|es|co\.jp|com\.au|com\.br)$/i.test(host);
}

const SITE_BY_HOST: Array<[RegExp, string]> = [
  [/\.co\.uk$/i, 'GB'],
  [/\.com\.mx$/i, 'MX'],
  [/\.co\.jp$/i, 'JP'],
  [/\.com\.au$/i, 'AU'],
  [/\.com\.br$/i, 'BR'],
  [/\.ca$/i, 'CA'],
  [/\.de$/i, 'DE'],
  [/\.fr$/i, 'FR'],
  [/\.it$/i, 'IT'],
  [/\.es$/i, 'ES'],
];

export function amazonSite(url: URL): string {
  return SITE_BY_HOST.find(([re]) => re.test(url.hostname))?.[1] ?? 'US';
}

export function amazonAsin(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^[A-Z0-9]{10}$/i.test(trimmed)) return trimmed.toUpperCase();
  const m = trimmed.match(/\/(?:dp|gp\/product|gp\/aw\/d|product-reviews)\/([A-Z0-9]{10})(?:[/?#]|$)/i);
  return m?.[1] ? m[1].toUpperCase() : null;
}

export function amazonProductUrl(asin: string, base: URL): string {
  return `${base.origin}/dp/${asin.toUpperCase()}`;
}
