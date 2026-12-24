import { absUrl } from '../util';

export const WALMART_MATCH_PATTERNS = ['*://*.walmart.com/*'] as const;

export function matchesWalmartHost(host: string): boolean {
  return /(^|\.)walmart\.(com|ca|com\.mx)$/i.test(host);
}

export function walmartSite(url: URL): string {
  const h = url.hostname.toLowerCase();
  if (h.endsWith('walmart.ca')) return 'CA';
  if (h.endsWith('walmart.com.mx')) return 'MX';
  return 'US';
}

export function walmartProductUrl(canonicalOrId: string): string | null {
  const path = canonicalOrId.startsWith('http') || canonicalOrId.startsWith('/') ? canonicalOrId : `/ip/${canonicalOrId}`;
  return absUrl(path.split('?')[0], 'https://www.walmart.com');
}
