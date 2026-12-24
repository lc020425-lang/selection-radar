import type { Observation, ObservationSource, Platform } from '@radar/contracts';

export interface PageContext {
  url: URL;
  doc: Document;
  /** 页面主世界的 window（能读到 __NEXT_DATA__、React Fiber 等页面变量）。 */
  win: Window;
  site: string;
  currency: string;
  /** 当前列表页的页码（从 1 开始）。 */
  page: number;
}

export interface Extraction {
  source: ObservationSource;
  /** 命中的页面区域，便于离线样本诊断定位是 list 还是 detail 出的结果。 */
  zone?: 'list' | 'detail';
  items: Observation[];
}

export interface PlatformAdapter {
  platform: Platform;
  /** 展示名，用于生成单平台专包的 manifest 名称与设置说明。 */
  label: string;
  /** Chrome MV3 域名匹配规则（manifest.json 自动从此字段汇总生成，无需手改）。 */
  matchPatterns: readonly string[];
  matchesHost(host: string): boolean;
  /** 站点（ISO 3166 alpha-2）。 */
  site(url: URL, doc?: Document): string;
  /** 列表页 URL 的页码。 */
  pageNumber(url: URL): number;
  /** 分页列表第 n 页的 URL；无限滚动的平台返回 null。 */
  pageUrl(url: URL, page: number): string | null;
  /** 当前页面是风控/验证码页时返回原因。 */
  detectRisk(url: URL, doc: Document): string | null;
  /** 是否需要解析这个网络响应。 */
  wantsResponse(url: string): boolean;
  fromNetwork(url: string, json: unknown, ctx: PageContext): Extraction | null;
  /** 扫描当前页面（详情区优先，其次列表区）。主列表里的商品要带 position。 */
  fromPage(ctx: PageContext): Extraction | null;
  /** 无限滚动到底后需要点击的「加载更多」按钮。 */
  findLoadMore?(doc: Document): HTMLElement | null;
  /** 从当前页面分页器提取「下一页」的真实 URL（适用于偏移量不固定的平台，如美客多 _Desde_N）。 */
  findNextPageUrl?(doc: Document, currentUrl: URL, explicitOnly?: boolean): string | null;
}
