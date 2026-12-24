/** Walmart 风控与验证页识别区域（PerimeterX 长按验证或 /blocked 页面）。 */
export function detectWalmartRisk(url: URL, doc: Document): string | null {
  if (url.pathname.startsWith('/blocked')) return 'Walmart 人机验证页';
  if (/robot or human/i.test(doc.title) || doc.querySelector('#px-captcha')) return 'Walmart PerimeterX 人机验证';
  return null;
}
