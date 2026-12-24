import {
  CloudDownloadOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  DesktopOutlined,
  DownOutlined,
  FireOutlined,
  GlobalOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import type {
  BrowserChannel,
  CommercialApiProvider,
  Platform,
  ProxyRow,
  ProxySubscriptionCreateInput,
  ScraperConfigUpdate,
  ScraperEngine,
  TemuCdpScope,
} from '@radar/contracts';
import { COMMERCIAL_API_LABELS, PLATFORMS, PLATFORM_LABELS, PROXY_STATUS_LABELS } from '@radar/contracts';
import type { MenuProps, TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import {
  useCreateProxies,
  useCreateProxySubscription,
  useDeleteProxy,
  useDeleteProxySubscription,
  usePlatformAccounts,
  useProbeAllProxies,
  useProxies,
  useProxySubscriptions,
  useResetProxyCooldowns,
  useSaveScraperConfig,
  useScraperConfig,
  useSyncProxySubscription,
  useTestCdpChrome,
  useTestGateWebhook,
  useTestProxy,
  useTestScraper,
  useTestWorkerHub,
  useUpdateProxy,
  useUpdateProxySubscription,
  useWorkerBridgeStatus,
} from '../api/hooks';
import { fmtDateTime } from '../lib/format';
import { notify } from '../lib/notify';
import { AccountPoolSection } from './AccountPoolSection';
import { BrowserWindowsStatusBar } from './BrowserWindowsPopover';

const PROXY_STATUS_COLORS: Record<ProxyRow['status'], string> = {
  idle: 'green',
  busy: 'processing',
  cooldown: 'warning',
  error: 'red',
};

const AMERICAS_CODES = new Set(['US', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'UY']);
const EUROPE_CODES = new Set([
  'GB', 'UK', 'DE', 'FR', 'IT', 'ES', 'NL', 'PL', 'SE', 'CH', 'IE', 'PT', 'BE', 'AT', 'CZ', 'FI', 'NO', 'DK',
]);
const APAC_CODES = new Set(['JP', 'KR', 'SG', 'HK', 'TW', 'MY', 'AU', 'NZ', 'TH', 'VN', 'ID', 'PH', 'IN']);

type ProxyRegionFilter = 'all' | 'us' | 'americas' | 'europe' | 'apac' | 'issues';

interface ActivePlatformCooldown {
  platform: string;
  label: string;
  remainLabel: string;
  until: string;
  error?: string | null;
  hits?: number;
}

function getActivePlatformCooldowns(p: ProxyRow): ActivePlatformCooldown[] {
  const now = Date.now();
  const out: ActivePlatformCooldown[] = [];
  for (const [plat, entry] of Object.entries(p.platformCooldowns ?? {})) {
    if (!entry?.until) continue;
    const msLeft = new Date(entry.until).getTime() - now;
    if (!Number.isFinite(msLeft) || msLeft <= 0) continue;
    const mins = Math.max(1, Math.ceil(msLeft / 60_000));
    const remainLabel = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60 ? `${mins % 60}m` : ''}` : `${mins}m`;
    const label = (PLATFORM_LABELS as Record<string, string>)[plat] ?? plat;
    out.push({ platform: plat, label, remainLabel, until: entry.until, error: entry.error, hits: entry.hits });
  }
  return out;
}

function diagnoseWorkerHubError(raw: string): string | null {
  const low = raw.toLowerCase();
  if (low.includes('401') || low.includes('403') || low.includes('unauthorized') || low.includes('token')) {
    return '鉴权令牌不匹配，请核对「云端通信令牌」是否与云端主库一致。';
  }
  if (low.includes('socks') || low.includes('proxy')) {
    return '本地系统代理环境变量干扰连接或代理不可达，建议检查网络直连配置。';
  }
  if (low.includes('econnrefused')) {
    return '目标端口拒绝连接：请确认云端主库服务已启动且安全组/防火墙已放行端口。';
  }
  if (low.includes('etimedout') || low.includes('timeout') || low.includes('abort')) {
    return '握手超时：请检查云端主库地址是否可达或网络延迟是否过高。';
  }
  if (low.includes('enotfound') || low.includes('dns')) {
    return '域名无法解析：请检查云端主库 URL 拼写或本机 DNS 设置。';
  }
  if (low.includes('fetch failed')) {
    return '网络连接失败：可能是云端服务未启动、防火墙拦截或本机代理变量干扰。';
  }
  return null;
}

interface AddProxyForm {
  label?: string;
  country?: string;
  proxyUrls: string;
}

interface PatchrightForm {
  headless: boolean;
  browserChannel: BrowserChannel;
  maxConcurrency: number;
  timeoutSec: number;
  persistProfile: boolean;
  manualIntervention: boolean;
  manualTimeoutSec: number;
  governorEnabled: boolean;
  paceStartSec: number;
  paceFloorSec: number;
  paceCeilSec: number;
  restAfterRuns: number;
  circuitBreakOnGate: boolean;
  sessionWarmup: boolean;
  gateWebhookUrl: string;
  temuCdpEnabled: boolean;
  temuCdpScope: TemuCdpScope;
  temuCdpEndpoint: string;
}

interface CommercialApiForm {
  apiProvider: CommercialApiProvider;
  apiKey?: string;
  apiEndpoint?: string;
  brightDataZone?: string;
  renderJs: boolean;
  premiumProxy: boolean;
  maxConcurrency: number;
  testUrl?: string;
}

interface WorkerBridgeForm {
  workerBridgeEnabled: boolean;
  workerHubUrl: string;
  workerToken?: string;
  workerLabel: string;
}

export function ScraperCenterSection({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void;
}) {
  const cfgQ = useScraperConfig();
  const saveCfg = useSaveScraperConfig();
  const testEngine = useTestScraper();
  const testCdp = useTestCdpChrome();
  const testWebhook = useTestGateWebhook();
  const testWorkerHub = useTestWorkerHub();
  const workerStatusQ = useWorkerBridgeStatus(6_000);
  const proxiesQ = useProxies(8_000);
  const subsQ = useProxySubscriptions(15_000);
  const accountsQ = usePlatformAccounts(10_000);
  const createProxies = useCreateProxies();
  const createSub = useCreateProxySubscription();
  const syncSub = useSyncProxySubscription();
  const updateSub = useUpdateProxySubscription();
  const deleteSub = useDeleteProxySubscription();
  const probeAll = useProbeAllProxies();
  const resetCooldowns = useResetProxyCooldowns();
  const updateProxy = useUpdateProxy();
  const deleteProxy = useDeleteProxy();
  const testProxy = useTestProxy();

  const cfg = cfgQ.data;
  const [activeTab, setActiveTab] = useState<ScraperEngine>('patchright');
  const [configTab, setConfigTab] = useState<'proxies' | 'accounts' | 'engine'>('proxies');
  const [regionFilter, setRegionFilter] = useState<ProxyRegionFilter>('all');
  const [addOpen, setAddOpen] = useState(false);
  const [subOpen, setSubOpen] = useState(false);
  const [syncingSubId, setSyncingSubId] = useState<number | null>(null);
  const [testBanner, setTestBanner] = useState<{ ok: boolean; msg: string } | null>(null);
  const [testingProxyId, setTestingProxyId] = useState<number | null>(null);

  const [patchForm] = Form.useForm<PatchrightForm>();
  const [apiForm] = Form.useForm<CommercialApiForm>();
  const [workerForm] = Form.useForm<WorkerBridgeForm>();
  const [proxyForm] = Form.useForm<AddProxyForm>();
  const [subForm] = Form.useForm<ProxySubscriptionCreateInput>();

  const watchedProvider = Form.useWatch('apiProvider', apiForm) ?? cfg?.apiProvider ?? 'scraperapi';

  useEffect(() => {
    if (!cfg) return;
    const nextEngine: ScraperEngine =
      cfg.engine === 'remote_worker' || cfg.engine === 'commercial_api' ? cfg.engine : 'patchright';
    setActiveTab(nextEngine);
    patchForm.setFieldsValue({
      headless: cfg.headless,
      browserChannel: cfg.browserChannel,
      maxConcurrency: cfg.maxConcurrency,
      timeoutSec: cfg.timeoutSec,
      persistProfile: cfg.persistProfile,
      manualIntervention: cfg.manualIntervention,
      manualTimeoutSec: cfg.manualTimeoutSec,
      governorEnabled: cfg.governorEnabled,
      paceStartSec: cfg.paceStartSec,
      paceFloorSec: cfg.paceFloorSec,
      paceCeilSec: cfg.paceCeilSec,
      restAfterRuns: cfg.restAfterRuns,
      circuitBreakOnGate: cfg.circuitBreakOnGate,
      sessionWarmup: cfg.sessionWarmup,
      gateWebhookUrl: cfg.gateWebhookUrl,
      temuCdpEnabled: cfg.temuCdpEnabled ?? false,
      temuCdpScope: cfg.temuCdpScope ?? 'shop_only',
      temuCdpEndpoint: cfg.temuCdpEndpoint ?? 'http://127.0.0.1:9222',
    });
    apiForm.setFieldsValue({
      apiProvider: cfg.apiProvider,
      apiKey: '',
      apiEndpoint: cfg.apiEndpoint,
      brightDataZone: cfg.brightDataZone,
      renderJs: cfg.renderJs,
      premiumProxy: cfg.premiumProxy,
      maxConcurrency: cfg.maxConcurrency,
    });
    workerForm.setFieldsValue({
      workerBridgeEnabled: cfg.workerBridgeEnabled,
      workerHubUrl: cfg.workerHubUrl,
      workerToken: '',
      workerLabel: cfg.workerLabel,
    });
  }, [cfg, patchForm, apiForm, workerForm]);

  const switchEngine = (engine: ScraperEngine) => {
    setActiveTab(engine);
    setTestBanner(null);
    if (!cfg || cfg.engine === engine) return;
    const shortName =
      engine === 'remote_worker'
        ? '远程专用采集机（Worker 领单）'
        : engine === 'commercial_api'
          ? '商业抓取 API'
          : 'Patchright 反指纹内核';
    saveCfg.mutate(
      { engine },
      {
        onSuccess: () => notify.success(`已切换主采集引擎 → ${shortName}`),
      },
    );
  };

  const buildPatchrightDraft = (): ScraperConfigUpdate => {
    const v = patchForm.getFieldsValue();
    return {
      engine: 'patchright',
      headless: v.headless,
      browserChannel: v.browserChannel,
      maxConcurrency: v.maxConcurrency,
      timeoutSec: v.timeoutSec,
      persistProfile: v.persistProfile,
      manualIntervention: v.manualIntervention,
      manualTimeoutSec: v.manualTimeoutSec,
      governorEnabled: v.governorEnabled,
      paceStartSec: v.paceStartSec,
      paceFloorSec: v.paceFloorSec,
      paceCeilSec: v.paceCeilSec,
      restAfterRuns: v.restAfterRuns,
      circuitBreakOnGate: v.circuitBreakOnGate,
      sessionWarmup: v.sessionWarmup,
      gateWebhookUrl: v.gateWebhookUrl?.trim() ?? '',
      temuCdpEnabled: Boolean(v.temuCdpEnabled),
      temuCdpScope: v.temuCdpScope ?? 'shop_only',
      temuCdpEndpoint: v.temuCdpEndpoint?.trim() || 'http://127.0.0.1:9222',
    };
  };

  const buildCommercialDraft = (): ScraperConfigUpdate => {
    const v = apiForm.getFieldsValue();
    return {
      engine: 'commercial_api',
      apiProvider: v.apiProvider,
      ...(v.apiKey?.trim() ? { apiKey: v.apiKey.trim() } : {}),
      apiEndpoint: v.apiEndpoint?.trim() ?? '',
      brightDataZone: v.brightDataZone?.trim() || 'web_unlocker1',
      renderJs: v.renderJs,
      premiumProxy: v.premiumProxy,
      maxConcurrency: v.maxConcurrency,
    };
  };

  const proxyColumns: TableColumnsType<ProxyRow> = [
    {
      title: '代理节点',
      key: 'label',
      width: 265,
      render: (_, p) => (
        <div>
          <Space size={4} wrap>
            <span style={{ fontWeight: 500 }}>{p.label}</span>
            {p.qualityTier === 'residential' && (
              <Tag color="green" style={{ margin: 0, fontSize: 11 }}>
                原生/家宽
              </Tag>
            )}
            {p.qualityTier === 'iepl' && (
              <Tag color="geekblue" style={{ margin: 0, fontSize: 11 }}>
                专线
              </Tag>
            )}
            {p.protocol && (
              <Tag style={{ margin: 0, fontSize: 11 }}>
                {p.protocol.toUpperCase()}
              </Tag>
            )}
          </Space>
          <div className="cell-sub">
            <code className="raw">{p.maskedLabel}</code>
          </div>
        </div>
      ),
    },
    {
      title: '地区',
      dataIndex: 'country',
      width: 72,
      align: 'center',
      render: (c: string | null) => (c ? <Tag color="blue">{c}</Tag> : <span className="muted">待检</span>),
    },
    {
      title: '延迟',
      dataIndex: 'latencyMs',
      width: 82,
      align: 'center',
      render: (ms: number | null | undefined) =>
        ms ? (
          <Tag color={ms <= 260 ? 'green' : ms <= 550 ? 'cyan' : 'orange'} style={{ margin: 0 }}>
            {ms}ms
          </Tag>
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      title: '状态 · 平台分流冷却',
      key: 'status',
      width: 210,
      render: (_, p) => {
        const platCds = getActivePlatformCooldowns(p);
        return (
          <div>
            <Space size={4} wrap>
              <Tag color={p.enabled ? PROXY_STATUS_COLORS[p.status] : 'default'} style={{ margin: 0 }}>
                {p.enabled ? (p.status === 'cooldown' ? '全局冷却' : PROXY_STATUS_LABELS[p.status]) : '已停用'}
              </Tag>
              {platCds.map((cd) => (
                <Tooltip
                  key={cd.platform}
                  title={
                    <div style={{ fontSize: 12 }}>
                      <div>
                        <b>{cd.label} 独立冷却</b>（不影响其他平台使用该代理）
                      </div>
                      <div>解冷时间：{fmtDateTime(cd.until)}{cd.hits ? ` · 连续 ${cd.hits} 次` : ''}</div>
                      {cd.error && <div>原因：{cd.error}</div>}
                    </div>
                  }
                >
                  <Tag color="orange" className="mini-tag" style={{ margin: 0, cursor: 'help' }}>
                    {cd.label} 冷却 {cd.remainLabel}
                  </Tag>
                </Tooltip>
              ))}
            </Space>
            {p.status === 'cooldown' && p.cooldownUntil && (
              <div className="cell-sub">全局冷却至 {fmtDateTime(p.cooldownUntil)}</div>
            )}
            {p.lastError && (
              <div className="cell-sub text-warn ellipsis" title={p.lastError}>
                {p.lastError}
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: '健康度',
      dataIndex: 'healthScore',
      width: 82,
      render: (v: number) => <Tag color={v >= 80 ? 'green' : v >= 50 ? 'orange' : 'red'}>{v} 分</Tag>,
    },
    {
      title: '今日',
      dataIndex: 'dailyRuns',
      width: 72,
      align: 'center',
      render: (v: number) => `${v} 次`,
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 64,
      render: (v: boolean, p) => (
        <Switch
          size="small"
          checked={v}
          onChange={(checked) =>
            updateProxy.mutate({ id: p.id, body: { enabled: checked } }, { onSuccess: () => notify.success(checked ? '已启用代理' : '已停用代理') })
          }
        />
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_, p) => (
        <Space size={4}>
          <Button
            type="link"
            size="small"
            style={{ padding: '0 4px' }}
            loading={testingProxyId === p.id && testProxy.isPending}
            onClick={() => {
              setTestingProxyId(p.id);
              testProxy.mutate(p.id, {
                onSuccess: (res) => {
                  if (res.ok) notify.success(res.message);
                  else notify.error(res.message);
                },
                onSettled: () => setTestingProxyId(null),
              });
            }}
          >
            测速检IP
          </Button>
          {(p.status === 'cooldown' || p.status === 'error' || getActivePlatformCooldowns(p).length > 0) && (
            <Button
              type="link"
              size="small"
              style={{ padding: '0 4px' }}
              onClick={() =>
                updateProxy.mutate({ id: p.id, body: { clearCooldown: true } }, { onSuccess: () => notify.success('已重置代理状态并清空平台冷却') })
              }
            >
              恢复
            </Button>
          )}
          <Popconfirm
            title="删除这条代理？"
            okText="删除"
            okButtonProps={{ danger: true }}
            onConfirm={() => deleteProxy.mutate(p.id, { onSuccess: () => notify.success('代理已删除') })}
          >
            <Button type="link" size="small" danger style={{ padding: '0 4px' }}>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const proxies = proxiesQ.data ?? [];
  const subscriptions = subsQ.data ?? [];
  const accounts = accountsQ.data ?? [];

  const proxyHealth = useMemo(() => {
    let usHealthy = 0;
    let americasHealthy = 0;
    let europeHealthy = 0;
    let apacHealthy = 0;
    let platformCooled = 0;
    let errored = 0;
    const cooledByPlatform: Record<string, number> = {};

    for (const p of proxies) {
      const code = (p.country || '').trim().toUpperCase();
      const activeCds = getActivePlatformCooldowns(p);
      if (activeCds.length > 0 || p.status === 'cooldown') {
        platformCooled += 1;
      }
      for (const cd of activeCds) {
        cooledByPlatform[cd.platform] = (cooledByPlatform[cd.platform] ?? 0) + 1;
      }
      if (!p.enabled) continue;
      if (p.status === 'error') {
        errored += 1;
        continue;
      }
      if (code === 'US') usHealthy += 1;
      if (AMERICAS_CODES.has(code)) americasHealthy += 1;
      else if (EUROPE_CODES.has(code)) europeHealthy += 1;
      else if (APAC_CODES.has(code)) apacHealthy += 1;
    }

    return {
      usHealthy,
      americasHealthy,
      europeHealthy,
      apacHealthy,
      platformCooled,
      errored,
      cooledByPlatform,
    };
  }, [proxies]);

  const visibleProxies = useMemo(() => {
    if (regionFilter === 'all') return proxies;
    return proxies.filter((p) => {
      const code = (p.country || '').trim().toUpperCase();
      if (regionFilter === 'us') return code === 'US';
      if (regionFilter === 'americas') return AMERICAS_CODES.has(code);
      if (regionFilter === 'europe') return EUROPE_CODES.has(code);
      if (regionFilter === 'apac') return APAC_CODES.has(code);
      return p.status === 'error' || p.status === 'cooldown' || getActivePlatformCooldowns(p).length > 0;
    });
  }, [proxies, regionFilter]);

  const handleResetCooldowns = (platform?: Platform) => {
    resetCooldowns.mutate(platform ? { platform } : {}, {
      onSuccess: (res) => {
        const scope = platform ? `${PLATFORM_LABELS[platform]} ` : '全部平台及全局';
        notify.success(
          res.resetCount > 0
            ? `已解除 ${res.resetCount} 条代理节点的 ${scope} 冷却`
            : `当前没有处于 ${scope} 冷却中的代理节点`,
        );
      },
    });
  };

  const resetCooldownMenuItems: MenuProps['items'] = [
    {
      key: 'all',
      label: `解除全部冷却${proxyHealth.platformCooled > 0 ? ` (${proxyHealth.platformCooled} 节点)` : ''}`,
      onClick: () => handleResetCooldowns(undefined),
    },
    { type: 'divider' },
    ...PLATFORMS.map((plat) => {
      const cnt = proxyHealth.cooledByPlatform[plat] ?? 0;
      return {
        key: plat,
        label: `仅解冷 ${PLATFORM_LABELS[plat]}${cnt > 0 ? ` (${cnt})` : ''}`,
        onClick: () => handleResetCooldowns(plat),
      };
    }),
  ];

  const engineBadgeLabel = cfg
    ? cfg.engine === 'remote_worker'
      ? '远程专用采集机'
      : cfg.engine === 'commercial_api'
        ? '商业抓取 API'
        : 'Patchright 反指纹'
    : null;

  return (
    <Card
      className="section-card"
      title={
        <Space size={8} wrap>
          <span>采集资源与引擎配置</span>
          {engineBadgeLabel && (
            <Tag color={cfg?.engine === 'patchright' ? 'green' : cfg?.engine === 'commercial_api' ? 'purple' : 'blue'} style={{ margin: 0 }}>
              {engineBadgeLabel}
            </Tag>
          )}
        </Space>
      }
      extra={
        cfg ? (
          <Tooltip title="开启后，服务端按各榜单设定的采集间隔自动拉起抓取（无需人工点运行）">
            <Space size={6}>
              <span className="muted" style={{ fontSize: 12.5 }}>
                到期自动抓取
              </span>
              <Switch
                size="small"
                checked={cfg.autoSchedule}
                loading={saveCfg.isPending}
                onChange={(checked) =>
                  saveCfg.mutate(
                    { autoSchedule: checked },
                    { onSuccess: () => notify.success(checked ? '已开启服务端到期自动抓取' : '已暂停自动排程（仍可随时手动点运行）') },
                  )
                }
              />
            </Space>
          </Tooltip>
        ) : undefined
      }
      styles={{ body: { paddingTop: 6 } }}
    >
      <Tabs
        size="small"
        activeKey={configTab}
        onChange={(k) => setConfigTab(k as 'proxies' | 'accounts' | 'engine')}
        items={[
          {
            key: 'proxies',
            label: (
              <Space size={6}>
                <GlobalOutlined />
                <span>代理 IP 池</span>
                <span className="view-count">{proxies.length}</span>
              </Space>
            ),
            children: (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                  <Space size={8} wrap>
                    <Button
                      type="primary"
                      size="small"
                      icon={<CloudDownloadOutlined />}
                      onClick={() => {
                        subForm.resetFields();
                        subForm.setFieldsValue({ url: '', name: '', autoRefreshHours: 12, probeAfterSync: true });
                        setSubOpen(true);
                      }}
                    >
                      接入机场订阅
                    </Button>
                    <Button size="small" icon={<PlusOutlined />} onClick={() => setAddOpen(true)}>
                      手动添代理 IP
                    </Button>
                    {proxies.length > 0 && (
                      <Button
                        size="small"
                        icon={<ThunderboltOutlined />}
                        loading={probeAll.isPending}
                        onClick={() =>
                          probeAll.mutate(undefined, {
                            onSuccess: (r) =>
                              notify.success(`全池并发测速完成：可用 ${r.healthy} / ${r.probed} 个节点${r.dead > 0 ? `（自动隔离 ${r.dead} 个超时节点）` : ''}`),
                          })
                        }
                      >
                        全池测速检活
                      </Button>
                    )}
                    {proxies.length > 0 && (
                      <Dropdown menu={{ items: resetCooldownMenuItems }} trigger={['click']}>
                        <Button
                          size="small"
                          type={proxyHealth.platformCooled > 0 ? 'primary' : 'default'}
                          ghost={proxyHealth.platformCooled > 0}
                          icon={<FireOutlined />}
                          loading={resetCooldowns.isPending}
                        >
                          一键解冷{proxyHealth.platformCooled > 0 ? ` (${proxyHealth.platformCooled})` : ''}{' '}
                          <DownOutlined style={{ fontSize: 10 }} />
                        </Button>
                      </Dropdown>
                    )}
                    <span className="muted" style={{ fontSize: 12 }}>
                      智能分流：同站点国家优先 · 平台独立冷却互不干扰 · 严格区域围栏防跨洲漂移
                    </span>
                  </Space>
                  <Button size="small" type="link" icon={<ReloadOutlined />} loading={proxiesQ.isFetching} onClick={() => void proxiesQ.refetch()}>
                    刷新
                  </Button>
                </div>

                {proxies.length > 0 && (
                  <div className="proxy-health-strip" role="group" aria-label="代理地区与平台健康概览">
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'all' ? ' active' : ''}`}
                      onClick={() => setRegionFilter('all')}
                    >
                      全部 <b>{proxies.length}</b>
                    </button>
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'us' ? ' active' : ''}${proxyHealth.usHealthy === 0 ? ' is-warn' : ''}`}
                      onClick={() => setRegionFilter(regionFilter === 'us' ? 'all' : 'us')}
                    >
                      🇺🇸 US 可用 <b>{proxyHealth.usHealthy}</b>
                    </button>
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'americas' ? ' active' : ''}`}
                      onClick={() => setRegionFilter(regionFilter === 'americas' ? 'all' : 'americas')}
                    >
                      🌎 美洲可用 <b>{proxyHealth.americasHealthy}</b>
                    </button>
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'europe' ? ' active' : ''}`}
                      onClick={() => setRegionFilter(regionFilter === 'europe' ? 'all' : 'europe')}
                    >
                      🇪🇺 欧洲可用 <b>{proxyHealth.europeHealthy}</b>
                    </button>
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'apac' ? ' active' : ''}`}
                      onClick={() => setRegionFilter(regionFilter === 'apac' ? 'all' : 'apac')}
                    >
                      🌏 亚太可用 <b>{proxyHealth.apacHealthy}</b>
                    </button>
                    <button
                      type="button"
                      className={`proxy-health-pill${regionFilter === 'issues' ? ' active' : ''}${proxyHealth.platformCooled > 0 || proxyHealth.errored > 0 ? ' is-warn' : ''}`}
                      onClick={() => setRegionFilter(regionFilter === 'issues' ? 'all' : 'issues')}
                    >
                      平台冷却 <b>{proxyHealth.platformCooled}</b> · 异常 <b>{proxyHealth.errored}</b>
                    </button>
                  </div>
                )}

                {subscriptions.length > 0 && (
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 6,
                      marginBottom: 10,
                      padding: '8px 12px',
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: 8,
                    }}
                  >
                    {subscriptions.map((sub) => (
                      <div
                        key={sub.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                          fontSize: 12.5,
                        }}
                      >
                        <Space size={8} wrap>
                          <Tag color={sub.enabled ? 'geekblue' : 'default'} style={{ margin: 0 }}>
                            机场订阅
                          </Tag>
                          <b>{sub.name}</b>
                          <code className="raw" style={{ color: '#64748b' }}>{sub.maskedUrl}</code>
                          <Tag color={sub.healthyCount > 0 ? 'green' : 'warning'} style={{ margin: 0 }}>
                            可用 {sub.healthyCount} / {sub.nodeCount} 节点
                          </Tag>
                          {sub.trafficTotalGb != null && (
                            <span className="muted">
                              流量 {sub.trafficUsedGb ?? 0} / {sub.trafficTotalGb} GB
                            </span>
                          )}
                          {sub.autoRefreshHours > 0 && (
                            <span className="muted">每 {sub.autoRefreshHours}h 自动更新</span>
                          )}
                          {sub.lastError && <span className="text-warn">{sub.lastError}</span>}
                        </Space>
                        <Space size={6}>
                          <Switch
                            size="small"
                            checked={sub.enabled}
                            onChange={(checked) =>
                              updateSub.mutate(
                                { id: sub.id, body: { enabled: checked } },
                                { onSuccess: () => notify.success(checked ? '已启用该机场订阅节点' : '已暂停该机场订阅节点') },
                              )
                            }
                          />
                          <Button
                            size="small"
                            type="link"
                            icon={<ReloadOutlined />}
                            style={{ padding: '0 4px' }}
                            loading={syncingSubId === sub.id && syncSub.isPending}
                            onClick={() => {
                              setSyncingSubId(sub.id);
                              syncSub.mutate(sub.id, {
                                onSuccess: (res) =>
                                  notify.success(
                                    `已刷新「${res.subscription.name}」：共 ${res.subscription.nodeCount} 个节点，实测可用 ${res.healthy} 个`,
                                  ),
                                onSettled: () => setSyncingSubId(null),
                              });
                            }}
                          >
                            拉取更新
                          </Button>
                          <Popconfirm
                            title={`删除机场订阅「${sub.name}」及其导入的所有节点？`}
                            okText="删除"
                            okButtonProps={{ danger: true }}
                            onConfirm={() =>
                              deleteSub.mutate(sub.id, { onSuccess: () => notify.success('已删除机场订阅及关联节点') })
                            }
                          >
                            <Button size="small" type="link" danger icon={<DeleteOutlined />} style={{ padding: '0 4px' }}>
                              删除
                            </Button>
                          </Popconfirm>
                        </Space>
                      </div>
                    ))}
                  </div>
                )}

                <Table<ProxyRow>
                  rowKey="id"
                  size="small"
                  columns={proxyColumns}
                  dataSource={visibleProxies}
                  loading={proxiesQ.isPending}
                  scroll={{ x: 'max-content' }}
                  pagination={{ pageSize: 8, hideOnSinglePage: true, size: 'small' }}
                  locale={{
                    emptyText:
                      regionFilter === 'all'
                        ? '尚未添加代理 IP（直接抓取会走本机直连；建议添加 1 条以上住宅代理）'
                        : '当前筛选条件下没有匹配的代理节点',
                  }}
                />
              </div>
            ),
          },
          {
            key: 'accounts',
            label: (
              <Space size={6}>
                <UserOutlined />
                <span>买家登录账号</span>
                <span className="view-count">{accounts.length}</span>
              </Space>
            ),
            children: <AccountPoolSection onOpenSession={onOpenSession} />,
          },
          {
            key: 'engine',
            label: (
              <Space size={6}>
                <SettingOutlined />
                <span>采集引擎参数</span>
              </Space>
            ),
            children: (
              <div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
                  <Radio.Group
                    size="small"
                    value={activeTab}
                    optionType="button"
                    buttonStyle="solid"
                    onChange={(e) => switchEngine(e.target.value as ScraperEngine)}
                  >
                    <Radio.Button value="patchright">
                      <SafetyCertificateOutlined /> 本机反指纹浏览器
                    </Radio.Button>
                    <Radio.Button value="remote_worker">
                      <DesktopOutlined /> 远程专用采集机（云端推荐）
                    </Radio.Button>
                    <Radio.Button value="commercial_api">
                      <CloudServerOutlined /> 商业抓取 API
                    </Radio.Button>
                  </Radio.Group>
                  <span className="muted" style={{ fontSize: 12 }}>
                    切换后立即作为默认采集引擎生效
                  </span>
                </div>

                {testBanner && (
                  <Alert
                    type={testBanner.ok ? 'success' : 'error'}
                    showIcon
                    closable
                    onClose={() => setTestBanner(null)}
                    style={{ marginBottom: 12 }}
                    message={testBanner.msg}
                  />
                )}

                {activeTab === 'patchright' && (
                  <>
                    <BrowserWindowsStatusBar onOpenSession={onOpenSession} />
                    <Form<PatchrightForm> form={patchForm} layout="vertical" requiredMark={false}>
                    <Row gutter={12} align="bottom">
                      <Col xs={12} sm={6} md={4}>
                        <Form.Item name="browserChannel" label="浏览器内核">
                          <Select
                            options={[
                              { value: 'auto', label: '自动优选（推荐）' },
                              { value: 'chrome', label: '本机 Chrome' },
                              { value: 'chromium', label: '内置 Chromium' },
                              { value: 'msedge', label: '本机 Edge' },
                            ]}
                          />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={3}>
                        <Form.Item name="maxConcurrency" label="最大并发">
                          <InputNumber min={1} max={8} style={{ width: '100%' }} />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={3}>
                        <Form.Item name="timeoutSec" label="抓取超时(秒)">
                          <InputNumber min={20} max={300} style={{ width: '100%' }} />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={3}>
                        <Form.Item
                          name="headless"
                          label={
                            <Tooltip title="关闭（默认推荐）：使用真实桌面浏览器指纹并支持本地弹窗手动过验证">
                              <span>纯无头模式</span>
                            </Tooltip>
                          }
                          valuePropName="checked"
                        >
                          <Switch checkedChildren="无头" unCheckedChildren="真窗反爬" />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={3}>
                        <Form.Item name="persistProfile" label="持久化 Cookie" valuePropName="checked">
                          <Switch checkedChildren="保留" unCheckedChildren="干净" />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={3}>
                        <Form.Item
                          name="manualIntervention"
                          label={
                            <Tooltip title="开启后，任务遇到滑块验证码或登录拦截时不直接失败，而是自动弹出画面等你手动过验证，过完无缝继续抓">
                              <span>遇风控手动过码</span>
                            </Tooltip>
                          }
                          valuePropName="checked"
                        >
                          <Switch checkedChildren="自动弹窗" unCheckedChildren="直接跳过" />
                        </Form.Item>
                      </Col>
                      <Col xs={12} sm={6} md={2}>
                        <Form.Item name="manualTimeoutSec" label="等过码(秒)">
                          <InputNumber min={30} max={900} step={30} style={{ width: '100%' }} />
                        </Form.Item>
                      </Col>
                      <Col xs={24} md={3} style={{ paddingBottom: 24 }}>
                        <Space wrap>
                          <Button
                            type="primary"
                            size="small"
                            loading={saveCfg.isPending}
                            onClick={() =>
                              saveCfg.mutate(buildPatchrightDraft(), {
                                onSuccess: () => notify.success('反指纹引擎设置已保存'),
                              })
                            }
                          >
                            保存
                          </Button>
                          <Button
                            size="small"
                            icon={<ThunderboltOutlined />}
                            loading={testEngine.isPending}
                            onClick={() => {
                              setTestBanner(null);
                              testEngine.mutate(
                                { draft: buildPatchrightDraft() },
                                {
                                  onSuccess: (res) =>
                                    setTestBanner({
                                      ok: res.ok,
                                      msg: `${res.message}（耗时 ${res.latencyMs}ms${res.browserInfo ? ` · ${res.browserInfo}` : ''}）`,
                                    }),
                                },
                              );
                            }}
                          >
                            测试
                          </Button>
                        </Space>
                      </Col>
                    </Row>

                    <div
                      style={{
                        background: '#f8fafc',
                        border: '1px solid #e2e8f0',
                        borderRadius: 8,
                        padding: '10px 12px 2px',
                        marginTop: 2,
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: '#334155', marginBottom: 8 }}>
                        🛡️ 抗风控自适应调速器（Governor）· 自然首页预热 · 批量熔断保护
                      </div>
                      <Row gutter={12} align="bottom">
                        <Col xs={12} sm={6} md={3}>
                          <Form.Item
                            name="governorEnabled"
                            label={
                              <Tooltip title="连续成功自动小幅提速，遇滑块/繁忙限流自动指数退避拉开间隔，替代生硬的固定秒数">
                                <span>自适应调速</span>
                              </Tooltip>
                            }
                            valuePropName="checked"
                          >
                            <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={2}>
                          <Form.Item name="paceStartSec" label="起步(秒)">
                            <InputNumber min={5} max={600} style={{ width: '100%' }} />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={2}>
                          <Form.Item name="paceFloorSec" label="最快(秒)">
                            <InputNumber min={3} max={300} style={{ width: '100%' }} />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={2}>
                          <Form.Item name="paceCeilSec" label="退避上限">
                            <InputNumber min={15} max={900} style={{ width: '100%' }} />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={2}>
                          <Form.Item
                            name="restAfterRuns"
                            label={
                              <Tooltip title="每连续完成 N 次同平台抓取后，主动多休息 10~24 秒模拟真人停顿">
                                <span>连跑小憩</span>
                              </Tooltip>
                            }
                          >
                            <InputNumber min={1} max={30} style={{ width: '100%' }} />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={3}>
                          <Form.Item
                            name="sessionWarmup"
                            label={
                              <Tooltip title="新环境首抓前先自然访问平台首页种下第一方基础 Cookie，并携带首页 Referer 进入列表页">
                                <span>自然首页预热</span>
                              </Tooltip>
                            }
                            valuePropName="checked"
                          >
                            <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={6} md={3}>
                          <Form.Item
                            name="circuitBreakOnGate"
                            label={
                              <Tooltip title="后台批量巡检遇到登录墙或滑块且无备用健康槽位时，自动挂起同平台剩余排队任务，保护住宅 IP 信誉">
                                <span>遇风控自动熔断</span>
                              </Tooltip>
                            }
                            valuePropName="checked"
                          >
                            <Switch checkedChildren="保护" unCheckedChildren="关闭" />
                          </Form.Item>
                        </Col>
                        <Col xs={24} md={7}>
                          <Form.Item
                            name="gateWebhookUrl"
                            label={
                              <Space size={6}>
                                <span>风控告警 Webhook</span>
                                <a
                                  href="#test-webhook"
                                  style={{ fontSize: 12 }}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    const url = patchForm.getFieldValue('gateWebhookUrl')?.trim();
                                    if (!url) {
                                      notify.warning('请先填写飞书 / 企业微信 / 钉钉 Webhook 地址');
                                      return;
                                    }
                                    testWebhook.mutate(url, {
                                      onSuccess: (r) => (r.ok ? notify.success(r.message) : notify.error(r.message)),
                                    });
                                  }}
                                >
                                  测推送
                                </a>
                              </Space>
                            }
                          >
                            <Input allowClear placeholder="飞书 / 企微 / 钉钉机器人 Webhook（可选）" />
                          </Form.Item>
                        </Col>
                      </Row>
                    </div>

                    <div
                      style={{
                        background: '#f0f9ff',
                        border: '1px solid #bae6fd',
                        borderRadius: 8,
                        padding: '10px 12px 2px',
                        marginTop: 8,
                      }}
                    >
                      <div style={{ fontSize: 12.5, fontWeight: 600, color: '#0c4a6e', marginBottom: 8 }}>
                        🎯 Temu 高风控页面本机日常 Chrome 接管（可选 CDP 开关 · 仅开关单临时标签，不碰原有标签）
                      </div>
                      <Row gutter={12} align="bottom">
                        <Col xs={12} sm={6} md={4}>
                          <Form.Item
                            name="temuCdpEnabled"
                            label={
                              <Tooltip title="开启后，Temu 高风控任务优先通过 CDP 接管你本机已登录的日常 Chrome（自动兼容 Chrome 136+ DevToolsActivePort）；若本机 Chrome 未开则自动回退到常规 Patchright">
                                <span>开启 CDP 接管</span>
                              </Tooltip>
                            }
                            valuePropName="checked"
                          >
                            <Switch checkedChildren="优先接管" unCheckedChildren="关闭" />
                          </Form.Item>
                        </Col>
                        <Col xs={12} sm={8} md={6}>
                          <Form.Item name="temuCdpScope" label="接管范围">
                            <Select
                              options={[
                                { value: 'shop_only', label: '仅高风控店铺页 mall.html（推荐）' },
                                { value: 'all_temu', label: '全部 Temu 任务（含类目榜）' },
                              ]}
                            />
                          </Form.Item>
                        </Col>
                        <Col xs={24} sm={10} md={8}>
                          <Form.Item
                            name="temuCdpEndpoint"
                            label={
                              <Space size={6}>
                                <span>本机 Chrome 调试地址</span>
                                <a
                                  href="#test-cdp"
                                  style={{ fontSize: 12 }}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    const ep = patchForm.getFieldValue('temuCdpEndpoint')?.trim() || 'http://127.0.0.1:9222';
                                    testCdp.mutate(ep, {
                                      onSuccess: (r) => (r.ok ? notify.success(r.message) : notify.error(r.message)),
                                    });
                                  }}
                                >
                                  {testCdp.isPending ? '检测中…' : '测连通'}
                                </a>
                              </Space>
                            }
                          >
                            <Input placeholder="http://127.0.0.1:9222" />
                          </Form.Item>
                        </Col>
                        <Col xs={24} md={6} style={{ paddingBottom: 24 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            支持在 Chrome 地址栏打开 <code>chrome://inspect/#remote-debugging</code> 一键开启，需先在该 Chrome 中登录 Temu
                          </Typography.Text>
                        </Col>
                      </Row>
                    </div>
                  </Form>
                  </>
                )}

                {activeTab === 'commercial_api' && (
                  <Form<CommercialApiForm> form={apiForm} layout="vertical" requiredMark={false}>
                    <Row gutter={16}>
                      <Col xs={24} md={10}>
                        <Form.Item name="apiProvider" label="商业抓取 API 服务商">
                          <Select
                            options={(Object.keys(COMMERCIAL_API_LABELS) as CommercialApiProvider[]).map((k) => ({
                              value: k,
                              label: COMMERCIAL_API_LABELS[k],
                            }))}
                          />
                        </Form.Item>
                      </Col>
                      <Col xs={24} md={14}>
                        <Form.Item
                          name="apiKey"
                          label="API Key / Token"
                          extra={
                            cfg?.hasApiKey
                              ? `已安全保存（${cfg.apiKeyMasked}），留空保持不变`
                              : watchedProvider === 'decodo'
                                ? '支持粘贴 username:password 或已编码的 Basic Token'
                                : '在对应服务商后台获取 API Key 粘贴到此处'
                          }
                        >
                          <Input.Password placeholder={cfg?.hasApiKey ? '留空保持已保存密钥不变' : '粘贴 API Key'} />
                        </Form.Item>
                      </Col>
                    </Row>

                    <Row gutter={16}>
                      {watchedProvider === 'brightdata' && (
                        <Col xs={24} md={10}>
                          <Form.Item name="brightDataZone" label="Bright Data Zone 名称" extra="例如 web_unlocker1">
                            <Input placeholder="web_unlocker1" />
                          </Form.Item>
                        </Col>
                      )}
                      {(watchedProvider === 'custom_http' || watchedProvider === 'brightdata') && (
                        <Col xs={24} md={14}>
                          <Form.Item
                            name="apiEndpoint"
                            label={watchedProvider === 'custom_http' ? '自定义网关地址（必填）' : '自定义 API 端点（留空走官方默认）'}
                            extra={
                              watchedProvider === 'custom_http'
                                ? '支持占位符 {url} 与 {country}，或直接接受 ?url=...&country=... 的 GET 请求'
                                : undefined
                            }
                          >
                            <Input placeholder={watchedProvider === 'custom_http' ? 'https://your-gateway.example/fetch?url={url}&country={country}' : 'https://api.brightdata.com/request'} />
                          </Form.Item>
                        </Col>
                      )}
                    </Row>

                    <Row gutter={16} align="middle">
                      <Col xs={8} md={5}>
                        <Form.Item name="renderJs" label="启用 JS 渲染" valuePropName="checked">
                          <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                        </Form.Item>
                      </Col>
                      <Col xs={8} md={5}>
                        <Form.Item name="premiumProxy" label="住宅代理池" valuePropName="checked">
                          <Switch checkedChildren="开启" unCheckedChildren="关闭" />
                        </Form.Item>
                      </Col>
                      <Col xs={8} md={4}>
                        <Form.Item name="maxConcurrency" label="最大并发">
                          <InputNumber min={1} max={8} style={{ width: '100%' }} />
                        </Form.Item>
                      </Col>
                      <Col xs={24} md={10}>
                        <Form.Item name="testUrl" label="测试页面 URL（可选）">
                          <Input placeholder="https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355" />
                        </Form.Item>
                      </Col>
                    </Row>

                    <Space>
                      <Button
                        type="primary"
                        size="small"
                        loading={saveCfg.isPending}
                        onClick={() =>
                          saveCfg.mutate(buildCommercialDraft(), {
                            onSuccess: () => notify.success('商业抓取 API 配置已保存并生效'),
                          })
                        }
                      >
                        保存配置
                      </Button>
                      <Button
                        size="small"
                        icon={<ThunderboltOutlined />}
                        loading={testEngine.isPending}
                        onClick={() => {
                          setTestBanner(null);
                          const testUrl = apiForm.getFieldValue('testUrl')?.trim() || undefined;
                          testEngine.mutate(
                            { draft: buildCommercialDraft(), testUrl },
                            {
                              onSuccess: (res) => setTestBanner({ ok: res.ok, msg: `${res.message}（${res.latencyMs}ms）` }),
                            },
                          );
                        }}
                      >
                        测试连通
                      </Button>
                    </Space>
                  </Form>
                )}

                {activeTab === 'remote_worker' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <Alert
                      type="info"
                      showIcon
                      message="「云服务器看数据 + 专用 Windows 采集机抓数据」读写分离模式"
                      description={
                        <div style={{ fontSize: 12.5, lineHeight: 1.7 }}>
                          <div>
                            <b>在云端看板上：</b>切到此模式后，云端 Linux 不再自己拉起浏览器，你在网页点的「运行」和「一键批量抓取」都会进入云端派单队列，由你的专用 Windows 采集机秒级领单、用真实显卡桌面 Chrome 丝滑抓取并实时流式回传商品入库。
                          </div>
                          <div>
                            <b>在专用采集机上：</b>可在下方开启「本机作为远程采集机连接云端主库」（自动复用本机 Cookie 池与机场代理池）；以后迁移新电脑也可直接拷走项目双击 <code className="raw">start-remote-worker.bat</code>（免装 Docker / 免数据库）。
                          </div>
                        </div>
                      }
                    />

                    {/* 云端主库视角：在线采集机状态与接入凭证 */}
                    <div
                      style={{
                        background: '#f8fafc',
                        border: '1px solid #e2e8f0',
                        borderRadius: 8,
                        padding: '10px 14px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                        <Space size={8} wrap>
                          <b style={{ fontSize: 13 }}>📡 当前连入本节点的在线专用采集机</b>
                          <Tag color={(workerStatusQ.data?.onlineWorkersOnHub.filter((w) => w.online).length ?? 0) > 0 ? 'green' : 'default'}>
                            在线 {workerStatusQ.data?.onlineWorkersOnHub.filter((w) => w.online).length ?? 0} 台
                          </Tag>
                        </Space>
                        {cfg?.hubWorkerToken && (
                          <Space size={8} wrap style={{ fontSize: 12 }}>
                            <span className="muted">本节点采集机接入令牌：</span>
                            <Typography.Text copyable={{ text: cfg.hubWorkerToken }} style={{ fontSize: 12 }}>
                              <code>{cfg.hubWorkerToken}</code>
                            </Typography.Text>
                          </Space>
                        )}
                      </div>

                      {(workerStatusQ.data?.onlineWorkersOnHub.length ?? 0) === 0 ? (
                        <div className="muted" style={{ fontSize: 12.5 }}>
                          暂未收到远程采集机心跳（若当前机器本身就是采集机，请在下方填写云端地址并开启「连接云端主库领单」开关）
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {workerStatusQ.data!.onlineWorkersOnHub.map((w) => (
                            <div
                              key={w.workerId}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 8,
                                background: '#fff',
                                border: '1px solid #cbd5e1',
                                borderRadius: 6,
                                padding: '6px 12px',
                                fontSize: 12.5,
                              }}
                            >
                              <Tag color={w.online ? 'green' : 'default'} style={{ margin: 0 }}>
                                {w.online ? '在线待命' : '离线'}
                              </Tag>
                              <b>{w.label}</b>
                              <span className="muted">({w.hostname} · {w.platformOs})</span>
                              <span>正在抓 <b>{w.activeRuns}</b> 单</span>
                              <span className="muted">账号槽位 {w.accountCount} · 代理 {w.proxyCount}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {cfg?.hubWorkerToken && (
                        <div style={{ marginTop: 10 }}>
                          <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
                            迁移到新电脑免 Docker 配置文件（保存为新电脑项目根目录下的 <code>.env.worker</code> 后双击 <code>start-remote-worker.bat</code> 即可）：
                          </div>
                          <Typography.Paragraph
                            copyable={{
                              text: [
                                `WORKER_HUB_URL=${window.location.origin}`,
                                `WORKER_TOKEN=${cfg.hubWorkerToken}`,
                                `WORKER_LABEL=专用Windows采集机-01`,
                                `# 可选：新电脑上的本地代理或住宅代理（如 http://127.0.0.1:7897 或 socks5://user:pass@ip:port）`,
                                `WORKER_PROXY_URL=http://127.0.0.1:17891`,
                                `WORKER_PACE_SEC=45`,
                              ].join('\n'),
                            }}
                            style={{
                              background: '#0f172a',
                              color: '#f8fafc',
                              borderRadius: 6,
                              padding: '8px 12px',
                              fontSize: 12,
                              fontFamily: 'Consolas, monospace',
                              marginBottom: 0,
                              whiteSpace: 'pre-wrap',
                            }}
                          >
                            {`WORKER_HUB_URL=${window.location.origin}\nWORKER_TOKEN=${cfg.hubWorkerToken}\nWORKER_LABEL=专用Windows采集机-01\nWORKER_PROXY_URL=http://127.0.0.1:17891`}
                          </Typography.Paragraph>
                        </div>
                      )}
                    </div>

                    {/* 采集机视角：仅在非云端主库（或无在线采集机连入）时默认展开，避免在云端页面误填 */}
                    {(workerStatusQ.data?.onlineWorkersOnHub.filter((w) => w.online).length ?? 0) > 0 && !workerStatusQ.data?.enabled ? (
                      <Alert
                        type="success"
                        showIcon
                        message="连接已完成！你的专用 Windows 采集机已经在线待命，无需在当前云端页面再填任何配置"
                        description="你现在直接切回上方「监控任务与批量巡检」点任意任务的「运行」或「一键批量抓取」即可，任务会自动发给你在线的 Windows 采集机执行并实时回传！"
                      />
                    ) : (
                    <div
                      style={{
                        background: '#fff',
                        border: '1px solid #cbd5e1',
                        borderRadius: 8,
                        padding: '12px 14px 4px',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                        <Space size={8} wrap>
                          <b style={{ fontSize: 13 }}>💻 将本机作为「专用采集机 Worker」连接云端主库</b>
                          {workerStatusQ.data?.enabled && (
                            <Tag color={workerStatusQ.data.connected ? 'success' : 'warning'} style={{ margin: 0 }}>
                              {workerStatusQ.data.connected
                                ? `已连上云端 · 累计完成 ${workerStatusQ.data.completedSinceBoot} 单 · 已推入 +${workerStatusQ.data.pushedItemsSinceBoot} 款`
                                : '正在重连云端主库…'}
                            </Tag>
                          )}
                        </Space>
                      </div>

                      {workerStatusQ.data?.lastError && (
                        <Alert
                          type="warning"
                          showIcon
                          style={{ marginBottom: 10, padding: '6px 12px' }}
                          message={
                            <span style={{ fontSize: 12.5 }}>
                              <b>连接云端主库异常：</b>
                              <code className="raw">{workerStatusQ.data.lastError}</code>
                            </span>
                          }
                          description={
                            diagnoseWorkerHubError(workerStatusQ.data.lastError) ? (
                              <span style={{ fontSize: 12 }}>
                                诊断建议：{diagnoseWorkerHubError(workerStatusQ.data.lastError)}
                              </span>
                            ) : undefined
                          }
                        />
                      )}

                      <Form<WorkerBridgeForm> form={workerForm} layout="vertical" requiredMark={false}>
                        <Row gutter={12} align="bottom">
                          <Col xs={12} md={3}>
                            <Form.Item name="workerBridgeEnabled" label="开启远程领单" valuePropName="checked">
                              <Switch checkedChildren="领单中" unCheckedChildren="关闭" />
                            </Form.Item>
                          </Col>
                          <Col xs={24} md={7}>
                            <Form.Item name="workerHubUrl" label="云端主库地址 (Hub URL)">
                              <Input placeholder="http://203.0.113.10:3380" />
                            </Form.Item>
                          </Col>
                          <Col xs={24} md={6}>
                            <Form.Item
                              name="workerToken"
                              label={`云端通信令牌${cfg?.hasWorkerToken ? `（已存 ${cfg.workerTokenMasked}）` : ''}`}
                            >
                              <Input.Password placeholder={cfg?.hasWorkerToken ? '留空保持已存令牌不变' : '粘贴云端 srr_... 令牌'} />
                            </Form.Item>
                          </Col>
                          <Col xs={12} md={4}>
                            <Form.Item name="workerLabel" label="本采集机名称">
                              <Input placeholder="主力Windows采集机" />
                            </Form.Item>
                          </Col>
                          <Col xs={12} md={4} style={{ paddingBottom: 24 }}>
                            <Space wrap>
                              <Button
                                type="primary"
                                size="small"
                                loading={saveCfg.isPending}
                                onClick={() => {
                                  const v = workerForm.getFieldsValue();
                                  saveCfg.mutate(
                                    {
                                      workerBridgeEnabled: v.workerBridgeEnabled,
                                      workerHubUrl: v.workerHubUrl?.trim() ?? '',
                                      ...(v.workerToken?.trim() ? { workerToken: v.workerToken.trim() } : {}),
                                      workerLabel: v.workerLabel?.trim() ?? '',
                                    },
                                    {
                                      onSuccess: () => {
                                        void workerStatusQ.refetch();
                                        notify.success(
                                          v.workerBridgeEnabled
                                            ? '本机远程领单 Worker 已开启，正在实时监听云端任务！'
                                            : '已保存远程采集机设置',
                                        );
                                      },
                                    },
                                  );
                                }}
                              >
                                保存生效
                              </Button>
                              <Button
                                size="small"
                                icon={<ThunderboltOutlined />}
                                loading={testWorkerHub.isPending}
                                onClick={() => {
                                  const v = workerForm.getFieldsValue();
                                  setTestBanner(null);
                                  testWorkerHub.mutate(
                                    {
                                      workerHubUrl: v.workerHubUrl?.trim(),
                                      ...(v.workerToken?.trim() ? { workerToken: v.workerToken.trim() } : {}),
                                      workerLabel: v.workerLabel?.trim(),
                                    },
                                    {
                                      onSuccess: (res) =>
                                        setTestBanner({ ok: res.ok, msg: `${res.message}（${res.latencyMs}ms）` }),
                                    },
                                  );
                                }}
                              >
                                测握手
                              </Button>
                            </Space>
                          </Col>
                        </Row>
                      </Form>
                    </div>
                    )}
                  </div>
                )}
              </div>
            ),
          },
        ]}
      />

      {/* 添加代理 IP 弹窗 */}
      <Modal
        open={addOpen}
        title="添加代理 IP（支持单条或批量粘贴）"
        onCancel={() => setAddOpen(false)}
        okText="加入代理池"
        confirmLoading={createProxies.isPending}
        onOk={async () => {
          const v = await proxyForm.validateFields();
          createProxies.mutate(
            {
              label: v.label?.trim() || undefined,
              country: v.country?.trim().toUpperCase() || null,
              proxyUrls: v.proxyUrls,
            },
            {
              onSuccess: (rows) => {
                notify.success(`已添加 ${rows.length} 条代理到独立代理池`);
                proxyForm.resetFields();
                setAddOpen(false);
              },
            },
          );
        }}
        destroyOnClose
      >
        <Form<AddProxyForm> form={proxyForm} layout="vertical" requiredMark="optional">
          <Row gutter={12}>
            <Col span={16}>
              <Form.Item name="label" label="节点名称前缀（可选）" extra="多条粘贴时会自动编号，如 美国住宅-1">
                <Input placeholder="例如：美国住宅代理" />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="country" label="国家代码（可选）" extra="两位代码，测速也会自动识别">
                <Input placeholder="US / MX" maxLength={2} style={{ textTransform: 'uppercase' }} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item
            name="proxyUrls"
            label="代理地址（每行一条）"
            rules={[{ required: true, whitespace: true, message: '请粘贴至少一条代理地址' }]}
            extra="支持 socks5://user:pass@ip:port、http://user:pass@ip:port 或 代理商常见的 ip:port:user:pass 四段格式（账密入库后自动脱敏展示）"
          >
            <Input.TextArea
              rows={5}
              placeholder={'socks5://user:pass@203.0.113.20:50101\n198.51.100.22:50102:user:pass'}
              style={{ fontFamily: 'Consolas, monospace' }}
            />
          </Form.Item>
        </Form>
      </Modal>

      {/* 接入机场订阅链接弹窗 */}
      <Modal
        open={subOpen}
        title="接入机场订阅链接（自动解析节点 · 独立多端口 · 按情况智能分配）"
        onCancel={() => setSubOpen(false)}
        okText="立即拉取节点并测速"
        confirmLoading={createSub.isPending}
        width={620}
        destroyOnClose
        onOk={async () => {
          const v = await subForm.validateFields();
          createSub.mutate(
            {
              url: v.url.trim(),
              ...(v.name?.trim() ? { name: v.name.trim() } : {}),
              autoRefreshHours: v.autoRefreshHours ?? 12,
              probeAfterSync: v.probeAfterSync ?? true,
            },
            {
              onSuccess: (res) => {
                notify.success(
                  `订阅「${res.subscription.name}」拉取成功：共导入 ${res.added + res.updated} 个节点，实测可用 ${res.healthy} 个！`,
                );
                setSubOpen(false);
              },
            },
          );
        }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12, fontSize: 12.5 }}
          message="全协议原生兼容 + 按情况智能分配规则"
          description={
            <div style={{ lineHeight: 1.7 }}>
              <div>• <b>支持协议：</b>Clash / Mihomo YAML 及 V2Ray Base64 订阅（SS / VMess / VLESS-Reality / Trojan / Hysteria2 / TUIC / SOCKS5），自动过滤流量/到期说明伪节点。</div>
              <div>• <b>智能分配：</b>抓美国站自动分美国节点、抓墨西哥优先分墨西哥/美洲节点（自动规避香港/台湾节点导致币种错位）；Temu/美客多/eBay 优先走独享住宅或标注「家宽/原生/ISP」节点，亚马逊/Walmart 自动均衡低延迟节点分摊负载。</div>
            </div>
          }
        />
        <Form<ProxySubscriptionCreateInput> form={subForm} layout="vertical" requiredMark="optional">
          <Form.Item
            name="url"
            label="机场订阅链接 (Subscription URL)"
            rules={[
              { required: true, whitespace: true, message: '请粘贴机场订阅链接' },
              { type: 'url', message: '请输入完整的 https:// 或 http:// 订阅地址' },
            ]}
          >
            <Input placeholder="https://your-airport.example/api/v1/client/subscribe?token=..." />
          </Form.Item>
          <Row gutter={12}>
            <Col span={14}>
              <Form.Item name="name" label="订阅名称备注（可选）" extra="留空将自动按机场域名命名">
                <Input placeholder="例如：主力专线机场" />
              </Form.Item>
            </Col>
            <Col span={10}>
              <Form.Item name="autoRefreshHours" label="自动同步更新周期（小时）" extra="设为 0 则仅手动拉取">
                <InputNumber min={0} max={168} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="probeAfterSync" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Checkbox>拉取完成后立即并发测速，自动标记延迟并隔离不可达节点</Checkbox>
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
