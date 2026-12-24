import { absUrl, text } from '../util';

/** 从分页按钮或 URL _Desde_N 读取当前页码。 */
export function mercadoLibrePageNumber(url: URL, doc?: Document): number {
  const currentBtn = text(doc?.querySelector('.andes-pagination__button--current'));
  if (/^\d+$/.test(currentBtn)) return Math.max(1, Number(currentBtn));
  const desde = url.href.match(/_Desde_(\d+)/i)?.[1];
  if (desde) {
    const offset = Number(desde);
    if (offset > 1) return Math.floor((offset - 1) / 48) + 1;
  }
  return 1;
}

export function mercadoLibrePageUrl(): string | null {
  // 美客多每页条数随布局在 48 / 50 / 52 变化，优先由 findMercadoLibreNextPageUrl 读取分页器并在末尾准确停止
  return null;
}

/** 构造美客多 _Desde_N 翻页链接（用于处理现代页面 Siguiente 按钮 href="" 的客户端翻页）。 */
export function buildMercadoLibreDesdeUrl(currentUrl: URL, nextPage: number): string | null {
  if (!Number.isFinite(nextPage) || nextPage <= 1) return null;
  const offset = 1 + (Math.floor(nextPage) - 1) * 48;
  const u = new URL(currentUrl.href);
  u.hash = '';
  if (/_Desde_\d+/i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/_Desde_\d+/i, `_Desde_${offset}`);
  } else if (/\/_[A-Za-z]/.test(u.pathname)) {
    u.pathname = u.pathname.replace(/\/(_[A-Za-z])/, `/_Desde_${offset}$1`);
  } else if (/_[A-Za-z]/.test(u.pathname)) {
    u.pathname = u.pathname.replace(/(_[A-Za-z])/, `_Desde_${offset}$1`);
  } else {
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/_Desde_${offset}`;
  }
  return u.href !== currentUrl.href ? u.href : null;
}

export function findMercadoLibreNextPageUrl(doc: Document, currentUrl: URL, explicitOnly = false): string | null {
  for (const el of doc.querySelectorAll<HTMLAnchorElement>(
    '.andes-pagination a[href], .andes-pagination a[data-andes-pagination-control="next"], .andes-pagination a[title="Siguiente"], .andes-pagination a[title="Seguinte"]',
  )) {
    const label = `${text(el)} ${el.getAttribute('title') ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('data-andes-pagination-control') ?? ''}`;
    if (!/siguiente|seguinte|next/i.test(label)) continue;
    if (el.getAttribute('aria-disabled') === 'true' || el.closest('.andes-pagination__button--disabled')) return null;
    const rawHref = (el.getAttribute('href') ?? '').trim();
    if (rawHref && rawHref !== '#') {
      const full = absUrl(rawHref, currentUrl.href);
      if (full && full !== currentUrl.href) return full;
    }
    if (explicitOnly) return null;
    const nextPage = mercadoLibrePageNumber(currentUrl, doc) + 1;
    return buildMercadoLibreDesdeUrl(currentUrl, nextPage);
  }
  return null;
}
