import {
  AimOutlined,
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CheckCircleOutlined,
  ClearOutlined,
  CloseCircleOutlined,
  EnterOutlined,
  ReloadOutlined,
  SendOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { InteractiveActionInput, InteractivePurpose } from '@radar/contracts';
import { Alert, Button, Input, Modal, Popconfirm, Space, Spin, Tag, Tooltip } from 'antd';
import type { KeyboardEvent, PointerEvent, WheelEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { isApiError } from '../api/client';
import {
  useCloseBrowserWindow,
  useClosePreviewSession,
  useFinishAccountLogin,
  useFocusBrowserWindow,
  useInteractiveAction,
  useInteractiveFrame,
  useResolveVerifySession,
} from '../api/hooks';
import { notify } from '../lib/notify';
import { PlatformTag } from './PlatformTag';

export function InteractiveBrowserModal({
  sessionId,
  initialPurpose,
  initialWindowId,
  onClose,
}: {
  sessionId: string | null;
  initialPurpose?: InteractivePurpose;
  initialWindowId?: string | null;
  onClose: () => void;
}) {
  const [closedManuallyOrRemotely, setClosedManuallyOrRemotely] = useState(false);
  const [closedReason, setClosedReason] = useState<string | null>(null);
  const [nullFrameStreak, setNullFrameStreak] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const frameQ = useInteractiveFrame(sessionId, { paused: closedManuallyOrRemotely });
  const act = useInteractiveAction();
  const focusWin = useFocusBrowserWindow();
  const closeWin = useCloseBrowserWindow();
  const finishLogin = useFinishAccountLogin();
  const resolveVerify = useResolveVerifySession();
  const closePreview = useClosePreviewSession();

  const [urlInput, setUrlInput] = useState('');
  const [quickText, setQuickText] = useState('');
  const [remainSec, setRemainSec] = useState<number | null>(null);

  const screenWrapRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const wheelThrottleRef = useRef(0);
  const moveInFlightRef = useRef(false);
  const lastPurposeRef = useRef<InteractivePurpose | null>(initialPurpose ?? null);
  const lastWindowIdRef = useRef<string | null>(initialWindowId ?? null);
  const pointerRef = useRef({
    down: false,
    lastMoveAt: 0,
  });

  const frameData = frameQ.data;
  const session = frameData?.session ?? null;
  const jpegBase64 = frameData?.jpegBase64 ?? null;
  const frameWindowId = frameData?.windowId ?? lastWindowIdRef.current ?? initialWindowId ?? null;
  const framePageCount = frameData?.pageCount;
  const frameState = frameData?.state;

  // 新打开或切换 sessionId 时重置状态
  useEffect(() => {
    setClosedManuallyOrRemotely(false);
    setClosedReason(null);
    setNullFrameStreak(0);
    setBusyAction(null);
    moveInFlightRef.current = false;
    pointerRef.current.down = false;
    lastPurposeRef.current = initialPurpose ?? null;
    lastWindowIdRef.current = initialWindowId ?? null;
  }, [sessionId, initialPurpose, initialWindowId]);

  useEffect(() => {
    if (session?.purpose) lastPurposeRef.current = session.purpose;
  }, [session?.purpose]);

  useEffect(() => {
    if (frameData?.windowId) lastWindowIdRef.current = frameData.windowId;
  }, [frameData?.windowId]);

  useEffect(() => {
    if (session?.currentUrl) {
      setUrlInput((prev) =>
        document.activeElement?.getAttribute('data-role') === 'remote-url' ? prev : session.currentUrl,
      );
    }
  }, [session?.currentUrl]);

  // 监测 404/410 (session_closed) 或窗口状态已关闭 -> 立即停止轮询并展示关闭态横幅
  useEffect(() => {
    if (!sessionId) return;
    if (frameState === 'closed') {
      setClosedManuallyOrRemotely(true);
      setClosedReason('本地浏览器窗口已关闭，会话已自动释放');
      return;
    }
    if (frameQ.isError && isApiError(frameQ.error) && (frameQ.error.status === 404 || frameQ.error.status === 410)) {
      setClosedManuallyOrRemotely(true);
      setClosedReason(frameQ.error.message || '浏览器窗口已关闭或会话已结束');
    }
  }, [sessionId, frameState, frameQ.isError, frameQ.error]);

  // 统计连续空帧次数（检测无响应/页面渲染卡死）
  useEffect(() => {
    if (!frameQ.dataUpdatedAt || !sessionId) return;
    if (frameData?.jpegBase64) {
      setNullFrameStreak(0);
    } else if (frameData) {
      setNullFrameStreak((n) => n + 1);
    }
  }, [frameQ.dataUpdatedAt, frameData, sessionId]);

  useEffect(() => {
    if (!session?.expiresAt || closedManuallyOrRemotely) {
      setRemainSec(null);
      return;
    }
    const tick = () => {
      const diff = Math.max(0, Math.ceil((new Date(session.expiresAt).getTime() - Date.now()) / 1000));
      setRemainSec(diff);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [session?.expiresAt, closedManuallyOrRemotely]);

  const isClosed = closedManuallyOrRemotely;
  const nonClosedError = !isClosed && frameQ.isError ? frameQ.error : null;
  const isUnhealthy = Boolean(nonClosedError) || nullFrameStreak >= 4 || frameState === 'error';

  const effectivePurpose = session?.purpose ?? lastPurposeRef.current;
  const isLogin = effectivePurpose === 'login';
  const isPreview = effectivePurpose === 'preview';

  const handleActionError = (err: unknown, silent: boolean) => {
    if (isApiError(err) && (err.status === 404 || err.status === 410)) {
      setClosedManuallyOrRemotely(true);
      setClosedReason(err.message || '浏览器窗口已关闭，无法继续操作');
      return;
    }
    if (!silent) {
      notify.error(err instanceof Error ? err.message : '窗口操作失败，请检查窗口是否仍打开');
    }
  };

  const sendAction = (
    action: InteractiveActionInput,
    opts?: {
      silent?: boolean;
      successMessage?: string;
      trackBusyKey?: string;
      onDone?: () => void;
    },
  ) => {
    if (!sessionId || isClosed) return;
    if (opts?.trackBusyKey) setBusyAction(opts.trackBusyKey);
    act.mutate(
      { sessionId, action },
      {
        onSuccess: () => {
          if (opts?.successMessage) notify.success(opts.successMessage);
          opts?.onDone?.();
        },
        onError: (err) => handleActionError(err, Boolean(opts?.silent)),
        onSettled: () => {
          if (opts?.trackBusyKey) {
            setBusyAction((cur) => (cur === opts.trackBusyKey ? null : cur));
          }
        },
      },
    );
  };

  const handleFocusNativeWindow = () => {
    if (!sessionId || isClosed) return;
    if (frameWindowId) {
      focusWin.mutate(frameWindowId, {
        onSuccess: () => notify.success('已将本地浏览器窗口置顶到桌面最前'),
        onError: (err) => handleActionError(err, false),
      });
      return;
    }
    sendAction(
      { kind: 'focus' },
      {
        trackBusyKey: 'focus',
        successMessage: '已将本地浏览器窗口置顶到桌面最前',
      },
    );
  };

  const handleForceClose = () => {
    if (frameWindowId) {
      closeWin.mutate(
        { windowId: frameWindowId, force: true },
        {
          onSuccess: () => {
            notify.success('已强制关闭窗口并释放档案锁');
            onClose();
          },
          onError: () => onClose(),
        },
      );
      return;
    }
    if (sessionId) {
      closePreview.mutate(sessionId, {
        onSettled: () => {
          notify.info('已清理浏览器会话');
          onClose();
        },
      });
      return;
    }
    onClose();
  };

  const toViewportCoords = (clientX: number, clientY: number) => {
    const img = imgRef.current;
    const vp = session?.viewport ?? { width: 1440, height: 900 };
    if (!img) return { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
    const rect = img.getBoundingClientRect();
    const x = Math.round(((clientX - rect.left) / Math.max(1, rect.width)) * vp.width);
    const y = Math.round(((clientY - rect.top) / Math.max(1, rect.height)) * vp.height);
    return {
      x: Math.max(0, Math.min(vp.width - 1, x)),
      y: Math.max(0, Math.min(vp.height - 1, y)),
    };
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isClosed) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    screenWrapRef.current?.focus();
    const { x, y } = toViewportCoords(e.clientX, e.clientY);
    pointerRef.current = { down: true, lastMoveAt: Date.now() };
    sendAction({ kind: 'pointerdown', x, y }, { silent: true });
  };

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!pointerRef.current.down || isClosed || moveInFlightRef.current || !sessionId) return;
    const now = Date.now();
    if (now - pointerRef.current.lastMoveAt < 80) return;
    pointerRef.current.lastMoveAt = now;
    moveInFlightRef.current = true;
    const { x, y } = toViewportCoords(e.clientX, e.clientY);
    act.mutate(
      { sessionId, action: { kind: 'pointermove', x, y } },
      {
        onError: (err) => handleActionError(err, true),
        onSettled: () => {
          moveInFlightRef.current = false;
        },
      },
    );
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!pointerRef.current.down) return;
    pointerRef.current.down = false;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (isClosed) return;
    const { x, y } = toViewportCoords(e.clientX, e.clientY);
    sendAction({ kind: 'pointerup', x, y }, { silent: true });
  };

  const handleWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (isClosed) return;
    const now = Date.now();
    if (now - wheelThrottleRef.current < 120) return;
    wheelThrottleRef.current = now;
    const { x, y } = toViewportCoords(e.clientX, e.clientY);
    sendAction({ kind: 'wheel', x, y, deltaX: Math.round(e.deltaX), deltaY: Math.round(e.deltaY) }, { silent: true });
  };

  const handleScreenKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (isClosed || (e.target as HTMLElement)?.tagName === 'INPUT') return;
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      sendAction({ kind: 'type', text: e.key }, { silent: true });
      return;
    }
    const passKeys = ['Backspace', 'Enter', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    if (passKeys.includes(e.key)) {
      e.preventDefault();
      sendAction({ kind: 'press', key: e.key }, { silent: true });
    }
  };

  const sendQuickText = (pressEnterAfter = false) => {
    if (isClosed) return;
    const val = quickText;
    if (!val) {
      if (pressEnterAfter) sendAction({ kind: 'press', key: 'Enter' });
      return;
    }
    setQuickText('');
    sendAction(
      { kind: 'type', text: val },
      {
        trackBusyKey: 'type',
        onDone: () => {
          if (pressEnterAfter) sendAction({ kind: 'press', key: 'Enter' });
        },
      },
    );
  };

  const handleClosePreview = () => {
    if (sessionId && !isClosed) {
      closePreview.mutate(sessionId, { onSettled: () => onClose() });
    } else {
      onClose();
    }
  };

  const handleModalCancel = () => {
    if (isClosed || !sessionId) {
      onClose();
      return;
    }
    if (effectivePurpose === 'login') {
      finishLogin.mutate({ sessionId, saveLogin: false }, { onSettled: () => onClose() });
      return;
    }
    if (effectivePurpose === 'verify') {
      onClose();
      return;
    }
    // preview 或尚未拉取到元数据时关闭弹窗：主动关闭后端会话，避免遗留孤儿窗口
    handleClosePreview();
  };

  const healthTag = isClosed ? (
    <Tag color="default" style={{ margin: 0 }}>
      窗口已关闭
    </Tag>
  ) : isUnhealthy ? (
    <Tag color="error" style={{ margin: 0 }}>
      画面加载异常
    </Tag>
  ) : session ? (
    <Tag color="success" style={{ margin: 0 }}>
      已连接
    </Tag>
  ) : (
    <Tag color="processing" style={{ margin: 0 }}>
      连接中
    </Tag>
  );

  return (
    <Modal
      open={Boolean(sessionId)}
      width={1060}
      centered
      maskClosable={isPreview || isClosed}
      onCancel={handleModalCancel}
      title={
        <Space size={8} wrap>
          {session && <PlatformTag platform={session.platform} site={session.site} />}
          <span>
            {isLogin
              ? `登录平台买家账号：${session?.accountLabel ?? ''}`
              : isPreview
                ? `纯净反指纹浏览窗口（${session?.site ?? ''} 住宅出口 · 零插件冲突）`
                : `人工过验证 / 登录接管：${session?.trackName ?? '当前采集任务'}`}
          </span>
          {healthTag}
          {framePageCount != null && framePageCount > 0 && !isClosed && (
            <Tag style={{ margin: 0 }}>{framePageCount} 个标签页</Tag>
          )}
          {remainSec != null && !isClosed && (
            <Tag color={remainSec <= 30 ? 'red' : 'blue'} style={{ margin: 0 }}>
              剩余 {Math.floor(remainSec / 60)}:{String(remainSec % 60).padStart(2, '0')}
            </Tag>
          )}
        </Space>
      }
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <Space size={8} wrap>
            {!isClosed && (
              <Tooltip title="恢复最小化或被遮挡的本机真实 Chrome 窗口并置顶到桌面最前方">
                <Button
                  icon={<AimOutlined />}
                  loading={focusWin.isPending || busyAction === 'focus'}
                  onClick={handleFocusNativeWindow}
                >
                  置顶本地窗口
                </Button>
              </Tooltip>
            )}
            {!isClosed && (isUnhealthy || Boolean(frameWindowId)) && (
              <Popconfirm
                title="强制结束当前内置浏览器窗口并释放锁？"
                okText="强制关闭"
                okButtonProps={{ danger: true }}
                onConfirm={handleForceClose}
              >
                <Button
                  size="small"
                  danger
                  type="text"
                  icon={<ThunderboltOutlined />}
                  loading={closeWin.isPending}
                >
                  强制关闭并释放
                </Button>
              </Popconfirm>
            )}
            <span className="muted" style={{ fontSize: 12 }}>
              {isClosed
                ? '窗口已退出，可关闭本弹窗。'
                : isPreview
                  ? '支持直接在画面操作、后退/前进与进店核验；遇平台限流可点右侧「清缓存重刷」'
                  : '支持直接在画面点击、拖动滑块，或点左侧「置顶本地窗口」到真实桌面操作'}
            </span>
          </Space>

          {isClosed ? (
            <Button type="primary" onClick={onClose}>
              关闭弹窗
            </Button>
          ) : isPreview ? (
            <Space wrap>
              <Tooltip title="清除当前预览环境的站点 Cookie 并以全新游客身份刷新（立破 Temu 假售罄拦截）">
                <Button
                  icon={<ClearOutlined />}
                  loading={busyAction === 'clear_cookies_reload'}
                  onClick={() =>
                    sendAction(
                      { kind: 'clear_cookies_reload' },
                      {
                        trackBusyKey: 'clear_cookies_reload',
                        successMessage: '已清空站点 Cookie 并重新加载页面',
                      },
                    )
                  }
                >
                  清缓存重刷
                </Button>
              </Tooltip>
              <Button type="primary" onClick={handleClosePreview} loading={closePreview.isPending}>
                关闭窗口
              </Button>
            </Space>
          ) : isLogin ? (
            <Space wrap>
              <Button
                loading={finishLogin.isPending}
                onClick={() => {
                  if (!sessionId) return;
                  finishLogin.mutate({ sessionId, saveLogin: false }, { onSettled: () => onClose() });
                }}
              >
                取消关闭
              </Button>
              <Button
                type="primary"
                icon={<CheckCircleOutlined />}
                loading={finishLogin.isPending}
                onClick={() => {
                  if (!sessionId) return;
                  finishLogin.mutate(
                    { sessionId, saveLogin: true },
                    {
                      onSuccess: (res) => {
                        notify.success(`已保存账号登录态（缓存 ${res.cookieCount} 条 Cookie），后续采集将自动复用`);
                        onClose();
                      },
                    },
                  );
                }}
              >
                已完成登录，保存登录态并退出
              </Button>
            </Space>
          ) : (
            <Space wrap>
              <Button
                danger
                icon={<CloseCircleOutlined />}
                loading={resolveVerify.isPending}
                onClick={() => {
                  if (!sessionId) return;
                  resolveVerify.mutate(
                    { sessionId, outcome: 'aborted' },
                    {
                      onSuccess: () => {
                        notify.info('已跳过本次验证');
                        onClose();
                      },
                    },
                  );
                }}
              >
                放弃本次运行
              </Button>
              <Button onClick={onClose}>隐藏弹窗（后台继续等待）</Button>
              <Button
                type="primary"
                icon={<CheckCircleOutlined />}
                loading={resolveVerify.isPending}
                onClick={() => {
                  if (!sessionId) return;
                  resolveVerify.mutate(
                    { sessionId, outcome: 'resumed' },
                    {
                      onSuccess: () => {
                        notify.success('已确认验证完成，任务正在继续抓取');
                        onClose();
                      },
                    },
                  );
                }}
              >
                我已完成验证，继续抓取
              </Button>
            </Space>
          )}
        </div>
      }
      destroyOnClose
    >
      {isClosed && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 10 }}
          message="浏览器窗口已关闭"
          description={closedReason || '该内置浏览器窗口已被手动关闭或会话已结束，轮询已自动停止。'}
          action={
            <Button size="small" type="primary" onClick={onClose}>
              关闭弹窗
            </Button>
          }
        />
      )}

      {!isClosed && isUnhealthy && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 10 }}
          message="窗口画面连接异常"
          description={
            nonClosedError instanceof Error
              ? nonClosedError.message
              : '连续多次未能获取到实时画面，页面可能正在卡顿或窗口已无响应。'
          }
          action={
            <Space size={6}>
              <Button
                size="small"
                icon={<ReloadOutlined />}
                onClick={() => {
                  setNullFrameStreak(0);
                  void frameQ.refetch();
                }}
              >
                重试
              </Button>
              <Button size="small" danger loading={closeWin.isPending} onClick={handleForceClose}>
                强制关闭并释放
              </Button>
            </Space>
          }
        />
      )}

      {!isClosed && session?.promptMessage && (
        <Alert
          type={isLogin || isPreview ? 'info' : 'warning'}
          showIcon
          style={{ marginBottom: 10, padding: '6px 12px' }}
          message={session.promptMessage}
        />
      )}

      <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
        <Space.Compact style={{ flex: 1, minWidth: 280 }}>
          <Tooltip title="后退">
            <Button
              icon={<ArrowLeftOutlined />}
              disabled={isClosed}
              loading={busyAction === 'back'}
              onClick={() => sendAction({ kind: 'back' }, { trackBusyKey: 'back' })}
            />
          </Tooltip>
          <Tooltip title="前进">
            <Button
              icon={<ArrowRightOutlined />}
              disabled={isClosed}
              loading={busyAction === 'forward'}
              onClick={() => sendAction({ kind: 'forward' }, { trackBusyKey: 'forward' })}
            />
          </Tooltip>
          <Input
            data-role="remote-url"
            value={urlInput}
            disabled={isClosed}
            onChange={(e) => setUrlInput(e.target.value)}
            onPressEnter={() =>
              urlInput.trim() && sendAction({ kind: 'goto', url: urlInput.trim() }, { trackBusyKey: 'goto' })
            }
            placeholder="https://..."
          />
          <Tooltip title="跳转网址">
            <Button
              icon={<EnterOutlined />}
              disabled={isClosed}
              loading={busyAction === 'goto'}
              onClick={() =>
                urlInput.trim() && sendAction({ kind: 'goto', url: urlInput.trim() }, { trackBusyKey: 'goto' })
              }
            />
          </Tooltip>
          <Tooltip title="刷新当前页面">
            <Button
              icon={<ReloadOutlined />}
              disabled={isClosed}
              loading={busyAction === 'reload'}
              onClick={() => sendAction({ kind: 'reload' }, { trackBusyKey: 'reload' })}
            />
          </Tooltip>
        </Space.Compact>

        <Space.Compact style={{ width: 380, maxWidth: '100%' }}>
          <Input
            value={quickText}
            disabled={isClosed}
            onChange={(e) => setQuickText(e.target.value)}
            onPressEnter={() => sendQuickText(false)}
            placeholder="先点画面输入框，在此粘贴账号/密码/验证码发送"
          />
          <Button icon={<SendOutlined />} disabled={isClosed} loading={busyAction === 'type'} onClick={() => sendQuickText(false)}>
            填入
          </Button>
          <Tooltip title="填入并按回车提交">
            <Button disabled={isClosed} onClick={() => sendQuickText(true)}>
              填入+回车
            </Button>
          </Tooltip>
        </Space.Compact>
      </div>

      <div
        ref={screenWrapRef}
        tabIndex={0}
        className="remote-browser-screen"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
        onKeyDown={handleScreenKeyDown}
        style={{
          position: 'relative',
          width: '100%',
          aspectRatio: session ? `${session.viewport.width} / ${session.viewport.height}` : '16 / 10',
          background: '#0f172a',
          borderRadius: 8,
          overflow: 'hidden',
          border: '1px solid #cbd5e1',
          outline: 'none',
          cursor: isClosed ? 'default' : 'crosshair',
          userSelect: 'none',
          touchAction: 'none',
        }}
      >
        {jpegBase64 ? (
          <img
            ref={imgRef}
            src={`data:image/jpeg;base64,${jpegBase64}`}
            alt="实时浏览器画面"
            draggable={false}
            style={{
              width: '100%',
              height: '100%',
              display: 'block',
              pointerEvents: 'none',
              opacity: isClosed ? 0.45 : 1,
            }}
          />
        ) : isClosed ? (
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: '#cbd5e1' }}>
            <CloseCircleOutlined style={{ fontSize: 32, color: '#f59e0b' }} />
            <span>{closedReason || '内置浏览器窗口已关闭'}</span>
            <Button type="primary" size="small" onClick={onClose}>
              关闭弹窗
            </Button>
          </div>
        ) : isUnhealthy ? (
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: '#cbd5e1' }}>
            <span>画面加载失败或窗口无响应</span>
            <Space>
              <Button size="small" onClick={() => { setNullFrameStreak(0); void frameQ.refetch(); }}>
                重试获取画面
              </Button>
              <Button size="small" danger onClick={handleForceClose}>
                强制关闭窗口
              </Button>
            </Space>
          </div>
        ) : (
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, color: '#cbd5e1' }}>
            <Spin size="large" />
            <span>正在加载浏览器实时画面…</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
