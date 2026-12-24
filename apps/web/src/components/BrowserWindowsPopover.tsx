import {
  AimOutlined,
  ClearOutlined,
  CloseCircleOutlined,
  DesktopOutlined,
  EyeOutlined,
  ReloadOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { BrowserWindowKind, BrowserWindowState, ManagedBrowserWindow, Platform } from '@radar/contracts';
import { BROWSER_WINDOW_KIND_LABELS, BROWSER_WINDOW_STATE_LABELS, PLATFORMS } from '@radar/contracts';
import { Button, Popconfirm, Popover, Space, Tag, Tooltip } from 'antd';
import { useState } from 'react';
import {
  useBrowserWindows,
  useCloseAllBrowserWindows,
  useCloseBrowserWindow,
  useFocusBrowserWindow,
  useResetCleanViewer,
} from '../api/hooks';
import { fmtDuration } from '../lib/format';
import { notify } from '../lib/notify';
import { PlatformTag } from './PlatformTag';

const WINDOW_KIND_COLORS: Record<BrowserWindowKind, string> = {
  viewer: 'blue',
  login: 'purple',
  verify: 'orange',
  scrape: 'green',
};

const WINDOW_STATE_COLORS: Record<BrowserWindowState, string> = {
  launching: 'processing',
  open: 'success',
  minimized: 'default',
  closing: 'warning',
  closed: 'default',
  error: 'error',
};

function isKnownPlatform(v: string | null | undefined): v is Platform {
  return Boolean(v && (PLATFORMS as readonly string[]).includes(v));
}

function WindowItemRow({
  win,
  onOpenSession,
  onAfterOpenSession,
}: {
  win: ManagedBrowserWindow;
  onOpenSession?: (sessionId: string) => void;
  onAfterOpenSession?: () => void;
}) {
  const focusWin = useFocusBrowserWindow();
  const closeWin = useCloseBrowserWindow();
  const kindColor = WINDOW_KIND_COLORS[win.kind] ?? 'default';
  const kindLabel = BROWSER_WINDOW_KIND_LABELS[win.kind] ?? win.kind;
  const stateColor = WINDOW_STATE_COLORS[win.state] ?? 'default';
  const stateLabel = BROWSER_WINDOW_STATE_LABELS[win.state] ?? win.state;
  const needsForce = win.state === 'error' || win.state === 'closing' || win.state === 'launching';

  return (
    <div className={`bw-row${win.state === 'error' ? ' is-error' : ''}`}>
      <div className="bw-row-top">
        <Space size={5} wrap style={{ minWidth: 0, flex: 1 }}>
          <Tag color={kindColor} className="mini-tag" style={{ margin: 0 }}>
            {kindLabel}
          </Tag>
          {isKnownPlatform(win.platform) && (
            <PlatformTag platform={win.platform} site={win.site || 'US'} />
          )}
          <span className="bw-row-label ellipsis" title={win.label}>
            {win.label}
          </span>
        </Space>
        <Space size={4} style={{ flexShrink: 0 }}>
          <Tag color={stateColor} className="mini-tag" style={{ margin: 0 }}>
            {stateLabel}
          </Tag>
          <span className="muted" style={{ fontSize: 11 }}>
            {win.pageCount} 页 · {fmtDuration(win.startedAt)}
          </span>
        </Space>
      </div>

      {win.currentUrl && (
        <div className="bw-row-url ellipsis" title={win.currentUrl}>
          {win.currentUrl}
        </div>
      )}
      {win.lastError && (
        <div className="bw-row-err ellipsis" title={win.lastError}>
          异常：{win.lastError}
        </div>
      )}

      <div className="bw-row-actions">
        <Space size={4} wrap>
          {!win.headless && (
            <Tooltip title="恢复最小化/屏外窗口并将其置顶到桌面最前">
              <Button
                size="small"
                type="link"
                icon={<AimOutlined />}
                style={{ padding: '0 4px', height: 22, fontSize: 12 }}
                loading={focusWin.isPending}
                onClick={() =>
                  focusWin.mutate(win.windowId, {
                    onSuccess: () => notify.success(`已置顶聚焦「${win.label}」`),
                  })
                }
              >
                置顶聚焦
              </Button>
            </Tooltip>
          )}
          {win.sessionId && onOpenSession && (
            <Button
              size="small"
              type="link"
              icon={<EyeOutlined />}
              style={{ padding: '0 4px', height: 22, fontSize: 12 }}
              onClick={() => {
                onAfterOpenSession?.();
                onOpenSession(win.sessionId!);
              }}
            >
              网页接管
            </Button>
          )}
          <Button
            size="small"
            type="link"
            danger
            icon={<CloseCircleOutlined />}
            style={{ padding: '0 4px', height: 22, fontSize: 12 }}
            loading={closeWin.isPending && !closeWin.variables?.force}
            onClick={() =>
              closeWin.mutate(
                { windowId: win.windowId, force: false },
                {
                  onSuccess: () => notify.success(`已关闭窗口「${win.label}」`),
                },
              )
            }
          >
            关闭
          </Button>
          {needsForce && (
            <Popconfirm
              title="强制结束该浏览器进程并释放文件锁？"
              okText="强杀释放"
              okButtonProps={{ danger: true }}
              onConfirm={() =>
                closeWin.mutate(
                  { windowId: win.windowId, force: true },
                  {
                    onSuccess: () => notify.success(`已强制终止「${win.label}」并释放档案锁`),
                  },
                )
              }
            >
              <Button
                size="small"
                type="link"
                danger
                icon={<ThunderboltOutlined />}
                style={{ padding: '0 4px', height: 22, fontSize: 12 }}
                loading={closeWin.isPending && Boolean(closeWin.variables?.force)}
              >
                强杀释放
              </Button>
            </Popconfirm>
          )}
        </Space>
        {win.pid != null && (
          <span className="muted" style={{ fontSize: 11 }}>
            PID {win.pid}
          </span>
        )}
      </div>
    </div>
  );
}

/** 顶栏「浏览器窗口 (N)」实时控制中心浮层（对全部登录用户可见）。 */
export function BrowserWindowsPopover({
  onOpenSession,
}: {
  onOpenSession?: (sessionId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const windowsQ = useBrowserWindows({ activePolling: open });
  const closeAll = useCloseAllBrowserWindows();
  const resetViewer = useResetCleanViewer();

  const windows = (windowsQ.data?.windows ?? []).filter((w) => w.state !== 'closed');
  const hasError = windows.some((w) => w.state === 'error');
  const count = windows.length;

  const content = (
    <div className="bw-popover">
      <div className="bw-popover-head">
        <Space size={6}>
          <DesktopOutlined style={{ color: '#2563eb' }} />
          <span className="bw-popover-title">内置浏览器窗口 ({count})</span>
        </Space>
        <Space size={4}>
          <Tooltip title="刷新窗口状态">
            <Button
              size="small"
              type="text"
              icon={<ReloadOutlined />}
              loading={windowsQ.isFetching}
              onClick={() => void windowsQ.refetch()}
            />
          </Tooltip>
          <Popconfirm
            title="重置全部纯净看品窗缓存与 Cookie？"
            description="将关闭当前看品窗口并清理本地临时缓存，解决假售罄或页面异常。"
            okText="确认重置"
            onConfirm={() =>
              resetViewer.mutate(
                {},
                {
                  onSuccess: (res) =>
                    notify.success(`已重置纯净窗缓存（关闭 ${res.closedWindows} 个窗口）`),
                },
              )
            }
          >
            <Button size="small" icon={<ClearOutlined />} loading={resetViewer.isPending}>
              重置缓存
            </Button>
          </Popconfirm>
          {count > 0 && (
            <Popconfirm
              title={`关闭全部 ${count} 个内置浏览器窗口？`}
              okText="全部关闭"
              okButtonProps={{ danger: true }}
              onConfirm={() =>
                closeAll.mutate(undefined, {
                  onSuccess: (res) => notify.success(`已关闭 ${res.closed} 个内置浏览器窗口`),
                })
              }
            >
              <Button size="small" danger loading={closeAll.isPending}>
                关闭全部
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>

      {count === 0 ? (
        <div className="bw-popover-empty">
          <div>当前没有运行中的内置浏览器窗口</div>
          <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
            在选品库点「纯净窗看品」或在采集页启动登录 / 过码 / 有头抓取后，窗口会实时显示在这里，支持一键置顶、接管与安全关闭。
          </div>
        </div>
      ) : (
        <div className="bw-popover-list">
          {windows.map((w) => (
            <WindowItemRow
              key={w.windowId}
              win={w}
              onOpenSession={onOpenSession}
              onAfterOpenSession={() => setOpen(false)}
            />
          ))}
        </div>
      )}
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="bottomRight"
      content={content}
      overlayInnerStyle={{ padding: 0 }}
      destroyTooltipOnHide
    >
      <button
        type="button"
        className={`topbar-kpi-pill bw-trigger-pill${count > 0 ? ' is-active' : ''}${hasError ? ' is-error' : ''}`}
        title="查看并控制当前已打开的内置浏览器窗口（置顶 / 接管 / 关闭 / 清理缓存）"
      >
        <DesktopOutlined />
        <span>
          浏览器窗口{count > 0 ? <> <b>({count})</b></> : ''}
        </span>
      </button>
    </Popover>
  );
}

/** 采集引擎页内嵌的活跃内置浏览器窗口状态条（供管理员实时管控）。 */
export function BrowserWindowsStatusBar({
  onOpenSession,
}: {
  onOpenSession?: (sessionId: string) => void;
}) {
  const windowsQ = useBrowserWindows({ activePolling: true });
  const closeAll = useCloseAllBrowserWindows();
  const resetViewer = useResetCleanViewer();
  const windows = (windowsQ.data?.windows ?? []).filter((w) => w.state !== 'closed');

  return (
    <div className="bw-inline-bar">
      <div className="bw-inline-head">
        <Space size={8} wrap>
          <DesktopOutlined style={{ color: '#2563eb' }} />
          <span style={{ fontWeight: 600, fontSize: 12.5, color: '#0f172a' }}>
            当前活跃内置浏览器窗口
          </span>
          <Tag color={windows.length > 0 ? 'blue' : 'default'} style={{ margin: 0 }}>
            {windows.length} 个运行中
          </Tag>
          {windows.length === 0 && (
            <span className="muted" style={{ fontSize: 12 }}>
              无遗留窗口或残留锁
            </span>
          )}
        </Space>
        <Space size={6} wrap>
          <Button
            size="small"
            type="link"
            icon={<ReloadOutlined />}
            style={{ padding: '0 4px' }}
            loading={windowsQ.isFetching}
            onClick={() => void windowsQ.refetch()}
          >
            刷新
          </Button>
          <Popconfirm
            title="重置纯净看品窗缓存与 Cookie？"
            okText="确认重置"
            onConfirm={() =>
              resetViewer.mutate(
                {},
                {
                  onSuccess: (res) =>
                    notify.success(`已重置纯净窗缓存（关闭 ${res.closedWindows} 个窗口）`),
                },
              )
            }
          >
            <Button size="small" icon={<ClearOutlined />} loading={resetViewer.isPending}>
              重置看品缓存
            </Button>
          </Popconfirm>
          {windows.length > 0 && (
            <Popconfirm
              title={`关闭全部 ${windows.length} 个内置浏览器窗口并释放锁？`}
              okText="关闭全部"
              okButtonProps={{ danger: true }}
              onConfirm={() =>
                closeAll.mutate(undefined, {
                  onSuccess: (res) => notify.success(`已关闭 ${res.closed} 个内置浏览器窗口`),
                })
              }
            >
              <Button size="small" danger loading={closeAll.isPending}>
                关闭全部窗口
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>

      {windows.length > 0 && (
        <div className="bw-inline-list">
          {windows.map((w) => (
            <WindowItemRow key={w.windowId} win={w} onOpenSession={onOpenSession} />
          ))}
        </div>
      )}
    </div>
  );
}
