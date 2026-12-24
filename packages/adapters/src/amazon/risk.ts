/** Amazon 风控、验证码与临时 503 限流页识别。 */
export function detectAmazonRisk(url: URL, doc: Document): string | null {
  if (/\/errors\/validateCaptcha/i.test(url.pathname) || doc.querySelector('form[action*="validateCaptcha"], #captchacharacters')) {
    return 'Amazon 人机字符验证页';
  }
  if (/\/ap\/(?:signin|cvf)/i.test(url.pathname)) {
    return 'Amazon 要求登录买家账号验证';
  }
  const title = doc.title.trim();
  if (/robot check/i.test(title)) {
    return 'Amazon Robot Check 验证页';
  }
  if (/sorry!\s*something went wrong/i.test(title)) {
    return 'Amazon 搜索临时限流页（建议优先使用 /zgbs/ 畅销榜地址或绑定买家账号 Cookie）';
  }
  return null;
}
