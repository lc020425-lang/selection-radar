import {
  ClearOutlined,
  DesktopOutlined,
  DownOutlined,
  ExportOutlined,
  GlobalOutlined,
  LeftOutlined,
  ReloadOutlined,
  RightOutlined,
  RollbackOutlined,
  SafetyCertificateOutlined,
  ShopOutlined,
  StarFilled,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { DailyPoint, ObservationRow, ProductDetail, RankPoint, WatchLevel } from '@radar/contracts';
import { SELLER_TYPE_LABELS } from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Radio,
  Result,
  Select,
  Skeleton,
  Space,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import type { EChartsCoreOption } from 'echarts/core';
import type { ReactNode } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { isApiError } from '../api/client';
import {
  useApplyAiCost,
  useCategories,
  useMe,
  useOpenCleanViewer,
  useProduct,
  useProductAi,
  useResearchProductAi,
  useUpdateProduct,
  useUpdateProductsCategory,
} from '../api/hooks';
import { CategoryPopover } from '../components/CategoryPopover';
import { Chart } from '../components/Chart';
import { ProductThumb, TimeAgo } from '../components/common';
import { InteractiveBrowserModal } from '../components/InteractiveBrowserModal';
import { PlatformTag } from '../components/PlatformTag';
import { PrecisionNumber, Sales7dValue, SoldTotalValue } from '../components/PrecisionValue';
import { RankCell } from '../components/RankCell';
import {
  DASH,
  fmtCny,
  fmtDate,
  fmtDateTime,
  fmtFullTime,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtRating,
  fmtUsd,
} from '../lib/format';
import { CATEGORY_SOURCE_LABELS, SOURCE_LABELS, STANDARD_CATEGORY_FALLBACK, WATCH_LABELS } from '../lib/labels';
import { notify } from '../lib/notify';

const PRIMARY = '#2563eb';

// ---------------------------------------------------------------- 图表

function salesOption(daily: DailyPoint[]): EChartsCoreOption {
  const days = daily.map((d) => d.day.slice(5));
  const bars = daily.map((d) => {
    if (d.dailySold == null) return { value: null };
    if (d.dailyPrecision === 'interpolated') {
      return {
        value: d.dailySold,
        itemStyle: { color: 'rgba(37,99,235,0.18)', borderColor: PRIMARY, borderType: 'dashed', borderWidth: 1 },
      };
    }
    if (d.dailyPrecision === 'approx') return { value: d.dailySold, itemStyle: { color: 'rgba(37,99,235,0.6)' } };
    return { value: d.dailySold, itemStyle: { color: PRIMARY } };
  });
  return {
    grid: { left: 48, right: 56, top: 36, bottom: 28 },
    legend: { top: 0, data: ['日销量', '评论数'] },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      formatter: (params: unknown) => {
        const list = params as Array<{ dataIndex: number }>;
        const i = list[0]?.dataIndex ?? 0;
        const d = daily[i];
        if (!d) return '';
        const precision =
          d.dailyPrecision === 'interpolated' ? '（补齐：按前后两次差值均摊）' : d.dailyPrecision === 'approx' ? '（约数）' : '';
        const lines = [
          `<b>${d.day}</b>`,
          `日销量：${d.dailySold == null ? DASH : (d.dailyPrecision === 'approx' ? '约 ' : '') + fmtInt(d.dailySold)}${precision}`,
          `累计销量：${fmtInt(d.soldTotal)}`,
          `评论数：${fmtInt(d.reviews)}${d.dailyReviews ? `（+${fmtInt(d.dailyReviews)}）` : ''}`,
        ];
        if (d.rating != null) lines.push(`评分：${fmtRating(d.rating)}`);
        if (d.priceUsd != null) lines.push(`价格：${fmtUsd(d.priceUsd)}`);
        return lines.join('<br/>');
      },
    },
    xAxis: { type: 'category', data: days, axisTick: { alignWithLabel: true } },
    yAxis: [
      { type: 'value', name: '日销量', minInterval: 1, splitLine: { lineStyle: { color: '#eef1f6' } } },
      { type: 'value', name: '评论数', minInterval: 1, splitLine: { show: false } },
    ],
    series: [
      { name: '日销量', type: 'bar', data: bars, barMaxWidth: 18, itemStyle: { color: PRIMARY } },
      {
        name: '评论数',
        type: 'line',
        yAxisIndex: 1,
        data: daily.map((d) => d.reviews),
        connectNulls: true,
        smooth: true,
        symbolSize: 5,
        itemStyle: { color: '#f59e0b' },
      },
    ],
  };
}

const RANK_COLORS = ['#2563eb', '#16a34a', '#db2777', '#f59e0b', '#7c3aed', '#0891b2'];

function rankOption(ranks: RankPoint[]): EChartsCoreOption {
  const days = [...new Set(ranks.map((r) => r.day))].sort();
  const tracks = new Map<number, { name: string; byDay: Map<string, RankPoint> }>();
  for (const r of ranks) {
    let t = tracks.get(r.trackId);
    if (!t) {
      t = { name: r.trackName, byDay: new Map() };
      tracks.set(r.trackId, t);
    }
    t.byDay.set(r.day, r);
  }
  const series = [...tracks.values()].map((t, i) => ({
    name: t.name,
    type: 'line',
    connectNulls: true,
    symbolSize: 6,
    itemStyle: { color: RANK_COLORS[i % RANK_COLORS.length] },
    data: days.map((d) => t.byDay.get(d)?.rank ?? null),
  }));
  return {
    grid: { left: 48, right: 24, top: 36, bottom: 28 },
    legend: { top: 0, type: 'scroll' },
    tooltip: {
      trigger: 'axis',
      formatter: (params: unknown) => {
        const list = params as Array<{ dataIndex: number; seriesName: string; value: number | null; marker: string }>;
        const day = days[list[0]?.dataIndex ?? 0] ?? '';
        const rows = list
          .filter((p) => p.value != null)
          .map((p) => {
            const t = [...tracks.values()].find((x) => x.name === p.seriesName);
            const point = t?.byDay.get(day);
            const natural =
              point?.naturalRank != null && point.naturalRank !== point.rank ? `（自然 #${point.naturalRank}）` : '';
            return `${p.marker}${p.seriesName}：#${p.value}${natural}`;
          });
        return [`<b>${day}</b>`, ...rows].join('<br/>');
      },
    },
    xAxis: { type: 'category', data: days.map((d) => d.slice(5)), boundaryGap: false },
    yAxis: { type: 'value', name: '名次', inverse: true, min: 1, minInterval: 1, splitLine: { lineStyle: { color: '#eef1f6' } } },
    series,
  };
}

// ---------------------------------------------------------------- 观测记录

const obsColumns: TableColumnsType<ObservationRow> = [
  {
    title: '时间',
    dataIndex: 'observedAt',
    width: 96,
    render: (v: string) => <Tooltip title={fmtFullTime(v)}>{fmtDateTime(v)}</Tooltip>,
  },
  {
    title: '来源',
    dataIndex: 'source',
    width: 92,
    render: (v: ObservationRow['source'], row) => (
      <Tooltip title={row.pageUrl ?? undefined}>
        <span>{SOURCE_LABELS[v] ?? v}</span>
      </Tooltip>
    ),
  },
  { title: '深度', dataIndex: 'depth', width: 56, render: (v: string) => (v === 'detail' ? '详情' : '列表') },
  {
    title: '位置',
    key: 'pos',
    width: 92,
    render: (_, row) =>
      row.page != null ? (
        <span>
          第 {row.page} 页{row.index != null ? ` · #${row.index + 1}` : ''}
        </span>
      ) : (
        <span className="muted">非榜单</span>
      ),
  },
  {
    title: '广告',
    dataIndex: 'sponsored',
    width: 52,
    render: (v: boolean) => (v ? <Tag color="orange" className="mini-tag">广告</Tag> : <span className="muted">—</span>),
  },
  { title: '价格', key: 'price', width: 88, align: 'right', render: (_, row) => fmtMoney(row.price, row.currency) },
  {
    title: '销量（原文 → 解析）',
    key: 'sold',
    width: 148,
    render: (_, row) =>
      row.soldRaw || row.sold != null ? (
        <span>
          {row.soldRaw ? <code className="raw">{row.soldRaw}</code> : null}
          {row.sold != null && (
            <>
              {' → '}
              <PrecisionNumber value={row.sold} precision={row.soldPrecision} />
            </>
          )}
        </span>
      ) : (
        <span className="muted">—</span>
      ),
  },
  { title: '评论', dataIndex: 'reviews', width: 68, align: 'right', render: (v: number | null) => fmtInt(v) },
  { title: '评分', dataIndex: 'rating', width: 56, align: 'right', render: (v: number | null) => fmtRating(v) },
];

// ---------------------------------------------------------------- 试算与备注

interface CostForm {
  supplyCostCny: number | null;
  shippingCostCny: number | null;
  feeRatePct: number | null;
}

function NotesPanel({ detail }: { detail: ProductDetail }) {
  const me = useMe();
  const isAdmin = me.data?.role === 'admin';
  const { product, note, marginRate } = detail;
  const update = useUpdateProduct(product.id);
  const [costForm] = Form.useForm<CostForm>();
  const [noteForm] = Form.useForm<{ note: string; tags: string[] }>();
  const [titleForm] = Form.useForm<{ titleZh: string }>();

  const watchedSupply = Form.useWatch('supplyCostCny', costForm);
  const watchedShipping = Form.useWatch('shippingCostCny', costForm);
  const watchedFeePct = Form.useWatch('feeRatePct', costForm);

  useEffect(() => {
    costForm.setFieldsValue({
      supplyCostCny: note.supplyCostCny,
      shippingCostCny: note.shippingCostCny,
      feeRatePct: note.feeRate != null ? Math.round(note.feeRate * 1000) / 10 : null,
    });
    noteForm.setFieldsValue({ note: note.note ?? '', tags: note.tags });
  }, [note, costForm, noteForm]);
  useEffect(() => {
    titleForm.setFieldsValue({ titleZh: product.title });
  }, [product.title, titleForm]);

  const liveProfit = useMemo(() => {
    const priceCny = product.priceCny;
    const supply = typeof watchedSupply === 'number' && Number.isFinite(watchedSupply) ? watchedSupply : null;
    const shipping = typeof watchedShipping === 'number' && Number.isFinite(watchedShipping) ? watchedShipping : 0;
    const feeRate =
      typeof watchedFeePct === 'number' && Number.isFinite(watchedFeePct) ? watchedFeePct / 100 : 0.15;

    const savedFeePct = note.feeRate != null ? Math.round(note.feeRate * 1000) / 10 : null;
    const isDirty =
      (supply ?? null) !== (note.supplyCostCny ?? null) ||
      ((typeof watchedShipping === 'number' && Number.isFinite(watchedShipping) ? watchedShipping : null) !==
        (note.shippingCostCny ?? null)) ||
      ((typeof watchedFeePct === 'number' && Number.isFinite(watchedFeePct) ? watchedFeePct : null) !== savedFeePct);

    if (priceCny == null || priceCny <= 0) {
      return {
        margin: marginRate,
        netProfitCny: null as number | null,
        netProfitUsd: null as number | null,
        targetSupplyCapCny: null as number | null,
        isDirty,
      };
    }

    const targetSupplyCapCny = Math.max(0, priceCny * (1 - feeRate - 0.25) - shipping);
    if (supply == null) {
      return {
        margin: null as number | null,
        netProfitCny: null as number | null,
        netProfitUsd: null as number | null,
        targetSupplyCapCny,
        isDirty,
      };
    }

    const netProfitCny = priceCny * (1 - feeRate) - supply - shipping;
    const margin = Math.round((netProfitCny / priceCny) * 10_000) / 10_000;
    const usdPerCny = product.priceUsd != null && product.priceUsd > 0 ? product.priceUsd / priceCny : null;
    const netProfitUsd = usdPerCny != null ? netProfitCny * usdPerCny : null;

    return {
      margin,
      netProfitCny,
      netProfitUsd,
      targetSupplyCapCny,
      isDirty,
    };
  }, [product.priceCny, product.priceUsd, marginRate, watchedSupply, watchedShipping, watchedFeePct, note.supplyCostCny, note.shippingCostCny, note.feeRate]);

  const effectiveMargin = liveProfit.margin;
  const marginTone = effectiveMargin == null ? '' : effectiveMargin >= 0.3 ? 'good' : effectiveMargin >= 0.15 ? 'warn' : 'bad';

  return (
    <div className="notes-panel">
      <section className="drawer-section">
        <div className="section-title">成本毛利试算</div>
        <div className="cost-grid">
          <Form<CostForm>
            form={costForm}
            layout="vertical"
            onFinish={(v) =>
              update.mutate(
                {
                  supplyCostCny: v.supplyCostCny ?? null,
                  shippingCostCny: v.shippingCostCny ?? null,
                  feeRate: v.feeRatePct != null ? v.feeRatePct / 100 : null,
                },
                { onSuccess: () => notify.success('成本已保存') },
              )
            }
          >
            <Space wrap align="end">
              <Form.Item name="supplyCostCny" label="拿货成本" style={{ marginBottom: 0 }}>
                <InputNumber min={0} max={1_000_000} prefix="¥" style={{ width: 130 }} placeholder="必填" />
              </Form.Item>
              <Form.Item name="shippingCostCny" label="头程运费" style={{ marginBottom: 0 }}>
                <InputNumber min={0} max={1_000_000} prefix="¥" style={{ width: 130 }} placeholder="可选" />
              </Form.Item>
              <Form.Item
                name="feeRatePct"
                label={
                  <Tooltip title="佣金 + 支付等平台扣点，留空按 15% 计算">
                    <span className="th-help">平台费率</span>
                  </Tooltip>
                }
                style={{ marginBottom: 0 }}
              >
                <InputNumber min={0} max={90} step={0.5} suffix="%" style={{ width: 110 }} placeholder="15" />
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={update.isPending}>
                保存并计算
              </Button>
            </Space>
          </Form>
          <div className={`margin-result ${marginTone}`}>
            <div className="margin-head">
              <span className="margin-label">预估毛利率</span>
              {liveProfit.isDirty && (
                <Tag color="blue" className="mini-tag" style={{ margin: 0 }}>
                  实时预览 · 未保存
                </Tag>
              )}
            </div>
            <div className="margin-value">{effectiveMargin == null ? DASH : fmtPct(effectiveMargin)}</div>
            <div className="margin-metrics">
              <div>
                <span className="muted">单件净利：</span>
                <b>
                  {liveProfit.netProfitCny != null
                    ? `${fmtCny(liveProfit.netProfitCny)}${liveProfit.netProfitUsd != null ? ` / ${fmtUsd(liveProfit.netProfitUsd)}` : ''}`
                    : DASH}
                </b>
              </div>
              <div>
                <span className="muted">25% 目标毛利采购上限：</span>
                <b>{liveProfit.targetSupplyCapCny != null ? fmtCny(liveProfit.targetSupplyCapCny) : DASH}</b>
              </div>
            </div>
            <div className="margin-sub">
              售价折合 {fmtCny(product.priceCny)}
              {effectiveMargin == null && product.priceCny != null && '，输入拿货成本即时测算'}
              {product.priceCny == null && '（缺少价格或汇率）'}
            </div>
          </div>
        </div>
      </section>

      <section className="drawer-section">
        <div className="section-title">备注与标签</div>
        <Form
          form={noteForm}
          layout="vertical"
          onFinish={(v) =>
            update.mutate(
              { note: v.note?.trim() ? v.note.trim() : null, tags: (v.tags ?? []).map((t) => t.trim()).filter(Boolean) },
              { onSuccess: () => notify.success('备注已保存') },
            )
          }
        >
          <Form.Item name="tags" label="标签" style={{ marginBottom: 12 }}>
            <Select mode="tags" open={false} suffixIcon={null} placeholder="输入后回车，例如：厨房、可做改款" tokenSeparators={[',', '，']} maxCount={30} />
          </Form.Item>
          <Form.Item name="note" label="备注" style={{ marginBottom: 12 }}>
            <Input.TextArea rows={4} maxLength={5000} showCount placeholder="供应商链接、改款思路、竞品对比……" />
          </Form.Item>
          <Space>
            <Button type="primary" htmlType="submit" loading={update.isPending}>
              保存备注
            </Button>
            {note.updatedAt && <span className="muted">上次保存 {fmtDateTime(note.updatedAt)}</span>}
          </Space>
        </Form>
      </section>

      {isAdmin && (
        <section className="drawer-section">
          <div className="section-title">
            校正中文标题
            {product.titleState === 'manual' && (
              <Tag color="blue" className="mini-tag" style={{ marginLeft: 8 }}>
                已人工校正
              </Tag>
            )}
          </div>
          <Form
            form={titleForm}
            layout="vertical"
            onFinish={(v) =>
              update.mutate({ titleZh: v.titleZh.trim() }, { onSuccess: () => notify.success('中文标题已更新') })
            }
          >
            <Form.Item
              name="titleZh"
              rules={[{ required: true, whitespace: true, message: '请输入中文标题' }]}
              extra={<span>原文：{product.titleOriginal}</span>}
              style={{ marginBottom: 12 }}
            >
              <Input.TextArea autoSize={{ minRows: 1, maxRows: 4 }} maxLength={1000} />
            </Form.Item>
            <Space>
              <Button htmlType="submit" loading={update.isPending}>
                保存标题
              </Button>
              {product.titleState === 'manual' && (
                <Button
                  icon={<RollbackOutlined />}
                  onClick={() => update.mutate({ titleZh: null }, { onSuccess: () => notify.success('已恢复自动翻译') })}
                  loading={update.isPending}
                >
                  恢复自动翻译
                </Button>
              )}
            </Space>
          </Form>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 抽屉主体

function MetricCard({ label, children, sub }: { label: string; children: ReactNode; sub?: ReactNode }) {
  return (
    <div className="metric-card">
      <div className="metric-label">{label}</div>
      <div className="metric-value">{children}</div>
      {sub && <div className="metric-sub">{sub}</div>}
    </div>
  );
}

function DetailBody({ detail }: { detail: ProductDetail }) {
  const { product: p, note } = detail;
  const update = useUpdateProduct(p.id);
  const categoriesQ = useCategories();
  const updateCat = useUpdateProductsCategory();
  const openClean = useOpenCleanViewer();
  const [previewSessionId, setPreviewSessionId] = useState<string | null>(null);
  const [previewWindowId, setPreviewWindowId] = useState<string | null>(null);
  const salesOpt = useMemo(() => salesOption(detail.daily), [detail.daily]);
  const rankOpt = useMemo(() => rankOption(detail.ranks), [detail.ranks]);
  const hasDaily = detail.daily.some((d) => d.dailySold != null || d.reviews != null);

  const allCategories = categoriesQ.data?.allCategories?.length
    ? categoriesQ.data.allCategories
    : [...STANDARD_CATEGORY_FALLBACK];
  const customCategories = categoriesQ.data?.customCategories ?? [];
  const resolvedCategory = p.category || detail.category || '未分类';
  const resolvedCategorySource = p.categorySource || detail.categorySource || 'uncategorized';
  const resolvedCategoryAuto = p.categoryAuto ?? detail.categoryAuto ?? null;
  const sourceLabel = CATEGORY_SOURCE_LABELS[resolvedCategorySource] ?? resolvedCategorySource;

  const setCategory = (category: string | null) =>
    updateCat.mutate(
      { ids: [p.id], category },
      {
        onSuccess: () =>
          notify.success(category ? `已将商品类目设为「${category}」` : '已恢复自动识别类目'),
      },
    );

  const setWatch = (watch: WatchLevel | null) =>
    update.mutate({ watch }, { onSuccess: () => notify.success(watch ? `已标记为「${WATCH_LABELS[watch]}」` : '已取消标记') });

  const triggerCleanOpen = (targetUrl: string, extra?: { preferEmbedded?: boolean; resetCookies?: boolean }) => {
    if (openClean.isPending) return;
    openClean.mutate(
      {
        url: targetUrl,
        platform: p.platform,
        site: p.site,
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
      },
    );
  };

  return (
    <div className="detail">
      <div className="detail-head">
        <ProductThumb src={p.image} size={112} />
        <div className="detail-head-main">
          <Typography.Title level={4} className="detail-title">
            {p.title}
          </Typography.Title>
          {p.titleOriginal !== p.title && <div className="detail-orig">{p.titleOriginal}</div>}
          <div className="detail-tags">
            <PlatformTag platform={p.platform} site={p.site} />
            <CategoryPopover
              category={resolvedCategory}
              categorySource={resolvedCategorySource}
              categoryAuto={resolvedCategoryAuto}
              allCategories={allCategories}
              customCategories={customCategories}
              loading={updateCat.isPending}
              onAssign={setCategory}
              compact
            />
            {p.isNew && <Tag color="green">新品</Tag>}
            {p.sellerType && <Tag color={p.sellerType === 'platform' ? 'purple' : undefined}>{SELLER_TYPE_LABELS[p.sellerType]}</Tag>}
            {p.shopName ? <Tag>店铺：{p.shopName}</Tag> : p.shopId ? <Tag>店铺 #{p.shopId}</Tag> : null}
            {p.badges.slice(0, 5).map((b) => (
              <Tag key={b} color="gold">
                {b}
              </Tag>
            ))}
            {p.tags.map((t) => (
              <Tag key={`t-${t}`} color="blue">
                #{t}
              </Tag>
            ))}
          </div>
          <div className="detail-actions">
            <Radio.Group
              size="small"
              optionType="button"
              buttonStyle="solid"
              value={note.watch ?? 'none'}
              onChange={(e) => setWatch(e.target.value === 'none' ? null : (e.target.value as WatchLevel))}
              disabled={update.isPending}
              options={[
                { value: 'none', label: '未标记' },
                { value: 'starred', label: <span><StarFilled /> 关注</span> },
                { value: 'candidate', label: '备选' },
                { value: 'ignored', label: '忽略' },
              ]}
            />
            {p.url && (
              <Space.Compact size="small">
                <Tooltip title="通过匹配站点的住宅代理与零插件纯净游客窗口打开，彻底规避插件冲突、站点错位及「此商品已售罄」软风控假象">
                  <Button
                    type="primary"
                    ghost
                    icon={<SafetyCertificateOutlined />}
                    loading={openClean.isPending}
                    onClick={() => triggerCleanOpen(p.url!)}
                  >
                    纯净窗看品
                  </Button>
                </Tooltip>
                <Dropdown
                  disabled={openClean.isPending}
                  menu={{
                    items: [
                      {
                        key: 'reset_open',
                        icon: <ClearOutlined />,
                        label: '清缓存并重新纯净打开（破假售罄）',
                        disabled: openClean.isPending,
                        onClick: () => triggerCleanOpen(p.url!, { resetCookies: true }),
                      },
                      {
                        key: 'embedded_open',
                        icon: <DesktopOutlined />,
                        label: '在看板内嵌窗口预览',
                        disabled: openClean.isPending,
                        onClick: () => triggerCleanOpen(p.url!, { preferEmbedded: true }),
                      },
                      { type: 'divider' },
                      {
                        key: 'raw_open',
                        icon: <ExportOutlined />,
                        label: '在当前浏览器新标签页打开',
                        onClick: () => window.open(p.url!, '_blank', 'noopener,noreferrer'),
                      },
                    ],
                  }}
                >
                  <Button type="primary" ghost icon={<DownOutlined />} disabled={openClean.isPending} />
                </Dropdown>
              </Space.Compact>
            )}
            {p.shopUrl && (
              <Tooltip title="在纯净窗口打开该卖家店铺主页核验真实在售商品（即使单品详情页偶发限流，进店也能一眼确认真库存与售价）">
                <Button
                  size="small"
                  icon={<ShopOutlined />}
                  loading={openClean.isPending}
                  onClick={() => triggerCleanOpen(p.shopUrl!)}
                >
                  进店核验
                </Button>
              </Tooltip>
            )}
            <span className="muted">ID {p.externalId}</span>
          </div>
        </div>
      </div>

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

      <div className="metric-grid">
        <MetricCard
          label="价格"
          sub={
            <>
              {p.currency !== 'USD' && p.priceUsd != null && <span>≈ {fmtUsd(p.priceUsd)} · </span>}
              {fmtCny(p.priceCny)}
            </>
          }
        >
          {fmtMoney(p.price, p.currency)}
          {p.listPrice != null && p.price != null && p.listPrice > p.price && (
            <span className="price-list">{fmtMoney(p.listPrice, p.currency)}</span>
          )}
        </MetricCard>
        <MetricCard
          label="近 7 天销量"
          sub={
            p.recentSold ? (
              <span>
                平台提示近 {p.recentSold.days} 天{' '}
                <PrecisionNumber value={p.recentSold.value} precision={p.recentSold.precision} />
              </span>
            ) : p.sales7d?.basis === 'reviews' ? (
              '按评论增量估算'
            ) : undefined
          }
        >
          <Sales7dValue sales7d={p.sales7d} sold={p.sold} />
        </MetricCard>
        <MetricCard label="累计销量">
          <SoldTotalValue sold={p.sold} />
        </MetricCard>
        <MetricCard label="评论" sub={p.reviews7d != null ? `近 7 天 +${fmtInt(p.reviews7d)}` : undefined}>
          {fmtInt(p.reviews)}
        </MetricCard>
        <MetricCard label="评分">{fmtRating(p.rating)}</MetricCard>
        <MetricCard label="排名">
          <RankCell rank={p.rank} />
        </MetricCard>
      </div>

      <Descriptions size="small" column={3} className="detail-desc">
        <Descriptions.Item label="潜力分">{Math.round(p.score)}</Descriptions.Item>
        <Descriptions.Item label="上架时间">
          {p.listedAt ? fmtDate(p.listedAt) : <Tooltip title="平台没有给出上架时间">未知</Tooltip>}
        </Descriptions.Item>
        <Descriptions.Item label="首次收录">{fmtDate(p.firstSeenAt)}</Descriptions.Item>
        <Descriptions.Item label="最后采集">
          <TimeAgo iso={p.lastSeenAt} staleDays={3} />
        </Descriptions.Item>
        <Descriptions.Item label="在榜">{p.inTop ? '是' : '否'}</Descriptions.Item>
        {p.stock != null && <Descriptions.Item label="库存">{fmtInt(p.stock)}</Descriptions.Item>}
        <Descriptions.Item label="商品类目" span={3}>
          <div className="drawer-cat-inline">
            <CategoryPopover
              category={resolvedCategory}
              categorySource={resolvedCategorySource}
              categoryAuto={resolvedCategoryAuto}
              allCategories={allCategories}
              customCategories={customCategories}
              loading={updateCat.isPending}
              onAssign={setCategory}
            />
            <span className="muted">来源：{sourceLabel}</span>
            {resolvedCategorySource === 'manual' && (
              <Button
                type="link"
                size="small"
                icon={<RollbackOutlined />}
                loading={updateCat.isPending}
                onClick={() => setCategory(null)}
                style={{ padding: 0, height: 'auto' }}
              >
                恢复自动识别{resolvedCategoryAuto ? `（${resolvedCategoryAuto}）` : ''}
              </Button>
            )}
          </div>
        </Descriptions.Item>
        {p.categoryPath && (
          <Descriptions.Item label="原始类目路径" span={3}>
            {p.categoryPath}
          </Descriptions.Item>
        )}
      </Descriptions>

      <Tabs
        defaultActiveKey="trend"
        items={[
          {
            key: 'trend',
            label: '趋势',
            children: (
              <div>
                <div className="chart-title">
                  日销量与评论数
                  <span className="chart-legend">
                    <span className="legend-swatch solid" /> 精确
                    <span className="legend-swatch approx" /> 约数
                    <span className="legend-swatch dashed" /> 补齐
                  </span>
                </div>
                {hasDaily ? (
                  <Chart option={salesOpt} height={260} />
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无日数据：同一商品需要在不同日期被采集到两次以上" />
                )}
                {p.sold?.capped && (
                  <Alert
                    type="warning"
                    showIcon
                    style={{ margin: '8px 0' }}
                    message="累计销量已达平台显示上限，之后的日销量无法计算。"
                  />
                )}
                <div className="chart-title" style={{ marginTop: 16 }}>
                  排名轨迹 <span className="muted">（越靠上越好，按任务分开）</span>
                </div>
                {detail.ranks.length > 0 ? (
                  <Chart option={rankOpt} height={240} />
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这个商品还没有出现在任何榜单任务里" />
                )}
              </div>
            ),
          },
          {
            key: 'source',
            label: `数据来源（${detail.observations.length}）`,
            children: (
              <div>
                <div className="muted" style={{ marginBottom: 8 }}>
                  最近 50 次看到这个商品的原始记录。所有指标都由这些记录重算得出。
                </div>
                <Table<ObservationRow>
                  size="small"
                  rowKey={(r) => `${r.observedAt}-${r.source}-${r.page ?? ''}-${r.index ?? ''}`}
                  columns={obsColumns}
                  dataSource={detail.observations}
                  pagination={{ pageSize: 10, hideOnSinglePage: true, size: 'small' }}
                  scroll={{ x: 750 }}
                />
              </div>
            ),
          },
          {
            key: 'notes',
            label: '试算与备注',
            children: <NotesPanel detail={detail} />,
          },
          {
            key: 'ai',
            label: (
              <span>
                <ThunderboltOutlined /> AI 全网深挖
              </span>
            ),
            children: <AiDeepDivePanel productId={p.id} />,
          },
        ]}
      />
    </div>
  );
}

const VERDICT_META: Record<string, { label: string; color: string }> = {
  strong_buy: { label: '强烈推荐立项', color: 'green' },
  watch: { label: '谨慎观望', color: 'orange' },
  pass: { label: '建议放弃', color: 'red' },
};

function AiDeepDivePanel({ productId }: { productId: number }) {
  const ai = useProductAi(productId);
  const research = useResearchProductAi(productId);
  const applyCost = useApplyAiCost(productId);

  if (ai.isPending) return <Skeleton active paragraph={{ rows: 6 }} />;

  const profile = ai.data?.profile ?? null;
  const intel = ai.data?.latestIntel ?? null;
  const similar = ai.data?.similarProducts ?? [];
  const verdict = intel?.supply1688.verdict ? VERDICT_META[intel.supply1688.verdict] : null;

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 12, flexWrap: 'wrap' }}>
        <span className="muted">
          自动提炼去噪标准品名，并调用原生联网搜索插件一次性核查 <b>Amazon/全网零售价 · TikTok/差评痛点 · 1688 拿货成本与毛利率</b>。
        </span>
        <Space>
          <Button
            type="primary"
            icon={intel ? <ReloadOutlined /> : <ThunderboltOutlined />}
            loading={research.isPending}
            onClick={() =>
              research.mutate(
                { forceRefresh: Boolean(intel) },
                { onSuccess: () => notify.success('AI 结构化整理与全网三合一深挖完成') },
              )
            }
          >
            {intel ? '重新联网深挖' : '立即 AI 整理并联网深挖'}
          </Button>
        </Space>
      </div>

      {!profile && !intel && !research.isPending && (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="该商品尚未执行 AI 全网深挖，点击右上角按钮即可一键生成标准特征卡与三大全网情报"
        />
      )}

      {profile && (
        <Descriptions
          size="small"
          bordered
          column={2}
          title="1. AI 标准化特征画像（用于精准搜同款与跨平台聚合）"
          style={{ marginBottom: 16 }}
        >
          <Descriptions.Item label="英文标准品名">
            <code>{profile.canonicalName}</code>
          </Descriptions.Item>
          <Descriptions.Item label="中文标准名">{profile.canonicalNameZh ?? DASH}</Descriptions.Item>
          <Descriptions.Item label="标准类目">{profile.categoryStd ?? DASH}</Descriptions.Item>
          <Descriptions.Item label="预估克重 / 合规风险">
            <Space size={6} wrap>
              {profile.attributes.weightGramsEst != null && <Tag>{profile.attributes.weightGramsEst}g</Tag>}
              {profile.attributes.shippingTier && <Tag>{profile.attributes.shippingTier}</Tag>}
              <Tag color={profile.attributes.ipRiskLevel === 'high' ? 'red' : profile.attributes.ipRiskLevel === 'medium' ? 'orange' : 'green'}>
                侵权风险：{profile.attributes.ipRiskLevel}
              </Tag>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="1688 推荐找货词" span={2}>
            <Space size={4} wrap>
              {(profile.searchQueries.supply1688 ?? []).map((kw, idx) => (
                <Tag key={idx} color="blue">
                  {kw}
                </Tag>
              ))}
            </Space>
          </Descriptions.Item>
        </Descriptions>
      )}

      {intel && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Alert
            type={intel.supply1688.verdict === 'strong_buy' ? 'success' : intel.supply1688.verdict === 'pass' ? 'error' : 'info'}
            showIcon
            message={
              <Space size={8} wrap>
                <b>综合研判结论</b>
                {verdict && <Tag color={verdict.color}>{verdict.label}</Tag>}
                <span className="muted" style={{ fontSize: 12 }}>
                  模型 {intel.modelUsed} · 联网插件 {intel.searchPlugin} · 更新于 {fmtDateTime(intel.fetchedAt)}
                </span>
              </Space>
            }
            description={<div style={{ whiteSpace: 'pre-wrap' }}>{intel.summaryMd}</div>}
          />

          <Descriptions size="small" bordered column={2} title="2. 全网 / Amazon 同款零售价对比">
            <Descriptions.Item label="Amazon 主流价格带">{intel.marketPrice.amazonPriceRangeUsd ?? DASH}</Descriptions.Item>
            <Descriptions.Item label="独立站 / 其他平台价格带">{intel.marketPrice.independentSiteRangeUsd ?? DASH}</Descriptions.Item>
            <Descriptions.Item label="跨平台价格定位" span={2}>
              {intel.marketPrice.pricePositioning ?? DASH}
            </Descriptions.Item>
            {intel.marketPrice.competitors.length > 0 && (
              <Descriptions.Item label="代表竞品" span={2}>
                <Space direction="vertical" size={2}>
                  {intel.marketPrice.competitors.map((c, i) => (
                    <div key={i}>
                      <Tag>{c.platform}</Tag> <b>{c.priceText}</b> ·{' '}
                      {c.url ? (
                        <a href={c.url} target="_blank" rel="noreferrer">
                          {c.title} <ExportOutlined />
                        </a>
                      ) : (
                        c.title
                      )}
                    </div>
                  ))}
                </Space>
              </Descriptions.Item>
            )}
          </Descriptions>

          <Descriptions size="small" bordered column={1} title="3. TikTok / Reddit 趋势与高频差评痛点">
            <Descriptions.Item label="社媒讨论热度">
              <Space>
                {intel.socialPainpoints.buzzLevel && (
                  <Tag color={intel.socialPainpoints.buzzLevel === 'high' ? 'volcano' : 'geekblue'}>
                    热度：{intel.socialPainpoints.buzzLevel.toUpperCase()}
                  </Tag>
                )}
                <span>{intel.socialPainpoints.trendSummary ?? DASH}</span>
              </Space>
            </Descriptions.Item>
            <Descriptions.Item label="高频差评痛点">
              {intel.socialPainpoints.painPoints.length ? (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {intel.socialPainpoints.painPoints.map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              ) : (
                DASH
              )}
            </Descriptions.Item>
            <Descriptions.Item label="微创新改款建议">
              {intel.socialPainpoints.redesignIdeas.length ? (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {intel.socialPainpoints.redesignIdeas.map((idea, i) => (
                    <li key={i}>{idea}</li>
                  ))}
                </ul>
              ) : (
                DASH
              )}
            </Descriptions.Item>
          </Descriptions>

          <Descriptions
            size="small"
            bordered
            column={3}
            title={
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>4. 1688 货源拿货价估算与毛利算账</span>
                <Button
                  size="small"
                  type="link"
                  loading={applyCost.isPending}
                  onClick={() =>
                    applyCost.mutate(undefined, {
                      onSuccess: () => notify.success('已将预估采购价与头程运费同步填入「试算与备注」'),
                    })
                  }
                >
                  一键填入成本试算
                </Button>
              </div>
            }
          >
            <Descriptions.Item label="1688 批发区间">{intel.supply1688.wholesaleRangeCny ?? DASH}</Descriptions.Item>
            <Descriptions.Item label="建议核算拿货价">{fmtCny(intel.supply1688.estimatedSupplyCostCny)}</Descriptions.Item>
            <Descriptions.Item label="预估跨境头程">{fmtCny(intel.supply1688.estimatedShippingCny)}</Descriptions.Item>
            <Descriptions.Item label="预估净毛利率">
              <b>{intel.supply1688.estimatedMarginRate != null ? fmtPct(intel.supply1688.estimatedMarginRate) : DASH}</b>
            </Descriptions.Item>
            <Descriptions.Item label="立项理由" span={2}>
              {intel.supply1688.verdictReason ?? DASH}
            </Descriptions.Item>
          </Descriptions>

          {intel.citations.length > 0 && (
            <div style={{ fontSize: 12 }}>
              <div className="muted" style={{ marginBottom: 4 }}>
                <GlobalOutlined /> 全网实时检索来源引用（{intel.citations.length}）：
              </div>
              <Space size={[8, 4]} wrap>
                {intel.citations.map((c, idx) => (
                  <a key={idx} href={c.url} target="_blank" rel="noreferrer">
                    [{idx + 1}] {c.domain || c.title}
                  </a>
                ))}
              </Space>
            </div>
          )}
        </div>
      )}

      {similar.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <div className="chart-title">库内跨平台近似/同款商品（{similar.length}）</div>
          <Space direction="vertical" style={{ width: '100%' }} size={6}>
            {similar.map((s) => (
              <div key={s.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                <PlatformTag platform={s.platform} site={s.site} />
                <span className="ellipsis" style={{ flex: 1 }}>
                  {s.title}
                </span>
                <b>{fmtUsd(s.priceUsd)}</b>
                <span className="muted">7天销 {fmtInt(s.sales7d)}</span>
              </div>
            ))}
          </Space>
        </div>
      )}
    </div>
  );
}

export function ProductDrawer({
  productId,
  productIds,
  onNavigate,
  onClose,
}: {
  productId: number | null;
  productIds?: number[];
  onNavigate?: (id: number) => void;
  onClose: () => void;
}) {
  const valid = productId != null && Number.isInteger(productId) && productId > 0;
  const q = useProduct(valid ? productId : null);

  const currentIdx = valid && productIds && productIds.length > 0 ? productIds.indexOf(productId) : -1;
  const prevId = currentIdx > 0 ? productIds![currentIdx - 1]! : null;
  const nextId =
    currentIdx >= 0 && productIds && currentIdx < productIds.length - 1 ? productIds[currentIdx + 1]! : null;
  const canNav = Boolean(onNavigate && productIds && productIds.length > 1 && currentIdx >= 0);

  useEffect(() => {
    if (!canNav || !onNavigate) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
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
      if (e.key === 'ArrowLeft' && prevId != null) {
        e.preventDefault();
        onNavigate(prevId);
      } else if (e.key === 'ArrowRight' && nextId != null) {
        e.preventDefault();
        onNavigate(nextId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canNav, onNavigate, prevId, nextId]);

  return (
    <Drawer
      open={productId != null}
      onClose={onClose}
      width={880}
      destroyOnClose
      title="商品详情"
      extra={
        canNav && onNavigate ? (
          <Space size={6} className="drawer-nav-bar">
            <span className="muted" style={{ fontSize: 12 }}>
              {currentIdx + 1} / {productIds!.length}
            </span>
            <Tooltip title="上一款 (快捷键 ←)">
              <Button
                size="small"
                icon={<LeftOutlined />}
                disabled={prevId == null}
                onClick={() => prevId != null && onNavigate(prevId)}
              >
                上一款
              </Button>
            </Tooltip>
            <Tooltip title="下一款 (快捷键 →)">
              <Button
                size="small"
                disabled={nextId == null}
                onClick={() => nextId != null && onNavigate(nextId)}
              >
                下一款 <RightOutlined />
              </Button>
            </Tooltip>
          </Space>
        ) : undefined
      }
      styles={{ body: { paddingTop: 16 } }}
    >
      {!valid ? (
        <Result status="404" title="链接无效" />
      ) : q.isPending ? (
        <Skeleton active avatar paragraph={{ rows: 10 }} />
      ) : q.isError ? (
        <Result
          status={isApiError(q.error) && q.error.status === 404 ? '404' : 'warning'}
          title={isApiError(q.error) && q.error.status === 404 ? '商品不存在或已被清理' : '加载失败'}
          subTitle={q.error instanceof Error ? q.error.message : undefined}
          extra={<Button onClick={() => void q.refetch()}>重试</Button>}
        />
      ) : (
        <DetailBody detail={q.data} />
      )}
    </Drawer>
  );
}

