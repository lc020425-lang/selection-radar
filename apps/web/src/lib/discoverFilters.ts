import type { Platform, ProductListQuery, ProductSort, ProductView, SavedViewFilters } from '@radar/contracts';
import { platformSchema, productSortSchema, productViewSchema } from '@radar/contracts';

/** 发现页的筛选状态，与 URL querystring 双向同步。 */
export interface DiscoverFilters {
  view: ProductView;
  platform?: Platform;
  site?: string;
  categories: string[];
  trackId?: number;
  shopName?: string;
  q?: string;
  priceMinUsd?: number;
  priceMaxUsd?: number;
  ratingMax?: number;
  reviewsMax?: number;
  excludePlatformSeller?: boolean;
  crossBorderOnly?: boolean;
  includeIgnored?: boolean;
  sort: ProductSort;
  order: 'asc' | 'desc';
  page: number;
  pageSize: number;
}

export const DEFAULT_FILTERS: DiscoverFilters = {
  view: 'all',
  categories: [],
  sort: 'score',
  order: 'desc',
  page: 1,
  pageSize: 50,
};

export const PAGE_SIZES = [20, 50, 100, 200];

function num(sp: URLSearchParams, key: string): number | undefined {
  const raw = sp.get(key);
  if (raw == null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function bool(sp: URLSearchParams, key: string): boolean | undefined {
  const raw = sp.get(key);
  return raw === '1' || raw === 'true' ? true : undefined;
}

function parseCategoryList(raw: string | null): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim().replace(/\s+/g, ' ').slice(0, 40);
    if (!clean || clean.toLowerCase() === 'all' || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function parseFilters(sp: URLSearchParams): DiscoverFilters {
  const view = productViewSchema.safeParse(sp.get('view'));
  const platform = platformSchema.safeParse(sp.get('platform'));
  const sort = productSortSchema.safeParse(sp.get('sort'));
  const site = sp.get('site')?.toUpperCase();
  const pageSize = num(sp, 'pageSize');
  const page = num(sp, 'page');
  const q = sp.get('q')?.trim();
  const shopName = sp.get('shopName')?.trim();
  const categories = parseCategoryList(sp.get('category'));
  return {
    view: view.success ? view.data : 'all',
    platform: platform.success ? platform.data : undefined,
    site: site && /^[A-Z]{2}$/.test(site) ? site : undefined,
    categories,
    trackId: num(sp, 'trackId'),
    shopName: shopName ? shopName.slice(0, 160) : undefined,
    q: q ? q.slice(0, 200) : undefined,
    priceMinUsd: num(sp, 'priceMinUsd'),
    priceMaxUsd: num(sp, 'priceMaxUsd'),
    ratingMax: num(sp, 'ratingMax'),
    reviewsMax: num(sp, 'reviewsMax'),
    excludePlatformSeller: bool(sp, 'excludePlatformSeller'),
    crossBorderOnly: bool(sp, 'crossBorderOnly'),
    includeIgnored: bool(sp, 'includeIgnored'),
    sort: sort.success ? sort.data : 'score',
    order: sp.get('order') === 'asc' ? 'asc' : 'desc',
    page: page && page >= 1 ? Math.floor(page) : 1,
    pageSize: pageSize && PAGE_SIZES.includes(pageSize) ? pageSize : 50,
  };
}

/** 序列化到 URL：默认值不写，保持链接简短。 */
export function filtersToParams(f: DiscoverFilters): URLSearchParams {
  const sp = new URLSearchParams();
  const set = (k: string, v: string | number | boolean | undefined, def?: string | number) => {
    if (v === undefined || v === '' || v === false) return;
    if (def !== undefined && v === def) return;
    sp.set(k, v === true ? '1' : String(v));
  };
  set('view', f.view, 'all');
  set('platform', f.platform);
  set('site', f.site);
  set('category', f.categories.length > 0 ? f.categories.join(',') : undefined);
  set('trackId', f.trackId);
  set('shopName', f.shopName);
  set('q', f.q);
  set('priceMinUsd', f.priceMinUsd);
  set('priceMaxUsd', f.priceMaxUsd);
  set('ratingMax', f.ratingMax);
  set('reviewsMax', f.reviewsMax);
  set('excludePlatformSeller', f.excludePlatformSeller);
  set('crossBorderOnly', f.crossBorderOnly);
  set('includeIgnored', f.includeIgnored);
  set('sort', f.sort, 'score');
  set('order', f.order, 'desc');
  set('page', f.page, 1);
  set('pageSize', f.pageSize, 50);
  return sp;
}

export function toListQuery(f: DiscoverFilters): ProductListQuery {
  return {
    view: f.view,
    platform: f.platform,
    site: f.site,
    category: f.categories.length > 0 ? f.categories.join(',') : undefined,
    trackId: f.trackId,
    shopName: f.shopName,
    q: f.q,
    priceMinUsd: f.priceMinUsd,
    priceMaxUsd: f.priceMaxUsd,
    ratingMax: f.ratingMax,
    reviewsMax: f.reviewsMax,
    excludePlatformSeller: f.excludePlatformSeller,
    crossBorderOnly: f.crossBorderOnly,
    includeIgnored: f.includeIgnored,
    sort: f.sort,
    order: f.order,
    page: f.page,
    pageSize: f.pageSize,
  };
}

/** 是否设置了任何筛选条件（不含视图、排序、分页）。 */
export function hasActiveFilters(f: DiscoverFilters): boolean {
  return Boolean(
    f.platform ||
      f.site ||
      f.categories.length > 0 ||
      f.trackId != null ||
      f.shopName ||
      f.q ||
      f.priceMinUsd != null ||
      f.priceMaxUsd != null ||
      f.ratingMax != null ||
      f.reviewsMax != null ||
      f.excludePlatformSeller ||
      f.crossBorderOnly ||
      f.includeIgnored,
  );
}

export const SORT_OPTIONS: Array<{ value: ProductSort; label: string; defaultOrder: 'asc' | 'desc' }> = [
  { value: 'score', label: '潜力分', defaultOrder: 'desc' },
  { value: 'sales7d', label: '近 7 天销量', defaultOrder: 'desc' },
  { value: 'rankDelta', label: '排名上升幅度', defaultOrder: 'desc' },
  { value: 'rank', label: '当前排名', defaultOrder: 'asc' },
  { value: 'newest', label: '上架 / 收录时间', defaultOrder: 'desc' },
  { value: 'reviews', label: '评论数', defaultOrder: 'desc' },
  { value: 'price', label: '美元价格', defaultOrder: 'asc' },
  { value: 'rating', label: '评分', defaultOrder: 'desc' },
  { value: 'lastSeen', label: '最后采集时间', defaultOrder: 'desc' },
];

export interface BuiltinDiscoverPreset {
  key: string;
  label: string;
  desc: string;
  filters: SavedViewFilters;
}

/** 常用跨境选品快捷预设（一键应用）。 */
export const BUILTIN_DISCOVER_PRESETS: readonly BuiltinDiscoverPreset[] = [
  {
    key: 'blue_ocean',
    label: '高潜蓝海',
    desc: '排除自营 · $12~$65 · 评论 ≤300 · 按潜力分降序',
    filters: {
      view: 'all',
      excludeSelf: true,
      priceMin: 12,
      priceMax: 65,
      reviewsMax: 300,
      sort: 'score',
      order: 'desc',
    },
  },
  {
    key: 'pain_redesign',
    label: '差评改款',
    desc: '有销量但低评分商品 · 按近 7 天销量降序',
    filters: {
      view: 'pain',
      sort: 'sales7d',
      order: 'desc',
    },
  },
  {
    key: 'fresh_new',
    label: '近期新品',
    desc: '新品起量池 · 按上架/收录时间倒序',
    filters: {
      view: 'new',
      sort: 'newest',
      order: 'desc',
    },
  },
  {
    key: 'cross_border_hot',
    label: '跨境热销',
    desc: '仅看跨境直发商品 · 按近 7 天销量降序',
    filters: {
      view: 'all',
      crossBorderOnly: true,
      sort: 'sales7d',
      order: 'desc',
    },
  },
  {
    key: 'uncategorized_triage',
    label: '待整理未分类',
    desc: '快速筛选尚未归类的商品进行人工打标',
    filters: {
      view: 'all',
      categories: ['未分类'],
      sort: 'score',
      order: 'desc',
    },
  },
];

/** 将前端 DiscoverFilters 转换为后端 SavedViewFilters 契约结构。 */
export function filtersToSavedView(f: DiscoverFilters): SavedViewFilters {
  const out: SavedViewFilters = {};
  if (f.view !== 'all') out.view = f.view;
  if (f.platform) out.platform = f.platform;
  if (f.site) out.site = f.site;
  if (f.categories.length > 0) out.categories = [...f.categories];
  if (f.trackId != null && Number.isInteger(f.trackId) && f.trackId > 0) out.trackId = f.trackId;
  if (f.shopName?.trim()) out.shopName = f.shopName.trim().slice(0, 160);
  if (f.q?.trim()) out.q = f.q.trim().slice(0, 200);
  if (f.priceMinUsd != null && Number.isFinite(f.priceMinUsd)) out.priceMin = Math.max(0, f.priceMinUsd);
  if (f.priceMaxUsd != null && Number.isFinite(f.priceMaxUsd)) out.priceMax = Math.max(0, f.priceMaxUsd);
  if (f.ratingMax != null && Number.isFinite(f.ratingMax)) out.ratingMax = Math.min(5, Math.max(0, f.ratingMax));
  if (f.reviewsMax != null && Number.isFinite(f.reviewsMax)) out.reviewsMax = Math.max(0, Math.floor(f.reviewsMax));
  if (f.excludePlatformSeller) out.excludeSelf = true;
  if (f.crossBorderOnly) out.crossBorderOnly = true;
  if (f.includeIgnored) out.includeIgnored = true;
  if (f.sort !== DEFAULT_FILTERS.sort) out.sort = f.sort;
  if (f.order !== DEFAULT_FILTERS.order || f.sort !== DEFAULT_FILTERS.sort) out.order = f.order;
  return out;
}

/** 将后端 SavedViewFilters 还原为前端 DiscoverFilters（页码归 1）。 */
export function savedViewToFilters(sv: SavedViewFilters, pageSize = DEFAULT_FILTERS.pageSize): DiscoverFilters {
  const categories = Array.isArray(sv.categories)
    ? Array.from(new Set(sv.categories.map((c) => c.trim().replace(/\s+/g, ' ').slice(0, 40)).filter(Boolean)))
    : [];
  return {
    ...DEFAULT_FILTERS,
    view: sv.view ?? 'all',
    platform: sv.platform,
    site: sv.site ? sv.site.toUpperCase() : undefined,
    categories,
    trackId: sv.trackId,
    shopName: sv.shopName,
    q: sv.q,
    priceMinUsd: sv.priceMin,
    priceMaxUsd: sv.priceMax,
    ratingMax: sv.ratingMax,
    reviewsMax: sv.reviewsMax,
    excludePlatformSeller: sv.excludeSelf ? true : undefined,
    crossBorderOnly: sv.crossBorderOnly ? true : undefined,
    includeIgnored: sv.includeIgnored ? true : undefined,
    sort: sv.sort ?? DEFAULT_FILTERS.sort,
    order: sv.order ?? DEFAULT_FILTERS.order,
    page: 1,
    pageSize,
  };
}

function canonicalFilterSignature(f: DiscoverFilters): string {
  const normalized: DiscoverFilters = {
    ...f,
    categories: [...f.categories].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    page: 1,
    pageSize: DEFAULT_FILTERS.pageSize,
  };
  return filtersToParams(normalized).toString();
}

export function matchesSavedViewFilters(current: DiscoverFilters, target: SavedViewFilters): boolean {
  return canonicalFilterSignature(current) === canonicalFilterSignature(savedViewToFilters(target));
}
