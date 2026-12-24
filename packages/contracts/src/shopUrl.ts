import type { Platform } from './common';

export interface NormalizedShopInput {
  url: string;
  shopKey: string | null;
  inferredName: string | null;
}

const EBAY_HOST_BY_SITE: Record<string, string> = {
  US: 'www.ebay.com',
  GB: 'www.ebay.co.uk',
  UK: 'www.ebay.co.uk',
  DE: 'www.ebay.de',
  AU: 'www.ebay.com.au',
  CA: 'www.ebay.ca',
  FR: 'www.ebay.fr',
  IT: 'www.ebay.it',
  ES: 'www.ebay.es',
};

const ML_DOMAIN_BY_SITE: Record<string, string> = {
  MX: 'mercadolibre.com.mx',
  BR: 'mercadolivre.com.br',
  AR: 'mercadolibre.com.ar',
  CL: 'mercadolibre.cl',
  CO: 'mercadolibre.com.co',
  PE: 'mercadolibre.com.pe',
  UY: 'mercadolibre.com.uy',
};

const AMAZON_HOST_BY_SITE: Record<string, string> = {
  US: 'www.amazon.com',
  CA: 'www.amazon.ca',
  MX: 'www.amazon.com.mx',
  GB: 'www.amazon.co.uk',
  UK: 'www.amazon.co.uk',
  DE: 'www.amazon.de',
  FR: 'www.amazon.fr',
  IT: 'www.amazon.it',
  ES: 'www.amazon.es',
  JP: 'www.amazon.co.jp',
  AU: 'www.amazon.com.au',
  BR: 'www.amazon.com.br',
};

function humanizeSlug(raw: string): string | null {
  try {
    const clean = decodeURIComponent(raw)
      .replace(/[-_+]+/g, ' ')
      .trim();
    if (!clean) return null;
    return clean.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  } catch {
    return raw.trim() || null;
  }
}

/** 从已解析的平台店铺 URL 中提取店铺唯一键与推断店名（供列表卡片缺省卖家字段时兜底）。 */
export function extractShopHintFromUrl(platform: Platform, url: URL): { id: string | null; name: string | null } {
  if (platform === 'ebay') {
    const ssn = url.searchParams.get('_ssn')?.trim() || url.searchParams.get('_sasl')?.split(',')[0]?.trim();
    if (ssn) return { id: ssn.toLowerCase(), name: ssn };
    const strSlug = url.pathname.match(/\/str\/([^/?#]+)/i)?.[1];
    if (strSlug) return { id: decodeURIComponent(strSlug).toLowerCase(), name: humanizeSlug(strSlug) };
    const usr = url.pathname.match(/\/usr\/([^/?#]+)/i)?.[1];
    if (usr) return { id: decodeURIComponent(usr).toLowerCase(), name: decodeURIComponent(usr) };
    return { id: null, name: null };
  }

  if (platform === 'walmart') {
    const sellerSeg = url.pathname.match(/\/(?:global\/)?seller\/([^/?#]+)/i)?.[1];
    if (sellerSeg) {
      const clean = decodeURIComponent(sellerSeg).trim();
      return { id: clean.toLowerCase(), name: /^\d+$/.test(clean) ? null : humanizeSlug(clean) };
    }
    return { id: null, name: null };
  }

  if (platform === 'mercadolibre') {
    const custId = url.href.match(/_CustId_(\d+)/i)?.[1] ?? url.searchParams.get('cust_id')?.trim();
    if (custId) return { id: custId, name: null };
    const tienda =
      url.href.match(/_Tienda_([^_/?#]+)/i)?.[1] ??
      (/^tienda\./i.test(url.hostname) ? url.pathname.match(/^\/([^/?#]+)/)?.[1] : null) ??
      url.pathname.match(/^\/(?:tienda|pagina)\/([^/?#]+)/i)?.[1];
    if (tienda) {
      const slug = decodeURIComponent(tienda).toLowerCase();
      return { id: slug, name: humanizeSlug(tienda) };
    }
    return { id: null, name: null };
  }

  if (platform === 'temu') {
    const mallMatch = url.pathname.match(/(?:^|\/)(?:([a-z0-9-]+)-)?m-(\d+)\.html$/i);
    if (mallMatch?.[2]) {
      return { id: mallMatch[2], name: mallMatch[1] ? humanizeSlug(mallMatch[1]) : null };
    }
    const mallId = url.searchParams.get('mall_id')?.trim();
    if (mallId && /^\d+$/.test(mallId)) {
      return { id: mallId, name: null };
    }
    return { id: null, name: null };
  }

  if (platform === 'amazon') {
    const merchant = url.searchParams.get('me')?.trim() || url.searchParams.get('seller')?.trim();
    if (merchant) return { id: merchant.toUpperCase(), name: null };
    const storeSlug = url.pathname.match(/^\/stores\/(?:page\/)?([^/?#]+)/i)?.[1];
    if (storeSlug && !/^page$/i.test(storeSlug)) {
      const clean = decodeURIComponent(storeSlug);
      return { id: clean.toLowerCase(), name: humanizeSlug(clean) };
    }
    return { id: null, name: null };
  }

  return { id: null, name: null };
}

/**
 * 将用户输入的「店铺网址 / 卖家主页 / 纯卖家 ID 或用户名」统一规范化为可抓取的全店商品列表 URL。
 */
export function normalizeShopInputUrl(platform: Platform, rawInput: string, site?: string): NormalizedShopInput {
  const trimmed = rawInput.trim();
  if (!trimmed) return { url: '', shopKey: null, inferredName: null };

  const siteCode = (site?.trim().toUpperCase() || (platform === 'mercadolibre' ? 'MX' : 'US'));
  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) ||
    /^(?:www\.|m\.|listado\.|lista\.|tienda\.|perfil\.)?[a-z0-9-]+\.[a-z]{2,}(?:\/|$)/i.test(trimmed);

  if (looksLikeUrl) {
    let u: URL;
    try {
      u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
      return { url: trimmed, shopKey: null, inferredName: null };
    }
    u.hash = '';

    if (platform === 'ebay') {
      const usr = u.pathname.match(/^\/usr\/([^/?#]+)/i)?.[1];
      if (usr) {
        const cleanUser = decodeURIComponent(usr).trim();
        const target = new URL(`${u.origin}/sch/i.html`);
        target.searchParams.set('_ssn', cleanUser);
        return { url: target.href, shopKey: cleanUser.toLowerCase(), inferredName: cleanUser };
      }
      u.searchParams.delete('_trksid');
      u.searchParams.delete('_trkparms');
      const hint = extractShopHintFromUrl('ebay', u);
      return { url: u.href, shopKey: hint.id, inferredName: hint.name };
    }

    if (platform === 'walmart') {
      const globalSeller = u.pathname.match(/^\/global\/seller\/([^/?#]+)/i)?.[1];
      if (globalSeller) {
        const cleanId = decodeURIComponent(globalSeller).trim();
        return {
          url: `${u.origin}/seller/${encodeURIComponent(cleanId)}`,
          shopKey: cleanId.toLowerCase(),
          inferredName: /^\d+$/.test(cleanId) ? null : humanizeSlug(cleanId),
        };
      }
      const hint = extractShopHintFromUrl('walmart', u);
      return { url: u.href, shopKey: hint.id, inferredName: hint.name };
    }

    if (platform === 'mercadolibre') {
      // tienda.mercadolibre.com.mx/<slug> 通常是品牌宣传落地页，转为 listado.*/*_Tienda_<slug> 可稳定分页抓全店在售商品
      if (/^tienda\./i.test(u.hostname)) {
        const slug = u.pathname.match(/^\/([^/?#]+)\/?$/)?.[1];
        if (slug) {
          const baseDomain = u.hostname.replace(/^tienda\./i, '');
          const listHost = baseDomain.endsWith('.com.br') ? `lista.${baseDomain}` : `listado.${baseDomain}`;
          const cleanSlug = decodeURIComponent(slug).trim();
          return {
            url: `https://${listHost}/_Tienda_${encodeURIComponent(cleanSlug.toLowerCase())}`,
            shopKey: cleanSlug.toLowerCase(),
            inferredName: humanizeSlug(cleanSlug),
          };
        }
      }
      const hint = extractShopHintFromUrl('mercadolibre', u);
      return { url: u.href, shopKey: hint.id, inferredName: hint.name };
    }

    if (platform === 'temu') {
      const hint = extractShopHintFromUrl('temu', u);
      return { url: u.href, shopKey: hint.id, inferredName: hint.name };
    }

    if (platform === 'amazon') {
      const sellerParam = u.searchParams.get('seller')?.trim() || u.searchParams.get('me')?.trim();
      if (sellerParam && /^\/sp\b/i.test(u.pathname)) {
        const cleanId = sellerParam.toUpperCase();
        return { url: `${u.origin}/s?me=${encodeURIComponent(cleanId)}`, shopKey: cleanId, inferredName: null };
      }
      const hint = extractShopHintFromUrl('amazon', u);
      return { url: u.href, shopKey: hint.id, inferredName: hint.name };
    }
  }

  // 非 URL：用户输入了纯卖家用户名、Seller ID、CustId 或 Mall ID
  if (platform === 'ebay') {
    const host = EBAY_HOST_BY_SITE[siteCode] ?? 'www.ebay.com';
    const target = new URL(`https://${host}/sch/i.html`);
    target.searchParams.set('_ssn', trimmed);
    return { url: target.href, shopKey: trimmed.toLowerCase(), inferredName: trimmed };
  }

  if (platform === 'walmart') {
    const host = siteCode === 'CA' ? 'www.walmart.ca' : siteCode === 'MX' ? 'www.walmart.com.mx' : 'www.walmart.com';
    return {
      url: `https://${host}/seller/${encodeURIComponent(trimmed)}`,
      shopKey: trimmed.toLowerCase(),
      inferredName: /^\d+$/.test(trimmed) ? `Walmart 店铺 #${trimmed}` : humanizeSlug(trimmed),
    };
  }

  if (platform === 'mercadolibre') {
    const domain = ML_DOMAIN_BY_SITE[siteCode] ?? 'mercadolibre.com.mx';
    const listPrefix = siteCode === 'BR' ? 'lista' : 'listado';
    if (/^\d{4,20}$/.test(trimmed)) {
      return {
        url: `https://${listPrefix}.${domain}/_CustId_${trimmed}`,
        shopKey: trimmed,
        inferredName: `美客多店铺 #${trimmed}`,
      };
    }
    const cleanSlug = trimmed.replace(/^_Tienda_/i, '').toLowerCase();
    return {
      url: `https://${listPrefix}.${domain}/_Tienda_${encodeURIComponent(cleanSlug)}`,
      shopKey: cleanSlug,
      inferredName: humanizeSlug(cleanSlug),
    };
  }

  if (platform === 'amazon') {
    const host = AMAZON_HOST_BY_SITE[siteCode] ?? 'www.amazon.com';
    if (/^A[A-Z0-9]{8,18}$/i.test(trimmed)) {
      const merchantId = trimmed.toUpperCase();
      return {
        url: `https://${host}/s?me=${encodeURIComponent(merchantId)}`,
        shopKey: merchantId,
        inferredName: `Amazon 卖家 #${merchantId}`,
      };
    }
    return {
      url: `https://${host}/s?k=${encodeURIComponent(trimmed)}`,
      shopKey: trimmed.toLowerCase(),
      inferredName: trimmed,
    };
  }

  // Temu
  const locale = siteCode && siteCode !== 'US' ? `/${siteCode === 'GB' ? 'uk' : siteCode.toLowerCase()}` : '';
  return {
    url: `https://www.temu.com${locale}/mall.html?mall_id=${encodeURIComponent(trimmed)}`,
    shopKey: trimmed,
    inferredName: /^\d+$/.test(trimmed) ? `Temu 店铺 #${trimmed}` : trimmed,
  };
}

/**
 * 根据商品记录的店铺 ID / 店名拼接「进店核验」直达链接（尤其用于在 Temu 单品详情页遇限流假售罄时进店查看真实在售状态）。
 */
export function buildShopVerificationUrl(
  platform: Platform,
  site: string,
  shopId?: string | null,
  shopName?: string | null,
  sellerType?: string | null,
): string | null {
  if (sellerType === 'platform') return null;
  const cleanId = shopId?.trim() || '';
  const cleanName = shopName?.trim() || '';

  if (platform === 'temu') {
    if (!cleanId) return null;
    return normalizeShopInputUrl('temu', cleanId, site).url || null;
  }
  if (platform === 'ebay') {
    const key = cleanId || cleanName;
    if (!key) return null;
    return normalizeShopInputUrl('ebay', key, site).url || null;
  }
  if (platform === 'walmart') {
    if (!cleanId || /^walmart/i.test(cleanId)) return null;
    return normalizeShopInputUrl('walmart', cleanId, site).url || null;
  }
  if (platform === 'mercadolibre') {
    if (!cleanId) return null;
    return normalizeShopInputUrl('mercadolibre', cleanId, site).url || null;
  }
  if (platform === 'amazon') {
    const key = /^A[A-Z0-9]{8,18}$/i.test(cleanId) ? cleanId : cleanName || cleanId;
    if (!key || /^amazon/i.test(key)) return null;
    return normalizeShopInputUrl('amazon', key, site).url || null;
  }
  return null;
}
