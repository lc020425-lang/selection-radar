/** Mercado Libre 风控与验证页识别区域。 */
export function detectMercadoLibreRisk(url: URL, doc: Document): string | null {
  if (/\/gz\/account-verification|\/security-check|\/captcha/i.test(url.pathname)) {
    return '美客多验证或登录拦截页';
  }
  if (/verifica que eres humano|confirme que você é humano|captcha/i.test(doc.title)) {
    return '美客多人机验证页';
  }
  return null;
}
