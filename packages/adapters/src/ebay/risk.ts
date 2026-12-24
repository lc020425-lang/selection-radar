/** eBay 风控与验证页识别区域。 */
export function detectEbayRisk(url: URL, doc: Document): string | null {
  if (/splashui\/captcha/i.test(url.pathname)) return 'eBay 人机验证页';
  if (/pardon our interruption/i.test(doc.title)) return 'eBay 访问频率限制';
  if (/^error page$|access denied/i.test(doc.title.trim())) return 'eBay 403 访问受限页';
  return null;
}
