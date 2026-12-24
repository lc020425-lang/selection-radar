import {
  ExportOutlined,
  EyeInvisibleOutlined,
  FireOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ShopOutlined,
  StarFilled,
  SyncOutlined,
  TagOutlined,
} from '@ant-design/icons';
import type { DiscoveredShop, Platform, ProductRow, ShopSummary, TrackInput } from '@radar/contracts';
import {
  DEFAULT_EXCLUDED_SHOP_TAGS,
  PLATFORMS,
  PLATFORM_LABELS,
  PRESET_SHOP_TAGS,
  SELLER_TYPE_LABELS,
  normalizeShopInputUrl,
} from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  AutoComplete,
  Button,
  Card,
  Checkbox,
  Col,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popover,
  Row,
  Segmented,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCreateTrack, useMe, useOpenCleanViewer, useProducts, useRunTrackNow, useShops, useUpdateTrack } from '../api/hooks';
import { ProductThumb, RunStatusTag, TimeAgo } from '../components/common';
import { InteractiveBrowserModal } from '../components/InteractiveBrowserModal';
import { PlatformTag } from '../components/PlatformTag';
import { Sales7dValue } from '../components/PrecisionValue';
import { fmtInt, fmtMoney, fmtRating, fmtUsd } from '../lib/format';
import { getCategoryTone } from '../lib/labels';
import { notify } from '../lib/notify';
import { ProductDrawer } from './ProductDrawer';

type ShopTab = 'tracked' | 'discovered';
type ShopSortKey = 'sales7d' | 'products' | 'newCount' | 'rating';
type DrawerFilterMode = 'all' | 'new' | 'top';
type IsolationFilter = 'all' | 'excluded' | 'included';

function getShopTagColor(tag?: string | null): string {
  const clean = (tag ?? '').trim();
  if (clean === '自营') return 'green';
  if (clean === '福建') return 'orange';
  if (clean === '合作店') return 'cyan';
  if (clean === '竞品' || !clean) return 'geekblue';
  return 'purple';
}

function ShopCategoryPills({
  categories,
  max = 3,
}: {
  categories?: Array<{ name: string; count: number }>;
  max?: number;
}) {
  if (!categories || categories.length === 0) return null;
  const shown = categories.slice(0, max);
  return (
    <div className="shop-cat-pills">
      {shown.map((c) => {
        const tone = getCategoryTone(c.name);
        return (
          <span
            key={c.name}
            className="shop-cat-pill"
            style={{
              backgroundColor: tone.bg,
              borderColor: tone.border,
              color: tone.text,
            }}
          >
            <span className="cat-dot" style={{ background: tone.dot }} />
            <span>{c.name}</span>
            <span className="shop-cat-pill-cnt">{c.count}</span>
          </span>
        );
      })}
    </div>
  );
}

const SHOP_INPUT_HINTS: Record<Platform, { placeholder: string; tip: string }> = {
  temu: {
    placeholder: '粘贴店铺链接（含 -m-数字.html 或 mall_id=）或直接输入纯数字 mall_id',
    tip: '支持 Temu 店铺主页链接或纯数字 Mall ID，自动抓取全店在售商品与销量',
  },
  walmart: {
    placeholder: '粘贴 walmart.com/seller/101087381 或直接输入卖家数字 Seller ID',
    tip: '支持 Walmart 第三方卖家主页链接或纯 Seller ID，自动跟卖与动销监控',
  },
  ebay: {
    placeholder: '粘贴 ebay.com/str/店铺名、/usr/用户名，或直接输入卖家用户名',
    tip: '支持 eBay 品牌旗舰店 (/str/)、普通卖家主页或纯用户名，自动转为全店在售列表',
  },
  mercadolibre: {
    placeholder: '粘贴 tienda.mercadolibre.* / _Tienda_ / _CustId_ 链接或店铺标识',
    tip: '支持美客多官方旗舰店、CustId 卖家列表或纯店铺标识，支持西语/葡语全站点',
  },
  amazon: {
    placeholder: '粘贴 amazon.com/s?me=A... 或直接输入卖家 Merchant ID（A 开头）或品牌名',
    tip: '支持亚马逊第三方卖家全店列表 (/s?me=...)、/sp?seller=... 主页或品牌旗舰店',
  },
};

interface QuickShopSeed {
  platform?: Platform;
  site?: string;
  name?: string;
  rawInput?: string;
  shopTag?: string;
  excludeFromDiscover?: boolean;
}

function QuickAddShopModal({
  open,
  seed,
  existingTags,
  onClose,
}: {
  open: boolean;
  seed: QuickShopSeed | null;
  existingTags: string[];
  onClose: () => void;
}) {
  const [form] = Form.useForm<{
    platform: Platform;
    rawInput: string;
    name: string;
    site?: string;
    shopTag?: string;
    excludeFromDiscover: boolean;
    targetCount: number;
    maxPages: number;
    intervalHours: number;
    runImmediately: boolean;
  }>();
  const create = useCreateTrack();
  const runNow = useRunTrackNow();

  const platform = Form.useWatch('platform', form) ?? 'ebay';
  const rawInput = Form.useWatch('rawInput', form) ?? '';
  const site = Form.useWatch('site', form);

  const normalized = useMemo(
    () => (rawInput.trim() ? normalizeShopInputUrl(platform, rawInput, site) : null),
    [platform, rawInput, site],
  );

  const tagOptions = useMemo(
    () => Array.from(new Set([...PRESET_SHOP_TAGS, ...existingTags])).map((t) => ({ value: t, label: t })),
    [existingTags],
  );

  useEffect(() => {
    if (!open) return;
    form.resetFields();
    const initialTag = seed?.shopTag ?? '竞品';
    const initialExclude =
      seed?.excludeFromDiscover != null ? seed.excludeFromDiscover : DEFAULT_EXCLUDED_SHOP_TAGS.includes(initialTag);
    form.setFieldsValue({
      platform: seed?.platform ?? 'ebay',
      rawInput: seed?.rawInput ?? '',
      name: seed?.name ?? '',
      site: seed?.site ?? '',
      shopTag: initialTag,
      excludeFromDiscover: initialExclude,
      targetCount: 200,
      maxPages: 10,
      intervalHours: 24,
      runImmediately: true,
    });
  }, [open, seed, form]);

  const handleInputBlur = () => {
    const curName = form.getFieldValue('name')?.trim();
    if (!curName && normalized?.inferredName) {
      form.setFieldValue('name', normalized.inferredName);
    }
  };

  const submit = async () => {
    const v = await form.validateFields();
    const norm = normalizeShopInputUrl(v.platform, v.rawInput, v.site);
    const body: TrackInput = {
      kind: 'shop',
      platform: v.platform,
      site: v.site?.trim().toUpperCase() || undefined,
      name: v.name.trim(),
      shopTag: v.shopTag?.trim() || '竞品',
      excludeFromDiscover: Boolean(v.excludeFromDiscover),
      url: norm.url || v.rawInput.trim(),
      shopKey: norm.shopKey,
      targetCount: v.targetCount,
      maxPages: v.maxPages,
      intervalHours: v.intervalHours,
      priority: 6,
      enabled: true,
    };

    create.mutate(body, {
      onSuccess: (created) => {
        if (v.runImmediately) {
          runNow.mutate(created.id, {
            onSettled: () => {
              notify.success(`已添加店铺「${created.name}」并启动首次全店抓取`);
              onClose();
            },
          });
        } else {
          notify.success(`已添加跟踪店铺「${created.name}」`);
          onClose();
        }
      },
    });
  };

  const hint = SHOP_INPUT_HINTS[platform];

  return (
    <Modal
      open={open}
      title="添加跟踪店铺"
      okText="保存并跟踪"
      cancelText="取消"
      onCancel={onClose}
      onOk={() => void submit()}
      confirmLoading={create.isPending || runNow.isPending}
      width={620}
      destroyOnClose
    >
      <Form form={form} layout="vertical" requiredMark="optional">
        <Row gutter={12}>
          <Col span={8}>
            <Form.Item name="platform" label="目标平台" rules={[{ required: true }]}>
              <Select options={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] }))} />
            </Form.Item>
          </Col>
          <Col span={10}>
            <Form.Item
              name="name"
              label="店铺备注名"
              rules={[{ required: true, whitespace: true, message: '请输入店铺名称' }, { max: 120 }]}
            >
              <Input placeholder="例如：自-玉洁-Make Living / 福建-U E Cool" />
            </Form.Item>
          </Col>
          <Col span={6}>
            <Form.Item
              name="site"
              label="站点"
              rules={[{ pattern: /^[A-Za-z]{2}$/, message: '2 位国家码' }]}
              extra="留空自动识别"
            >
              <Input placeholder={platform === 'mercadolibre' ? 'MX' : 'US'} maxLength={2} style={{ textTransform: 'uppercase' }} />
            </Form.Item>
          </Col>
        </Row>

        <Row gutter={12} align="middle">
          <Col span={10}>
            <Form.Item
              name="shopTag"
              label="店铺分类标签"
              extra="可选预设或输入自定义标签"
            >
              <AutoComplete
                allowClear
                placeholder="自营 / 福建 / 合作店 / 竞品"
                options={tagOptions}
                onSelect={(val) => {
                  if (DEFAULT_EXCLUDED_SHOP_TAGS.includes(val)) {
                    form.setFieldValue('excludeFromDiscover', true);
                  } else if (val === '竞品') {
                    form.setFieldValue('excludeFromDiscover', false);
                  }
                }}
              />
            </Form.Item>
          </Col>
          <Col span={14}>
            <Form.Item
              name="excludeFromDiscover"
              valuePropName="checked"
              label="选品库隔离"
              extra="勾选后该店商品仅在店铺页查看，不混入公共选品库"
            >
              <Checkbox>不进入选品库（独立隔离）</Checkbox>
            </Form.Item>
          </Col>
        </Row>

        <Form.Item
          name="rawInput"
          label="店铺链接 / 卖家 ID"
          rules={[{ required: true, whitespace: true, message: '请输入店铺网址或卖家标识' }]}
          extra={hint.tip}
        >
          <Input placeholder={hint.placeholder} onBlur={handleInputBlur} allowClear />
        </Form.Item>

        {normalized?.url && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 14, padding: '6px 12px' }}
            message={
              <span style={{ fontSize: 12.5 }}>
                抓取入口：<code className="raw">{normalized.url}</code>
                {normalized.shopKey && (
                  <span className="muted" style={{ marginLeft: 8 }}>
                    店铺标识：{normalized.shopKey}
                  </span>
                )}
              </span>
            }
          />
        )}

        <Row gutter={12}>
          <Col span={8}>
            <Form.Item name="targetCount" label="单次抓取上限" rules={[{ required: true }]}>
              <InputNumber min={20} max={1000} step={20} style={{ width: '100%' }} addonAfter="款" />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="maxPages" label="最多翻页" rules={[{ required: true }]}>
              <InputNumber min={1} max={50} style={{ width: '100%' }} addonAfter="页" />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="intervalHours" label="自动巡检间隔" rules={[{ required: true }]}>
              <InputNumber min={1} max={720} style={{ width: '100%' }} addonAfter="小时" />
            </Form.Item>
          </Col>
        </Row>

        <Form.Item name="runImmediately" valuePropName="checked" style={{ marginBottom: 0 }}>
          <Checkbox>保存后立即启动首次全店商品抓取</Checkbox>
        </Form.Item>
      </Form>
    </Modal>
  );
}

interface StoreTarget {
  title: string;
  platform: Platform;
  site: string;
  url?: string | null;
  trackId?: number;
  shopName?: string;
  shopTag?: string | null;
  excludeFromDiscover?: boolean;
  initialMode: DrawerFilterMode;
}

function StoreInventoryDrawer({
  target,
  onClose,
  onOpenProduct,
}: {
  target: StoreTarget | null;
  onClose: () => void;
  onOpenProduct: (id: number, listIds?: number[]) => void;
}) {
  const navigate = useNavigate();
  const openClean = useOpenCleanViewer();
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewWindowId, setPreviewWindowId] = useState<string | null>(null);
  const [mode, setMode] = useState<DrawerFilterMode>('all');
  const [page, setPage] = useState(1);

  const openShopClean = () => {
    if (!target?.url || openClean.isPending) return;
    openClean.mutate(
      {
        url: target.url,
        platform: target.platform,
        site: target.site,
      },
      {
        onSuccess: (res) => {
          if (res.mode === 'embedded_modal' && res.sessionId) {
            setPreviewSessionId(res.sessionId);
            setPreviewWindowId(res.windowId ?? null);
          }
          notify.success(
            res.reused && res.mode === 'native_window'
              ? `已复用并置顶进店核验窗口（${res.proxyLabel}）`
              : res.message,
          );
        },
      },
    );
  };

  useEffect(() => {
    if (target) {
      setMode(target.initialMode);
      setPage(1);
    }
  }, [target]);

  const query = useMemo(
    () => ({
      view: mode === 'new' ? ('new' as const) : ('all' as const),
      platform: target?.platform,
      site: target?.site,
      trackId: target?.trackId,
      shopName: target?.trackId ? undefined : target?.shopName,
      sort: mode === 'new' ? ('newest' as const) : mode === 'top' ? ('score' as const) : ('sales7d' as const),
      order: 'desc' as const,
      page,
      pageSize: 20,
    }),
    [target, mode, page],
  );

  const products = useProducts(query, { enabled: target != null });
  const items = products.data?.items ?? [];
  const itemIds = useMemo(() => items.map((r) => r.id), [items]);

  const discoverUrl = target?.trackId
    ? `/discover?trackId=${target.trackId}${mode === 'new' ? '&view=new&sort=newest' : '&sort=sales7d'}`
    : `/discover?platform=${target?.platform ?? ''}&site=${target?.site ?? ''}&shopName=${encodeURIComponent(target?.shopName ?? '')}`;

  const columns: TableColumnsType<ProductRow> = [
    {
      title: '商品',
      key: 'title',
      width: 280,
      render: (_, r) => (
        <div className="title-cell">
          <ProductThumb src={r.image} size={48} />
          <div className="title-cell-text">
            <a
              className="title-main"
              href={`/discover/${r.id}`}
              onClick={(e) => {
                e.preventDefault();
                onOpenProduct(r.id, itemIds);
              }}
            >
              {r.title}
            </a>
            <div className="title-badges">
              {r.isNew && (
                <Tag color="green" className="mini-tag">
                  新品
                </Tag>
              )}
              <span className="muted" style={{ fontSize: 11.5 }}>
                ID: {r.externalId}
              </span>
            </div>
          </div>
        </div>
      ),
    },
    {
      title: '类目',
      key: 'category',
      width: 112,
      render: (_, r) => {
        const cat = r.category || '未分类';
        const tone = getCategoryTone(cat);
        return (
          <span
            className="cat-pill-btn is-compact"
            style={{
              backgroundColor: tone.bg,
              borderColor: tone.border,
              color: tone.text,
              cursor: 'default',
            }}
          >
            <span className="cat-dot" style={{ background: tone.dot }} />
            <span className="cat-pill-text">{cat}</span>
          </span>
        );
      },
    },
    {
      title: '价格',
      key: 'price',
      width: 100,
      align: 'right',
      render: (_, r) => (r.price != null ? <span className="num-strong">{fmtMoney(r.price, r.currency)}</span> : <span className="muted">—</span>),
    },
    {
      title: '近7天销量',
      key: 'sales7d',
      width: 108,
      align: 'right',
      render: (_, r) => <Sales7dValue sales7d={r.sales7d} sold={r.sold} />,
    },
    {
      title: '评分 / 评论',
      key: 'rating',
      width: 105,
      render: (_, r) => (
        <div>
          {r.rating != null ? (
            <span className="rating">
              <StarFilled /> {fmtRating(r.rating)}
            </span>
          ) : (
            <span className="muted">—</span>
          )}
          <div className="cell-sub">{r.reviews != null ? `${fmtInt(r.reviews)} 条` : '—'}</div>
        </div>
      ),
    },
    {
      title: '潜力分',
      dataIndex: 'score',
      width: 72,
      align: 'center',
      render: (s: number) => <span className={`score score-${s >= 70 ? 'high' : s >= 50 ? 'mid' : 'low'}`}>{Math.round(s)}</span>,
    },
  ];

  return (
    <Drawer
      open={target != null}
      onClose={onClose}
      width={880}
      title={
        target ? (
          <Space size={8} wrap>
            <PlatformTag platform={target.platform} site={target.site} />
            {target.shopTag && (
              <Tag color={getShopTagColor(target.shopTag)} style={{ margin: 0 }}>
                {target.shopTag}
              </Tag>
            )}
            {target.excludeFromDiscover && (
              <Tag color="gold" icon={<EyeInvisibleOutlined />} style={{ margin: 0 }}>
                已隔离选品库
              </Tag>
            )}
            <span>{target.title}</span>
          </Space>
        ) : (
          '店铺商品明细'
        )
      }
      extra={
        target && (
          <Space size={8} wrap>
            {target.url && (
              <Tooltip title="通过匹配站点的纯净反指纹窗口打开该卖家店铺主页核验真实在售库存">
                <Button
                  size="small"
                  icon={<SafetyCertificateOutlined />}
                  loading={openClean.isPending}
                  onClick={openShopClean}
                >
                  纯净窗进店核验
                </Button>
              </Tooltip>
            )}
            {target.url && (
              <Button size="small" icon={<ExportOutlined />} href={target.url} target="_blank" rel="noreferrer">
                原店主页
              </Button>
            )}
            {!target.excludeFromDiscover && (
              <Button
                size="small"
                type="primary"
                ghost
                onClick={() => {
                  onClose();
                  navigate(discoverUrl);
                }}
              >
                在选品库筛选
              </Button>
            )}
          </Space>
        )
      }
    >
      {target?.excludeFromDiscover && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="该店铺已开启「不进入选品库」隔离，商品不会混入公共选品库与 AI 选品池，可在此独立查看全店动销与上新。"
        />
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <Segmented<DrawerFilterMode>
          value={mode}
          onChange={(v) => {
            setMode(v);
            setPage(1);
          }}
          options={[
            { value: 'all', label: `全部在售 ${products.data?.counts.all != null ? `(${products.data.counts.all})` : ''}` },
            { value: 'new', label: `近期新品 ${products.data?.counts.new != null ? `(${products.data.counts.new})` : ''}` },
            { value: 'top', icon: <FireOutlined />, label: '高潜爆款' },
          ]}
        />
        <span className="muted" style={{ fontSize: 12.5 }}>
          点击任意商品可查看历史曲线、毛利测算与 AI 同款深挖
        </span>
      </div>

      <Table<ProductRow>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={items}
        loading={products.isFetching}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: mode === 'new' ? '该店铺近期暂无新上架动销款' : '暂未抓取到该店铺在售商品' }}
        pagination={{
          current: page,
          pageSize: 20,
          total: products.data?.total ?? 0,
          showSizeChanger: false,
          showTotal: (t) => `共 ${fmtInt(t)} 款`,
          onChange: (p) => setPage(p),
        }}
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
    </Drawer>
  );
}

function ShopTagPopover({
  shop,
  existingTags,
  onSave,
  saving,
}: {
  shop: ShopSummary;
  existingTags: string[];
  onSave: (patch: { shopTag: string | null; excludeFromDiscover: boolean }) => Promise<void>;
  saving: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tagInput, setTagInput] = useState(shop.shopTag ?? '竞品');
  const [excluded, setExcluded] = useState(Boolean(shop.excludeFromDiscover));

  useEffect(() => {
    if (open) {
      setTagInput(shop.shopTag ?? '竞品');
      setExcluded(Boolean(shop.excludeFromDiscover));
    }
  }, [open, shop.shopTag, shop.excludeFromDiscover]);

  const quickTags = useMemo(
    () => Array.from(new Set([...PRESET_SHOP_TAGS, ...existingTags])),
    [existingTags],
  );

  const handleSave = async () => {
    await onSave({
      shopTag: tagInput.trim() || '竞品',
      excludeFromDiscover: excluded,
    });
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      title="店铺分类标签与选品库隔离"
      content={
        <div style={{ width: 280 }}>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 6 }}>快捷选择标签（或下方输入自定义标签）</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
            {quickTags.map((t) => {
              const active = tagInput.trim() === t;
              return (
                <Tag
                  key={t}
                  color={active ? getShopTagColor(t) : undefined}
                  style={{ cursor: 'pointer', margin: 0, fontWeight: active ? 600 : 400 }}
                  onClick={() => {
                    setTagInput(t);
                    if (DEFAULT_EXCLUDED_SHOP_TAGS.includes(t)) setExcluded(true);
                    else if (t === '竞品') setExcluded(false);
                  }}
                >
                  {t}
                </Tag>
              );
            })}
          </div>
          <Input
            size="small"
            maxLength={30}
            value={tagInput}
            onChange={(e) => setTagInput(e.target.value)}
            placeholder="输入自定义标签，如：自营 / 福建 / 义乌"
            style={{ marginBottom: 12 }}
          />
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '8px 10px',
              background: excluded ? '#fffbeb' : '#f8fafc',
              border: `1px solid ${excluded ? '#fde68a' : '#e2e8f0'}`,
              borderRadius: 6,
              marginBottom: 12,
            }}
          >
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: '#0f172a' }}>不进入选品库</div>
              <div style={{ fontSize: 11.5, color: '#64748b' }}>
                {excluded ? '已与公共选品库隔离' : '商品正常进入选品库'}
              </div>
            </div>
            <Switch size="small" checked={excluded} onChange={setExcluded} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <Button size="small" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button size="small" type="primary" loading={saving} onClick={() => void handleSave()}>
              保存设置
            </Button>
          </div>
        </div>
      }
    >
      <Tooltip title="设置店铺分类标签 / 选品库隔离">
        <Button size="small" type="text" icon={<TagOutlined />} />
      </Tooltip>
    </Popover>
  );
}

function TrackedShopCard({
  shop,
  isAdmin,
  existingTags,
  onInspect,
  onOpenProduct,
  onRunNow,
  onSaveTag,
  running,
  savingTag,
}: {
  shop: ShopSummary;
  isAdmin: boolean;
  existingTags: string[];
  onInspect: (mode: DrawerFilterMode) => void;
  onOpenProduct: (id: number) => void;
  onRunNow: () => void;
  onSaveTag: (patch: { shopTag: string | null; excludeFromDiscover: boolean }) => Promise<void>;
  running: boolean;
  savingTag: boolean;
}) {
  const priceBand =
    shop.minPriceUsd != null && shop.maxPriceUsd != null
      ? shop.minPriceUsd === shop.maxPriceUsd
        ? fmtUsd(shop.minPriceUsd)
        : `${fmtUsd(shop.minPriceUsd)}~${fmtUsd(shop.maxPriceUsd)}`
      : '—';

  const displayTag = shop.shopTag?.trim() || '竞品';

  return (
    <div className="shop-card">
      <div className="shop-card-head">
        <div className="shop-card-title-wrap">
          <div className="shop-card-badges">
            <PlatformTag platform={shop.platform} site={shop.site} />
            <Tag color={getShopTagColor(displayTag)} style={{ margin: 0, fontSize: 11.5, lineHeight: '18px' }}>
              {displayTag}
            </Tag>
            {shop.excludeFromDiscover && (
              <Tooltip title="该店铺已开启「不进入选品库」隔离，商品不会混入公共选品库与 AI 选品池">
                <Tag color="gold" icon={<EyeInvisibleOutlined />} style={{ margin: 0, fontSize: 11.5, lineHeight: '18px' }}>
                  不入选品库
                </Tag>
              </Tooltip>
            )}
            {shop.newCount7d > 0 && <span className="shop-new-pill">近7天上新 +{shop.newCount7d}</span>}
            {!shop.enabled && <Tag style={{ margin: 0 }}>已暂停</Tag>}
          </div>
          <div className="shop-card-name-row">
            <span className="shop-card-name ellipsis" title={shop.name}>
              {shop.name}
            </span>
            <Tooltip title="打开原平台店铺页">
              <a className="shop-ext-link" href={shop.url} target="_blank" rel="noreferrer">
                <ExportOutlined />
              </a>
            </Tooltip>
          </div>
          <ShopCategoryPills categories={shop.topCategories} max={3} />
        </div>

        {isAdmin && (
          <Space size={2}>
            <ShopTagPopover shop={shop} existingTags={existingTags} onSave={onSaveTag} saving={savingTag} />
            <Tooltip title="立即抓取最新全店商品">
              <Button
                size="small"
                type="text"
                icon={<SyncOutlined spin={running || shop.lastRunStatus === 'leased'} />}
                loading={running}
                onClick={onRunNow}
              />
            </Tooltip>
          </Space>
        )}
      </div>

      <div className="shop-kpis">
        <div className="shop-kpi">
          <span className="shop-kpi-label">在售动销款</span>
          <span className="shop-kpi-val">{fmtInt(shop.productCount)}</span>
        </div>
        <div className="shop-kpi">
          <span className="shop-kpi-label">近7天估销</span>
          <span className="shop-kpi-val">{shop.totalSales7d > 0 ? fmtInt(shop.totalSales7d) : '—'}</span>
        </div>
        <div className="shop-kpi">
          <span className="shop-kpi-label">主力价格带</span>
          <span className="shop-kpi-val shop-kpi-price">{priceBand}</span>
        </div>
        <div className="shop-kpi">
          <span className="shop-kpi-label">店铺均分</span>
          <span className="shop-kpi-val">
            {shop.avgRating != null ? (
              <span className="rating">
                <StarFilled /> {fmtRating(shop.avgRating)}
              </span>
            ) : (
              '—'
            )}
          </span>
        </div>
      </div>

      {shop.previewItems.length > 0 ? (
        <div className="shop-preview-strip">
          {shop.previewItems.map((item) => (
            <Tooltip key={item.id} title={`${item.title}${item.priceUsd != null ? ` · ${fmtUsd(item.priceUsd)}` : ''}`}>
              <div className="shop-preview-item" onClick={() => onOpenProduct(item.id)}>
                <ProductThumb src={item.image} size={64} />
                {item.priceUsd != null && <span className="shop-preview-price">{fmtUsd(item.priceUsd)}</span>}
                {item.isNew && <span className="shop-preview-new">新</span>}
              </div>
            </Tooltip>
          ))}
        </div>
      ) : (
        <div className="shop-preview-empty">
          {shop.lastRunStatus === 'leased' ? (
            <span>正在抓取全店商品中，稍候自动刷新…</span>
          ) : shop.lastRunStatus ? (
            <Space size={6}>
              <RunStatusTag status={shop.lastRunStatus} />
              <span>等待下一轮巡检或手动重抓</span>
            </Space>
          ) : (
            <span>待执行首次全店抓取</span>
          )}
        </div>
      )}

      <div className="shop-card-foot">
        <span className="muted" style={{ fontSize: 12 }}>
          {shop.lastSyncedAt ? (
            <>
              更新于 <TimeAgo iso={shop.lastSyncedAt} />
            </>
          ) : (
            `每 ${shop.intervalHours}h 巡检`
          )}
        </span>
        <Space size={6}>
          <Button size="small" onClick={() => onInspect('new')}>
            上新 ({shop.newCount7d})
          </Button>
          <Button size="small" type="primary" ghost onClick={() => onInspect('all')}>
            全店商品
          </Button>
        </Space>
      </div>
    </div>
  );
}

export function ShopsPage() {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const shopsQ = useShops(8_000);
  const runNow = useRunTrackNow();
  const updateTrack = useUpdateTrack();
  const [searchParams, setSearchParams] = useSearchParams();

  const [tab, setTab] = useState<ShopTab>('tracked');
  const [platform, setPlatform] = useState<Platform | undefined>(undefined);
  const [categoryFilter, setCategoryFilter] = useState<string | undefined>(undefined);
  const [tagFilter, setTagFilter] = useState<string | undefined>(undefined);
  const [isolationFilter, setIsolationFilter] = useState<IsolationFilter>('all');
  const [sortBy, setSortBy] = useState<ShopSortKey>('sales7d');
  const [keyword, setKeyword] = useState('');
  const [addSeed, setAddSeed] = useState<QuickShopSeed | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [drawerTarget, setDrawerTarget] = useState<StoreTarget | null>(null);
  const [activeProductId, setActiveProductId] = useState<number | null>(null);
  const [activeProductIds, setActiveProductIds] = useState<number[] | undefined>(undefined);

  const trackedAll = shopsQ.data?.tracked ?? [];
  const discoveredAll = shopsQ.data?.discovered ?? [];

  // 支持从采集调度页点击「已采商品」直接打开指定店铺抽屉（尤其是已隔离选品库的店铺）
  useEffect(() => {
    const shopIdParam = searchParams.get('shopId');
    if (!shopIdParam || trackedAll.length === 0) return;
    const id = Number(shopIdParam);
    const found = trackedAll.find((s) => s.trackId === id);
    if (found) {
      setTab('tracked');
      setDrawerTarget({
        title: found.name,
        platform: found.platform,
        site: found.site,
        url: found.url,
        trackId: found.trackId,
        shopTag: found.shopTag,
        excludeFromDiscover: found.excludeFromDiscover,
        initialMode: 'all',
      });
      const next = new URLSearchParams(searchParams);
      next.delete('shopId');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams, trackedAll]);

  const shopTagSummary = useMemo(() => {
    const counts = new Map<string, number>();
    let excludedCount = 0;
    let includedCount = 0;
    for (const s of trackedAll) {
      const tag = s.shopTag?.trim() || '竞品';
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (s.excludeFromDiscover) excludedCount++;
      else includedCount++;
    }
    const presetOrder = new Map<string, number>(PRESET_SHOP_TAGS.map((t, i) => [t, i]));
    const tags = [...counts.entries()].sort((a, b) => {
      const oa = presetOrder.get(a[0]) ?? 100;
      const ob = presetOrder.get(b[0]) ?? 100;
      if (oa !== ob) return oa - ob;
      return b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN');
    });
    return { tags, allTagNames: tags.map(([t]) => t), excludedCount, includedCount };
  }, [trackedAll]);

  const categoryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of [...trackedAll, ...discoveredAll]) {
      for (const c of s.topCategories ?? []) {
        counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([name, cnt]) => ({ value: name, label: `${name} (${cnt})` }));
  }, [trackedAll, discoveredAll]);

  // 如果还没有添加过重点跟踪店铺但库里已有活跃卖家，首次默认留在 tracked 并提供一键切换或引导
  const qLower = keyword.trim().toLowerCase();

  const tracked = useMemo(() => {
    const filtered = trackedAll.filter((s) => {
      if (platform && s.platform !== platform) return false;
      if (categoryFilter && !(s.topCategories ?? []).some((c) => c.name === categoryFilter)) return false;
      const effectiveTag = s.shopTag?.trim() || '竞品';
      if (tagFilter && effectiveTag !== tagFilter) return false;
      if (isolationFilter === 'excluded' && !s.excludeFromDiscover) return false;
      if (isolationFilter === 'included' && s.excludeFromDiscover) return false;
      if (qLower && !s.name.toLowerCase().includes(qLower) && !(s.shopKey ?? '').toLowerCase().includes(qLower) && !effectiveTag.toLowerCase().includes(qLower)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === 'products') return b.productCount - a.productCount || b.totalSales7d - a.totalSales7d;
      if (sortBy === 'newCount') return b.newCount7d - a.newCount7d || b.totalSales7d - a.totalSales7d;
      if (sortBy === 'rating') return (b.avgRating ?? -1) - (a.avgRating ?? -1) || b.totalSales7d - a.totalSales7d;
      return b.totalSales7d - a.totalSales7d || b.productCount - a.productCount;
    });
  }, [trackedAll, platform, categoryFilter, tagFilter, isolationFilter, sortBy, qLower]);

  const discovered = useMemo(() => {
    const filtered = discoveredAll.filter((s) => {
      if (platform && s.platform !== platform) return false;
      if (categoryFilter && !(s.topCategories ?? []).some((c) => c.name === categoryFilter)) return false;
      if (qLower && !s.shopName.toLowerCase().includes(qLower) && !(s.shopId ?? '').toLowerCase().includes(qLower)) return false;
      return true;
    });
    return [...filtered].sort((a, b) => {
      if (sortBy === 'products') return b.productCount - a.productCount || b.totalSales7d - a.totalSales7d;
      if (sortBy === 'newCount') return new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime();
      if (sortBy === 'rating') return (b.avgRating ?? -1) - (a.avgRating ?? -1) || b.totalSales7d - a.totalSales7d;
      return b.totalSales7d - a.totalSales7d || b.productCount - a.productCount;
    });
  }, [discoveredAll, platform, categoryFilter, sortBy, qLower]);

  const openAddModal = (seed?: QuickShopSeed) => {
    setAddSeed(seed ?? null);
    setAddOpen(true);
  };

  const discoveredColumns: TableColumnsType<DiscoveredShop> = [
    {
      title: '卖家 / 店铺',
      key: 'shopName',
      width: 200,
      render: (_, d) => (
        <div>
          <span style={{ fontWeight: 600, color: '#0f172a' }}>{d.shopName}</span>
          {d.shopId && d.shopId.toLowerCase() !== d.shopName.toLowerCase() && (
            <div className="cell-sub">
              ID: <code className="raw">{d.shopId}</code>
            </div>
          )}
        </div>
      ),
    },
    {
      title: '平台 · 模式',
      key: 'platform',
      width: 150,
      render: (_, d) => (
        <Space size={6}>
          <PlatformTag platform={d.platform} site={d.site} />
          {d.sellerType && <span className="muted" style={{ fontSize: 12 }}>{SELLER_TYPE_LABELS[d.sellerType]}</span>}
        </Space>
      ),
    },
    {
      title: '主营类目',
      key: 'topCategories',
      width: 190,
      render: (_, d) =>
        d.topCategories && d.topCategories.length > 0 ? (
          <ShopCategoryPills categories={d.topCategories} max={3} />
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      title: '入榜款数',
      dataIndex: 'productCount',
      width: 100,
      align: 'right',
      sorter: (a, b) => a.productCount - b.productCount,
      render: (v: number) => <span className="num-strong">{fmtInt(v)}</span>,
    },
    {
      title: '近7天销量',
      dataIndex: 'totalSales7d',
      width: 120,
      align: 'right',
      sorter: (a, b) => a.totalSales7d - b.totalSales7d,
      render: (v: number) => (v > 0 ? <span className="num-strong">{fmtInt(v)}</span> : <span className="muted">—</span>),
    },
    {
      title: '均价',
      dataIndex: 'avgPriceUsd',
      width: 100,
      align: 'right',
      sorter: (a, b) => (a.avgPriceUsd ?? -1) - (b.avgPriceUsd ?? -1),
      render: (v: number | null) => (v != null ? fmtUsd(v) : <span className="muted">—</span>),
    },
    {
      title: '均分',
      dataIndex: 'avgRating',
      width: 95,
      sorter: (a, b) => (a.avgRating ?? -1) - (b.avgRating ?? -1),
      render: (v: number | null) =>
        v != null ? (
          <span className="rating">
            <StarFilled /> {fmtRating(v)}
          </span>
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      title: '最近活跃',
      dataIndex: 'lastSeenAt',
      width: 110,
      sorter: (a, b) => new Date(a.lastSeenAt).getTime() - new Date(b.lastSeenAt).getTime(),
      render: (v: string) => <TimeAgo iso={v} />,
    },
    {
      title: '操作',
      key: 'actions',
      width: isAdmin ? 195 : 105,
      fixed: 'right',
      render: (_, d) => (
        <Space size={6}>
          <Button
            size="small"
            onClick={() =>
              setDrawerTarget({
                title: d.shopName,
                platform: d.platform,
                site: d.site,
                trackId: d.trackedTrackId ?? undefined,
                shopName: d.shopName,
                initialMode: 'all',
              })
            }
          >
            看商品
          </Button>
          {isAdmin &&
            (d.trackedTrackId ? (
              <Tag color="blue" style={{ margin: 0 }}>
                已在跟踪
              </Tag>
            ) : (
              <Button
                size="small"
                type="primary"
                ghost
                icon={<PlusOutlined />}
                onClick={() =>
                  openAddModal({
                    platform: d.platform,
                    site: d.site,
                    name: d.shopName,
                    rawInput: d.shopId || d.shopName,
                  })
                }
              >
                跟踪全店
              </Button>
            ))}
        </Space>
      ),
    },
  ];

  return (
    <div className="page">
      <Card className="filter-card" styles={{ body: { padding: '14px 16px' } }}>
        <div className="toolbar" style={{ paddingBottom: 0, marginBottom: 0, borderBottom: 'none' }}>
          <Space size={10} wrap>
            <Segmented<ShopTab>
              value={tab}
              onChange={setTab}
              options={[
                {
                  value: 'tracked',
                  label: (
                    <span className="view-option">
                      <ShopOutlined />
                      <span>重点跟踪店铺</span>
                      <span className="view-count">{trackedAll.length}</span>
                    </span>
                  ),
                },
                {
                  value: 'discovered',
                  label: (
                    <span className="view-option">
                      <span>榜单活跃卖家</span>
                      <span className="view-count">{discoveredAll.length}</span>
                    </span>
                  ),
                },
              ]}
            />
            <Select
              allowClear
              placeholder="全部平台"
              value={platform}
              style={{ width: 112 }}
              options={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] }))}
              onChange={(v) => setPlatform(v)}
            />
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="全部类目"
              value={categoryFilter}
              style={{ width: 142 }}
              options={categoryOptions}
              onChange={(v) => setCategoryFilter(v)}
            />
            <Select<ShopSortKey>
              value={sortBy}
              style={{ width: 132 }}
              onChange={setSortBy}
              options={[
                { value: 'sales7d', label: '按近7天销量' },
                { value: 'products', label: '按入榜款数' },
                { value: 'newCount', label: tab === 'tracked' ? '按近7天上新' : '按最近活跃' },
                { value: 'rating', label: '按均分' },
              ]}
            />
            <Input.Search
              allowClear
              placeholder="搜店铺名或卖家 ID"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              style={{ width: 196 }}
            />
          </Space>

          <Space size={8}>
            <Tooltip title="刷新店铺数据">
              <Button icon={<ReloadOutlined />} onClick={() => void shopsQ.refetch()} loading={shopsQ.isFetching} />
            </Tooltip>
            {isAdmin && (
              <Button type="primary" icon={<PlusOutlined />} onClick={() => openAddModal(tagFilter ? { shopTag: tagFilter } : undefined)}>
                添加跟踪店铺
              </Button>
            )}
          </Space>
        </div>

        {tab === 'tracked' && trackedAll.length > 0 && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
              marginTop: 12,
              paddingTop: 12,
              borderTop: '1px solid #f1f5f9',
            }}
          >
            <Space size={6} wrap>
              <span className="muted" style={{ fontSize: 12.5, marginRight: 2 }}>
                <TagOutlined /> 店铺标签：
              </span>
              <Tag.CheckableTag
                checked={!tagFilter}
                onChange={() => setTagFilter(undefined)}
                style={{ border: '1px solid #e2e8f0', borderRadius: 999, padding: '1px 10px' }}
              >
                全部 ({trackedAll.length})
              </Tag.CheckableTag>
              {shopTagSummary.tags.map(([tag, cnt]) => {
                const active = tagFilter === tag;
                return (
                  <Tag
                    key={tag}
                    color={active ? getShopTagColor(tag) : undefined}
                    style={{
                      cursor: 'pointer',
                      borderRadius: 999,
                      padding: '1px 10px',
                      margin: 0,
                      fontWeight: active ? 600 : 400,
                    }}
                    onClick={() => setTagFilter(active ? undefined : tag)}
                  >
                    {tag} ({cnt})
                  </Tag>
                );
              })}
            </Space>

            <Segmented<IsolationFilter>
              size="small"
              value={isolationFilter}
              onChange={setIsolationFilter}
              options={[
                { value: 'all', label: '全部状态' },
                { value: 'excluded', label: `已隔离选品库 (${shopTagSummary.excludedCount})` },
                { value: 'included', label: `入选品库 (${shopTagSummary.includedCount})` },
              ]}
            />
          </div>
        )}
      </Card>

      {tab === 'tracked' ? (
        <Spin spinning={shopsQ.isPending}>
          {tracked.length === 0 && !shopsQ.isPending ? (
            <Card>
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <div>
                    <div style={{ fontWeight: 500, color: '#0f172a', marginBottom: 4 }}>
                      {trackedAll.length === 0 ? '暂未添加重点跟踪店铺' : '没有符合当前筛选的跟踪店铺'}
                    </div>
                    <div className="muted">
                      支持 Temu、Walmart、eBay、美客多、亚马逊五大平台全店商品监控，可按标签分类并独立控制是否进入公共选品库
                    </div>
                  </div>
                }
              >
                <Space>
                  {(tagFilter || isolationFilter !== 'all' || platform || categoryFilter || keyword) && (
                    <Button
                      onClick={() => {
                        setTagFilter(undefined);
                        setIsolationFilter('all');
                        setPlatform(undefined);
                        setCategoryFilter(undefined);
                        setKeyword('');
                      }}
                    >
                      重置筛选
                    </Button>
                  )}
                  {discoveredAll.length > 0 && (
                    <Button onClick={() => setTab('discovered')}>浏览已发现的 {discoveredAll.length} 家活跃卖家</Button>
                  )}
                  {isAdmin && (
                    <Button type="primary" icon={<PlusOutlined />} onClick={() => openAddModal()}>
                      添加跟踪店铺
                    </Button>
                  )}
                </Space>
              </Empty>
            </Card>
          ) : (
            <div className="shop-grid">
              {tracked.map((shop) => (
                <TrackedShopCard
                  key={shop.trackId}
                  shop={shop}
                  isAdmin={isAdmin}
                  existingTags={shopTagSummary.allTagNames}
                  running={runNow.isPending && runNow.variables === shop.trackId}
                  savingTag={updateTrack.isPending && updateTrack.variables?.id === shop.trackId}
                  onInspect={(mode) =>
                    setDrawerTarget({
                      title: shop.name,
                      platform: shop.platform,
                      site: shop.site,
                      url: shop.url,
                      trackId: shop.trackId,
                      shopTag: shop.shopTag,
                      excludeFromDiscover: shop.excludeFromDiscover,
                      initialMode: mode,
                    })
                  }
                  onOpenProduct={(id) => {
                    setActiveProductIds(shop.previewItems.map((it) => it.id));
                    setActiveProductId(id);
                  }}
                  onRunNow={() =>
                    runNow.mutate(shop.trackId, {
                      onSuccess: () => notify.info(`已启动「${shop.name}」全店抓取，正在实时反馈进度…`),
                    })
                  }
                  onSaveTag={async (patch) => {
                    await updateTrack.mutateAsync({ id: shop.trackId, body: patch });
                    notify.success(
                      `已更新「${shop.name}」标签为「${patch.shopTag || '竞品'}」· ${
                        patch.excludeFromDiscover ? '已与公共选品库隔离' : '已纳入公共选品库'
                      }`,
                    );
                  }}
                />
              ))}
            </div>
          )}
        </Spin>
      ) : (
        <Card className="table-card" styles={{ body: { padding: 0 } }}>
          <Table<DiscoveredShop>
            rowKey={(d) => `${d.platform}:${d.site}:${d.shopName}`}
            size="middle"
            columns={discoveredColumns}
            dataSource={discovered}
            loading={shopsQ.isPending}
            scroll={{ x: 'max-content' }}
            pagination={{ pageSize: 20, hideOnSinglePage: true, showTotal: (t) => `共发现 ${fmtInt(t)} 家卖家` }}
            locale={{ emptyText: '当前采集商品中暂无第三方卖家信息' }}
          />
        </Card>
      )}

      {isAdmin && (
        <QuickAddShopModal
          open={addOpen}
          seed={addSeed}
          existingTags={shopTagSummary.allTagNames}
          onClose={() => setAddOpen(false)}
        />
      )}
      <StoreInventoryDrawer
        target={drawerTarget}
        onClose={() => setDrawerTarget(null)}
        onOpenProduct={(id, ids) => {
          setActiveProductIds(ids);
          setActiveProductId(id);
        }}
      />
      <ProductDrawer
        productId={activeProductId}
        productIds={activeProductIds}
        onNavigate={(id) => setActiveProductId(id)}
        onClose={() => setActiveProductId(null)}
      />
    </div>
  );
}
