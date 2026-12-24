import {
  AimOutlined,
  BellOutlined,
  CameraOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  EyeOutlined,
  FireOutlined,
  LoginOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  ZoomInOutlined,
  ZoomOutOutlined,
} from '@ant-design/icons';
import type { GateEventRow, GateType, ManagedBrowserWindow, Platform, PlatformAccount } from '@radar/contracts';
import {
  ACCOUNT_STATUS_LABELS,
  GATE_TYPE_LABELS,
  PLATFORMS,
  PLATFORM_LABELS,
} from '@radar/contracts';
import type { TableColumnsType } from 'antd';
import {
  Alert,
  Button,
  Card,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
} from 'antd';
import { useEffect, useMemo, useState } from 'react';
import {
  useBrowserWindows,
  useClearGateEvents,
  useCloseBrowserWindow,
  useFocusBrowserWindow,
  useGateEvents,
  useOverview,
  usePlatformAccounts,
  useResetAccountReady,
  useResetProxyCooldowns,
  useResumePausedBatchTracks,
  useSaveScraperConfig,
  useScraperConfig,
  useStartAccountLogin,
  useTestGateWebhook,
} from '../api/hooks';
import { fmtFullTime } from '../lib/format';
import { notify } from '../lib/notify';
import { TimeAgo } from './common';
import { PlatformTag } from './PlatformTag';

const GATE_TYPE_COLORS: Record<GateType, string> = {
  verify: 'orange',
  login: 'red',
  system_busy: 'gold',
  rate_limit: 'purple',
};

export function GateMonitorSection({
  onOpenSession,
  onSwitchToAccounts,
}: {
  onOpenSession: (sessionId: string) => void;
  onSwitchToAccounts: () => void;
}) {
  const [platFilter, setPlatFilter] = useState<'all' | Platform>('all');
  const [onlyWithShot, setOnlyWithShot] = useState(false);
  const [previewEvent, setPreviewEvent] = useState<GateEventRow | null>(null);
  const [shotZoomed, setShotZoomed] = useState(false);
  const [shotLoadError, setShotLoadError] = useState(false);
  const [webhookInput, setWebhookInput] = useState('');
  const [openingAccId, setOpeningAccId] = useState<number | null>(null);
  const [recoveringPlatform, setRecoveringPlatform] = useState<Platform | null>(null);

  const cfgQ = useScraperConfig();
  const saveCfg = useSaveScraperConfig();
  const testWh = useTestGateWebhook();
  const eventsQ = useGateEvents(platFilter === 'all' ? undefined : platFilter, 6_000);
  const clearEvents = useClearGateEvents();
  const overviewQ = useOverview(5_000);
  const accountsQ = usePlatformAccounts(6_000);
  const windowsQ = useBrowserWindows();
  const focusWin = useFocusBrowserWindow();
  const closeWin = useCloseBrowserWindow();
  const resetReady = useResetAccountReady();
  const resetCooldowns = useResetProxyCooldowns();
  const resumePaused = useResumePausedBatchTracks();
  const startLogin = useStartAccountLogin();

  useEffect(() => {
    setShotZoomed(false);
    setShotLoadError(false);
  }, [previewEvent?.id]);

  const handleUncoolAndResume = async (platform: Platform) => {
    if (recoveringPlatform) return;
    setRecoveringPlatform(platform);
    try {
      const [coolRes, resumeRes] = await Promise.all([
        resetCooldowns.mutateAsync({ platform }),
        resumePaused.mutateAsync({ platform }),
      ]);
      const platLabel = PLATFORM_LABELS[platform] ?? platform;
      notify.success(
        `已解冷 ${platLabel} ${coolRes.resetCount} 条代理${
          resumeRes.resumed > 0 ? `，并恢复续跑 ${resumeRes.resumed} 个挂起任务！` : '，并已解除该平台熔断保护'
        }`,
      );
    } catch {
      // 错误由全局 MutationCache 提示
    } finally {
      setRecoveringPlatform(null);
    }
  };

  const windowByAccountId = useMemo(() => {
    const map = new Map<number, ManagedBrowserWindow>();
    for (const w of windowsQ.data?.windows ?? []) {
      if (w.state !== 'closed' && w.accountId != null) {
        map.set(w.accountId, w);
      }
    }
    return map;
  }, [windowsQ.data?.windows]);

  useEffect(() => {
    if (cfgQ.data) {
      setWebhookInput(cfgQ.data.gateWebhookUrl || '');
    }
  }, [cfgQ.data]);

  const events = eventsQ.data ?? [];
  const visibleEvents = useMemo(
    () => (onlyWithShot ? events.filter((e) => Boolean(e.screenshotUrl)) : events),
    [events, onlyWithShot],
  );

  const accounts = accountsQ.data ?? [];
  const gatedAccounts = useMemo(
    () => accounts.filter((a) => a.status === 'needs_human' || a.status === 'cooling'),
    [accounts],
  );

  const batchQueue = overviewQ.data?.batchQueue;
  const pausedCount = batchQueue?.pausedCount ?? 0;
  const pausedPlatforms = batchQueue?.pausedPlatforms ?? [];

  const handleOpenAccountVerify = (acc: PlatformAccount) => {
    const activeWin = windowByAccountId.get(acc.id);
    const activeSid = acc.activeSessionId || activeWin?.sessionId || null;
    if (activeSid) {
      onOpenSession(activeSid);
      return;
    }
    if (acc.status === 'busy' || startLogin.isPending) return;
    setOpeningAccId(acc.id);
    startLogin.mutate(acc.id, {
      onSuccess: (frame) => onOpenSession(frame.session.sessionId),
      onSettled: () => setOpeningAccId(null),
    });
  };

  const columns: TableColumnsType<GateEventRow> = [
    {
      title: '时间',
      dataIndex: 'createdAt',
      width: 112,
      render: (v: string) => <TimeAgo iso={v} />,
    },
    {
      title: '平台 · 槽位',
      key: 'platform',
      width: 165,
      render: (_, e) => (
        <div>
          <PlatformTag platform={e.platform} site={e.site} />
          <div className="cell-sub" style={{ marginTop: 2 }}>
            {e.accountLabel ? <b>{e.accountLabel}</b> : <span className="muted">默认公共环境</span>}
          </div>
        </div>
      ),
    },
    {
      title: '风控分类',
      key: 'gateType',
      width: 145,
      render: (_, e) => (
        <Space size={4} wrap>
          <Tag color={GATE_TYPE_COLORS[e.gateType]} style={{ margin: 0 }}>
            {GATE_TYPE_LABELS[e.gateType]}
          </Tag>
          {e.resolvedAt && (
            <Tag color="green" style={{ margin: 0 }}>
              已解除
            </Tag>
          )}
          {e.webhookSent && (
            <Tag color="blue" style={{ margin: 0 }}>
              已推告警
            </Tag>
          )}
        </Space>
      ),
    },
    {
      title: '触发任务与拦截详情',
      key: 'detail',
      render: (_, e) => (
        <div>
          <div style={{ fontWeight: 500 }}>{e.trackName ?? '手动测试抓取'}</div>
          <div className="cell-sub text-warn">{e.message}</div>
          <div className="cell-sub ellipsis" style={{ maxWidth: 420 }} title={e.triggerUrl}>
            <code>{e.triggerUrl}</code>
          </div>
        </div>
      ),
    },
    {
      title: '现场截图',
      key: 'shot',
      width: 120,
      align: 'center',
      render: (_, e) =>
        e.screenshotUrl ? (
          <div
            onClick={() => setPreviewEvent(e)}
            style={{
              cursor: 'pointer',
              display: 'inline-block',
              borderRadius: 6,
              overflow: 'hidden',
              border: '1px solid #cbd5e1',
              width: 92,
              height: 56,
              position: 'relative',
              background: '#0f172a',
            }}
            title="点击查看高清风控现场截图"
          >
            <img
              src={e.screenshotUrl}
              alt="风控现场截图"
              style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
            />
          </div>
        ) : (
          <span className="muted" style={{ fontSize: 12 }}>
            无画面（API模式）
          </span>
        ),
    },
    {
      title: '处置操作',
      key: 'actions',
      width: 240,
      render: (_, e) => {
        const linkedAcc = e.accountId ? accounts.find((a) => a.id === e.accountId) : null;
        const activeWin = linkedAcc ? windowByAccountId.get(linkedAcc.id) ?? null : null;
        return (
          <Space size={4} wrap>
            <Button type="link" size="small" icon={<EyeOutlined />} style={{ padding: '0 4px' }} onClick={() => setPreviewEvent(e)}>
              {e.screenshotUrl ? '看大图' : '看详情'}
            </Button>
            {!e.resolvedAt && (
              <Tooltip title={`一键清空 ${PLATFORM_LABELS[e.platform]} 的代理冷却并恢复该平台挂起任务`}>
                <Button
                  type="link"
                  size="small"
                  icon={<FireOutlined />}
                  style={{ padding: '0 4px', color: '#ea580c', fontWeight: 500 }}
                  loading={recoveringPlatform === e.platform}
                  onClick={() => void handleUncoolAndResume(e.platform)}
                >
                  解冷并恢复该平台
                </Button>
              </Tooltip>
            )}
            {linkedAcc ? (
              <>
                <Button
                  type="link"
                  size="small"
                  icon={<LoginOutlined />}
                  style={{ padding: '0 4px' }}
                  disabled={linkedAcc.status === 'busy' || (startLogin.isPending && openingAccId !== linkedAcc.id)}
                  loading={openingAccId === linkedAcc.id && startLogin.isPending}
                  onClick={() => handleOpenAccountVerify(linkedAcc)}
                >
                  {linkedAcc.activeSessionId || activeWin?.sessionId ? '继续过码' : '去过验证'}
                </Button>
                {activeWin && !activeWin.headless && (
                  <Button
                    type="link"
                    size="small"
                    icon={<AimOutlined />}
                    style={{ padding: '0 4px' }}
                    loading={focusWin.isPending && focusWin.variables === activeWin.windowId}
                    onClick={() =>
                      focusWin.mutate(activeWin.windowId, {
                        onSuccess: () => notify.success(`已置顶「${linkedAcc.label}」验证窗口`),
                      })
                    }
                  >
                    置顶验证窗
                  </Button>
                )}
                {activeWin && (
                  <Button
                    type="link"
                    size="small"
                    danger
                    icon={<CloseCircleOutlined />}
                    style={{ padding: '0 4px' }}
                    loading={closeWin.isPending && closeWin.variables?.windowId === activeWin.windowId}
                    onClick={() =>
                      closeWin.mutate(
                        { windowId: activeWin.windowId },
                        { onSuccess: () => notify.success(`已关闭「${linkedAcc.label}」验证窗口`) },
                      )
                    }
                  >
                    关闭窗口
                  </Button>
                )}
                {(linkedAcc.status === 'needs_human' || linkedAcc.status === 'cooling') && (
                  <Button
                    type="link"
                    size="small"
                    icon={<CheckCircleOutlined />}
                    style={{ padding: '0 4px', color: '#16a34a' }}
                    loading={resetReady.isPending}
                    onClick={() =>
                      resetReady.mutate(linkedAcc.id, {
                        onSuccess: () => notify.success(`账号槽位「${linkedAcc.label}」已置 Ready！`),
                      })
                    }
                  >
                    置Ready
                  </Button>
                )}
              </>
            ) : (
              <Button type="link" size="small" style={{ padding: '0 4px' }} onClick={onSwitchToAccounts}>
                配Cookie池
              </Button>
            )}
          </Space>
        );
      },
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* 熔断保护与待人工过码提醒横条 */}
      {(pausedCount > 0 || pausedPlatforms.length > 0 || gatedAccounts.length > 0) && (
        <Alert
          type="warning"
          showIcon
          icon={<SafetyCertificateOutlined />}
          message={
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <Space size={8} wrap>
                <span style={{ fontWeight: 600 }}>抗风控熔断保护已生效：</span>
                {pausedCount > 0 && (
                  <span>
                    已自动保护挂起 <b>{pausedCount}</b> 个排队任务（
                    {pausedPlatforms.map((p) => PLATFORM_LABELS[p]).join(' / ')}），避免连续撞验证码损耗住宅代理权重
                  </span>
                )}
                {gatedAccounts.length > 0 && (
                  <span>
                    · 当前 <b>{gatedAccounts.length}</b> 个账号槽位处于待过验证/调速冷却
                  </span>
                )}
              </Space>
              <Space size={6} wrap>
                {pausedPlatforms.map((p) => (
                  <span key={p} className="paused-plat-pill">
                    <span>{PLATFORM_LABELS[p]} 已熔断暂停</span>
                    <Button
                      size="small"
                      type="link"
                      icon={<FireOutlined />}
                      style={{ padding: '0 2px', height: 20, fontSize: 12, color: '#c2410c', fontWeight: 600 }}
                      loading={recoveringPlatform === p}
                      onClick={() => void handleUncoolAndResume(p)}
                    >
                      解冷并恢复
                    </Button>
                  </span>
                ))}
                {pausedCount > 0 && (
                  <Button
                    type="primary"
                    size="small"
                    icon={<PlayCircleOutlined />}
                    loading={resumePaused.isPending}
                    onClick={() =>
                      resumePaused.mutate(
                        {},
                        {
                          onSuccess: (res) =>
                            notify.success(`已恢复续跑 ${res.resumed} 个挂起任务，调速器已重新按平滑节奏启动！`),
                        },
                      )
                    }
                  >
                    恢复全部挂起 ({pausedCount})
                  </Button>
                )}
              </Space>
            </div>
          }
          description={
            gatedAccounts.length > 0 ? (
              <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {gatedAccounts.map((acc) => {
                  const activeWin = windowByAccountId.get(acc.id) ?? null;
                  return (
                  <div
                    key={acc.id}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 6,
                      padding: '4px 10px',
                      borderRadius: 6,
                      background: '#fff',
                      border: '1px solid #fde68a',
                      fontSize: 12.5,
                    }}
                  >
                    <PlatformTag platform={acc.platform} site={acc.site} />
                    <b>{acc.label}</b>
                    <Tag color={acc.status === 'needs_human' ? 'error' : 'gold'} style={{ margin: 0 }}>
                      {ACCOUNT_STATUS_LABELS[acc.status]}
                    </Tag>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto' }}
                      disabled={acc.status === 'busy' || (startLogin.isPending && openingAccId !== acc.id)}
                      loading={openingAccId === acc.id && startLogin.isPending}
                      onClick={() => handleOpenAccountVerify(acc)}
                    >
                      {acc.activeSessionId || activeWin?.sessionId ? '继续过码' : '打开窗口过码'}
                    </Button>
                    {activeWin && !activeWin.headless && (
                      <>
                        <span>·</span>
                        <Button
                          type="link"
                          size="small"
                          style={{ padding: 0, height: 'auto' }}
                          loading={focusWin.isPending && focusWin.variables === activeWin.windowId}
                          onClick={() =>
                            focusWin.mutate(activeWin.windowId, {
                              onSuccess: () => notify.success(`已置顶「${acc.label}」验证窗口`),
                            })
                          }
                        >
                          置顶验证窗
                        </Button>
                      </>
                    )}
                    {activeWin && (
                      <>
                        <span>·</span>
                        <Button
                          type="link"
                          size="small"
                          danger
                          style={{ padding: 0, height: 'auto' }}
                          loading={closeWin.isPending && closeWin.variables?.windowId === activeWin.windowId}
                          onClick={() =>
                            closeWin.mutate(
                              { windowId: activeWin.windowId },
                              { onSuccess: () => notify.success(`已关闭「${acc.label}」验证窗口`) },
                            )
                          }
                        >
                          关闭窗口
                        </Button>
                      </>
                    )}
                    <span>·</span>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0, height: 'auto', color: '#16a34a', fontWeight: 600 }}
                      loading={resetReady.isPending}
                      onClick={() =>
                        resetReady.mutate(acc.id, {
                          onSuccess: () => notify.success(`已将「${acc.label}」重置为就绪（Ready）`),
                        })
                      }
                    >
                      置 Ready
                    </Button>
                  </div>
                  );
                })}
              </div>
            ) : undefined
          }
        />
      )}

      {/* 外部 Webhook 实时告警配置栏 */}
      <Card
        size="small"
        className="section-card"
        title={
          <Space size={8}>
            <BellOutlined style={{ color: '#2563eb' }} />
            <span>风控触发实时告警（支持飞书 / 企业微信 / 钉钉 / 自定义 Webhook）</span>
            {cfgQ.data?.gateWebhookUrl ? (
              <Tag color="green" style={{ margin: 0 }}>
                已启用实时推送
              </Tag>
            ) : (
              <Tag style={{ margin: 0 }}>未配置（可选）</Tag>
            )}
          </Space>
        }
      >
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Input
            allowClear
            style={{ flex: 1, minWidth: 280 }}
            value={webhookInput}
            onChange={(e) => setWebhookInput(e.target.value)}
            placeholder="粘贴飞书、企业微信、钉钉群机器人或自定义 JSON Webhook 地址，触发验证码/限流时秒级推送通知…"
          />
          <Button
            type="primary"
            loading={saveCfg.isPending}
            onClick={() =>
              saveCfg.mutate(
                { gateWebhookUrl: webhookInput.trim() },
                {
                  onSuccess: () =>
                    notify.success(webhookInput.trim() ? '风控告警 Webhook 已保存生效' : '已关闭 Webhook 推送'),
                },
              )
            }
          >
            保存地址
          </Button>
          <Button
            icon={<SendOutlined />}
            loading={testWh.isPending}
            disabled={!webhookInput.trim()}
            onClick={() =>
              testWh.mutate(webhookInput.trim(), {
                onSuccess: (res) => {
                  if (res.ok) notify.success(res.message);
                  else notify.error(res.message);
                },
              })
            }
          >
            发测试消息
          </Button>
        </div>
      </Card>

      {/* 风控现场截图与拦截日志列表 */}
      <Card
        className="section-card"
        title={
          <Space size={8} wrap>
            <CameraOutlined style={{ color: '#d97706' }} />
            <span>风控现场截图留档与拦截诊断日志</span>
            <Tag style={{ margin: 0 }}>{visibleEvents.length}</Tag>
          </Space>
        }
        extra={
          <Space size={10} wrap>
            <Tooltip title="只显示带有浏览器现场画面的拦截记录">
              <Space size={4}>
                <span className="muted" style={{ fontSize: 12 }}>
                  仅看有截图
                </span>
                <Switch size="small" checked={onlyWithShot} onChange={setOnlyWithShot} />
              </Space>
            </Tooltip>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              loading={eventsQ.isFetching}
              onClick={() => void eventsQ.refetch()}
            >
              刷新
            </Button>
            {events.length > 0 && (
              <Popconfirm
                title="清空所有历史风控记录与截图文件？"
                okText="清空"
                okButtonProps={{ danger: true }}
                onConfirm={() =>
                  clearEvents.mutate(undefined, {
                    onSuccess: (res) => notify.success(`已清理 ${res.deleted} 条风控记录及截图`),
                  })
                }
              >
                <Button size="small" danger icon={<DeleteOutlined />} loading={clearEvents.isPending}>
                  清空记录
                </Button>
              </Popconfirm>
            )}
          </Space>
        }
        styles={{ body: { paddingTop: 10 } }}
      >
        <div className="segmented-scroll-wrap" style={{ marginBottom: 12 }}>
          <Segmented<'all' | Platform>
            size="small"
            value={platFilter}
            onChange={setPlatFilter}
            options={[
              { value: 'all', label: '全部平台' },
              ...PLATFORMS.map((p) => ({ value: p, label: PLATFORM_LABELS[p] })),
            ]}
          />
        </div>

        {visibleEvents.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="暂无风控拦截或验证码记录。后台批量采集若遇到滑块、登录墙或「The system is busy」限流，将自动在此留存高清现场截图并触发熔断保护。"
          />
        ) : (
          <Table<GateEventRow>
            rowKey="id"
            size="small"
            columns={columns}
            dataSource={visibleEvents}
            loading={eventsQ.isPending}
            scroll={{ x: 'max-content' }}
            pagination={{ pageSize: 10, hideOnSinglePage: true, size: 'small' }}
          />
        )}
      </Card>

      {/* 高清风控现场截图预览弹窗 */}
      <Modal
        open={Boolean(previewEvent)}
        centered
        title={
          previewEvent ? (
            <Space size={8} wrap>
              <PlatformTag platform={previewEvent.platform} site={previewEvent.site} />
              <Tag color={GATE_TYPE_COLORS[previewEvent.gateType]}>{GATE_TYPE_LABELS[previewEvent.gateType]}</Tag>
              <span>{previewEvent.trackName ?? '风控现场诊断详情'}</span>
            </Space>
          ) : (
            '风控现场截图'
          )
        }
        onCancel={() => setPreviewEvent(null)}
        footer={
          <Space wrap>
            {previewEvent && !previewEvent.resolvedAt && (
              <Button
                icon={<FireOutlined />}
                loading={recoveringPlatform === previewEvent.platform}
                onClick={() => void handleUncoolAndResume(previewEvent.platform)}
              >
                解冷并恢复 {PLATFORM_LABELS[previewEvent.platform]}
              </Button>
            )}
            {previewEvent?.accountId && (
              <Button
                type="primary"
                icon={<LoginOutlined />}
                onClick={() => {
                  const acc = accounts.find((a) => a.id === previewEvent.accountId);
                  setPreviewEvent(null);
                  if (acc) handleOpenAccountVerify(acc);
                  else onSwitchToAccounts();
                }}
              >
                打开该槽位浏览器过验证
              </Button>
            )}
            <Button onClick={() => setPreviewEvent(null)}>关闭</Button>
          </Space>
        }
        width={960}
      >
        {previewEvent && (
          <div>
            <div
              style={{
                marginBottom: 10,
                padding: '8px 12px',
                background: '#f8fafc',
                borderRadius: 6,
                border: '1px solid #e2e8f0',
                fontSize: 12.5,
                lineHeight: 1.75,
              }}
            >
              <div>
                <b>捕获时间：</b>
                {fmtFullTime(previewEvent.createdAt)} · <b>站点：</b>
                {previewEvent.site} · <b>关联槽位：</b>
                {previewEvent.accountLabel ?? '默认公共环境'}
                {previewEvent.runId && (
                  <>
                    {' · '}
                    <b>运行 ID：</b>
                    <code className="raw">{previewEvent.runId.slice(0, 8)}</code>
                  </>
                )}
              </div>
              {previewEvent.pageTitle && (
                <div>
                  <b>页面标题：</b>
                  {previewEvent.pageTitle}
                </div>
              )}
              <div>
                <b>拦截诊断：</b>
                <span className="text-warn">{previewEvent.message}</span>
              </div>
              <div style={{ wordBreak: 'break-all' }}>
                <b>拦截页面 URL：</b>
                <code>{previewEvent.triggerUrl}</code>
              </div>
            </div>
            {previewEvent.screenshotUrl && !shotLoadError ? (
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span className="muted" style={{ fontSize: 12 }}>
                    点击截图可{shotZoomed ? '恢复自适应宽度' : '放大查看 1:1 细节'}
                  </span>
                  <Button
                    size="small"
                    type="link"
                    icon={shotZoomed ? <ZoomOutOutlined /> : <ZoomInOutlined />}
                    style={{ padding: 0 }}
                    onClick={() => setShotZoomed((z) => !z)}
                  >
                    {shotZoomed ? '适应窗口' : '放大查看'}
                  </Button>
                </div>
                <div className={`gate-shot-wrap${shotZoomed ? ' is-zoomed' : ''}`} onClick={() => setShotZoomed((z) => !z)}>
                  <img
                    src={previewEvent.screenshotUrl}
                    alt="风控现场大图"
                    onError={() => setShotLoadError(true)}
                  />
                </div>
              </div>
            ) : (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  shotLoadError
                    ? '现场截图文件已清理或无法加载，请参考上方拦截 URL 与诊断信息'
                    : '该条风控事件未留存现场截图（可能因窗口最小化、无画面模式或瞬态网络拦截）'
                }
              />
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
