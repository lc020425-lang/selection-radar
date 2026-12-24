import {
  CompassOutlined,
  KeyOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MoreOutlined,
  RadarChartOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  ShopOutlined,
  SyncOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Button, Dropdown, Form, Input, Layout, Modal, Result, Spin, Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useChangePassword, useInteractiveSessions, useLogout, useMe, useOverview } from './api/hooks';
import { BrowserWindowsPopover } from './components/BrowserWindowsPopover';
import { InteractiveBrowserModal } from './components/InteractiveBrowserModal';
import { LiveRunWidget } from './components/LiveRunWidget';
import { fmtInt } from './lib/format';
import { notify } from './lib/notify';
import { AiHubPage } from './pages/AiHub';
import { CollectPage } from './pages/Collect';
import { DiscoverPage } from './pages/Discover';
import { LoginPage } from './pages/Login';
import { SettingsPage } from './pages/Settings';
import { ShopsPage } from './pages/Shops';

const SIDEBAR_COLLAPSED_KEY = 'radar.sidebar.collapsed';

const SECTION_META: Record<string, { title: string; sub: string }> = {
  discover: {
    title: '全球选品库',
    sub: 'Temu · Walmart · eBay · 美客多 · 亚马逊 多维潜力筛选与历史趋势追踪',
  },
  shops: {
    title: '竞品店铺雷达',
    sub: '监控标杆卖家全店上新节奏，透视活跃第三方卖家爆款结构',
  },
  ai: {
    title: 'AI 智选 · MCP 工作台',
    sub: '本地 Codex 直连选品数据库 + 内置联网比价与 1688 毛利精算双引擎',
  },
  collect: {
    title: '采集与批量调度中心',
    sub: '五大平台 40+ 热销榜单巡检、实时抓品反馈、代理池与登录态管理',
  },
  settings: {
    title: '系统设置与维护',
    sub: '团队席位权限、AI 模型网关、采集风控策略与多币种汇率配置',
  },
};

function RequireAuth({ children }: { children: ReactNode }) {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) {
    return (
      <div className="full-center">
        <Spin size="large" />
      </div>
    );
  }
  if (me.isError) {
    return (
      <div className="full-center">
        <Result
          status="warning"
          title="无法连接服务器"
          subTitle={me.error instanceof Error ? me.error.message : undefined}
          extra={<Button onClick={() => void me.refetch()}>重试</Button>}
        />
      </div>
    );
  }
  if (!me.data) {
    const next = location.pathname + location.search;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <>{children}</>;
}

function RequireAdmin({ children }: { children: ReactNode }) {
  const me = useMe();
  if (me.data?.role !== 'admin') {
    return <Navigate to="/discover" replace />;
  }
  return <>{children}</>;
}

function Logo({ collapsed }: { collapsed?: boolean }) {
  return (
    <Link to="/discover" className={`logo ${collapsed ? 'is-collapsed' : ''}`}>
      <span className="logo-mark" aria-hidden>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="8.5" stroke="#fff" strokeWidth="2.2" strokeOpacity="0.92" />
          <path d="M12 12L18 6" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="12" cy="12" r="2.4" fill="#fff" />
        </svg>
      </span>
      {!collapsed && (
        <span className="logo-text">
          <span className="logo-title">选品雷达</span>
          <span className="logo-sub">Selection Radar v3</span>
        </span>
      )}
    </Link>
  );
}

function PasswordModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const change = useChangePassword();
  const [form] = Form.useForm<{ currentPassword: string; newPassword: string; confirm: string }>();

  return (
    <Modal
      open={open}
      title="修改登录密码"
      okText="保存新密码"
      onCancel={onClose}
      confirmLoading={change.isPending}
      onOk={async () => {
        const v = await form.validateFields();
        change.mutate(
          { currentPassword: v.currentPassword, newPassword: v.newPassword },
          {
            onSuccess: () => {
              notify.success('密码已修改，请用新密码重新登录');
              onClose();
            },
          },
        );
      }}
      destroyOnClose
    >
      <Form form={form} layout="vertical" requiredMark="optional">
        <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        <Form.Item
          name="newPassword"
          label="新密码"
          rules={[
            { required: true, message: '请输入新密码' },
            { min: 6, message: '至少 6 位' },
            { max: 256 },
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
        <Form.Item
          name="confirm"
          label="确认新密码"
          dependencies={['newPassword']}
          rules={[
            { required: true, message: '请再次输入新密码' },
            ({ getFieldValue }) => ({
              validator: (_, value) =>
                !value || getFieldValue('newPassword') === value ? Promise.resolve() : Promise.reject(new Error('两次输入不一致')),
            }),
          ]}
        >
          <Input.Password autoComplete="new-password" />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function AppLayout() {
  const me = useMe();
  const logout = useLogout();
  const location = useLocation();
  const navigate = useNavigate();
  const [pwOpen, setPwOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1');

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0');
      return next;
    });
  };

  const isAdmin = me.data?.role === 'admin';
  const section = location.pathname.split('/')[1] || 'discover';
  const currentMeta = SECTION_META[section] ?? SECTION_META.discover!;
  const displayLabel = me.data?.displayName?.trim() || me.data?.username || '用户';
  const avatarChar = displayLabel.slice(0, 1).toUpperCase();
  const [globalSessionId, setGlobalSessionId] = useState<string | null>(null);
  const sessionsQ = useInteractiveSessions(2500, isAdmin);
  const overviewQ = useOverview(
    isAdmin ? (data) => ((data?.activeRuns?.length ?? 0) > 0 || data?.batchQueue?.running ? 1500 : 8000) : undefined,
  );
  const verifySessions = (sessionsQ.data ?? []).filter((s) => s.purpose === 'verify');
  const autoPoppedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isAdmin) return;
    for (const s of verifySessions) {
      if (!autoPoppedRef.current.has(s.sessionId)) {
        autoPoppedRef.current.add(s.sessionId);
        setGlobalSessionId((cur) => cur ?? s.sessionId);
        break;
      }
    }
  }, [isAdmin, verifySessions]);

  const activeRunCount = overviewQ.data?.activeRuns?.length ?? 0;
  const bq = overviewQ.data?.batchQueue;
  const collectBadge = bq?.running
    ? `${bq.completedCount}/${bq.totalEnqueued}`
    : activeRunCount > 0
      ? String(activeRunCount)
      : null;

  const navGroups = useMemo(
    () => [
      {
        title: '选品工作台',
        items: [
          { key: 'discover', to: '/discover', icon: <CompassOutlined />, label: '选品库', badge: null as string | null },
          { key: 'shops', to: '/shops', icon: <ShopOutlined />, label: '竞品店铺', badge: null as string | null },
          { key: 'ai', to: '/ai', icon: <ThunderboltOutlined />, label: 'AI 智选 · MCP', badge: 'MCP' as string | null },
        ],
      },
      ...(isAdmin
        ? [
            {
              title: '采集与运维',
              items: [
                {
                  key: 'collect',
                  to: '/collect',
                  icon: <RadarChartOutlined />,
                  label: '采集调度',
                  badge: collectBadge,
                },
                { key: 'settings', to: '/settings', icon: <SettingOutlined />, label: '系统设置', badge: null },
              ],
            },
          ]
        : []),
    ],
    [isAdmin, collectBadge],
  );

  const userMenuItems = [
    {
      key: 'profile-info',
      disabled: true,
      label: (
        <div style={{ padding: '2px 0', cursor: 'default' }}>
          <div style={{ fontWeight: 600, color: '#0f172a', fontSize: 13 }}>{displayLabel}</div>
          <div style={{ fontSize: 12, color: '#64748b' }}>
            @{me.data?.username} · {isAdmin ? '系统管理员' : '选品席位'}
          </div>
        </div>
      ),
    },
    { type: 'divider' as const },
    ...(isAdmin
      ? [
          {
            key: 'users',
            icon: <TeamOutlined />,
            label: '团队账号与权限',
            onClick: () => navigate('/settings#users'),
          },
        ]
      : []),
    {
      key: 'password',
      icon: <KeyOutlined />,
      label: '修改登录密码',
      onClick: () => setPwOpen(true),
    },
    { type: 'divider' as const },
    {
      key: 'logout',
      icon: <LogoutOutlined />,
      danger: true,
      label: '退出登录',
      onClick: () =>
        logout.mutate(undefined, {
          onSettled: () => navigate('/login', { replace: true }),
        }),
    },
  ];

  return (
    <div className={`workspace-shell ${collapsed ? 'sidebar-collapsed' : ''}`}>
      <aside className="workspace-sidebar" aria-label="主导航侧栏">
        <div className="sidebar-brand-row">
          <Logo collapsed={collapsed} />
        </div>

        <div className="sidebar-nav-scroll">
          {navGroups.map((group) => (
            <div key={group.title} className="sidebar-group">
              {!collapsed && <div className="sidebar-group-title">{group.title}</div>}
              {group.items.map((item) => {
                const active = section === item.key;
                const node = (
                  <Link
                    key={item.key}
                    to={item.to}
                    className={`sidebar-nav-item ${active ? 'active' : ''}`}
                  >
                    <span className="sidebar-nav-icon">{item.icon}</span>
                    {!collapsed && <span className="sidebar-nav-label">{item.label}</span>}
                    {!collapsed && item.badge && (
                      <span className={`sidebar-nav-badge ${item.key === 'collect' ? 'is-live' : ''}`}>{item.badge}</span>
                    )}
                  </Link>
                );
                return collapsed ? (
                  <Tooltip key={item.key} placement="right" title={item.label}>
                    {node}
                  </Tooltip>
                ) : (
                  node
                );
              })}
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <Dropdown placement="topRight" menu={{ items: userMenuItems }} trigger={['click']}>
            <button type="button" className="sidebar-user-btn" title={`${displayLabel} (@${me.data?.username})`}>
              <span className={`user-avatar ${isAdmin ? 'admin' : 'member'}`}>{avatarChar}</span>
              {!collapsed && (
                <>
                  <span className="sidebar-user-meta">
                    <span className="sidebar-user-name">{displayLabel}</span>
                    <span className="sidebar-user-role">{isAdmin ? '系统管理员' : '选品席位'}</span>
                  </span>
                  <MoreOutlined className="sidebar-user-more" />
                </>
              )}
            </button>
          </Dropdown>

          <Tooltip placement="right" title={collapsed ? '展开侧边栏' : '收起侧边栏'}>
            <button type="button" className="sidebar-collapse-btn" onClick={toggleCollapsed}>
              {collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            </button>
          </Tooltip>
        </div>
      </aside>

      <div className="workspace-main">
        <header className="workspace-topbar">
          <div className="topbar-left">
            <h1 className="topbar-title">{currentMeta.title}</h1>
            <span className="topbar-divider" />
            <span className="topbar-sub">{currentMeta.sub}</span>
          </div>

          <div className="topbar-right">
            {isAdmin && overviewQ.data && (
              <div className="topbar-kpis">
                <Link to="/discover" className="topbar-kpi-pill">
                  <span className="kpi-dot good" />
                  <span>在库 <b>{fmtInt(overviewQ.data.products.total)}</b> 款</span>
                </Link>
                <Link to="/collect" className="topbar-kpi-pill">
                  <span>监控 <b>{fmtInt(overviewQ.data.tracks.enabled)}</b> 项</span>
                </Link>
                {(bq?.running || activeRunCount > 0) && (
                  <Link to="/collect" className="topbar-kpi-pill is-running">
                    <SyncOutlined spin />
                    <span>
                      {bq?.running
                        ? `批量抓取 ${bq.completedCount}/${bq.totalEnqueued}（已入库 +${fmtInt(bq.acceptedItems)}）`
                        : `${activeRunCount} 个链接采集中`}
                    </span>
                  </Link>
                )}
              </div>
            )}

            <BrowserWindowsPopover onOpenSession={setGlobalSessionId} />

            {isAdmin && verifySessions.length > 0 && (
              <Button
                size="small"
                type="primary"
                danger
                icon={<SafetyCertificateOutlined />}
                onClick={() => setGlobalSessionId(verifySessions[0]!.sessionId)}
              >
                待过验证 ({verifySessions.length})
              </Button>
            )}
          </div>
        </header>

        <Layout.Content className="app-content">
          <Outlet context={{ openBrowserSession: setGlobalSessionId }} />
        </Layout.Content>
      </div>

      <PasswordModal open={pwOpen} onClose={() => setPwOpen(false)} />
      {isAdmin && <LiveRunWidget onOpenSession={setGlobalSessionId} />}
      <InteractiveBrowserModal sessionId={globalSessionId} onClose={() => setGlobalSessionId(null)} />
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        element={
          <RequireAuth>
            <AppLayout />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="/discover" replace />} />
        <Route path="/discover/*" element={<DiscoverPage />} />
        <Route path="/shops/*" element={<ShopsPage />} />
        <Route path="/ai" element={<AiHubPage />} />
        <Route
          path="/collect"
          element={
            <RequireAdmin>
              <CollectPage />
            </RequireAdmin>
          }
        />
        <Route
          path="/settings"
          element={
            <RequireAdmin>
              <SettingsPage />
            </RequireAdmin>
          }
        />
        <Route path="*" element={<Navigate to="/discover" replace />} />
      </Route>
    </Routes>
  );
}
