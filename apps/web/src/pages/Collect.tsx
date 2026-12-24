import {
  CameraOutlined,
  DownOutlined,
  ExclamationCircleOutlined,
  FireOutlined,
  GlobalOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  ShopOutlined,
  StopOutlined,
  ThunderboltOutlined,
  UpOutlined,
  UserOutlined,
} from '@ant-design/icons';
import type {
  HotCategoryPreset,
  Platform,
  PlatformAccount,
  ProxyRow,
  RunSummary,
  Track,
  TrackInput,
  TrackKind,
} from '@radar/contracts';
import {
  ACCOUNT_LOGIN_STATE_LABELS,
  COMMERCIAL_API_LABELS,
  DEFAULT_EXCLUDED_SHOP_TAGS,
  FINISH_REASON_LABELS,
  HOT_CATEGORY_PRESETS,
  PLATFORMS,
  PLATFORM_LABELS,
  PRESET_SHOP_TAGS,
  RUN_STATUS_LABELS,
  TRACK_KIND_LABELS,
  isMercadoLibreInternationalUrl,
  normalizeShopInputUrl,
  toggleMercadoLibreInternationalUrl,
} from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  AutoComplete,
  Badge,
  Button,
  Card,
  Checkbox,
  Col,
  Divider,
  Drawer,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Progress,
  Radio,
  Row,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import {
  useCancelBatchTracks,
  useCancelRun,
  useCategories,
  useCreateTrack,
  useDeleteTrack,
  useGateEvents,
  useImportPresetTracks,
  useOverview,
  usePlatformAccounts,
  useProxies,
  useResetProxyCooldowns,
  useResumePausedBatchTracks,
  useRunBatchTracks,
  useRunTrackNow,
  useRuns,
  useScraperConfig,
  useTracks,
  useUpdateTrack,
  useWorkerBridgeStatus,
} from '../api/hooks';
import { AccountPoolSection } from '../components/AccountPoolSection';
import { GateMonitorSection } from '../components/GateMonitorSection';
import { RunStatusTag, StatBlock, TimeAgo } from '../components/common';
import { PlatformTag } from '../components/PlatformTag';
import { ScraperCenterSection } from '../components/ScraperCenterSection';
import { DASH, fmtDateTime, fmtDuration, fmtFullTime, fmtHours, fmtInt, fmtRelative } from '../lib/format';
import { getCategoryTone, RUN_STATE_LABELS, STANDARD_CATEGORY_FALLBACK } from '../lib/labels';
import { notify } from '../lib/notify';

// ---------------------------------------------------------------- 顶部指标栏

function StatusBar() {
  const overview = useOverview(5000);
  const scraperCfg = useScraperConfig();
  const workerSt = useWorkerBridgeStatus(8000);
  const o = overview.data;
  const sc = scraperCfg.data;
  const onlineWorkerCnt = workerSt.data?.onlineWorkersOnHub.filter((w) => w.online).length ?? 0;
  const rt = o?.runsToday;
  const runs = rt
    ? {
        leased: rt.leased ?? 0,
        succeeded: rt.succeeded ?? 0,
        partial: rt.partial ?? 0,
        blocked: rt.blocked ?? 0,
        failed: rt.failed ?? 0,
        expired: rt.expired ?? 0,
        cancelled: rt.cancelled ?? 0,
      }
    : null;
  const problems = runs ? runs.blocked + runs.failed + runs.expired + runs.partial : 0;

  const proxyReady = o?.proxies?.ready ?? 0;
  const proxyTotal = o?.proxies?.total ?? 0;
  const proxyBusy = o?.proxies?.busy ?? 0;

  const engineReady =
    !sc ||
    sc.engine === 'patchright' ||
    (sc.engine === 'remote_worker' && onlineWorkerCnt > 0) ||
    (sc.engine === 'commercial_api' && sc.apiConfigured);

  const engineShortLabel = sc
    ? sc.engine === 'remote_worker'
      ? '远程专用采集机'
      : sc.engine === 'commercial_api'
        ? '商业抓取 API'
        : 'Patchright 反指纹'
    : DASH;

  const engineSub = sc
    ? sc.engine === 'remote_worker'
      ? onlineWorkerCnt > 0
        ? `在线采集机 ${onlineWorkerCnt} 台 · 真桌面 Chrome 实时回传`
        : '等待专用采集机连接心跳…'
      : sc.engine === 'commercial_api'
        ? `${COMMERCIAL_API_LABELS[sc.apiProvider].split('（')[0]} · ${sc.apiConfigured ? '已就绪' : '待填 API Key'}`
        : `内置反指纹浏览器 · ${sc.headless ? '无头后台直跑' : '可视窗口'} · 并发 ${sc.maxConcurrency}`
    : undefined;

  return (
    <div className="stat-row">
      <StatBlock label="采集引擎" value={engineShortLabel} sub={engineSub} tone={sc ? (engineReady ? 'good' : 'warn') : 'default'} />
      <StatBlock
        label="独立代理 IP 池"
        value={o ? `${proxyReady} / ${proxyTotal}` : DASH}
        sub={
          proxyTotal > 0
            ? `空闲可用 ${proxyReady} 条${proxyBusy > 0 ? ` · 采集中 ${proxyBusy}` : ''}`
            : '未添加代理（当前走本机/服务器直连）'
        }
        tone={o ? (proxyReady > 0 ? 'good' : 'default') : 'default'}
      />
      <StatBlock
        label="今日运行"
        value={runs ? fmtInt(runs.succeeded) : DASH}
        sub={
          runs ? (
            <span>
              完成 {runs.succeeded} · 进行中 {runs.leased}
              {problems > 0 && <span className="text-warn"> · 异常 {problems}</span>}
              {runs.cancelled > 0 && <span> · 取消 {runs.cancelled}</span>}
            </span>
          ) : undefined
        }
        tone={problems > 0 ? 'warn' : 'default'}
      />
      <StatBlock
        label="到期任务"
        value={o ? fmtInt(o.tracks.due) : DASH}
        sub={
          o
            ? `已启用 ${o.tracks.enabled} 个 · ${sc?.autoSchedule ? '到期自动启动采集' : '可随时在下方点「运行」'}`
            : undefined
        }
        tone={o && o.tracks.due > 0 && !engineReady ? 'warn' : 'default'}
      />
      <StatBlock
        label="商品"
        value={o ? fmtInt(o.products.total) : DASH}
        sub={o ? `今日采集 ${fmtInt(o.products.seenToday)} · 新收录 ${fmtInt(o.products.newToday)}` : undefined}
      />
    </div>
  );
}

// ---------------------------------------------------------------- 正在运行

function ActiveRunCard({
  run,
  onOpenSession,
}: {
  run: RunSummary;
  onOpenSession: (sessionId: string) => void;
}) {
  const cancel = useCancelRun();
  const currentDone = Math.max(run.acceptedCount, run.observedCount, run.progress.observed ?? 0);
  const pct = run.targetCount > 0 ? Math.min(100, Math.round((currentDone / run.targetCount) * 100)) : 0;
  const state = run.progress.state;
  const verifySessionId = run.progress.interactiveSessionId ?? null;
  const recentItems = run.progress.recentItems ?? [];
  return (
    <div className="run-card" style={verifySessionId ? { borderColor: '#f59e0b', background: '#fffbeb' } : undefined}>
      <div className="run-card-head">
        <PlatformTag platform={run.platform} site={run.site} />
        <span className="run-card-name ellipsis" title={run.trackName ?? undefined}>
          {run.trackName ?? '（任务已删除）'}
        </span>
        <Space size={4}>
          {verifySessionId && (
            <Button
              size="small"
              type="primary"
              icon={<SafetyCertificateOutlined />}
              onClick={() => onOpenSession(verifySessionId)}
            >
              手动过验证
            </Button>
          )}
          <Popconfirm
            title="停止这次采集运行？"
            description="将立即中止本次采集任务并释放占用的代理资源。"
            onConfirm={() => cancel.mutate(run.id, { onSuccess: () => notify.success('已发送停止指令') })}
          >
            <Button size="small" type="text" danger icon={<StopOutlined />} loading={cancel.isPending}>
              停止
            </Button>
          </Popconfirm>
        </Space>
      </div>
      <Progress
        percent={pct}
        status={state === 'blocked' ? 'exception' : 'active'}
        format={() => `已抓 ${currentDone} / ${run.targetCount} 条`}
        size="small"
      />
      <div className="run-card-meta">
        <Tag color={verifySessionId ? 'warning' : state === 'blocked' ? 'magenta' : 'processing'}>
          {verifySessionId ? '等待人工过验证' : state ? RUN_STATE_LABELS[state] : '采集中'}
        </Tag>
        {run.allocationMode === 'specified' && <Tag color="geekblue">固定代理</Tag>}
        {run.allocationMode === 'random_idle' && <Tag color="cyan">自动分配</Tag>}
        {run.profileLabel && <span>{run.profileLabel}</span>}
        <span>已运行 {fmtDuration(run.leasedAt)}</span>
      </div>
      {run.progress.message && <div className="run-card-msg">{run.progress.message}</div>}
      {recentItems.length > 0 && (
        <div className="live-run-samples" style={{ marginTop: 6 }}>
          {recentItems.slice(0, 3).map((it) => (
            <div key={it.id} className="live-run-sample-row">
              <span className="ellipsis" style={{ flex: 1 }}>
                · {it.title}
              </span>
              {it.price && <span className="live-run-sample-price">{it.price}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ActiveRuns({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const overview = useOverview((data) => ((data?.activeRuns?.length ?? 0) > 0 ? 1000 : 4000));
  const runs = overview.data?.activeRuns ?? [];
  if (runs.length === 0) return null;
  return (
    <Card
      size="small"
      title={
        <Space size={6}>
          <span>正在执行</span>
          <Badge count={runs.length} color="#2563eb" />
        </Space>
      }
      extra={<span className="muted" style={{ fontSize: 12 }}>每秒实时刷新 · 遇验证码可一键接管</span>}
      className="section-card"
    >
      <div className="run-grid">
        {runs.map((r) => (
          <ActiveRunCard key={r.id} run={r} onOpenSession={onOpenSession} />
        ))}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------- 最近异常（紧凑可折叠横条）

const DISMISSED_PROBLEMS_KEY = 'radar_dismissed_problem_ts';

function simplifyProblemText(r: RunSummary): string {
  const raw = (r.message || (r.endReason ? FINISH_REASON_LABELS[r.endReason] : RUN_STATUS_LABELS[r.status]) || '').trim();
  const cleaned = raw
    .replace(/^(?:页面或网络错误|风控\s*\/\s*验证码|采集异常)[：:]\s*/g, '')
    .replace(/^(?:采集异常)[：:]\s*/g, '')
    .replace(/^等待人工过验证超时（\d+秒）[：:]\s*/, '等待过验证超时 · ')
    .replace(/（请确认已关闭.*?）/g, '')
    .replace(/（请检查.*?）/g, '')
    .replace(/（当前地址[：:].*?）/g, '')
    .trim();
  return cleaned || (r.endReason ? FINISH_REASON_LABELS[r.endReason] : RUN_STATUS_LABELS[r.status]);
}

function RecentProblems() {
  const overview = useOverview(5000);
  const problems = overview.data?.recentProblems ?? [];
  const [expanded, setExpanded] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [dismissedTs, setDismissedTs] = useState<number>(() => {
    try {
      return Number(localStorage.getItem(DISMISSED_PROBLEMS_KEY) || '0') || 0;
    } catch {
      return 0;
    }
  });

  if (!overview.data || problems.length === 0) return null;

  const visibleProblems = showDismissed
    ? problems
    : problems.filter((r) => new Date(r.finishedAt ?? r.leasedAt).getTime() > dismissedTs);

  if (visibleProblems.length === 0) {
    return (
      <div className="problem-collapsed-hint">
        <span>近 3 天有 {problems.length} 条已忽略的历史异常记录</span>
        <a
          href="#show-problems"
          onClick={(e) => {
            e.preventDefault();
            setShowDismissed(true);
            setExpanded(true);
          }}
        >
          查看
        </a>
      </div>
    );
  }

  const latest = visibleProblems[0]!;
  const latestTs = Math.max(...problems.map((r) => new Date(r.finishedAt ?? r.leasedAt).getTime()));

  const dismissAll = () => {
    try {
      localStorage.setItem(DISMISSED_PROBLEMS_KEY, String(latestTs));
    } catch {
      // ignore storage quota errors
    }
    setDismissedTs(latestTs);
    setShowDismissed(false);
    setExpanded(false);
    notify.success('已收起旧异常记录，后续有新异常再提示');
  };

  return (
    <div className={`problem-strip ${expanded ? 'is-open' : ''}`}>
      <div className="problem-strip-bar" onClick={() => setExpanded((v) => !v)}>
        <div className="problem-strip-left">
          <span className="problem-strip-badge">
            <ExclamationCircleOutlined /> 异常记录 {visibleProblems.length}
          </span>
          <PlatformTag platform={latest.platform} site={latest.site} />
          <span className="problem-strip-title ellipsis">
            <b>{latest.trackName ?? '已删除任务'}</b>：{simplifyProblemText(latest)}
          </span>
          <span className="problem-strip-time">{fmtRelative(latest.finishedAt ?? latest.leasedAt)}</span>
        </div>
        <div className="problem-strip-actions" onClick={(e) => e.stopPropagation()}>
          <Button type="text" size="small" style={{ fontSize: 12, color: '#64748b' }} onClick={dismissAll}>
            忽略旧记录
          </Button>
          <Button
            type="text"
            size="small"
            style={{ fontSize: 12, color: '#334155' }}
            icon={expanded ? <UpOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : '展开'}
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="problem-strip-list">
          {visibleProblems.map((r) => {
            const fullDetail = [
              r.endReason ? FINISH_REASON_LABELS[r.endReason] : RUN_STATUS_LABELS[r.status],
              r.message,
              r.profileLabel ? `节点：${r.profileLabel}` : null,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <Tooltip key={r.id} title={fullDetail} placement="topLeft">
                <div className="problem-compact-row">
                  <RunStatusTag status={r.status} />
                  <PlatformTag platform={r.platform} site={r.site} />
                  <span className="problem-compact-name ellipsis">{r.trackName ?? '已删除任务'}</span>
                  <span className="problem-compact-msg ellipsis">{simplifyProblemText(r)}</span>
                  <span className="problem-compact-meta">
                    {r.acceptedCount}/{r.targetCount}
                  </span>
                  <span className="problem-compact-time">{fmtRelative(r.finishedAt ?? r.leasedAt)}</span>
                </div>
              </Tooltip>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 采集任务管理

interface TrackFormValues {
  kind: TrackKind;
  platform: Platform;
  name: string;
  categoryGroup?: string | null;
  shopTag?: string | null;
  excludeFromDiscover?: boolean;
  url: string;
  site?: string;
  targetCount: number;
  maxPages: number;
  intervalHours: number;
  priority: number;
  reviewToSaleRatio: number;
  enabled: boolean;
  accountId?: number | null;
  proxyId?: number | null;
  proxyUrl?: string;
  clearProxy?: boolean;
}

const TRACK_DEFAULTS: TrackFormValues = {
  kind: 'list',
  platform: 'temu',
  name: '',
  categoryGroup: null,
  shopTag: '竞品',
  excludeFromDiscover: false,
  url: '',
  targetCount: 200,
  maxPages: 10,
  intervalHours: 24,
  priority: 5,
  reviewToSaleRatio: 45,
  enabled: true,
  accountId: null,
  proxyId: null,
  proxyUrl: '',
  clearProxy: false,
};

function guessSiteFromUrl(platform: Platform, rawUrl?: string): string {
  if (!rawUrl) return platform === 'mercadolibre' ? 'MX' : 'US';
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    if (platform === 'mercadolibre') {
      if (h.endsWith('.com.br')) return 'BR';
      if (h.endsWith('.com.ar')) return 'AR';
      if (h.endsWith('.cl')) return 'CL';
      if (h.endsWith('.com.co')) return 'CO';
      if (h.endsWith('.com.pe')) return 'PE';
      if (h.endsWith('.com.uy')) return 'UY';
      return 'MX';
    }
    if (platform === 'walmart') return h.endsWith('walmart.ca') ? 'CA' : h.endsWith('walmart.com.mx') ? 'MX' : 'US';
    if (platform === 'amazon') {
      if (h.endsWith('.co.uk')) return 'GB';
      if (h.endsWith('.com.mx')) return 'MX';
      if (h.endsWith('.co.jp')) return 'JP';
      if (h.endsWith('.com.au')) return 'AU';
      if (h.endsWith('.com.br')) return 'BR';
      if (h.endsWith('.ca')) return 'CA';
      if (h.endsWith('.de')) return 'DE';
      if (h.endsWith('.fr')) return 'FR';
      if (h.endsWith('.it')) return 'IT';
      if (h.endsWith('.es')) return 'ES';
      return 'US';
    }
    if (platform === 'ebay') {
      if (h.endsWith('.co.uk')) return 'GB';
      if (h.endsWith('.de')) return 'DE';
      if (h.endsWith('.com.au')) return 'AU';
      if (h.endsWith('.ca')) return 'CA';
      if (h.endsWith('.fr')) return 'FR';
      if (h.endsWith('.it')) return 'IT';
      if (h.endsWith('.es')) return 'ES';
      return 'US';
    }
    const region = u.pathname.match(/^\/([a-z]{2})(?:-[a-z]{2,8})*(?:\/|$)/i)?.[1]?.toUpperCase();
    if (!region) return 'US';
    return region === 'UK' ? 'GB' : region;
  } catch {
    return platform === 'mercadolibre' ? 'MX' : 'US';
  }
}

function formatProxyOption(p: ProxyRow): string {
  const region = p.country ? ` [${p.country}]` : '';
  const state = !p.enabled ? ' (已停用)' : p.status === 'cooldown' ? ' (冷却中)' : '';
  return `${p.label}${region} · ${p.maskedLabel}${state}`;
}

function formatAccountOption(a: PlatformAccount): string {
  return `${a.label} [${a.site}] · ${ACCOUNT_LOGIN_STATE_LABELS[a.loginState]}${a.cookieCount > 0 ? ` (${a.cookieCount} Cookie)` : ''}`;
}

function TrackModal({
  open,
  track,
  initialKind = 'list',
  onClose,
}: {
  open: boolean;
  track: Track | null;
  initialKind?: TrackKind;
  onClose: () => void;
}) {
  const [form] = Form.useForm<TrackFormValues>();
  const create = useCreateTrack();
  const update = useUpdateTrack();
  const proxiesQ = useProxies();
  const accountsQ = usePlatformAccounts();
  const categoriesQ = useCategories();
  const kind = Form.useWatch('kind', form) ?? initialKind;
  const platform = Form.useWatch('platform', form) ?? 'temu';
  const watchedUrl = Form.useWatch('url', form);
  const watchedSite = Form.useWatch('site', form);
  const watchedProxyId = Form.useWatch('proxyId', form);
  const watchedProxyUrl = Form.useWatch('proxyUrl', form);
  const watchedClearProxy = Form.useWatch('clearProxy', form);

  const categoryOptions = useMemo(() => {
    const base = categoriesQ.data?.allCategories?.length
      ? categoriesQ.data.allCategories
      : [...STANDARD_CATEGORY_FALLBACK];
    const merged = Array.from(
      new Set([...base.filter((c) => c !== '未分类'), ...(track?.categoryGroup ? [track.categoryGroup] : [])]),
    );
    return merged.map((c) => ({ value: c, label: c }));
  }, [categoriesQ.data?.allCategories, track?.categoryGroup]);

  const shopNormalized = kind === 'shop' && watchedUrl?.trim() ? normalizeShopInputUrl(platform, watchedUrl, watchedSite) : null;
  const effectiveUrlForSite = shopNormalized?.url || watchedUrl;

  const proxyList = proxiesQ.data ?? [];
  const matchingAccounts = (accountsQ.data ?? []).filter((a) => a.platform === platform);
  const selectedProxy = proxyList.find((p) => p.id === watchedProxyId) ?? null;
  const effectiveSite = watchedSite?.trim().toUpperCase() || guessSiteFromUrl(platform, effectiveUrlForSite);
  const proxyCountryCode = selectedProxy?.country?.trim().toUpperCase() ?? null;
  const hasCustomOverride = Boolean(watchedProxyUrl?.trim()) || Boolean(track?.hasCustomProxy && !watchedClearProxy);
  const countryMismatch =
    selectedProxy && !hasCustomOverride && proxyCountryCode && effectiveSite && proxyCountryCode !== effectiveSite;

  useEffect(() => {
    if (!open) return;
    form.resetFields();
    form.setFieldsValue(
      track
        ? {
            kind: track.kind,
            platform: track.platform,
            name: track.name,
            categoryGroup: track.categoryGroup ?? null,
            shopTag: track.shopTag ?? (track.kind === 'shop' ? '竞品' : null),
            excludeFromDiscover: Boolean(track.excludeFromDiscover),
            url: track.url,
            site: track.site,
            targetCount: track.targetCount,
            maxPages: track.maxPages,
            intervalHours: track.intervalHours,
            priority: track.priority,
            reviewToSaleRatio: track.reviewToSaleRatio,
            enabled: track.enabled,
            accountId: track.accountId ?? null,
            proxyId: track.proxyId,
            proxyUrl: '',
            clearProxy: false,
          }
        : { ...TRACK_DEFAULTS, kind: initialKind },
    );
  }, [open, track, initialKind, form]);

  const submit = async () => {
    const v = await form.validateFields();
    const site = v.site?.trim().toUpperCase();

    let proxyPayload: string | null | undefined = undefined;
    if (v.clearProxy) {
      proxyPayload = null;
    } else if (v.proxyUrl?.trim()) {
      proxyPayload = v.proxyUrl.trim();
    }

    const norm = v.kind === 'shop' ? normalizeShopInputUrl(v.platform, v.url, site) : null;

    const body: TrackInput = {
      kind: v.kind,
      platform: v.platform,
      name: v.name.trim(),
      categoryGroup: v.categoryGroup?.trim() || null,
      ...(v.kind === 'shop'
        ? {
            shopKey: norm?.shopKey ?? null,
            shopTag: v.shopTag?.trim() || '竞品',
            excludeFromDiscover: Boolean(v.excludeFromDiscover),
          }
        : { shopKey: null, shopTag: null, excludeFromDiscover: false }),
      url: norm?.url || v.url.trim(),
      site: site || undefined,
      targetCount: v.targetCount,
      maxPages: v.maxPages,
      intervalHours: v.intervalHours,
      priority: v.priority,
      reviewToSaleRatio: v.reviewToSaleRatio,
      enabled: v.enabled,
      accountId: v.accountId ?? null,
      proxyId: v.proxyId ?? null,
      ...(proxyPayload !== undefined ? { proxyUrl: proxyPayload } : {}),
    };
    if (track) {
      update.mutate(
        { id: track.id, body },
        {
          onSuccess: () => {
            notify.success('任务配置已保存');
            onClose();
          },
        },
      );
    } else {
      create.mutate(body, {
        onSuccess: () => {
          notify.success(v.kind === 'shop' ? '竞品店铺跟踪任务已创建' : '榜单监控任务已创建');
          onClose();
        },
      });
    }
  };

  return (
    <Modal
      open={open}
      title={track ? `编辑任务：${track.name}` : kind === 'shop' ? '新建竞品店铺跟踪' : '新建采集任务'}
      onCancel={onClose}
      onOk={() => void submit()}
      okText={track ? '保存' : '创建'}
      confirmLoading={create.isPending || update.isPending}
      width={660}
      destroyOnClose
    >
      <Form<TrackFormValues> key={track?.id ?? `new-${initialKind}`} form={form} layout="vertical" requiredMark="optional">
        <Form.Item name="kind" label="监控目标类型">
          <Radio.Group optionType="button" buttonStyle="solid">
            <Radio.Button value="list">{TRACK_KIND_LABELS.list}</Radio.Button>
            <Radio.Button value="shop">
              <ShopOutlined /> {TRACK_KIND_LABELS.shop}
            </Radio.Button>
          </Radio.Group>
        </Form.Item>
        <Row gutter={16}>
          <Col xs={24} sm={7}>
            <Form.Item name="platform" label="平台" rules={[{ required: true }]}>
              <Select options={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] }))} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={10}>
            <Form.Item
              name="name"
              label={kind === 'shop' ? '店铺名称' : '任务名称'}
              rules={[{ required: true, whitespace: true, message: '请填写名称' }, { max: 120 }]}
            >
              <Input placeholder={kind === 'shop' ? '例如：自-玉洁-Make Living / 福建-U E Cool' : '例如：Temu 美国 厨房热销'} />
            </Form.Item>
          </Col>
          <Col xs={24} sm={7}>
            <Form.Item
              name="categoryGroup"
              label="所属类目"
              extra="用于默认商品归类"
            >
              <Select
                allowClear
                showSearch
                optionFilterProp="label"
                placeholder="自动识别 / 选类目"
                options={categoryOptions}
              />
            </Form.Item>
          </Col>
        </Row>
        {kind === 'shop' && (
          <Row gutter={16} align="middle">
            <Col xs={24} sm={10}>
              <Form.Item
                name="shopTag"
                label="店铺分类标签"
                extra="可选预设或直接输入自定义标签（如：自营、福建、合作店、竞品）"
              >
                <AutoComplete
                  allowClear
                  placeholder="自营 / 福建 / 合作店 / 竞品 或自定义"
                  options={PRESET_SHOP_TAGS.map((tag) => ({ value: tag, label: tag }))}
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
            <Col xs={24} sm={14}>
              <Form.Item
                name="excludeFromDiscover"
                valuePropName="checked"
                label="选品库隔离"
                extra="勾选后该店商品仅在「店铺监控」页独立查看，不进入公共选品库与 AI 选品池"
              >
                <Checkbox>不进入选品库（与公共选品库隔离）</Checkbox>
              </Form.Item>
            </Col>
          </Row>
        )}
        <Form.Item
          name="url"
          label={kind === 'shop' ? '店铺主页链接 / 卖家 ID' : '榜单 / 搜索结果页 URL'}
          rules={[
            { required: true, whitespace: true, message: kind === 'shop' ? '请填写店铺链接或卖家标识' : '请填写 URL' },
            ...(kind === 'list' ? [{ type: 'url' as const, message: '请输入完整的网址（以 https:// 开头）' }] : []),
            { max: 2000 },
          ]}
          extra={
            kind === 'shop'
              ? '支持粘贴店铺网址，或直接输入卖家标识（eBay 卖家名 / Walmart Seller ID / Temu mall_id / 美客多 CustId 或店铺名），系统将自动转为全店商品列表地址。'
              : '在浏览器里打开要追踪的榜单或搜索结果页，把地址栏的网址粘贴到这里。'
          }
        >
          <Input
            placeholder={
              kind === 'shop'
                ? platform === 'ebay'
                  ? 'https://www.ebay.com/str/ankerdirect 或直接填卖家名'
                  : platform === 'walmart'
                    ? 'https://www.walmart.com/seller/101087381 或纯数字 Seller ID'
                    : platform === 'mercadolibre'
                      ? 'https://tienda.mercadolibre.com.mx/anker 或 CustId'
                      : platform === 'amazon'
                        ? 'https://www.amazon.com/s?me=A294P4X9EWVXLJ 或卖家 ID / 品牌名'
                        : 'https://www.temu.com/mall.html?mall_id=634418219283 或纯数字 mall_id'
                : platform === 'amazon'
                  ? 'https://www.amazon.com/Best-Sellers-.../zgbs/... 或搜索页 URL'
                  : 'https://www.temu.com/...'
            }
            onBlur={() => {
              if (kind === 'shop' && !form.getFieldValue('name')?.trim() && shopNormalized?.inferredName) {
                form.setFieldValue('name', shopNormalized.inferredName);
              }
            }}
          />
        </Form.Item>
        {kind === 'list' && platform === 'mercadolibre' && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 12,
              padding: '10px 14px',
              marginBottom: 16,
              borderRadius: 8,
              background: isMercadoLibreInternationalUrl(watchedUrl) ? '#ecfeff' : '#f8fafc',
              border: `1px solid ${isMercadoLibreInternationalUrl(watchedUrl) ? '#67e8f9' : '#e2e8f0'}`,
            }}
          >
            <div>
              <div style={{ fontWeight: 600, fontSize: 13.5, color: '#0f172a' }}>
                ✈️ 仅抓跨境店商品（自动开启美客多左侧 Internacional · 中国/海外直发筛选）
              </div>
              <div style={{ fontSize: 12, color: '#475569', marginTop: 2 }}>
                开启后，采集器进入美客多列表页时会自动勾选左侧「✈️ Internacional」开关并翻页，过滤掉墨西哥/巴西本土仓大件卖家。
              </div>
            </div>
            <Switch
              checked={isMercadoLibreInternationalUrl(watchedUrl)}
              onChange={(checked) => {
                const base = watchedUrl?.trim() || 'https://listado.mercadolibre.com.mx/hogar-muebles-jardin';
                form.setFieldValue('url', toggleMercadoLibreInternationalUrl(base, checked));
              }}
            />
          </div>
        )}
        {kind === 'shop' && shopNormalized?.url && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 14, padding: '6px 12px' }}
            message={
              <span style={{ fontSize: 12.5 }}>
                标准化抓取地址：<code className="raw">{shopNormalized.url}</code>
              </span>
            }
          />
        )}
        <Row gutter={16}>
          <Col span={8}>
            <Form.Item
              name="site"
              label="站点"
              rules={[{ pattern: /^[A-Za-z]{2}$/, message: '两位国家代码，如 US' }]}
              extra="留空按 URL 自动识别"
            >
              <Input placeholder="自动识别" maxLength={2} style={{ textTransform: 'uppercase' }} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="targetCount" label="目标条数" rules={[{ required: true }]} extra="采够多少个商品算完成">
              <InputNumber min={10} max={1000} step={10} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="maxPages" label="最多翻页" rules={[{ required: true }]} extra="防止无限翻页">
              <InputNumber min={1} max={50} style={{ width: '100%' }} addonAfter="页" />
            </Form.Item>
          </Col>
        </Row>
        <Row gutter={16}>
          <Col span={8}>
            <Form.Item name="intervalHours" label="采集间隔" rules={[{ required: true }]}>
              <InputNumber min={1} max={720} style={{ width: '100%' }} addonAfter="小时" />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="priority" label="优先级" rules={[{ required: true }]} extra="1~10，越大越先采">
              <InputNumber min={1} max={10} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="enabled" label="启用" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item
          name="reviewToSaleRatio"
          label="评销比"
          rules={[{ required: true }]}
          extra={
            <span>
              每 1 条新评论大约对应多少单销量。Walmart 等不公开销量的平台，用「评论增量 × 该系数」估算销量（显示为「估」）。
              {platform === 'walmart' && <b> Walmart 建议 30~60。</b>}
            </span>
          }
        >
          <InputNumber min={1} max={1000} style={{ width: 160 }} addonBefore="1 评论 ≈" addonAfter="单" />
        </Form.Item>

        <Divider orientation="left" plain style={{ margin: '12px 0' }}>
          <GlobalOutlined /> 登录账号与出口代理分配（内置反指纹引擎专用）
        </Divider>

        <Form.Item
          name="accountId"
          label={
            <Space size={6}>
              <UserOutlined />
              <span>使用平台买家登录账号（可选）</span>
            </Space>
          }
          extra="留空不选 = 若该平台站点下存在空闲「已登录」买家账号则自动优先复用（并自动沿用该账号固定的代理 IP）。"
        >
          <Select
            allowClear
            placeholder="不指定 → 自动优先复用同平台站点已登录买家账号"
            options={matchingAccounts.map((a) => ({ value: a.id, label: formatAccountOption(a) }))}
          />
        </Form.Item>

        <Form.Item
          name="proxyId"
          label={
            <Space size={8}>
              <span>绑定独立代理池节点（可选）</span>
              <Button
                type="link"
                size="small"
                icon={<ReloadOutlined />}
                loading={proxiesQ.isFetching}
                style={{ padding: 0, height: 'auto' }}
                onClick={() => void proxiesQ.refetch()}
              >
                刷新代理池
              </Button>
            </Space>
          }
          extra="留空不选 = 每次抓取时按榜单国家自动从代理池智能挑选高健康分节点；商业 API 模式下由服务商自动分配住宅出口。"
        >
          <Select
            allowClear
            showSearch
            optionFilterProp="label"
            placeholder="不指定 → 按任务站点国家自动从代理池智能轮转"
            options={proxyList.map((p) => ({ value: p.id, label: formatProxyOption(p) }))}
          />
        </Form.Item>

        {countryMismatch && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message={`站点与代理地区不一致（任务站点 ${effectiveSite} vs 代理地区 ${proxyCountryCode}）`}
            description="跨区 IP 访问容易触发重定向或人机验证。建议改为同国家代理，或留空交由代理池自动同国匹配。"
          />
        )}

        <Form.Item
          name="proxyUrl"
          label={
            <Space size={8}>
              <span>单任务专属代理覆盖（可选）</span>
              {track?.hasCustomProxy && !watchedClearProxy && (
                <Tag color="blue" style={{ margin: 0 }}>
                  当前已设：{track.proxyLabel}
                </Tag>
              )}
            </Space>
          }
          extra="直接为本任务单独指定一条 SOCKS5/HTTP 代理（优先于上方代理池设置）。"
        >
          <Input
            allowClear
            disabled={Boolean(watchedClearProxy)}
            placeholder={
              track?.hasCustomProxy
                ? '留空保持已保存的专属代理不变；输入新代理则覆盖'
                : '留空使用代理池；示例：socks5://user:pass@203.0.113.20:50101 或 203.0.113.20:50101:user:pass'
            }
          />
        </Form.Item>
        {track?.hasCustomProxy && (
          <Form.Item name="clearProxy" valuePropName="checked" style={{ marginTop: -8, marginBottom: 0 }}>
            <Checkbox>清除单任务专属代理（恢复使用独立代理池）</Checkbox>
          </Form.Item>
        )}
      </Form>
    </Modal>
  );
}

const runColumns: TableColumnsType<RunSummary> = [
  {
    title: '开始时间',
    dataIndex: 'leasedAt',
    width: 125,
    render: (v: string) => <Tooltip title={fmtFullTime(v)}>{fmtDateTime(v)}</Tooltip>,
  },
  { title: '状态', dataIndex: 'status', width: 100, render: (v: RunSummary['status']) => <RunStatusTag status={v} /> },
  {
    title: '结束原因',
    key: 'reason',
    render: (_, r) => (
      <div>
        <div>{r.endReason ? FINISH_REASON_LABELS[r.endReason] : r.status === 'leased' ? '进行中' : DASH}</div>
        {r.message && <div className="cell-sub">{r.message}</div>}
      </div>
    ),
  },
  { title: '入库 / 目标', key: 'count', width: 105, render: (_, r) => `${r.acceptedCount} / ${r.targetCount}` },
  { title: '页数', dataIndex: 'pages', width: 60 },
  {
    title: '采集引擎 · 出口代理',
    key: 'envIp',
    width: 240,
    render: (_, r) => {
      if (!r.profileLabel && !r.exitIp && !r.allocationMode) return DASH;
      return (
        <div>
          <Space size={4} wrap>
            {r.allocationMode === 'specified' && (
              <Tag color="geekblue" style={{ margin: 0 }}>
                固定
              </Tag>
            )}
            {r.allocationMode === 'random_idle' && (
              <Tag color="cyan" style={{ margin: 0 }}>
                自动
              </Tag>
            )}
            {r.profileLabel && <span>{r.profileLabel}</span>}
          </Space>
          {r.exitIp && r.exitIp !== r.profileLabel && (
            <div className="cell-sub">
              <code className="raw">{r.exitIp}</code>
            </div>
          )}
        </div>
      );
    },
  },
  {
    title: '耗时',
    key: 'duration',
    width: 105,
    render: (_, r) => fmtDuration(r.leasedAt, r.finishedAt ?? r.heartbeatAt),
  },
];

function RunHistoryDrawer({ track, onClose }: { track: Track | null; onClose: () => void }) {
  const runs = useRuns({ trackId: track?.id, limit: 50 }, { enabled: track != null });
  return (
    <Drawer
      open={track != null}
      onClose={onClose}
      width={780}
      title={track ? `运行历史：${track.name}` : '运行历史'}
      extra={<Button icon={<ReloadOutlined />} onClick={() => void runs.refetch()} loading={runs.isFetching} />}
    >
      <Table<RunSummary>
        size="small"
        rowKey="id"
        columns={runColumns}
        dataSource={runs.data ?? []}
        loading={runs.isPending && track != null}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: '这个任务还没有运行过' }}
      />
    </Drawer>
  );
}

function HotPresetsModal({
  open,
  existingTracks,
  onClose,
}: {
  open: boolean;
  existingTracks: Track[];
  onClose: () => void;
}) {
  const importPresets = useImportPresetTracks();
  const [platFilter, setPlatFilter] = useState<'all' | Platform | 'ml_cbt'>('all');
  const existingKeys = useMemo(
    () => new Set(existingTracks.map((t) => `${t.platform}::${t.url.trim()}`)),
    [existingTracks],
  );

  const missingKeys = useMemo(
    () => HOT_CATEGORY_PRESETS.filter((p) => !existingKeys.has(`${p.platform}::${p.url}`)).map((p) => p.key),
    [existingKeys],
  );

  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);

  useEffect(() => {
    if (open) setSelectedKeys(missingKeys);
  }, [open, missingKeys]);

  const filtered = useMemo(
    () =>
      platFilter === 'all'
        ? [...HOT_CATEGORY_PRESETS]
        : platFilter === 'ml_cbt'
          ? HOT_CATEGORY_PRESETS.filter((p) => p.platform === 'mercadolibre' && isMercadoLibreInternationalUrl(p.url))
          : HOT_CATEGORY_PRESETS.filter((p) => p.platform === platFilter),
    [platFilter],
  );

  const cols: TableColumnsType<HotCategoryPreset> = [
    {
      title: '平台',
      key: 'platform',
      width: 96,
      render: (_, p) => <PlatformTag platform={p.platform} site={p.site} />,
    },
    {
      title: '赛道',
      dataIndex: 'categoryGroup',
      width: 108,
      render: (v: string) => <Tag style={{ margin: 0 }}>{v}</Tag>,
    },
    {
      title: '热销榜单名称',
      key: 'name',
      render: (_, p) => (
        <div>
          <Space size={6} wrap>
            <span style={{ fontWeight: 600, color: '#0f172a' }}>{p.name}</span>
            {isMercadoLibreInternationalUrl(p.url) && (
              <Tag color="cyan" className="mini-tag" style={{ margin: 0 }}>
                ✈️ 跨境店
              </Tag>
            )}
          </Space>
          <div className="cell-sub">{p.desc}</div>
        </div>
      ),
    },
    {
      title: '状态',
      key: 'state',
      width: 88,
      align: 'center',
      render: (_, p) =>
        existingKeys.has(`${p.platform}::${p.url}`) ? (
          <Tag color="green" style={{ margin: 0 }}>
            已在监控
          </Tag>
        ) : (
          <Tag color="blue" style={{ margin: 0 }}>
            可导入
          </Tag>
        ),
    },
  ];

  return (
    <Modal
      open={open}
      title={`五大平台热销品类监控模板库（${HOT_CATEGORY_PRESETS.length} 个精选赛道 · 含亚马逊与全系灯具细分）`}
      width={800}
      onCancel={onClose}
      okText={selectedKeys.length > 0 ? `导入勾选的 ${selectedKeys.length} 个热销榜单` : '全部已在监控中'}
      okButtonProps={{ disabled: selectedKeys.length === 0 }}
      confirmLoading={importPresets.isPending}
      onOk={() =>
        importPresets.mutate(
          { keys: selectedKeys, enabled: true },
          {
            onSuccess: (res) => {
              notify.success(`已导入 ${res.added} 个热销品类监控榜单`);
              onClose();
            },
          },
        )
      }
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
        <div className="segmented-scroll-wrap">
          <Segmented
            size="small"
            value={platFilter}
            onChange={(v) => setPlatFilter(v as 'all' | Platform | 'ml_cbt')}
            options={[
              { value: 'all', label: `全部 (${HOT_CATEGORY_PRESETS.length})` },
              {
                value: 'ml_cbt',
                label: `✈️ 美客多跨境小类 (${HOT_CATEGORY_PRESETS.filter((x) => isMercadoLibreInternationalUrl(x.url)).length})`,
              },
              ...PLATFORMS.map((p) => ({
                value: p,
                label: `${PLATFORM_LABELS[p]} (${HOT_CATEGORY_PRESETS.filter((x) => x.platform === p).length})`,
              })),
            ]}
          />
        </div>
        <span className="muted" style={{ fontSize: 12 }}>
          已自动跳过当前已在监控的榜单，不会重复创建
        </span>
      </div>

      <Table<HotCategoryPreset>
        size="small"
        rowKey="key"
        columns={cols}
        dataSource={filtered}
        scroll={{ x: 'max-content', y: 380 }}
        pagination={false}
        rowSelection={{
          selectedRowKeys: selectedKeys,
          onChange: (keys) => setSelectedKeys(keys as string[]),
          getCheckboxProps: (record) => ({
            disabled: existingKeys.has(`${record.platform}::${record.url}`),
          }),
        }}
      />
    </Modal>
  );
}

type TrackFilterTab = 'all' | Platform | 'shop' | 'unscraped';

function TracksSection({
  onOpenSession,
  onSwitchToAccounts,
}: {
  onOpenSession: (sessionId: string) => void;
  onSwitchToAccounts: () => void;
}) {
  const overview = useOverview((data) => ((data?.activeRuns?.length ?? 0) > 0 || data?.batchQueue?.running ? 1000 : 4000));
  const activeRuns = overview.data?.activeRuns ?? [];
  const batchQueue = overview.data?.batchQueue;
  const activeByTrackId = new Map<number, RunSummary>();
  for (const r of activeRuns) {
    if (r.trackId != null) activeByTrackId.set(r.trackId, r);
  }
  const tracks = useTracks(activeRuns.length > 0 || batchQueue?.running ? 2000 : 5000);
  const proxiesQ = useProxies();
  const update = useUpdateTrack();
  const del = useDeleteTrack();
  const runNow = useRunTrackNow();
  const runBatch = useRunBatchTracks();
  const cancelBatch = useCancelBatchTracks();
  const cancelRun = useCancelRun();
  const [editing, setEditing] = useState<Track | null>(null);
  const [createKind, setCreateKind] = useState<TrackKind>('list');
  const [modalOpen, setModalOpen] = useState(false);
  const [presetOpen, setPresetOpen] = useState(false);
  const [history, setHistory] = useState<Track | null>(null);
  const [filterTab, setFilterTab] = useState<TrackFilterTab>('all');
  const [catFilter, setCatFilter] = useState<string | undefined>(undefined);
  const [kw, setKw] = useState('');

  const proxyById = new Map<number, ProxyRow>();
  for (const p of proxiesQ.data ?? []) proxyById.set(p.id, p);

  const openCreate = (kind: TrackKind = 'list') => {
    setEditing(null);
    setCreateKind(kind);
    setModalOpen(true);
  };

  const columns: TableColumnsType<Track> = [
    {
      title: '任务 / 店铺',
      key: 'name',
      width: 210,
      render: (_, t) => (
        <div>
          <Space size={6} align="center" wrap>
            {t.kind === 'shop' && (
              <Tag
                color={
                  t.shopTag === '自营'
                    ? 'green'
                    : t.shopTag === '福建'
                      ? 'orange'
                      : t.shopTag === '合作店'
                        ? 'cyan'
                        : 'purple'
                }
                className="mini-tag"
              >
                {t.shopTag || '店铺'}
              </Tag>
            )}
            {t.kind === 'shop' && t.excludeFromDiscover && (
              <Tooltip title="该店铺已开启选品库隔离，商品不进入公共选品库">
                <Tag color="gold" className="mini-tag" style={{ margin: 0 }}>
                  不入选品库
                </Tag>
              </Tooltip>
            )}
            {t.platform === 'mercadolibre' && isMercadoLibreInternationalUrl(t.url) && (
              <Tooltip title="已开启美客多左侧「✈️ Internacional（跨境店 / 中国直发）」筛选">
                <Tag color="cyan" className="mini-tag" style={{ margin: 0 }}>
                  ✈️ 跨境店
                </Tag>
              </Tooltip>
            )}
            <span className="track-name">{t.name}</span>
          </Space>
          <a href={t.url} target="_blank" rel="noreferrer" className="track-url ellipsis" title={t.url}>
            {t.url}
          </a>
        </div>
      ),
    },
    {
      title: '平台 · 站点',
      key: 'platform',
      width: 104,
      render: (_, t) => <PlatformTag platform={t.platform} site={t.site} />,
    },
    {
      title: '类目',
      key: 'categoryGroup',
      width: 108,
      render: (_, t) => {
        const cat = t.categoryGroup?.trim();
        if (!cat) return <span className="muted">—</span>;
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
      title: '账号 · 代理策略',
      key: 'proxyAlloc',
      width: 175,
      render: (_, t) => {
        const accountBadge = t.accountName ? (
          <Tag color="purple" className="mini-tag" style={{ margin: 0 }}>
            <UserOutlined /> {t.accountName}
          </Tag>
        ) : null;
        if (t.proxyLabel) {
          return (
            <div>
              <Space size={4} wrap>
                {accountBadge}
                <Tag color="blue" className="mini-tag" style={{ margin: 0 }}>
                  专属代理
                </Tag>
              </Space>
              <div className="cell-sub ellipsis" title={t.proxyLabel}>
                <code className="raw">{t.proxyLabel}</code>
              </div>
            </div>
          );
        }
        if (t.proxyId) {
          const p = proxyById.get(t.proxyId);
          return (
            <div>
              <Space size={4} wrap>
                {accountBadge}
                <Tag className="mini-tag" style={{ margin: 0 }}>
                  固定 · {p?.label ?? t.proxyName ?? `#${t.proxyId}`}
                </Tag>
              </Space>
              {p && (
                <div className="cell-sub ellipsis" title={p.maskedLabel}>
                  {p.country ? `${p.country} · ` : ''}
                  <code className="raw">{p.maskedLabel}</code>
                </div>
              )}
            </div>
          );
        }
        const rawExit = t.lastRun?.profileLabel || t.lastRun?.exitIp;
        const shortExit = rawExit
          ? rawExit.replace(/^反指纹内核\s*·\s*/, '').replace(/\s*·\s*(?:http|socks5):\/\/.*$/, '')
          : null;
        return (
          <div>
            <Space size={4} wrap>
              {accountBadge}
              <span style={{ fontSize: 12.5, color: '#475569' }}>
                {t.accountName ? '随账号代理' : '自动轮转'}
              </span>
            </Space>
            {shortExit && (
              <div className="cell-sub ellipsis" title={rawExit ?? undefined}>
                {shortExit}
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: '目标 · 周期',
      key: 'policy',
      width: 118,
      render: (_, t) => (
        <div style={{ whiteSpace: 'nowrap' }}>
          <Tooltip title={`单次最多翻 ${t.maxPages} 页`}>
            <span style={{ fontWeight: 500 }}>{t.targetCount} 条</span>
          </Tooltip>
          <div className="cell-sub" style={{ whiteSpace: 'nowrap' }}>
            {fmtHours(t.intervalHours)} · P{t.priority}
          </div>
        </div>
      ),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 60,
      render: (v: boolean, t) => (
        <Switch
          size="small"
          checked={v}
          loading={update.isPending && update.variables?.id === t.id}
          onChange={(checked) =>
            update.mutate({ id: t.id, body: { enabled: checked } }, { onSuccess: () => notify.success(checked ? '已启用' : '已停用') })
          }
        />
      ),
    },
    {
      title: '下次采集',
      dataIndex: 'nextDueAt',
      width: 96,
      render: (v: string, t) =>
        !t.enabled ? (
          <span className="muted" style={{ whiteSpace: 'nowrap' }}>已停用</span>
        ) : new Date(v).getTime() <= Date.now() ? (
          <Tooltip title={fmtFullTime(v)}>
            <Tag color="blue" style={{ margin: 0 }}>已到期</Tag>
          </Tooltip>
        ) : (
          <TimeAgo iso={v} />
        ),
    },
    {
      title: '运行状态 · 实时进度',
      key: 'lastRun',
      width: 215,
      render: (_, t) => {
        const live = activeByTrackId.get(t.id) ?? (t.lastRun?.status === 'leased' ? t.lastRun : null);
        if (live) {
          const done = Math.max(live.acceptedCount, live.observedCount, live.progress.observed ?? 0);
          const pct = live.targetCount > 0 ? Math.min(100, Math.round((done / live.targetCount) * 100)) : 0;
          const verifyId = live.progress.interactiveSessionId ?? null;
          return (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                <Space size={4}>
                  <Tag color={verifyId ? 'warning' : 'processing'} className="mini-tag" style={{ margin: 0 }}>
                    {verifyId ? '待过码' : '运行中'}
                  </Tag>
                  <span style={{ fontWeight: 600, color: verifyId ? '#d97706' : '#1d4ed8' }}>
                    已抓 {fmtInt(done)}/{fmtInt(live.targetCount)}
                  </span>
                </Space>
                {verifyId ? (
                  <a
                    href="#verify"
                    onClick={(e) => {
                      e.preventDefault();
                      onOpenSession(verifyId);
                    }}
                  >
                    点此过码
                  </a>
                ) : (
                  <span className="muted">{pct}%</span>
                )}
              </div>
              <Progress
                percent={pct}
                size="small"
                showInfo={false}
                status={verifyId ? 'exception' : 'active'}
                style={{ margin: '2px 0' }}
              />
              <div className="cell-sub ellipsis" title={live.progress.message ?? undefined}>
                {live.progress.message || `第 ${live.progress.page ?? 1} 页采集中…`}
              </div>
            </div>
          );
        }
        return t.lastRun ? (
          <div>
            <Space size={4}>
              <RunStatusTag status={t.lastRun.status} />
              {t.failStreak > 0 && (
                <Tag color={t.failStreak >= 3 ? 'red' : 'orange'} className="mini-tag" style={{ margin: 0 }}>
                  连败 {t.failStreak}
                </Tag>
              )}
            </Space>
            <div className="cell-sub">
              入库 {t.lastRun.acceptedCount}/{t.lastRun.targetCount} · {fmtRelative(t.lastRun.finishedAt ?? t.lastRun.leasedAt)}
            </div>
          </div>
        ) : (
          <span className="muted">未运行</span>
        );
      },
    },
    {
      title: '已采商品',
      dataIndex: 'productCount',
      width: 78,
      align: 'right',
      render: (v: number, t) => (
        v > 0 ? (
          t.kind === 'shop' && t.excludeFromDiscover ? (
            <Link to={`/shops?shopId=${t.id}`}>{fmtInt(v)} 款</Link>
          ) : (
            <Link to={`/discover?trackId=${t.id}&sort=lastSeen&order=desc`}>{fmtInt(v)} 款</Link>
          )
        ) : (
          <span className="muted">0</span>
        )
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 152,
      render: (_, t) => {
        const live = activeByTrackId.get(t.id);
        return (
          <Space size={4}>
            {live ? (
              <Popconfirm
                title="停止本次采集？"
                onConfirm={() => cancelRun.mutate(live.id, { onSuccess: () => notify.info('已发送停止指令') })}
              >
                <Button type="link" size="small" danger style={{ padding: '0 4px' }} loading={cancelRun.isPending}>
                  停止
                </Button>
              </Popconfirm>
            ) : (
              <Tooltip title="立即启动抓取，右下角与本行将每秒实时显示已抓取条数">
                <Button
                  type="link"
                  size="small"
                  style={{ padding: '0 4px' }}
                  loading={runNow.isPending && runNow.variables === t.id}
                  onClick={() =>
                    runNow.mutate(t.id, {
                      onSuccess: (res) => {
                        if (res.engine === 'patchright') {
                          notify.info(`已启动「${t.name}」，正在实时反馈抓取条数…`);
                        } else if (res.engine === 'remote_worker') {
                          notify.success(`已派发至远程专用采集机队列：「${t.name}」将在 1~2 秒内自动领单抓取并实时回传！`);
                        } else if (res.engine === 'commercial_api') {
                          notify.info(`已调用商业 API 抓取「${t.name}」，正在实时反馈进度…`);
                        } else {
                          notify.success('已设为立即到期，等待抓取引擎领取执行');
                        }
                      },
                    })
                  }
                >
                  运行
                </Button>
              </Tooltip>
            )}
          <Button type="link" size="small" style={{ padding: '0 4px' }} onClick={() => setHistory(t)}>
            历史
          </Button>
          <Button
            type="link"
            size="small"
            style={{ padding: '0 4px' }}
            onClick={() => {
              setEditing(t);
              setModalOpen(true);
            }}
          >
            编辑
          </Button>
          <Popconfirm
            title="删除这个任务？"
            description="任务会停止采集，历史排名数据保留。"
            okText="删除"
            okButtonProps={{ danger: true }}
            onConfirm={() => del.mutate(t.id, { onSuccess: () => notify.success('任务已删除') })}
          >
            <Button type="link" size="small" danger style={{ padding: '0 4px' }}>
              删除
            </Button>
          </Popconfirm>
          </Space>
        );
      },
    },
  ];

  const list = tracks.data ?? [];
  const qLower = kw.trim().toLowerCase();

  const trackCategoryOptions = useMemo(() => {
    const counts = new Map<string, number>();
    let uncategorizedCnt = 0;
    for (const t of list) {
      const c = t.categoryGroup?.trim();
      if (c) counts.set(c, (counts.get(c) ?? 0) + 1);
      else uncategorizedCnt += 1;
    }
    const opts = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([name, cnt]) => ({ value: name, label: `${name} (${cnt})` }));
    if (uncategorizedCnt > 0) {
      opts.push({ value: '__none__', label: `未设类目 (${uncategorizedCnt})` });
    }
    return opts;
  }, [list]);

  const visibleList = useMemo(
    () =>
      list.filter((t) => {
        if (filterTab === 'shop' && t.kind !== 'shop') return false;
        if (filterTab === 'unscraped' && t.productCount > 0) return false;
        if (filterTab !== 'all' && filterTab !== 'shop' && filterTab !== 'unscraped' && t.platform !== filterTab) return false;
        if (catFilter === '__none__' && t.categoryGroup?.trim()) return false;
        if (catFilter && catFilter !== '__none__' && (t.categoryGroup?.trim() ?? '') !== catFilter) return false;
        if (
          qLower &&
          !t.name.toLowerCase().includes(qLower) &&
          !t.url.toLowerCase().includes(qLower) &&
          !(t.categoryGroup ?? '').toLowerCase().includes(qLower)
        ) {
          return false;
        }
        return true;
      }),
    [list, filterTab, catFilter, qLower],
  );

  const countByPlat = (p: Platform) => list.filter((t) => t.platform === p).length;
  const shopCount = list.filter((t) => t.kind === 'shop').length;
  const unscrapedCount = list.filter((t) => t.enabled && t.productCount === 0).length;
  const resetCooldowns = useResetProxyCooldowns();
  const resumePaused = useResumePausedBatchTracks();
  const [recoveringPlatform, setRecoveringPlatform] = useState<Platform | null>(null);
  const pausedCount = batchQueue?.pausedCount ?? 0;
  const pausedPlatforms = batchQueue?.pausedPlatforms ?? [];

  const handleRecoverPausedPlatform = async (plat: Platform) => {
    if (recoveringPlatform) return;
    setRecoveringPlatform(plat);
    try {
      const [coolRes, resumeRes] = await Promise.all([
        resetCooldowns.mutateAsync({ platform: plat }),
        resumePaused.mutateAsync({ platform: plat }),
      ]);
      notify.success(
        `已解冷 ${PLATFORM_LABELS[plat]} ${coolRes.resetCount} 条代理${
          resumeRes.resumed > 0 ? `，并恢复续跑 ${resumeRes.resumed} 个挂起任务！` : '，已解除该平台熔断状态'
        }`,
      );
    } catch {
      // 错误提示由全局 MutationCache 处理
    } finally {
      setRecoveringPlatform(null);
    }
  };

  return (
    <>
      {batchQueue &&
        (batchQueue.running || batchQueue.totalEnqueued > 0 || pausedCount > 0 || pausedPlatforms.length > 0) &&
        (batchQueue.running || batchQueue.completedCount > 0 || pausedCount > 0 || pausedPlatforms.length > 0) && (
        <div className="batch-progress-banner">
          <div style={{ flex: 1, minWidth: 260 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4, flexWrap: 'wrap' }}>
              <Tag color={batchQueue.running ? 'processing' : pausedCount > 0 || pausedPlatforms.length > 0 ? 'warning' : 'success'} style={{ margin: 0 }}>
                {batchQueue.running
                  ? '跨平台调速队列执行中'
                  : pausedCount > 0 || pausedPlatforms.length > 0
                    ? '部分平台触发风控熔断待续跑'
                    : '本轮批量巡检已完成'}
              </Tag>
              {batchQueue.coolingWaitSec && batchQueue.coolingWaitSec > 0 && (
                <Tag color="cyan" style={{ margin: 0 }}>
                  调速器平滑等待 {batchQueue.coolingWaitSec}s
                </Tag>
              )}
              {pausedCount > 0 && (
                <Tag color="orange" style={{ margin: 0 }}>
                  已熔断挂起 {pausedCount} 个任务
                </Tag>
              )}
              <span style={{ fontWeight: 600, color: '#0f172a', fontSize: 13.5 }}>
                已完成 {batchQueue.completedCount} / {batchQueue.totalEnqueued} 个监控链接
              </span>
              <span style={{ fontSize: 12.5, color: '#475569' }}>
                成功 <b style={{ color: '#16a34a' }}>{batchQueue.succeededCount}</b>
                {batchQueue.blockedCount > 0 && (
                  <> · 需登录/风控 <b style={{ color: '#d97706' }}>{batchQueue.blockedCount}</b></>
                )}
                {batchQueue.failedCount > 0 && (
                  <> · 失败 <b style={{ color: '#dc2626' }}>{batchQueue.failedCount}</b></>
                )}
                {' · '}本轮累计抓入 <b style={{ color: '#1d4ed8' }}>+{fmtInt(batchQueue.acceptedItems)}</b> 款商品
              </span>
            </div>
            {pausedPlatforms.length > 0 && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                {pausedPlatforms.map((plat) => (
                  <span key={plat} className="paused-plat-pill">
                    <span>{PLATFORM_LABELS[plat]} 已熔断暂停</span>
                    <Button
                      size="small"
                      type="link"
                      icon={<FireOutlined />}
                      style={{ padding: '0 2px', height: 20, fontSize: 12, color: '#c2410c', fontWeight: 600 }}
                      loading={recoveringPlatform === plat}
                      onClick={() => void handleRecoverPausedPlatform(plat)}
                    >
                      解冷恢复
                    </Button>
                  </span>
                ))}
              </div>
            )}
            <Progress
              percent={
                batchQueue.totalEnqueued > 0
                  ? Math.min(100, Math.round((batchQueue.completedCount / batchQueue.totalEnqueued) * 100))
                  : 0
              }
              size="small"
              status={batchQueue.running ? 'active' : 'normal'}
              style={{ margin: 0 }}
            />
          </div>
          <Space size={8} wrap>
            {pausedCount > 0 && (
              <Button
                size="small"
                type="primary"
                icon={<PlayCircleOutlined />}
                loading={resumePaused.isPending}
                onClick={() =>
                  resumePaused.mutate(
                    {},
                    {
                      onSuccess: (res) =>
                        notify.success(`已恢复续跑 ${res.resumed} 个熔断挂起任务！`),
                    },
                  )
                }
              >
                恢复续跑 ({pausedCount})
              </Button>
            )}
            {batchQueue.running && (
              <Popconfirm
                title="停止当前批量抓取队列？"
                description="排队中的任务将清空，正在抓取的任务也会发送停止信号。"
                onConfirm={() => cancelBatch.mutate(undefined, { onSuccess: () => notify.info('已停止批量抓取队列') })}
              >
                <Button size="small" danger icon={<StopOutlined />} loading={cancelBatch.isPending}>
                  停止队列
                </Button>
              </Popconfirm>
            )}
          </Space>
        </div>
      )}

      <Card
        title={
          <Space size={8}>
            <span>监控榜单与店铺列表</span>
            <Tag style={{ margin: 0 }}>{list.length}</Tag>
          </Space>
        }
        className="section-card"
        extra={
          <Space size={8} wrap>
            {unscrapedCount > 0 && (
              <Button
                type="primary"
                ghost
                icon={<PlayCircleOutlined />}
                loading={runBatch.isPending}
                onClick={() =>
                  runBatch.mutate(
                    { onlyUnscraped: true, silentBackground: true },
                    {
                      onSuccess: (res) =>
                        notify.success(`已将 ${res.enqueued} 个待首抓链接加入跨平台交错抓取队列！`),
                    },
                  )
                }
              >
                抓取待采链接 ({unscrapedCount})
              </Button>
            )}
            <Popconfirm
              title={`将当前筛选下的 ${visibleList.filter((t) => t.enabled).length} 个启用链接全部加入巡检队列？`}
              description="系统将按五大平台交错调度并在后台静默采集，不弹窗遮挡桌面。"
              okText="立即开抓"
              onConfirm={() =>
                runBatch.mutate(
                  {
                    trackIds: visibleList.filter((t) => t.enabled).map((t) => t.id),
                    silentBackground: true,
                  },
                  {
                    onSuccess: (res) =>
                      notify.success(`已启动全量巡检：共 ${res.enqueued} 个链接进入后台交错采集队列`),
                  },
                )
              }
            >
              <Button icon={<ThunderboltOutlined />} loading={runBatch.isPending}>
                一键批量抓取
              </Button>
            </Popconfirm>
            <Button icon={<UserOutlined />} onClick={onSwitchToAccounts}>
              买家 Cookie 池
            </Button>
            <Button icon={<FireOutlined />} onClick={() => setPresetOpen(true)}>
              热门品类库
            </Button>
            <Button icon={<ShopOutlined />} onClick={() => openCreate('shop')}>
              新建店铺
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreate('list')}>
              新建榜单
            </Button>
          </Space>
        }
        styles={{ body: { padding: list.length ? 0 : undefined } }}
      >
        {list.length > 0 && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              padding: '10px 16px',
              borderBottom: '1px solid #f1f5f9',
              background: '#fcfdfe',
            }}
          >
            <div className="segmented-scroll-wrap">
              <Segmented<TrackFilterTab>
                size="small"
                value={filterTab}
                onChange={setFilterTab}
                options={[
                  { value: 'all', label: `全部 (${list.length})` },
                  { value: 'amazon', label: `亚马逊 (${countByPlat('amazon')})` },
                  { value: 'temu', label: `Temu (${countByPlat('temu')})` },
                  { value: 'walmart', label: `Walmart (${countByPlat('walmart')})` },
                  { value: 'ebay', label: `eBay (${countByPlat('ebay')})` },
                  { value: 'mercadolibre', label: `美客多 (${countByPlat('mercadolibre')})` },
                  ...(shopCount > 0 ? [{ value: 'shop' as const, label: `店铺 (${shopCount})` }] : []),
                  ...(unscrapedCount > 0 ? [{ value: 'unscraped' as const, label: `待首抓 (${unscrapedCount})` }] : []),
                ]}
              />
            </div>
            <Space size={8} wrap>
              <Select
                allowClear
                showSearch
                size="small"
                optionFilterProp="label"
                placeholder="按类目筛选"
                value={catFilter}
                onChange={(v) => setCatFilter(v)}
                style={{ width: 150 }}
                options={trackCategoryOptions}
              />
              <Input.Search
                allowClear
                size="small"
                placeholder="搜榜单、类目或店铺名…"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                style={{ width: 200 }}
              />
            </Space>
          </div>
        )}

        {!tracks.isPending && list.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <div>
                <div>还没有采集任务</div>
                <div className="muted">支持一键导入五大平台热销品类，或自定义榜单与竞品店铺监控。</div>
              </div>
            }
          >
            <Space>
              <Button icon={<FireOutlined />} onClick={() => setPresetOpen(true)}>
                导入热门品类
              </Button>
              <Button icon={<ShopOutlined />} onClick={() => openCreate('shop')}>
                添加竞品店铺
              </Button>
              <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreate('list')}>
                新建榜单任务
              </Button>
            </Space>
          </Empty>
        ) : (
          <Table<Track>
            rowKey="id"
            size="middle"
            columns={columns}
            dataSource={visibleList}
            loading={tracks.isPending}
            scroll={{ x: 'max-content' }}
            pagination={
              visibleList.length > 15
                ? { pageSize: 15, showSizeChanger: true, pageSizeOptions: [15, 30, 50], showTotal: (t) => `共 ${t} 个监控任务` }
                : false
            }
          />
        )}
        <TrackModal open={modalOpen} track={editing} initialKind={createKind} onClose={() => setModalOpen(false)} />
        <HotPresetsModal open={presetOpen} existingTracks={list} onClose={() => setPresetOpen(false)} />
        <RunHistoryDrawer track={history} onClose={() => setHistory(null)} />
      </Card>
    </>
  );
}

export function CollectPage() {
  const ctx = useOutletContext<{ openBrowserSession?: (sessionId: string) => void } | undefined>();
  const openSession = (sessionId: string) => ctx?.openBrowserSession?.(sessionId);
  const [viewTab, setViewTab] = useState<'tasks' | 'accounts' | 'gates' | 'resources'>('tasks');
  const accountsQ = usePlatformAccounts(8000);
  const gateEventsQ = useGateEvents(undefined, 10000);
  const accounts = accountsQ.data ?? [];
  const loggedInCount = accounts.filter((a) => a.loginState === 'logged_in').length;
  const needsHumanCount = accounts.filter((a) => a.status === 'needs_human').length;
  const unresolvedGates = (gateEventsQ.data ?? []).filter((g) => !g.resolvedAt).length;

  return (
    <div className="page">
      <StatusBar />
      <Tabs
        activeKey={viewTab}
        onChange={(k) => setViewTab(k as 'tasks' | 'accounts' | 'gates' | 'resources')}
        items={[
          {
            key: 'tasks',
            label: (
              <Space size={6}>
                <PlayCircleOutlined />
                <span>监控任务与批量巡检</span>
              </Space>
            ),
            children: (
              <>
                <ActiveRuns onOpenSession={openSession} />
                <RecentProblems />
                <TracksSection onOpenSession={openSession} onSwitchToAccounts={() => setViewTab('accounts')} />
              </>
            ),
          },
          {
            key: 'accounts',
            label: (
              <Space size={6}>
                <UserOutlined />
                <span>买家账号与槽位池</span>
                <Tag color={needsHumanCount > 0 ? 'error' : loggedInCount > 0 ? 'green' : 'blue'} style={{ margin: 0 }}>
                  {needsHumanCount > 0 ? `${needsHumanCount} 待验证` : `${loggedInCount}/${accounts.length} 已登录`}
                </Tag>
              </Space>
            ),
            children: (
              <Card
                className="section-card"
                title="平台买家账号与抗风控持久化槽位池（1号1IP 隔离）"
                extra={<span className="muted" style={{ fontSize: 12 }}>支持一键批量建槽位绑定 SOCKS5 代理，或粘贴 Copy as cURL / F12 Cookies / JSON 登录态，同平台自动轮转复用</span>}
              >
                <AccountPoolSection onOpenSession={openSession} />
              </Card>
            ),
          },
          {
            key: 'gates',
            label: (
              <Space size={6}>
                <CameraOutlined />
                <span>风控监控与验证截图</span>
                {unresolvedGates > 0 && (
                  <Tag color="warning" style={{ margin: 0 }}>
                    {unresolvedGates}
                  </Tag>
                )}
              </Space>
            ),
            children: <GateMonitorSection onOpenSession={openSession} onSwitchToAccounts={() => setViewTab('accounts')} />,
          },
          {
            key: 'resources',
            label: (
              <Space size={6}>
                <SettingOutlined />
                <span>代理池与采集引擎</span>
              </Space>
            ),
            children: <ScraperCenterSection onOpenSession={openSession} />,
          },
        ]}
      />
    </div>
  );
}
