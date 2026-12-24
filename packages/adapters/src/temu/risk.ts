import { get, isObj } from '../util';

function extractTemuRawData(doc: Document): unknown {
  const win = doc.defaultView as Record<string, unknown> | null;
  const winRaw = win?.rawData ?? win?.__rawData;
  if (isObj(winRaw)) return winRaw;
  for (const s of doc.querySelectorAll('script')) {
    const txt = s.textContent ?? '';
    if (!txt.includes('rawData')) continue;
    const m =
      txt.match(/window\.__rawData\s*=\s*(\{[\s\S]+?\});?\s*(?:window\.|<\/script>|$)/) ??
      txt.match(/window\.rawData\s*=\s*(\{[\s\S]+?\});?\s*(?:window\.|<\/script>|$)/);
    if (m?.[1]) {
      try {
        return JSON.parse(m[1]);
      } catch {
        /* ignore malformed script block */
      }
    }
  }
  return null;
}

/** Temu 风控、登录跳转与详情页「status=5 软风控假售罄」识别。 */
export function detectTemuRisk(url: URL, doc: Document): string | null {
  if (/bgn_(?:verification|no_access)\.html/i.test(url.pathname)) {
    return 'Temu 滑块验证或访问限制页';
  }
  if (/\/login\.html$/i.test(url.pathname)) {
    return 'Temu 强制跳转登录验证页';
  }
  if (/verification|captcha|security check/i.test(doc.title)) {
    return 'Temu 验证页';
  }

  const rawData = extractTemuRawData(doc);
  if (isObj(rawData)) {
    if (get(rawData, 'store.isErrorPage') === true) {
      return 'Temu 返回访问受限错误页（store.isErrorPage）';
    }
    const isDetailPath = /\/goods\.html$/i.test(url.pathname) || /-g-\d+\.html$/i.test(url.pathname);
    if (isDetailPath) {
      const goodsStatus = Number(get(rawData, 'store.goods.status'));
      // Temu 详情页 status=5 代表因频繁访问或环境异常返回的「伪装已售罄」（实际商品在售）
      if (goodsStatus === 5) {
        return 'Temu 详情页触发频繁访问软风控（伪装「此商品已售罄」status=5）';
      }
    }
  }
  return null;
}
