import {
  AimOutlined,
  AppstoreAddOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  ImportOutlined,
  LoginOutlined,
  PlusOutlined,
  ReloadOutlined,
  SwapOutlined,
  UserOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import type {
  BatchInitAccountsInput,
  ManagedBrowserWindow,
  Platform,
  PlatformAccount,
  PlatformAccountCreateInput,
  PlatformAccountUpdateInput,
  ProxyRow,
} from '@radar/contracts';
import {
  ACCOUNT_LOGIN_STATE_LABELS,
  ACCOUNT_STATUS_LABELS,
  PLATFORMS,
  PLATFORM_LABELS,
} from '@radar/contracts';
import type { MenuProps, TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Checkbox,
  Col,
  Dropdown,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import {
  useBatchInitAccounts,
  useBrowserWindows,
  useCloseBrowserWindow,
  useCreatePlatformAccount,
  useDeletePlatformAccount,
  useFinishAccountLogin,
  useFocusBrowserWindow,
  useImportAccountCookies,
  usePlatformAccounts,
  useProxies,
  useResetAccountReady,
  useResumePausedBatchTracks,
  useRunBatchTracks,
  useStartAccountLogin,
  useUpdatePlatformAccount,
} from '../api/hooks';
import { TimeAgo } from './common';
import { PlatformTag } from './PlatformTag';
import { notify } from '../lib/notify';

interface AccountFormValues {
  platform: Platform;
  site: string;
  label: string;
  accountHint?: string;
  proxyId?: number | null;
  proxyUrl?: string;
  clearProxy?: boolean;
}

function formatProxyLabel(p: ProxyRow): string {
  return `${p.label}${p.country ? ` [${p.country}]` : ''} · ${p.maskedLabel}`;
}

const AMERICAS_SITES = new Set(['US', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'UY']);
const EUROPE_SITES = new Set(['GB', 'UK', 'DE', 'FR', 'IT', 'ES', 'NL', 'PL', 'SE', 'CH', 'IE', 'PT', 'BE', 'AT']);
const APAC_SITES = new Set(['JP', 'KR', 'SG', 'HK', 'TW', 'MY', 'AU', 'NZ']);

function regionOfCode(code?: string | null): 'americas' | 'europe' | 'apac' | 'other' {
  const c = (code || '').trim().toUpperCase();
  if (AMERICAS_SITES.has(c)) return 'americas';
  if (EUROPE_SITES.has(c)) return 'europe';
  if (APAC_SITES.has(c)) return 'apac';
  return 'other';
}

function pickHealthyReplacementProxies(proxies: ProxyRow[], acc: PlatformAccount): ProxyRow[] {
  const site = (acc.site || 'US').trim().toUpperCase();
  const targetRegion = regionOfCode(site);
  const now = Date.now();
  const eligible = proxies.filter((p) => {
    if (!p.enabled || p.status === 'error' || p.status === 'cooldown') return false;
    if (p.id === acc.proxyId) return false;
    const platCd = p.platformCooldowns?.[acc.platform];
    if (platCd?.until && new Date(platCd.until).getTime() > now) return false;
    return true;
  });

  // 严格区域围栏：存在同大区健康节点时，硬过滤掉跨洲节点（防止美区/拉美账号误选亚太/欧洲节点）
  const sameRegionPool =
    targetRegion !== 'other'
      ? eligible.filter((p) => regionOfCode(p.country) === targetRegion)
      : [];
  const pool = sameRegionPool.length > 0 ? sameRegionPool : eligible;

  return pool
    .map((p) => {
      const code = (p.country || '').trim().toUpperCase();
      const sameCountry = code === site ? 100 : 0;
      const sameRegion = targetRegion !== 'other' && regionOfCode(code) === targetRegion ? 45 : 0;
      const residential = p.qualityTier === 'residential' ? 20 : 0;
      const latencyPenalty = p.latencyMs != null ? Math.min(30, p.latencyMs / 40) : 10;
      return { p, score: sameCountry + sameRegion + residential + p.healthScore * 0.25 - latencyPenalty };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((x) => x.p);
}

export function AccountPoolSection({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void;
}) {
  const accountsQ = usePlatformAccounts(6_000);
  const windowsQ = useBrowserWindows();
  const focusWin = useFocusBrowserWindow();
  const closeWin = useCloseBrowserWindow();
  const finishLogin = useFinishAccountLogin();
  const proxiesQ = useProxies();
  const createAcc = useCreatePlatformAccount();
  const batchInit = useBatchInitAccounts();
  const resetReady = useResetAccountReady();
  const resumePaused = useResumePausedBatchTracks();
  const updateAcc = useUpdatePlatformAccount();
  const deleteAcc = useDeletePlatformAccount();
  const startLogin = useStartAccountLogin();
  const importCookies = useImportAccountCookies();
  const runBatch = useRunBatchTracks();

  const [modalOpen, setModalOpen] = useState(false);
  const [batchInitOpen, setBatchInitOpen] = useState(false);
  const [sortMode, setSortMode] = useState<'account' | 'platform'>('account');
  const [editing, setEditing] = useState<PlatformAccount | null>(null);
  const [cookieTarget, setCookieTarget] = useState<PlatformAccount | null>(null);
  const [openingId, setOpeningId] = useState<number | null>(null);

  const [form] = Form.useForm<AccountFormValues>();
  const [batchForm] = Form.useForm<BatchInitAccountsInput>();
  const [cookieForm] = Form.useForm<{ cookiesRaw: string; autoScrapeAfterImport: boolean }>();

  const watchedPlatform = Form.useWatch('platform', form) ?? 'temu';
  const watchedClearProxy = Form.useWatch('clearProxy', form);

  const proxies = proxiesQ.data ?? [];
  const rawAccounts = accountsQ.data ?? [];
  const loginWindowByAccountId = useMemo(() => {
    const map = new Map<number, ManagedBrowserWindow>();
    for (const w of windowsQ.data?.windows ?? []) {
      if (w.state !== 'closed' && w.accountId != null && (w.kind === 'login' || w.kind === 'verify')) {
        map.set(w.accountId, w);
      }
    }
    return map;
  }, [windowsQ.data?.windows]);
  const accounts = useMemo(() => {
    const accountKey = (a: PlatformAccount) => {
      const hint = (a.accountHint || '').trim();
      if (hint.includes('@')) return hint.split('@')[0]!.trim().toLowerCase();
      if (a.label.includes('·')) return a.label.split('·').slice(1).join('·').trim().toLowerCase();
      return (hint || a.label).toLowerCase();
    };
    return [...rawAccounts].sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      if (sortMode === 'account') {
        const ka = accountKey(a);
        const kb = accountKey(b);
        if (ka !== kb) return ka.localeCompare(kb);
        if (a.platform !== b.platform) return a.platform.localeCompare(b.platform);
        return a.id - b.id;
      }
      if (a.platform !== b.platform) return a.platform.localeCompare(b.platform);
      return accountKey(a).localeCompare(accountKey(b));
    });
  }, [rawAccounts, sortMode]);

  useEffect(() => {
    if (!modalOpen) return;
    form.resetFields();
    if (editing) {
      form.setFieldsValue({
        platform: editing.platform,
        site: editing.site,
        label: editing.label,
        accountHint: editing.accountHint ?? '',
        proxyId: editing.proxyId,
        proxyUrl: '',
        clearProxy: false,
      });
    } else {
      form.setFieldsValue({
        platform: 'temu',
        site: 'US',
        label: '',
        accountHint: '',
        proxyId: null,
        proxyUrl: '',
        clearProxy: false,
      });
    }
  }, [modalOpen, editing, form]);

  const handleOpenCreate = () => {
    setEditing(null);
    setModalOpen(true);
  };

  const handleOpenEdit = (acc: PlatformAccount) => {
    setEditing(acc);
    setModalOpen(true);
  };

  const submitAccount = async () => {
    const v = await form.validateFields();
    const site = (v.site || (v.platform === 'mercadolibre' ? 'MX' : 'US')).trim().toUpperCase();

    if (editing) {
      const body: PlatformAccountUpdateInput = {
        site,
        label: v.label.trim(),
        accountHint: v.accountHint?.trim() || null,
        proxyId: v.proxyId ?? null,
        ...(v.clearProxy ? { clearProxy: true } : v.proxyUrl?.trim() ? { proxyUrl: v.proxyUrl.trim() } : {}),
      };
      updateAcc.mutate(
        { id: editing.id, body },
        {
          onSuccess: () => {
            notify.success('平台账号配置已更新');
            setModalOpen(false);
          },
        },
      );
      return;
    }

    const body: PlatformAccountCreateInput = {
      platform: v.platform,
      site,
      label: v.label.trim(),
      accountHint: v.accountHint?.trim() || null,
      proxyId: v.proxyId ?? null,
      ...(v.proxyUrl?.trim() ? { proxyUrl: v.proxyUrl.trim() } : {}),
    };
    createAcc.mutate(body, {
      onSuccess: (created) => {
        notify.success(`已创建账号「${created.label}」，现在可点「打开浏览器登录」或「导入 Cookie」`);
        setModalOpen(false);
      },
    });
  };

  const columns: TableColumnsType<PlatformAccount> = [
    {
      title: '买家账号',
      key: 'label',
      width: 220,
      render: (_, a) => (
        <div>
          <Space size={6}>
            <UserOutlined style={{ color: '#2563eb' }} />
            <span style={{ fontWeight: 600 }}>{a.label}</span>
          </Space>
          {a.accountHint && <div className="cell-sub">{a.accountHint}</div>}
        </div>
      ),
    },
    {
      title: '平台 · 站点',
      key: 'platform',
      width: 115,
      render: (_, a) => <PlatformTag platform={a.platform} site={a.site} />,
    },
    {
      title: '登录态与缓存',
      key: 'loginState',
      width: 195,
      render: (_, a) => (
        <div>
          <Space size={4} wrap>
            <Tag
              color={
                a.loginState === 'logged_in' ? 'green' : a.loginState === 'expired' ? 'orange' : 'default'
              }
              style={{ margin: 0 }}
            >
              {ACCOUNT_LOGIN_STATE_LABELS[a.loginState]}
              {a.cookieCount > 0 ? ` · ${a.cookieCount} Cookie` : ''}
            </Tag>
            {a.status === 'logging_in' && (
              <Tag color="processing" style={{ margin: 0 }}>
                登录窗口已开
              </Tag>
            )}
            {a.status === 'busy' && (
              <Tag color="blue" style={{ margin: 0 }}>
                采集中
              </Tag>
            )}
            {a.status === 'needs_human' && (
              <Tag color="error" style={{ margin: 0 }}>
                {ACCOUNT_STATUS_LABELS.needs_human}
              </Tag>
            )}
            {a.status === 'cooling' && (
              <Tag color="gold" style={{ margin: 0 }}>
                {ACCOUNT_STATUS_LABELS.cooling}
              </Tag>
            )}
          </Space>
          {a.lastLoginAt && (
            <div className="cell-sub">
              最近登录 <TimeAgo iso={a.lastLoginAt} />
            </div>
          )}
          {a.lastError && (
            <div className="cell-sub text-warn ellipsis" title={a.lastError}>
              {a.lastError}
            </div>
          )}
        </div>
      ),
    },
    {
      title: '调速节奏 · 健康度',
      key: 'governor',
      width: 170,
      render: (_, a) => (
        <div>
          <Space size={4} wrap>
            <Tag color={a.okStreak >= 2 ? 'green' : a.okStreak === 1 ? 'blue' : 'default'} style={{ margin: 0 }}>
              连胜 {a.okStreak} 次
            </Tag>
            <span className="muted" style={{ fontSize: 12 }}>
              间隔 {a.govIntervalSec}s
            </span>
          </Space>
          <div className="cell-sub">
            <span style={a.verifyCount >= 3 ? { color: '#d97706', fontWeight: 500 } : undefined}>
              累计拦截 {a.verifyCount} 次
            </span>
            {a.lastGate ? ` (${a.lastGate})` : ''}
          </div>
        </div>
      ),
    },
    {
      title: '固定代理（防异地掉线）',
      key: 'proxy',
      width: 245,
      render: (_, a) => {
        const proxyUnhealthy = a.boundProxyHealthy === false || Boolean(a.boundProxyWarning);
        const candidates = proxyUnhealthy ? pickHealthyReplacementProxies(proxies, a) : [];
        const switchMenuItems: MenuProps['items'] = [
          ...candidates.map((p) => ({
            key: String(p.id),
            label: (
              <span>
                <b>{p.label}</b>
                {p.country ? ` [${p.country}]` : ''}
                {p.latencyMs != null ? ` · ${p.latencyMs}ms` : ''}
                {` (${p.healthScore}分)`}
              </span>
            ),
            onClick: () =>
              updateAcc.mutate(
                {
                  id: a.id,
                  body: {
                    proxyId: p.id,
                    ...(a.hasCustomProxy ? { clearProxy: true } : {}),
                  },
                },
                {
                  onSuccess: () =>
                    notify.success(`已将「${a.label}」切换至健康代理「${p.label}」`),
                },
              ),
          })),
          ...(candidates.length > 0 ? [{ type: 'divider' as const }] : []),
          {
            key: 'edit-custom',
            label: '打开编辑自选 / 清除固定代理…',
            onClick: () => handleOpenEdit(a),
          },
        ];

        const warningBlock = proxyUnhealthy ? (
          <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <Tooltip title={a.boundProxyWarning || '当前绑定的固定代理不可用或异常，建议尽快切换同区健康节点'}>
              <Tag color="warning" icon={<WarningOutlined />} className="mini-tag" style={{ margin: 0, cursor: 'help' }}>
                绑定代理异常
              </Tag>
            </Tooltip>
            {candidates.length > 0 ? (
              <Dropdown menu={{ items: switchMenuItems }} trigger={['click']}>
                <Button
                  type="link"
                  size="small"
                  icon={<SwapOutlined />}
                  loading={updateAcc.isPending}
                  style={{ padding: '0 2px', height: 20, fontSize: 12 }}
                >
                  换健康代理
                </Button>
              </Dropdown>
            ) : (
              <Button
                type="link"
                size="small"
                icon={<SwapOutlined />}
                style={{ padding: '0 2px', height: 20, fontSize: 12 }}
                onClick={() => handleOpenEdit(a)}
              >
                换健康代理
              </Button>
            )}
          </div>
        ) : null;

        if (a.proxyLabel) {
          return (
            <div>
              <Tag color="blue" style={{ margin: 0 }}>
                专属固定代理
              </Tag>
              <div className="cell-sub ellipsis" title={a.proxyLabel}>
                <code className="raw">{a.proxyLabel}</code>
              </div>
              {warningBlock}
            </div>
          );
        }
        if (a.proxyId) {
          return (
            <div>
              <Tag color={proxyUnhealthy ? 'orange' : 'geekblue'} style={{ margin: 0 }}>
                固定 · {a.proxyName ?? `代理 #${a.proxyId}`}
              </Tag>
              {warningBlock}
            </div>
          );
        }
        return (
          <div>
            <span className="muted">未固定（随任务或直连）</span>
            {warningBlock}
          </div>
        );
      },
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 64,
      render: (v: boolean, a) => (
        <Switch
          size="small"
          checked={v}
          onChange={(checked) =>
            updateAcc.mutate(
              { id: a.id, body: { enabled: checked } },
              { onSuccess: () => notify.success(checked ? '已启用该买家账号' : '已暂停该买家账号') },
            )
          }
        />
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 285,
      render: (_, a) => {
        const activeWin = loginWindowByAccountId.get(a.id) ?? null;
        const activeSid = a.activeSessionId || activeWin?.sessionId || null;
        const isBusy = a.status === 'busy';
        return (
        <Space size={4} wrap>
          <Tooltip
            title={
              isBusy
                ? '该账号槽位正在执行采集任务，暂不可同时打开登录窗口'
                : activeSid
                  ? '打开内嵌窗口继续完成登录'
                  : undefined
            }
          >
            <Button
              type="link"
              size="small"
              icon={<LoginOutlined />}
              style={{ padding: '0 4px', fontWeight: 600 }}
              disabled={isBusy || (startLogin.isPending && openingId !== a.id)}
              loading={openingId === a.id && startLogin.isPending}
              onClick={() => {
                if (isBusy) return;
                if (activeSid) {
                  onOpenSession(activeSid);
                  return;
                }
                if (startLogin.isPending) return;
                setOpeningId(a.id);
                startLogin.mutate(a.id, {
                  onSuccess: (frame) => onOpenSession(frame.session.sessionId),
                  onSettled: () => setOpeningId(null),
                });
              }}
            >
              {activeSid ? '继续登录' : a.loginState === 'logged_in' ? '打开检查' : '打开浏览器登录'}
            </Button>
          </Tooltip>
          {activeWin && !activeWin.headless && (
            <Button
              type="link"
              size="small"
              icon={<AimOutlined />}
              style={{ padding: '0 4px' }}
              loading={focusWin.isPending && focusWin.variables === activeWin.windowId}
              onClick={() =>
                focusWin.mutate(activeWin.windowId, {
                  onSuccess: () => notify.success(`已置顶「${a.label}」登录窗口`),
                })
              }
            >
              置顶登录窗
            </Button>
          )}
          {(activeWin || activeSid) && (
            <Button
              type="link"
              size="small"
              danger
              icon={<CloseCircleOutlined />}
              style={{ padding: '0 4px' }}
              loading={
                (closeWin.isPending && closeWin.variables?.windowId === activeWin?.windowId) ||
                (finishLogin.isPending && finishLogin.variables?.sessionId === activeSid)
              }
              onClick={() => {
                if (activeWin) {
                  closeWin.mutate(
                    { windowId: activeWin.windowId },
                    { onSuccess: () => notify.success(`已关闭「${a.label}」登录窗口`) },
                  );
                } else if (activeSid) {
                  finishLogin.mutate(
                    { sessionId: activeSid, saveLogin: false },
                    { onSuccess: () => notify.success(`已关闭「${a.label}」登录会话`) },
                  );
                }
              }}
            >
              关闭登录窗
            </Button>
          )}
          <Tooltip title="免装插件：直接粘贴 F12 复制的 Copy as cURL、Cookies 表格或 Cookie-Editor JSON">
            <Button
              type={a.loginState === 'logged_in' ? 'link' : 'primary'}
              size="small"
              icon={<ImportOutlined />}
              style={a.loginState === 'logged_in' ? { padding: '0 4px' } : undefined}
              onClick={() => {
                cookieForm.resetFields();
                cookieForm.setFieldsValue({ cookiesRaw: '', autoScrapeAfterImport: true });
                setCookieTarget(a);
              }}
            >
              导入 Cookie
            </Button>
          </Tooltip>
          {(a.status === 'needs_human' || a.status === 'cooling' || Boolean(a.lastError)) && (
            <Tooltip title="过完验证或检查恢复后，一键解除熔断冷却并重置调速器">
              <Button
                type="link"
                size="small"
                icon={<CheckCircleOutlined />}
                style={{ padding: '0 4px', color: '#16a34a', fontWeight: 600 }}
                loading={resetReady.isPending}
                onClick={() =>
                  resetReady.mutate(a.id, {
                    onSuccess: () => {
                      resumePaused.mutate(
                        { platform: a.platform },
                        {
                          onSuccess: (r) =>
                            notify.success(
                              r.resumed > 0
                                ? `槽位「${a.label}」已置 Ready，并自动恢复续跑 ${r.resumed} 个挂起任务！`
                                : `槽位「${a.label}」已置 Ready（解除熔断与冷却）`,
                            ),
                        },
                      );
                    },
                  })
                }
              >
                置 Ready
              </Button>
            </Tooltip>
          )}
          <Button type="link" size="small" style={{ padding: '0 4px' }} onClick={() => handleOpenEdit(a)}>
            编辑
          </Button>
          <Popconfirm
            title="删除该平台买家账号？"
            description="已绑定的任务将自动回退为无账号抓取。"
            okText="删除"
            okButtonProps={{ danger: true }}
            onConfirm={() => deleteAcc.mutate(a.id, { onSuccess: () => notify.success('平台账号已删除') })}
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

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
        <Space size={10} wrap>
          <Button type="primary" size="small" icon={<PlusOutlined />} onClick={handleOpenCreate}>
            新建买家账号
          </Button>
          <Button
            size="small"
            icon={<AppstoreAddOutlined />}
            onClick={() => {
              batchForm.resetFields();
              batchForm.setFieldsValue({
                platform: 'temu',
                site: 'US',
                slotCount: 5,
                labelPrefix: '',
                proxyUrls: '',
              });
              setBatchInitOpen(true);
            }}
          >
            批量建槽位绑代理 (1号1IP)
          </Button>
          <span className="muted" style={{ fontSize: 12 }}>
            多槽位独立持久化浏览器指纹 + 固定 SOCKS5 住宅代理，单号遇验证自动隔离切换下一槽位
          </span>
        </Space>
        <Space size={8} wrap>
          <Segmented<'account' | 'platform'>
            size="small"
            value={sortMode}
            onChange={setSortMode}
            options={[
              { value: 'account', label: '按账号排' },
              { value: 'platform', label: '按平台排' },
            ]}
          />
          <Button size="small" type="link" icon={<ReloadOutlined />} loading={accountsQ.isFetching} onClick={() => void accountsQ.refetch()}>
            刷新
          </Button>
        </Space>
      </div>

      <Table<PlatformAccount>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={accounts}
        loading={accountsQ.isPending}
        scroll={{ x: 'max-content' }}
        pagination={{ pageSize: 6, hideOnSinglePage: true, size: 'small' }}
        locale={{
          emptyText: '暂未配置买家登录账号（需要登录态时点左上方「新建买家账号」即可）',
        }}
      />

      {/* 新建 / 编辑平台买家账号弹窗 */}
      <Modal
        open={modalOpen}
        title={editing ? `编辑买家账号：${editing.label}` : '新建平台买家登录账号'}
        okText={editing ? '保存' : '创建'}
        onCancel={() => setModalOpen(false)}
        onOk={() => void submitAccount()}
        confirmLoading={createAcc.isPending || updateAcc.isPending}
        width={560}
        destroyOnClose
      >
        <Form<AccountFormValues> form={form} layout="vertical" requiredMark="optional">
          <Row gutter={12}>
            <Col span={9}>
              <Form.Item name="platform" label="所属平台" rules={[{ required: true }]}>
                <Select
                  disabled={Boolean(editing)}
                  options={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] }))}
                  onChange={(p: Platform) => {
                    form.setFieldValue('site', p === 'mercadolibre' ? 'MX' : 'US');
                    const hint = String(form.getFieldValue('accountHint') || '').trim();
                    if (hint.includes('@')) {
                      const prefix = hint.split('@')[0]?.trim();
                      if (prefix) form.setFieldValue('label', `${PLATFORM_LABELS[p]} · ${prefix}`);
                    }
                  }}
                />
              </Form.Item>
            </Col>
            <Col span={6}>
              <Form.Item
                name="site"
                label="站点国家"
                rules={[{ required: true, pattern: /^[A-Za-z]{2}$/, message: '2位国家码' }]}
              >
                <Input placeholder={watchedPlatform === 'mercadolibre' ? 'MX' : 'US'} maxLength={2} style={{ textTransform: 'uppercase' }} />
              </Form.Item>
            </Col>
            <Col span={9}>
              <Form.Item
                name="label"
                label="账号备注名（平台 + 邮箱前缀）"
                rules={[{ required: true, whitespace: true, message: '请输入备注名' }, { max: 80 }]}
              >
                <Input placeholder="例如：Temu · nk01309281" />
              </Form.Item>
            </Col>
          </Row>

          <Form.Item
            name="accountHint"
            label="登录邮箱 / 账号备忘（填入邮箱自动按「平台 · @前缀」命名）"
          >
            <Input
              placeholder="例如：nk01309281@gmail.com（填入后自动生成「Temu · nk01309281」）"
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (raw.includes('@')) {
                  const prefix = raw.split('@')[0]?.trim();
                  const plat = (form.getFieldValue('platform') as Platform) || 'temu';
                  if (prefix) {
                    form.setFieldValue('label', `${PLATFORM_LABELS[plat]} · ${prefix}`);
                  }
                }
              }}
            />
          </Form.Item>

          <Form.Item
            name="proxyId"
            label="固定绑定代理池节点（强烈推荐）"
            extra="固定一条同国家住宅代理，确保每次登录与后续采集都走同一个出口 IP，避免异地登录掉线。"
          >
            <Select
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="不选则使用下方专属代理或本机直连"
              options={proxies.map((p) => ({ value: p.id, label: formatProxyLabel(p) }))}
            />
          </Form.Item>

          <Form.Item
            name="proxyUrl"
            label={
              <Space size={8}>
                <span>或单独指定本账号专属代理（可选）</span>
                {editing?.hasCustomProxy && !watchedClearProxy && (
                  <Tag color="blue" style={{ margin: 0 }}>
                    已设：{editing.proxyLabel}
                  </Tag>
                )}
              </Space>
            }
          >
            <Input
              allowClear
              disabled={Boolean(watchedClearProxy)}
              placeholder={
                editing?.hasCustomProxy
                  ? '留空保持不变；填写新地址则覆盖'
                  : '示例：socks5://user:pass@203.0.113.20:50101 或 ip:port:user:pass'
              }
            />
          </Form.Item>

          {editing?.hasCustomProxy && (
            <Form.Item name="clearProxy" valuePropName="checked" style={{ marginTop: -8, marginBottom: 0 }}>
              <Checkbox>清除本账号专属代理</Checkbox>
            </Form.Item>
          )}
        </Form>
      </Modal>

      {/* 导入 Cookie 弹窗 */}
      <Modal
        open={Boolean(cookieTarget)}
        title={cookieTarget ? `导入已登录 Cookie 到「${cookieTarget.label}」` : '导入 Cookie'}
        okText="立即导入并激活登录态"
        onCancel={() => setCookieTarget(null)}
        confirmLoading={importCookies.isPending || runBatch.isPending}
        onOk={async () => {
          if (!cookieTarget) return;
          const v = await cookieForm.validateFields();
          const targetPlatform = cookieTarget.platform;
          importCookies.mutate(
            { id: cookieTarget.id, body: { cookiesRaw: v.cookiesRaw } },
            {
              onSuccess: (res) => {
                resumePaused.mutate({ platform: targetPlatform });
                if (v.autoScrapeAfterImport) {
                  runBatch.mutate(
                    { platform: targetPlatform, onlyUnscraped: true, silentBackground: true },
                    {
                      onSettled: (bRes) => {
                        const qCnt = bRes?.enqueued ?? 0;
                        notify.success(
                          qCnt > 0
                            ? `成功导入 ${res.importedCount} 条 Cookie（已登录）！并已自动启动 ${qCnt} 个 ${PLATFORM_LABELS[targetPlatform]} 待采链接后台抓取`
                            : `成功导入 ${res.importedCount} 条 Cookie，账号已激活为「已登录」状态！`,
                        );
                        setCookieTarget(null);
                      },
                    },
                  );
                } else {
                  notify.success(`成功导入 ${res.importedCount} 条 Cookie，账号已激活为「已登录」状态！`);
                  setCookieTarget(null);
                }
              },
            },
          );
        }}
        width={640}
        destroyOnClose
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12, fontSize: 12.5 }}
          message="免装任何插件 · 3 秒复制浏览器登录态方法（任选其一直接粘贴）："
          description={
            <div style={{ lineHeight: 1.75 }}>
              <div>
                <b>方法 A（最稳推荐，兼容新版 Chrome 158，含完整 HttpOnly）：</b>在已登录网页按 <code className="raw">F12</code> → 点顶栏 <b>应用（Application）</b> → 左侧展开 <b>Cookie</b> 点对应网站域名 → 鼠标点一下右侧表格任意一行，按 <code className="raw">Ctrl+A</code> 全选、<code className="raw">Ctrl+C</code> 复制 → 粘贴到下方。
              </div>
              <div>
                <b>方法 B（Network 复制 cURL）：</b>按 <code className="raw">F12</code> → <b>网络（Network）</b> → 勾选「停用缓存」后刷新 → 右键第 1 条请求 → <b>复制 → 复制为 cURL（注意：新版 Chrome 需选带「敏感数据 / sensitive data」那项，否则不含 Cookie）</b>。
              </div>
              <div>
                <b>方法 C：</b>也支持 <b>Cookie-Editor</b> 插件导出的 JSON 数组或请求头 <code className="raw">Cookie: k1=v1; ...</code>。
              </div>
            </div>
          }
        />
        <Form form={cookieForm} layout="vertical" initialValues={{ autoScrapeAfterImport: true }}>
          <Form.Item
            name="cookiesRaw"
            label="粘贴已登录浏览器的 cURL / Cookies 表格 / JSON 数据"
            rules={[{ required: true, whitespace: true, message: '请粘贴 Cookie 或 Copy as cURL 内容' }]}
          >
            <Input.TextArea
              rows={7}
              placeholder={'直接粘贴 Copy as cURL 整段命令，或 F12 Application->Cookies 全选复制内容，或 Cookie-Editor JSON…'}
              style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}
            />
          </Form.Item>
          <Form.Item name="autoScrapeAfterImport" valuePropName="checked" style={{ marginBottom: 0 }}>
            <Checkbox>导入成功后，立即自动在后台把该平台尚未抓到数据的监控链接全部抓一遍</Checkbox>
          </Form.Item>
        </Form>
      </Modal>

      {/* 一键批量初始化抗风控账号槽位池弹窗 */}
      <Modal
        open={batchInitOpen}
        title="批量初始化抗风控账号槽位池（acc01..accN · 1号1IP 持久化隔离）"
        okText="立即创建槽位并绑定代理"
        onCancel={() => setBatchInitOpen(false)}
        confirmLoading={batchInit.isPending}
        width={620}
        destroyOnClose
        onOk={async () => {
          const v = await batchForm.validateFields();
          batchInit.mutate(
            {
              platform: v.platform,
              site: (v.site || (v.platform === 'mercadolibre' ? 'MX' : 'US')).trim().toUpperCase(),
              slotCount: v.slotCount,
              ...(v.labelPrefix?.trim() ? { labelPrefix: v.labelPrefix.trim() } : {}),
              ...(v.proxyUrls?.trim() ? { proxyUrls: v.proxyUrls.trim() } : {}),
            },
            {
              onSuccess: (res) => {
                notify.success(
                  `槽位池初始化完成：新建 ${res.createdCount} 个、更新 ${res.updatedCount} 个槽位，已 1 对 1 固定绑定 ${res.proxyBoundCount} 条代理 IP！`,
                );
                setBatchInitOpen(false);
              },
            },
          );
        }}
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12, fontSize: 12.5 }}
          message="为什么用多槽位（acc01..accN）抗风控？"
          description="每个槽位拥有独立持久化的浏览器用户目录（localStorage / IndexedDB / Cookie）并固定绑定一条住宅代理，彻底杜绝串号与异地掉线；采集时按槽位轮询并独立计算调速器节奏，若某个槽位触发滑块，自动隔离为「待过验证」并无缝切到其余健康槽位继续跑。"
        />
        <Form<BatchInitAccountsInput> form={batchForm} layout="vertical" requiredMark="optional">
          <Row gutter={12}>
            <Col span={8}>
              <Form.Item name="platform" label="目标平台" rules={[{ required: true }]}>
                <Select
                  options={PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] }))}
                  onChange={(p: Platform) => {
                    batchForm.setFieldValue('site', p === 'mercadolibre' ? 'MX' : 'US');
                  }}
                />
              </Form.Item>
            </Col>
            <Col span={5}>
              <Form.Item
                name="site"
                label="国家码"
                rules={[{ required: true, pattern: /^[A-Za-z]{2}$/, message: '2位国家码' }]}
              >
                <Input placeholder="US" maxLength={2} style={{ textTransform: 'uppercase' }} />
              </Form.Item>
            </Col>
            <Col span={5}>
              <Form.Item name="slotCount" label="槽位数量" rules={[{ required: true }]}>
                <InputNumber min={1} max={50} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={6}>
              <Form.Item name="labelPrefix" label="名称前缀（可选）">
                <Input placeholder="默认自动生成" />
              </Form.Item>
            </Col>
          </Row>

          <Form.Item
            name="proxyUrls"
            label="多行 SOCKS5 / HTTP 住宅代理（可选，按行号 1 对 1 固定绑定到 acc01..accN）"
            extra="支持 socks5://user:pass@ip:port、http://user:pass@ip:port 或 ip:port:user:pass，同时自动归档进独立代理池"
          >
            <Input.TextArea
              rows={6}
              placeholder={
                'socks5://user1:pass1@203.0.113.20:50101\nsocks5://user2:pass2@203.0.113.21:50101\n198.51.100.22:50102:user3:pass3'
              }
              style={{ fontFamily: 'Consolas, monospace', fontSize: 12 }}
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
