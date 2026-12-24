import {
  AppstoreOutlined,
  BookOutlined,
  ClearOutlined,
  CloseOutlined,
  DesktopOutlined,
  DownOutlined,
  DownloadOutlined,
  ExportOutlined,
  InfoCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  ShopOutlined,
  SortAscendingOutlined,
  SortDescendingOutlined,
  StarFilled,
  StarOutlined,
  SwapOutlined,
  TagsOutlined,
  ThunderboltOutlined,
  UnorderedListOutlined,
  UpOutlined,
} from '@ant-design/icons';
import type { CategoryCount, ProductRow, ProductSort, SavedViewFilters, WatchLevel } from '@radar/contracts';
import { PLATFORMS, PLATFORM_LABELS, PRODUCT_VIEW_LABELS, SELLER_TYPE_LABELS, productViewSchema } from '@radar/contracts';
import type { InputRef, TableColumnsType, TableProps } from 'antd';
import {
  Button,
  Card,
  Checkbox,
  Dropdown,
  Empty,
  Input,
  InputNumber,
  Pagination,
  Popover,
  Segmented,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMatch, useNavigate, useSearchParams } from 'react-router-dom';
import {
  useBatchWatch,
  useCategories,
  useDeleteDiscoverView,
  useManageCategories,
  useMe,
  useOpenCleanViewer,
  useProducts,
  useReclassifyCategories,
  useSaveDiscoverView,
  useSavedViews,
  useTracks,
  useUpdateProductsCategory,
} from '../api/hooks';
import { CategoryManagerModal } from '../components/CategoryManagerModal';
import { BatchCategoryPopover, CategoryPopover } from '../components/CategoryPopover';
import { CompareProductsModal } from '../components/CompareProductsModal';
import { ProductThumb, TimeAgo } from '../components/common';
import { InteractiveBrowserModal } from '../components/InteractiveBrowserModal';
import { PlatformTag } from '../components/PlatformTag';
import { PrecisionBadge, Sales7dValue, SoldTotalValue } from '../components/PrecisionValue';
import { RankCell } from '../components/RankCell';
import type { DiscoverFilters } from '../lib/discoverFilters';
import {
  BUILTIN_DISCOVER_PRESETS,
  DEFAULT_FILTERS,
  PAGE_SIZES,
  SORT_OPTIONS,
  filtersToParams,
  filtersToSavedView,
  hasActiveFilters,
  matchesSavedViewFilters,
  parseFilters,
  savedViewToFilters,
  toListQuery,
} from '../lib/discoverFilters';
import { fmtInt, fmtMoney, fmtRating, fmtUsd, toQueryString } from '../lib/format';
import {
  COMMON_SITES,
  getCategoryTone,
  STANDARD_CATEGORY_FALLBACK,
  WATCH_COLORS,
  WATCH_LABELS,
} from '../lib/labels';
import { notify } from '../lib/notify';
import { ProductDrawer } from './ProductDrawer';

type Layout = 'table' | 'card';
const LAYOUT_KEY = 'radar.discover.layout';

// ---------------------------------------------------------------- 小组件

/** 数字筛选框：输入时不请求，失焦或回车时才提交。 */
function NumberFilter({
  value,
  onCommit,
  placeholder,
  min,
  max,
  step,
  width = 96,
  prefix,
}: {
  value: number | undefined;
  onCommit: (v: number | undefined) => void;
  placeholder: string;
  min?: number;
  max?: number;
  step?: number;
  width?: number;
  prefix?: string;
}) {
  const [local, setLocal] = useState<number | null>(value ?? null);
  useEffect(() => setLocal(value ?? null), [value]);
  const commit = () => {
    const next = local ?? undefined;
    if (next !== value) onCommit(next);
  };
  return (
    <InputNumber
      value={local}
      onChange={(v) => setLocal(typeof v === 'number' ? v : null)}
      onBlur={commit}
      onPressEnter={commit}
      placeholder={placeholder}
      min={min}
      max={max}
      step={step}
      prefix={prefix}
      style={{ width }}
    />
  );
}

function ScoreBadge({ score }: { score: number }) {
  const tone = score >= 70 ? 'high' : score >= 50 ? 'mid' : 'low';
  return (
    <Tooltip title="潜力分 0~100：动销 35 + 排名 30 + 新品 20 + 机会 15">
      <span className={`score score-${tone}`}>{Math.round(score)}</span>
    </Tooltip>
  );
}

function TitleBadges({ row }: { row: ProductRow }) {
  return (
    <>
      {row.isNew && (
        <Tooltip title="拿到了真实上架时间，或首次出现在已连续跟踪 7 天以上的榜单里">
          <Tag color="green" className="mini-tag">
            新品
          </Tag>
        </Tooltip>
      )}
      {row.titleState === 'pending' && (
        <Tooltip title="中文标题翻译排队中，暂时显示原文">
          <Tag className="mini-tag">待翻译</Tag>
        </Tooltip>
      )}
      {row.titleState === 'review' && (
        <Tooltip title="自动翻译多次失败，建议在详情里手动校正中文标题">
          <Tag color="orange" className="mini-tag">
            待校正
          </Tag>
        </Tooltip>
      )}
      {row.isCrossBorder && (
        <Tooltip title="跨境店直发商品（如美客多 ✈️ Internacional 中国/海外直发）">
          <Tag color="cyan" className="mini-tag">
            ✈️ 跨境店
          </Tag>
        </Tooltip>
      )}
      {row.sellerType === 'platform' && (
        <Tag color="purple" className="mini-tag">
          平台自营
        </Tag>
      )}
      {row.watch && row.watch !== 'starred' && (
        <Tag color={WATCH_COLORS[row.watch]} className="mini-tag">
          {WATCH_LABELS[row.watch]}
        </Tag>
      )}
    </>
  );
}

function PriceCell({ row }: { row: ProductRow }) {
  if (row.price == null) return <span className="muted">—</span>;
  const showUsd = row.currency !== 'USD' && row.priceUsd != null;
  return (
    <div>
      <div className="num-strong">
        {fmtMoney(row.price, row.currency)}
        {row.listPrice != null && row.listPrice > row.price && (
          <span className="price-list">{fmtMoney(row.listPrice, row.currency)}</span>
        )}
      </div>
      {showUsd && <div className="cell-sub">≈ {fmtUsd(row.priceUsd)}</div>}
    </div>
  );
}

function ReviewsCell({ row }: { row: ProductRow }) {
  return (
    <div>
      <div>
        {row.rating != null ? (
          <span className="rating">
            <StarFilled /> {fmtRating(row.rating)}
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </div>
      <div className="cell-sub">
        {row.reviews != null ? `${fmtInt(row.reviews)} 条` : '— 条'}
        {row.reviews7d != null && row.reviews7d > 0 && <span className="delta-up"> +{fmtInt(row.reviews7d)}</span>}
      </div>
    </div>
  );
}

function StarButton({ row, onToggle }: { row: ProductRow; onToggle: (row: ProductRow) => void }) {
  const starred = row.watch === 'starred';
  return (
    <Tooltip title={starred ? '取消关注' : '关注'}>
      <Button
        type="text"
        size="small"
        className={starred ? 'star-on' : 'star-off'}
        icon={starred ? <StarFilled /> : <StarOutlined />}
        onClick={(e) => {
          e.stopPropagation();
          onToggle(row);
        }}
      />
    </Tooltip>
  );
}

function ProductCard({
  row,
  selected,
  onSelect,
  onOpen,
  onToggleStar,
  allCategories,
  customCategories,
  categoryUpdating,
  onAssignCategory,
}: {
  row: ProductRow;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpen: () => void;
  onToggleStar: (row: ProductRow) => void;
  allCategories: string[];
  customCategories: string[];
  categoryUpdating: boolean;
  onAssignCategory: (category: string | null) => void;
}) {
  return (
    <div className={`product-card${selected ? ' selected' : ''}`} onClick={onOpen}>
      <div className="product-card-img">
        <ProductThumb src={row.image} size={180} />
        <Checkbox
          className="product-card-check"
          checked={selected}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => onSelect(e.target.checked)}
        />
        <div className="product-card-star">
          <StarButton row={row} onToggle={onToggleStar} />
        </div>
        <div className="product-card-score">
          <ScoreBadge score={row.score} />
        </div>
      </div>
      <div className="product-card-body">
        <div className="product-card-meta">
          <PlatformTag platform={row.platform} site={row.site} />
          <RankCell rank={row.rank} showTrack={false} />
        </div>
        <div className="product-card-cat-row">
          <CategoryPopover
            category={row.category || '未分类'}
            categorySource={row.categorySource}
            categoryAuto={row.categoryAuto}
            allCategories={allCategories}
            customCategories={customCategories}
            loading={categoryUpdating}
            onAssign={onAssignCategory}
            compact
          />
        </div>
        <div className="product-card-title" title={row.titleOriginal}>
          {row.title}
        </div>
        <div className="product-card-badges">
          <TitleBadges row={row} />
        </div>
        <div className="product-card-row">
          <PriceCell row={row} />
          <ReviewsCell row={row} />
        </div>
        <div className="product-card-foot">
          <span>
            <span className="muted">近7天 </span>
            <Sales7dValue sales7d={row.sales7d} sold={row.sold} />
          </span>
          <TimeAgo iso={row.lastSeenAt} staleDays={3} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 页面

export function DiscoverPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const match = useMatch('/discover/:productId');
  const productId = match?.params.productId ? Number(match.params.productId) : null;

  const filters = useMemo(() => parseFilters(searchParams), [searchParams]);
  const query = useMemo(() => toListQuery(filters), [filters]);
  const products = useProducts(query);
  const categoriesQ = useCategories();
  const savedViewsQ = useSavedViews();
  const tracks = useTracks();
  const batchWatch = useBatchWatch();
  const updateCat = useUpdateProductsCategory();
  const manageCat = useManageCategories();
  const reclassifyCat = useReclassifyCategories();
  const saveView = useSaveDiscoverView();
  const deleteView = useDeleteDiscoverView();
  const openClean = useOpenCleanViewer();
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewWindowId, setPreviewWindowId] = useState<string | null>(null);
  const [openingProductId, setOpeningProductId] = useState<number | null>(null);
  const [multiCatMode, setMultiCatMode] = useState(false);
  const [catExpanded, setCatExpanded] = useState(false);
  const [catManagerOpen, setCatManagerOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [saveViewName, setSaveViewName] = useState('');
  const searchInputRef = useRef<InputRef>(null);

  const openUrlClean = (
    row: ProductRow,
    targetUrl: string,
    extra?: { preferEmbedded?: boolean; resetCookies?: boolean },
  ) => {
    if (openClean.isPending) return;
    setOpeningProductId(row.id);
    openClean.mutate(
      {
        url: targetUrl,
        platform: row.platform,
        site: row.site,
        ...extra,
      },
      {
        onSuccess: (res) => {
          if (res.mode === 'embedded_modal' && res.sessionId) {
            setPreviewSessionId(res.sessionId);
            setPreviewWindowId(res.windowId ?? null);
          }
          notify.success(
            res.reused && res.mode === 'native_window'
              ? `已复用并置顶看品窗口（${res.proxyLabel}）`
              : res.message,
          );
        },
        onSettled: () => setOpeningProductId(null),
      },
    );
  };

  const [layout, setLayout] = useState<Layout>(() => (localStorage.getItem(LAYOUT_KEY) === 'card' ? 'card' : 'table'));
  const [selected, setSelected] = useState<number[]>([]);
  const [keyword, setKeyword] = useState(filters.q ?? '');
  useEffect(() => setKeyword(filters.q ?? ''), [filters.q]);

  // 筛选/翻页变化后清空选择
  const queryKey = searchParams.toString();
  useEffect(() => {
    setSelected([]);
    setCompareOpen(false);
  }, [queryKey]);

  // 快捷键 `/` 快速聚焦搜索框（在输入框/弹窗/抽屉内忽略）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      if (productId != null || catManagerOpen || compareOpen || saveViewOpen) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [productId, catManagerOpen, compareOpen, saveViewOpen]);

  const applySavedView = (sv: SavedViewFilters) => {
    const next = savedViewToFilters(sv, filters.pageSize);
    setKeyword(next.q ?? '');
    setSearchParams(filtersToParams(next), { replace: true });
  };

  const handleSaveCurrentView = () => {
    const clean = saveViewName.trim();
    if (!clean) {
      notify.warning('请输入视图名称');
      return;
    }
    saveView.mutate(
      { name: clean, filters: filtersToSavedView(filters) },
      {
        onSuccess: (created) => {
          notify.success(`已保存筛选视图「${created.name}」`);
          setSaveViewName('');
          setSaveViewOpen(false);
        },
      },
    );
  };

  const update = (patch: Partial<DiscoverFilters>, keepPage = false) => {
    const next: DiscoverFilters = { ...filters, ...patch };
    if (!keepPage) next.page = 1;
    setSearchParams(filtersToParams(next), { replace: true });
  };

  const changeLayout = (l: Layout) => {
    setLayout(l);
    localStorage.setItem(LAYOUT_KEY, l);
  };

  const openProduct = (id: number) => navigate({ pathname: `/discover/${id}`, search: searchParams.toString() });
  const closeProduct = () => navigate({ pathname: '/discover', search: searchParams.toString() });

  const applyWatch = (ids: number[], watch: WatchLevel | null) => {
    batchWatch.mutate(
      { ids, watch },
      {
        onSuccess: (res) => {
          notify.success(watch ? `已将 ${res.updated} 个商品标记为「${WATCH_LABELS[watch]}」` : `已取消 ${res.updated} 个商品的标记`);
          setSelected([]);
        },
      },
    );
  };
  const toggleStar = (row: ProductRow) => applyWatch([row.id], row.watch === 'starred' ? null : 'starred');

  const applyCategory = (ids: number[], category: string | null, clearSelection = false) => {
    updateCat.mutate(
      { ids, category },
      {
        onSuccess: (res) => {
          notify.success(
            category
              ? `已将 ${res.updated} 个商品归类为「${category}」`
              : `已恢复 ${res.updated} 个商品为自动识别类目`,
          );
          if (clearSelection) setSelected([]);
        },
      },
    );
  };

  const data = products.data;
  const items = data?.items ?? [];
  const counts = data?.counts;
  const categoryCounts = data?.categoryCounts ?? categoriesQ.data?.categories ?? [];
  const allCategories = useMemo(
    () =>
      data?.allCategories?.length
        ? data.allCategories
        : categoriesQ.data?.allCategories?.length
          ? categoriesQ.data.allCategories
          : [...STANDARD_CATEGORY_FALLBACK],
    [data?.allCategories, categoriesQ.data?.allCategories],
  );
  const customCategories = data?.customCategories ?? categoriesQ.data?.customCategories ?? [];
  const standardCategories = categoriesQ.data?.standardCategories ?? [...STANDARD_CATEGORY_FALLBACK];

  const sortedCategoryPills = useMemo(() => {
    const selectedSet = new Set(filters.categories);
    const list = categoryCounts.filter((c) => c.count > 0 || c.isCustom || selectedSet.has(c.name));
    return [...list].sort((a, b) => {
      if (a.name === '未分类' && b.name !== '未分类') return 1;
      if (b.name === '未分类' && a.name !== '未分类') return -1;
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [categoryCounts, filters.categories]);

  const DEFAULT_VISIBLE_CATS = 6;
  const { visibleCategoryPills, hiddenCategoryCount } = useMemo(() => {
    const uncat = sortedCategoryPills.find((c) => c.name === '未分类');
    const regulars = sortedCategoryPills.filter((c) => c.name !== '未分类');
    if (catExpanded || regulars.length <= DEFAULT_VISIBLE_CATS) {
      return { visibleCategoryPills: sortedCategoryPills, hiddenCategoryCount: 0 };
    }
    const selectedSet = new Set(filters.categories);
    const topRegulars = regulars.slice(0, DEFAULT_VISIBLE_CATS);
    const topNames = new Set(topRegulars.map((c) => c.name));
    const extraSelected = regulars.filter((c) => selectedSet.has(c.name) && !topNames.has(c.name));
    const merged = [...topRegulars, ...extraSelected, ...(uncat ? [uncat] : [])];
    return {
      visibleCategoryPills: merged,
      hiddenCategoryCount: Math.max(0, sortedCategoryPills.length - merged.length),
    };
  }, [sortedCategoryPills, catExpanded, filters.categories]);

  const activeCategoryStats = useMemo(() => {
    if (filters.categories.length === 0) return null;
    const byName = new Map<string, CategoryCount>();
    for (const c of categoriesQ.data?.categories ?? []) byName.set(c.name, c);
    for (const c of data?.categoryCounts ?? []) {
      const prev = byName.get(c.name);
      const hasAnalytics =
        c.avgPriceUsd !== undefined ||
        c.avgScore !== undefined ||
        c.totalSales7d !== undefined ||
        c.newCount !== undefined;
      byName.set(c.name, hasAnalytics ? c : prev ? { ...prev, count: c.count } : c);
    }

    let priceWeight = 0;
    let priceSum = 0;
    let scoreWeight = 0;
    let scoreSum = 0;
    let totalSales7d = 0;
    let hasSales7d = false;
    let newCount = 0;
    let hasNewCount = false;

    for (const name of filters.categories) {
      const row = byName.get(name);
      if (!row) continue;
      const weight = Math.max(1, row.count);
      if (row.avgPriceUsd != null) {
        priceSum += row.avgPriceUsd * weight;
        priceWeight += weight;
      }
      if (row.avgScore != null) {
        scoreSum += row.avgScore * weight;
        scoreWeight += weight;
      }
      if (row.totalSales7d != null) {
        totalSales7d += row.totalSales7d;
        hasSales7d = true;
      }
      if (row.newCount != null) {
        newCount += row.newCount;
        hasNewCount = true;
      }
    }

    if (priceWeight === 0 && scoreWeight === 0 && !hasSales7d && !hasNewCount) return null;
    return {
      avgPriceUsd: priceWeight > 0 ? priceSum / priceWeight : null,
      avgScore: scoreWeight > 0 ? scoreSum / scoreWeight : null,
      totalSales7d: hasSales7d ? totalSales7d : null,
      newCount: hasNewCount ? newCount : null,
    };
  }, [filters.categories, categoriesQ.data?.categories, data?.categoryCounts]);

  const savedViews = savedViewsQ.data?.items ?? [];
  const selectedProducts = useMemo(() => {
    if (selected.length === 0) return [];
    const byId = new Map(items.map((r) => [r.id, r]));
    return selected.map((id) => byId.get(id)).filter((r): r is ProductRow => Boolean(r));
  }, [items, selected]);
  const visibleProductIds = useMemo(() => items.map((r) => r.id), [items]);

  const totalCategoryFacetCount = useMemo(
    () => categoryCounts.reduce((acc, c) => acc + c.count, 0),
    [categoryCounts],
  );

  const handleCategoryPillClick = (name: string, ctrlOrMeta: boolean) => {
    const isMulti = multiCatMode || ctrlOrMeta;
    const cur = filters.categories;
    if (isMulti) {
      const next = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
      update({ categories: next });
    } else {
      const next = cur.length === 1 && cur[0] === name ? [] : [name];
      update({ categories: next });
    }
  };

  const trackSelectOptions = useMemo(() => {
    const list = (tracks.data ?? []).filter(
      (t) => !(t.kind === 'shop' && t.excludeFromDiscover) || t.id === filters.trackId,
    );
    const filtered = filters.platform
      ? list.filter((t) => t.platform === filters.platform || t.id === filters.trackId)
      : list;
    const grouped = new Map<string, Array<{ value: number; label: string }>>();
    for (const t of filtered) {
      const group = t.categoryGroup?.trim() || '其他榜单';
      const arr = grouped.get(group) ?? [];
      arr.push({ value: t.id, label: t.name });
      grouped.set(group, arr);
    }
    return [...grouped.entries()].map(([label, options]) => ({ label, options }));
  }, [tracks.data, filters.platform, filters.trackId]);

  const activeTrack = filters.trackId != null ? (tracks.data?.find((t) => t.id === filters.trackId) ?? null) : null;
  const trackName =
    filters.trackId != null ? (activeTrack?.name ?? `任务 #${filters.trackId}`) : null;

  const { page: _p, pageSize: _ps, ...exportQuery } = query;
  const exportHref = `/api/products/export.csv?${toQueryString(exportQuery)}`;

  const sortOrderOf = (key: ProductSort) =>
    filters.sort === key ? (filters.order === 'asc' ? ('ascend' as const) : ('descend' as const)) : null;

  const columns: TableColumnsType<ProductRow> = [
    {
      title: '商品',
      key: 'title',
      fixed: 'left',
      width: 320,
      render: (_, row) => (
        <div className="title-cell">
          <ProductThumb src={row.image} size={56} />
          <div className="title-cell-text">
            <a
              className="title-main"
              title={row.title}
              onClick={(e) => {
                e.preventDefault();
                openProduct(row.id);
              }}
              href={`/discover/${row.id}`}
            >
              {row.title}
            </a>
            {row.titleOriginal !== row.title && (
              <div className="title-orig ellipsis" title={row.titleOriginal}>
                {row.titleOriginal}
              </div>
            )}
            <div className="title-badges">
              <TitleBadges row={row} />
            </div>
          </div>
        </div>
      ),
    },
    {
      title: '平台 · 卖家',
      key: 'platform',
      width: 132,
      render: (_, row) => (
        <div>
          <PlatformTag platform={row.platform} site={row.site} />
          {row.shopName && row.sellerType !== 'platform' ? (
            <div className="cell-sub ellipsis" style={{ maxWidth: 118 }} title={`筛选店铺：${row.shopName}`}>
              <a
                href={`/discover?shopName=${encodeURIComponent(row.shopName)}&platform=${row.platform}`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  update({ shopName: row.shopName!, platform: row.platform });
                }}
              >
                {row.shopName}
              </a>
            </div>
          ) : row.sellerType && row.sellerType !== 'platform' ? (
            <div className="cell-sub">{SELLER_TYPE_LABELS[row.sellerType]}</div>
          ) : null}
        </div>
      ),
    },
    {
      title: '类目',
      key: 'category',
      width: 132,
      render: (_, row) => (
        <CategoryPopover
          category={row.category || '未分类'}
          categorySource={row.categorySource}
          categoryAuto={row.categoryAuto}
          allCategories={allCategories}
          customCategories={customCategories}
          loading={updateCat.isPending}
          onAssign={(cat) => applyCategory([row.id], cat)}
          compact
        />
      ),
    },
    {
      title: '价格',
      key: 'price',
      width: 108,
      align: 'right',
      sorter: true,
      sortOrder: sortOrderOf('price'),
      sortDirections: ['ascend', 'descend'],
      render: (_, row) => <PriceCell row={row} />,
    },
    {
      title: (
        <Tooltip title="「约」= 平台给的约数；「估」= 按评论增量 × 评销比推算">
          <span className="th-help">近 7 天销量</span>
        </Tooltip>
      ),
      key: 'sales7d',
      width: 118,
      align: 'right',
      sorter: true,
      sortOrder: sortOrderOf('sales7d'),
      sortDirections: ['descend', 'ascend'],
      render: (_, row) => <Sales7dValue sales7d={row.sales7d} sold={row.sold} />,
    },
    {
      title: '累计销量',
      key: 'sold',
      width: 112,
      align: 'right',
      render: (_, row) => <SoldTotalValue sold={row.sold} />,
    },
    {
      title: '评分 / 评论',
      key: 'reviews',
      width: 108,
      sorter: true,
      sortOrder: sortOrderOf('reviews'),
      sortDirections: ['descend', 'ascend'],
      render: (_, row) => <ReviewsCell row={row} />,
    },
    {
      title: '排名',
      key: 'rank',
      width: 140,
      sorter: true,
      sortOrder: sortOrderOf('rank'),
      sortDirections: ['ascend', 'descend'],
      render: (_, row) => <RankCell rank={row.rank} />,
    },
    {
      title: '潜力分',
      key: 'score',
      width: 82,
      align: 'center',
      sorter: true,
      sortOrder: sortOrderOf('score'),
      sortDirections: ['descend', 'ascend'],
      render: (_, row) => <ScoreBadge score={row.score} />,
    },
    {
      title: '最后采集',
      key: 'lastSeen',
      width: 100,
      sorter: true,
      sortOrder: sortOrderOf('lastSeen'),
      sortDirections: ['descend', 'ascend'],
      render: (_, row) => <TimeAgo iso={row.lastSeenAt} staleDays={3} />,
    },
    {
      title: '',
      key: 'actions',
      width: 96,
      fixed: 'right',
      render: (_, row) => (
        <Space size={0} onClick={(e) => e.stopPropagation()}>
          <StarButton row={row} onToggle={toggleStar} />
          {row.url && (
            <Tooltip title="纯净反指纹窗口看品（防插件冲突 / 站点错位 / 破「此商品已售罄」误报）">
              <Button
                type="text"
                size="small"
                style={{ color: '#2563eb' }}
                icon={<SafetyCertificateOutlined />}
                loading={openingProductId === row.id && openClean.isPending}
                disabled={openClean.isPending && openingProductId !== row.id}
                onClick={() => openUrlClean(row, row.url!)}
              />
            </Tooltip>
          )}
          {(row.url || row.shopUrl) && (
            <Dropdown
              disabled={openClean.isPending}
              menu={{
                items: [
                  ...(row.shopUrl
                    ? [
                        {
                          key: 'shop_clean',
                          icon: <ShopOutlined />,
                          label: '纯净窗进店核验真库存',
                          disabled: openClean.isPending,
                          onClick: () => openUrlClean(row, row.shopUrl!),
                        },
                      ]
                    : []),
                  ...(row.url
                    ? [
                        {
                          key: 'reset_clean',
                          icon: <ClearOutlined />,
                          label: '清缓存重开纯净窗',
                          disabled: openClean.isPending,
                          onClick: () => openUrlClean(row, row.url!, { resetCookies: true }),
                        },
                        {
                          key: 'embedded_clean',
                          icon: <DesktopOutlined />,
                          label: '看板内嵌窗口预览',
                          disabled: openClean.isPending,
                          onClick: () => openUrlClean(row, row.url!, { preferEmbedded: true }),
                        },
                        { type: 'divider' as const },
                        {
                          key: 'raw_tab',
                          icon: <ExportOutlined />,
                          label: '普通新标签页打开',
                          onClick: () => window.open(row.url!, '_blank', 'noopener,noreferrer'),
                        },
                      ]
                    : []),
                ],
              }}
            >
              <Button
                type="text"
                size="small"
                icon={<ExportOutlined />}
                onClick={() => {
                  if (row.url) window.open(row.url, '_blank', 'noopener,noreferrer');
                }}
              />
            </Dropdown>
          )}
        </Space>
      ),
    },
  ];

  const onTableChange: TableProps<ProductRow>['onChange'] = (_pagination, _filters, sorter, extra) => {
    if (extra.action !== 'sort') return;
    const s = Array.isArray(sorter) ? sorter[0] : sorter;
    const key = s?.columnKey as ProductSort | undefined;
    if (!s?.order || !key) update({ sort: DEFAULT_FILTERS.sort, order: DEFAULT_FILTERS.order });
    else update({ sort: key, order: s.order === 'ascend' ? 'asc' : 'desc' });
  };

  const noData = !products.isPending && data && data.counts.all === 0 && !hasActiveFilters(filters);

  const viewOptions = productViewSchema.options.map((v) => ({
    value: v,
    label: (
      <span className="view-option">
        {PRODUCT_VIEW_LABELS[v]}
        {counts && <span className="view-count">{fmtInt(counts[v] ?? 0)}</span>}
      </span>
    ),
  }));

  const me = useMe();
  const isAdmin = me.data?.role === 'admin';

  const emptyNode = noData ? (
    <Empty
      image={Empty.PRESENTED_IMAGE_SIMPLE}
      description={
        <div>
          <div>暂无入库商品数据</div>
          <div className="muted">
            {isAdmin ? '前往「采集调度」添加监控榜单并启动抓取，商品将自动汇总至此。' : '管理员启动榜单采集入库后，商品数据将自动同步至此。'}
          </div>
        </div>
      }
    >
      {isAdmin && (
        <Button type="primary" onClick={() => navigate('/collect')}>
          前往采集调度
        </Button>
      )}
    </Empty>
  ) : (
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有符合当前筛选条件的商品">
      {hasActiveFilters(filters) && (
        <Button onClick={() => setSearchParams(filtersToParams({ ...DEFAULT_FILTERS, view: filters.view }), { replace: true })}>
          重置筛选条件
        </Button>
      )}
    </Empty>
  );

  const legendOverlay = (
    <div style={{ fontSize: 12.5, lineHeight: 1.8 }}>
      <div>
        <PrecisionBadge kind="approx" /> <b>平台约数</b>：平台页面直接展示的量级（如 1.2K+）
      </div>
      <div>
        <PrecisionBadge kind="estimated" /> <b>模型推算</b>：未公开销量站点按评论增量 × 评销比折算
      </div>
      <div>
        <PrecisionBadge kind="capped" /> <b>触顶值</b>：已达平台前端展示上限（如 100K+）
      </div>
    </div>
  );

  return (
    <div className="page">
      <Card className="filter-card" styles={{ body: { padding: '12px 16px' } }}>
        <div className="toolbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0 }}>
            <div className="platform-pills" role="group" aria-label="平台快捷筛选">
              <button
                type="button"
                className={`platform-pill-btn ${!filters.platform ? 'active' : ''}`}
                onClick={() => update({ platform: undefined })}
              >
                全部平台
              </button>
              {PLATFORMS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`platform-pill-btn ${filters.platform === p ? 'active' : ''}`}
                  onClick={() => update({ platform: filters.platform === p ? undefined : p })}
                >
                  {PLATFORM_LABELS[p]}
                </button>
              ))}
            </div>
            <span className="toolbar-divider" />
            <div className="toolbar-views">
              <Segmented<string>
                name="discover-view"
                size="small"
                value={filters.view}
                options={viewOptions}
                onChange={(v) => update({ view: v as DiscoverFilters['view'] })}
              />
            </div>
          </div>

          <div className="toolbar-right">
            <Tooltip title={legendOverlay} overlayInnerStyle={{ maxWidth: 340, padding: '8px 12px' }}>
              <span className="metric-legend-pill">
                <InfoCircleOutlined />
                <span>数据口径</span>
              </span>
            </Tooltip>
            <Segmented<Layout>
              name="discover-layout"
              size="small"
              value={layout}
              onChange={changeLayout}
              options={[
                { value: 'table', icon: <UnorderedListOutlined />, label: '列表' },
                { value: 'card', icon: <AppstoreOutlined />, label: '大图' },
              ]}
            />
            <Tooltip title="刷新列表">
              <Button size="small" icon={<ReloadOutlined />} onClick={() => void products.refetch()} loading={products.isFetching} />
            </Tooltip>
            <Tooltip title="按当前分类与筛选条件导出 CSV（包含「类目」列）">
              <Button size="small" icon={<DownloadOutlined />} href={exportHref}>
                {hasActiveFilters(filters) && data ? `导出筛选 CSV (${fmtInt(data.total)})` : '导出 CSV'}
              </Button>
            </Tooltip>
          </div>
        </div>

        <div className="category-bar" role="region" aria-label="选品分类筛选">
          <div className="category-bar-head">
            <div className="category-bar-title">
              <TagsOutlined />
              <span>分类筛选</span>
              {filters.categories.length > 0 && (
                <>
                  <span className="category-active-hint">· 已选 {filters.categories.length} 项</span>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                    onClick={() => update({ categories: [] })}
                  >
                    清除分类
                  </Button>
                </>
              )}
              {activeCategoryStats && (
                <span className="category-stats-strip" aria-label="已选类目汇总指标">
                  {activeCategoryStats.avgPriceUsd != null && (
                    <span>
                      均价 <b>{fmtUsd(activeCategoryStats.avgPriceUsd)}</b>
                    </span>
                  )}
                  {activeCategoryStats.avgScore != null && (
                    <span>
                      均分 <b>{Math.round(activeCategoryStats.avgScore)}</b>
                    </span>
                  )}
                  {activeCategoryStats.totalSales7d != null && (
                    <span>
                      近7天总销量 <b>{fmtInt(activeCategoryStats.totalSales7d)}</b>
                    </span>
                  )}
                  {activeCategoryStats.newCount != null && (
                    <span>
                      近7天新品 <b>{fmtInt(activeCategoryStats.newCount)}</b>
                    </span>
                  )}
                </span>
              )}
            </div>
            <div className="category-bar-tools">
              <Tooltip title="开启后可同时勾选多个分类做并集筛选（也可按住 Ctrl/Cmd 点击分类）">
                <button
                  type="button"
                  className={`category-tool-btn${multiCatMode ? ' active' : ''}`}
                  aria-pressed={multiCatMode}
                  onClick={() => setMultiCatMode((prev) => !prev)}
                >
                  <span className="category-tool-dot" />
                  多选模式
                </button>
              </Tooltip>
              <button
                type="button"
                className="category-tool-btn"
                onClick={() => setCatManagerOpen(true)}
              >
                <PlusOutlined style={{ fontSize: 11 }} />
                管理分类
              </button>
            </div>
          </div>

          <div className="category-pills" role="group" aria-label="商品类目快捷筛选">
            <button
              type="button"
              className={`category-pill-btn${filters.categories.length === 0 ? ' active' : ''}`}
              onClick={() => update({ categories: [] })}
            >
              <span>全部分类</span>
              <span className="category-pill-count">{fmtInt(totalCategoryFacetCount)}</span>
            </button>
            {visibleCategoryPills.map((c) => {
              const active = filters.categories.includes(c.name);
              const tone = getCategoryTone(c.name);
              return (
                <button
                  key={c.name}
                  type="button"
                  className={`category-pill-btn${active ? ' active' : ''}${c.count === 0 ? ' is-empty' : ''}`}
                  onClick={(e) => handleCategoryPillClick(c.name, e.ctrlKey || e.metaKey)}
                >
                  <span className="cat-dot" style={{ background: tone.dot }} />
                  <span>{c.name}</span>
                  {c.isCustom && <span className="cat-custom-mini">自定义</span>}
                  <span className="category-pill-count">{fmtInt(c.count)}</span>
                </button>
              );
            })}
            {(hiddenCategoryCount > 0 || catExpanded) && sortedCategoryPills.length > DEFAULT_VISIBLE_CATS + 1 && (
              <button
                type="button"
                className="category-pill-btn category-expand-btn"
                onClick={() => setCatExpanded((prev) => !prev)}
              >
                {catExpanded ? (
                  <>
                    <span>收起</span>
                    <UpOutlined style={{ fontSize: 10 }} />
                  </>
                ) : (
                  <>
                    <span>展开全部 ({sortedCategoryPills.length})</span>
                    <DownOutlined style={{ fontSize: 10 }} />
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        <div className="views-strip" role="region" aria-label="快捷选品预设与已保存视图">
          <span className="views-strip-label">
            <ThunderboltOutlined />
            <span>快捷视角</span>
          </span>
          <div className="views-strip-pills">
            {BUILTIN_DISCOVER_PRESETS.map((preset) => {
              const active = matchesSavedViewFilters(filters, preset.filters);
              return (
                <Tooltip key={preset.key} title={preset.desc} mouseEnterDelay={0.3}>
                  <button
                    type="button"
                    className={`view-chip-btn${active ? ' active' : ''}`}
                    onClick={() =>
                      active
                        ? setSearchParams(
                            filtersToParams({ ...DEFAULT_FILTERS, pageSize: filters.pageSize }),
                            { replace: true },
                          )
                        : applySavedView(preset.filters)
                    }
                  >
                    {preset.label}
                  </button>
                </Tooltip>
              );
            })}
            {savedViews.length > 0 && <span className="views-strip-sep" />}
            {savedViews.map((sv) => {
              const active = matchesSavedViewFilters(filters, sv.filters);
              return (
                <span key={sv.id} className={`saved-view-chip${active ? ' active' : ''}`}>
                  <button
                    type="button"
                    className="saved-view-chip-main"
                    onClick={() => applySavedView(sv.filters)}
                  >
                    <BookOutlined style={{ fontSize: 11 }} />
                    <span>{sv.name}</span>
                  </button>
                  <button
                    type="button"
                    className="saved-view-chip-del"
                    aria-label={`删除视图 ${sv.name}`}
                    title="删除该视图"
                    disabled={deleteView.isPending}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteView.mutate(sv.id, {
                        onSuccess: () => notify.success(`已删除视图「${sv.name}」`),
                      });
                    }}
                  >
                    <CloseOutlined style={{ fontSize: 9 }} />
                  </button>
                </span>
              );
            })}
            <Popover
              open={saveViewOpen}
              onOpenChange={(next) => {
                setSaveViewOpen(next);
                if (!next) setSaveViewName('');
              }}
              trigger="click"
              placement="bottomLeft"
              destroyTooltipOnHide
              content={
                <div className="save-view-popover">
                  <div className="save-view-title">保存当前筛选组合为视图</div>
                  <div className="save-view-row">
                    <Input
                      size="small"
                      value={saveViewName}
                      maxLength={40}
                      autoFocus
                      placeholder="例如：美区家居 $15-50 蓝海"
                      onChange={(e) => setSaveViewName(e.target.value)}
                      onPressEnter={handleSaveCurrentView}
                      disabled={saveView.isPending}
                    />
                    <Button
                      size="small"
                      type="primary"
                      icon={<SaveOutlined />}
                      loading={saveView.isPending}
                      onClick={handleSaveCurrentView}
                    >
                      保存
                    </Button>
                  </div>
                </div>
              }
            >
              <button type="button" className="view-chip-btn view-chip-save">
                <PlusOutlined style={{ fontSize: 10 }} />
                <span>保存当前视图</span>
              </button>
            </Popover>
          </div>
        </div>

        <div className="filters">
          <Input.Search
            ref={searchInputRef}
            allowClear
            placeholder="搜标题、店铺或 ID (/)…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onSearch={(v) => update({ q: v.trim() || undefined })}
            style={{ width: 210 }}
          />
          <Select
            allowClear
            showSearch
            placeholder="榜单来源"
            optionFilterProp="label"
            value={filters.trackId}
            style={{ width: 185 }}
            options={trackSelectOptions}
            onChange={(v) => update({ trackId: v })}
          />
          <Select
            allowClear
            showSearch
            placeholder="站点"
            value={filters.site}
            style={{ width: 92 }}
            options={COMMON_SITES.map((s) => ({ value: s, label: s }))}
            onChange={(v) => update({ site: v })}
          />
          <Space.Compact>
            <NumberFilter
              value={filters.priceMinUsd}
              onCommit={(v) => update({ priceMinUsd: v })}
              placeholder="最低"
              prefix="$"
              min={0}
              width={86}
            />
            <Input className="range-sep" placeholder="~" disabled />
            <NumberFilter
              value={filters.priceMaxUsd}
              onCommit={(v) => update({ priceMaxUsd: v })}
              placeholder="最高"
              prefix="$"
              min={0}
              width={86}
            />
          </Space.Compact>
          <NumberFilter
            value={filters.ratingMax}
            onCommit={(v) => update({ ratingMax: v })}
            placeholder="评分 ≤"
            min={0}
            max={5}
            step={0.1}
            width={90}
          />
          <NumberFilter
            value={filters.reviewsMax}
            onCommit={(v) => update({ reviewsMax: v })}
            placeholder="评论 ≤"
            min={0}
            width={96}
          />
          <Space.Compact>
            <Select
              value={filters.sort}
              style={{ width: 138 }}
              options={SORT_OPTIONS.map((o) => ({ value: o.value, label: `按${o.label}` }))}
              onChange={(v: ProductSort) =>
                update({ sort: v, order: SORT_OPTIONS.find((o) => o.value === v)?.defaultOrder ?? 'desc' })
              }
            />
            <Tooltip title={filters.order === 'asc' ? '当前升序（点击切换降序）' : '当前降序（点击切换升序）'}>
              <Button
                icon={filters.order === 'asc' ? <SortAscendingOutlined /> : <SortDescendingOutlined />}
                onClick={() => update({ order: filters.order === 'asc' ? 'desc' : 'asc' })}
              />
            </Tooltip>
          </Space.Compact>
          <Checkbox
            checked={Boolean(filters.excludePlatformSeller)}
            onChange={(e) => update({ excludePlatformSeller: e.target.checked || undefined })}
          >
            排除自营
          </Checkbox>
          <Tooltip title="仅显示跨境店/中国直发商品（如美客多 ✈️ Internacional 筛选入库的跨境商品）">
            <Checkbox
              checked={Boolean(filters.crossBorderOnly)}
              onChange={(e) => update({ crossBorderOnly: e.target.checked || undefined })}
            >
              ✈️ 仅看跨境店
            </Checkbox>
          </Tooltip>
          <Checkbox
            checked={Boolean(filters.includeIgnored)}
            onChange={(e) => update({ includeIgnored: e.target.checked || undefined })}
          >
            含已忽略
          </Checkbox>
          {filters.categories.map((cat) => (
            <Tag
              key={cat}
              closable
              color="blue"
              onClose={() => update({ categories: filters.categories.filter((x) => x !== cat) })}
            >
              分类：{cat}
            </Tag>
          ))}
          {trackName && (
            <Tag closable color={activeTrack?.excludeFromDiscover ? 'orange' : 'blue'} onClose={() => update({ trackId: undefined })}>
              {activeTrack?.excludeFromDiscover ? `已隔离店铺：${trackName}` : `来源：${trackName}`}
            </Tag>
          )}
          {filters.shopName && (
            <Tag closable color="geekblue" onClose={() => update({ shopName: undefined })}>
              店铺：{filters.shopName}
            </Tag>
          )}
          {hasActiveFilters(filters) && (
            <Button
              type="link"
              size="small"
              onClick={() => {
                setKeyword('');
                setSearchParams(
                  filtersToParams({ ...DEFAULT_FILTERS, view: filters.view, sort: filters.sort, order: filters.order, pageSize: filters.pageSize }),
                  { replace: true },
                );
              }}
            >
              清除筛选
            </Button>
          )}
        </div>
      </Card>

      {selected.length > 0 && (
        <div className="batch-bar">
          <span>
            已选 <b>{selected.length}</b> 个商品
          </span>
          <Space wrap>
            <Button size="small" icon={<StarFilled />} onClick={() => applyWatch(selected, 'starred')} loading={batchWatch.isPending}>
              关注
            </Button>
            <Button size="small" onClick={() => applyWatch(selected, 'candidate')} loading={batchWatch.isPending}>
              备选
            </Button>
            <Button size="small" onClick={() => applyWatch(selected, 'ignored')} loading={batchWatch.isPending}>
              忽略
            </Button>
            <Button size="small" onClick={() => applyWatch(selected, null)} loading={batchWatch.isPending}>
              取消标记
            </Button>
            <BatchCategoryPopover
              selectedCount={selected.length}
              allCategories={allCategories}
              customCategories={customCategories}
              loading={updateCat.isPending}
              onAssign={(cat) => applyCategory(selected, cat, true)}
            />
            {selectedProducts.length >= 2 && selectedProducts.length <= 4 ? (
              <Button
                size="small"
                type="primary"
                ghost
                icon={<SwapOutlined />}
                onClick={() => setCompareOpen(true)}
              >
                对比所选 ({selectedProducts.length})
              </Button>
            ) : selectedProducts.length > 4 ? (
              <Tooltip title="最多同时对比 4 款商品">
                <Button size="small" icon={<SwapOutlined />} disabled>
                  对比所选 ({selectedProducts.length})
                </Button>
              </Tooltip>
            ) : null}
            <Button size="small" type="link" onClick={() => setSelected([])}>
              取消选择
            </Button>
          </Space>
        </div>
      )}

      {layout === 'table' ? (
        <Card className="table-card" styles={{ body: { padding: 0 } }}>
          <Table<ProductRow>
            rowKey="id"
            size="middle"
            columns={columns}
            dataSource={items}
            loading={products.isFetching && !products.isPending ? { delay: 200 } : products.isPending}
            scroll={{ x: 1440 }}
            onChange={onTableChange}
            locale={{ emptyText: products.isPending ? ' ' : emptyNode }}
            rowSelection={{
              selectedRowKeys: selected,
              onChange: (keys) => setSelected(keys as number[]),
              columnWidth: 40,
            }}
            onRow={(row) => ({
              className: row.id === productId ? 'row-active' : undefined,
            })}
            pagination={{
              current: filters.page,
              pageSize: filters.pageSize,
              total: data?.total ?? 0,
              showSizeChanger: true,
              pageSizeOptions: PAGE_SIZES,
              showTotal: (t) => `共 ${fmtInt(t)} 个商品`,
              onChange: (page, pageSize) =>
                pageSize !== filters.pageSize ? update({ pageSize }) : update({ page }, true),
            }}
          />
        </Card>
      ) : (
        <Spin spinning={products.isFetching}>
          {items.length === 0 && !products.isPending ? (
            <Card>{emptyNode}</Card>
          ) : (
            <div className="card-grid">
              {items.map((row) => (
                <ProductCard
                  key={row.id}
                  row={row}
                  selected={selected.includes(row.id)}
                  onSelect={(checked) =>
                    setSelected((prev) => (checked ? [...prev, row.id] : prev.filter((x) => x !== row.id)))
                  }
                  onOpen={() => openProduct(row.id)}
                  onToggleStar={toggleStar}
                  allCategories={allCategories}
                  customCategories={customCategories}
                  categoryUpdating={updateCat.isPending}
                  onAssignCategory={(cat) => applyCategory([row.id], cat)}
                />
              ))}
            </div>
          )}
          {(data?.total ?? 0) > 0 && (
            <div className="pager">
              <Pagination
                current={filters.page}
                pageSize={filters.pageSize}
                total={data?.total ?? 0}
                showSizeChanger
                pageSizeOptions={PAGE_SIZES}
                showTotal={(t) => `共 ${fmtInt(t)} 个商品`}
                onChange={(page, pageSize) => (pageSize !== filters.pageSize ? update({ pageSize }) : update({ page }, true))}
              />
            </div>
          )}
        </Spin>
      )}

      <ProductDrawer
        productId={productId}
        productIds={visibleProductIds}
        onNavigate={openProduct}
        onClose={closeProduct}
      />
      <CompareProductsModal
        open={compareOpen && selectedProducts.length >= 2}
        products={selectedProducts}
        onClose={() => setCompareOpen(false)}
        onOpenProduct={openProduct}
        onRemove={(id) => setSelected((prev) => prev.filter((x) => x !== id))}
      />
      <CategoryManagerModal
        open={catManagerOpen}
        onClose={() => setCatManagerOpen(false)}
        customCategories={customCategories}
        standardCategories={standardCategories}
        categoryCounts={categoriesQ.data?.categories ?? categoryCounts}
        busy={manageCat.isPending}
        canReclassify={isAdmin}
        reclassifying={reclassifyCat.isPending}
        onAdd={async (name) => {
          await manageCat.mutateAsync({ action: 'add', name });
          notify.success(`已新增自定义分类「${name}」`);
        }}
        onRename={async (oldName, newName) => {
          await manageCat.mutateAsync({ action: 'rename', oldName, newName });
          if (filters.categories.includes(oldName)) {
            update({ categories: filters.categories.map((c) => (c === oldName ? newName : c)) });
          }
          notify.success(`已将分类「${oldName}」重命名为「${newName}」`);
        }}
        onDelete={async (name) => {
          await manageCat.mutateAsync({ action: 'delete', name });
          if (filters.categories.includes(name)) {
            update({ categories: filters.categories.filter((c) => c !== name) });
          }
          notify.success(`已删除自定义分类「${name}」`);
        }}
        onReclassify={async () => {
          const res = await reclassifyCat.mutateAsync();
          notify.success(`已更新 ${res.tracksUpdated} 条榜单 / ${res.productsUpdated} 款商品，手动分类已保留`);
        }}
        onJumpCategory={(name) => update({ categories: [name] })}
      />
      {previewSessionId && (
        <InteractiveBrowserModal
          sessionId={previewSessionId}
          initialPurpose="preview"
          initialWindowId={previewWindowId}
          onClose={() => {
            setPreviewSessionId(null);
            setPreviewWindowId(null);
          }}
        />
      )}
    </div>
  );
}
