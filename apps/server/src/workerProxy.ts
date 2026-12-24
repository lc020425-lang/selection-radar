type ProxyMap = Record<string, string | null>;
export function parseWorkerProxyMap(raw?: string): ProxyMap {
  if (!raw?.trim()) return {};
  const map = JSON.parse(raw);
  if (!map || Array.isArray(map) || typeof map !== 'object') throw Error('Invalid proxy map');
  for (const [key, value] of Object.entries(map)) {
    if (!/^(?:\*|(?:[a-z]+:)?[A-Z]{2})$/.test(key)) throw Error('Invalid market');
    if (value === null || value === '') continue;
    if (typeof value !== 'string' || !/^((https?|socks5h?):\/\/)/i.test(value) || !URL.canParse(value))
      throw Error('Invalid proxy');
  }
  return map;
}
export function resolveWorkerProxy(
  platform: string,
  site: string,
  map = parseWorkerProxyMap(process.env.WORKER_PROXY_MAP),
  fallback = process.env.WORKER_PROXY_URL?.trim() || null,
) {
  for (const key of [platform + ':' + site.toUpperCase(), site.toUpperCase(), '*']) {
    if (Object.hasOwn(map, key)) return map[key] || null;
  }
  return fallback;
}
