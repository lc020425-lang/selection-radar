export const EBAY_MATCH_PATTERNS = [
  '*://*.ebay.com/*',
  '*://*.ebay.co.uk/*',
  '*://*.ebay.de/*',
  '*://*.ebay.com.au/*',
  '*://*.ebay.ca/*',
  '*://*.ebay.fr/*',
  '*://*.ebay.it/*',
  '*://*.ebay.es/*',
] as const;

export function matchesEbayHost(host: string): boolean {
  return /(^|\.)ebay\.(com|co\.uk|de|com\.au|ca|fr|it|es)$/i.test(host);
}

const SITE_BY_HOST: Array<[RegExp, string]> = [
  [/\.co\.uk$/i, 'GB'],
  [/\.de$/i, 'DE'],
  [/\.com\.au$/i, 'AU'],
  [/\.ca$/i, 'CA'],
  [/\.fr$/i, 'FR'],
  [/\.it$/i, 'IT'],
  [/\.es$/i, 'ES'],
];

export function ebaySite(url: URL): string {
  return SITE_BY_HOST.find(([re]) => re.test(url.hostname))?.[1] ?? 'US';
}
