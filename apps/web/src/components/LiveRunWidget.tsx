import {
  CheckCircleFilled,
  CloseOutlined,
  DownOutlined,
  ExclamationCircleFilled,
  FireOutlined,
  LoadingOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  StopOutlined,
  UpOutlined,
} from '@ant-design/icons';
import type { Platform, RunSummary } from '@radar/contracts';
import { PLATFORM_LABELS, RUN_STATUS_LABELS } from '@radar/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Popconfirm, Progress, Space, Tag } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { qk, useCancelRun, useOverview, useResetProxyCooldowns, useResumePausedBatchTracks } from '../api/hooks';
import { fmtDuration, fmtInt } from '../lib/format';
import { notify } from '../lib/notify';
import { PlatformTag } from './PlatformTag';

export function LiveRunWidget({
  onOpenSession,
}: {
  onOpenSession: (sessionId: string) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const cancel = useCancelRun();
  const resetCooldowns = useResetProxyCooldowns();
  const resumePaused = useResumePausedBatchTracks();

  // 有活跃任务时每 1 秒高频刷新一次，空闲时降为 4 秒低开销轮询
  const overview = useOverview((data) => ((data?.activeRuns?.length ?? 0) > 0 ? 1000 : 4000));
  const activeRuns = overview.data?.activeRuns ?? [];
  const pausedPlatforms = overview.data?.batchQueue?.pausedPlatforms ?? [];
  const pausedCount = overview.data?.batchQueue?.pausedCount ?? 0;

  const [collapsed, setCollapsed] = useState(false);
  const [recentDone, setRecentDone] = useState<RunSummary[]>([]);
  const [recoveringPlatform, setRecoveringPlatform] = useState<Platform | null>(null);
  const [, setTick] = useState(0);
  const prevActiveMapRef = useRef<Map<string, RunSummary>>(new Map());

  const handleRecoverPlatform = async (plat: Platform) => {
    if (recoveringPlatform) return;
    setRecoveringPlatform(plat);
    try {
      const [coolRes, resumeRes] = await Promise.all([
        resetCooldowns.mutateAsync({ platform: plat }),
        resumePaused.mutateAsync({ platform: plat }),
      ]);
      notify.success(
        `已解冷 ${PLATFORM_LABELS[plat]} ${coolRes.resetCount} 条代理${
          resumeRes.resumed > 0 ? `，并恢复续跑 ${resumeRes.resumed} 个任务！` : '，已解除熔断'
        }`,
      );
    } catch {
      // 错误提示由全局 MutationCache 处理
    } finally {
      setRecoveringPlatform(null);
    }
  };

  // 活跃任务进行中每秒驱动耗时读秒刷新
  useEffect(() => {
    if (activeRuns.length === 0) return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [activeRuns.length]);

  // 捕获任务从「运行中 → 结束」的瞬间：刷新全局列表并展示明确的完成汇总卡片
  useEffect(() => {
    if (!overview.data) return;
    const currentMap = new Map(activeRuns.map((r) => [r.id, r]));
    const finishedIds: string[] = [];

    for (const prevId of prevActiveMapRef.current.keys()) {
      if (!currentMap.has(prevId)) finishedIds.push(prevId);
    }
    prevActiveMapRef.current = currentMap;

    if (activeRuns.length > 0) {
      // 有新任务启动时自动展开浮窗，并触发商品/任务缓存联动刷新
      setCollapsed(false);
    }

    if (finishedIds.length > 0) {
      void qc.invalidateQueries({ queryKey: qk.tracks });
      void qc.invalidateQueries({ queryKey: qk.productsAll });
      void qc.invalidateQueries({ queryKey: qk.shops });
      void qc.invalidateQueries({ queryKey: qk.runsAll });

      void api
        .get<RunSummary[]>('/api/runs?limit=12')
        .then((list) => {
          const newlyDone = finishedIds
            .map((id) => list.find((r) => r.id === id))
            .filter((r): r is RunSummary => Boolean(r));
          if (newlyDone.length > 0) {
            setRecentDone((prev) => [...newlyDone, ...prev.filter((p) => !newlyDone.some((n) => n.id === p.id))].slice(0, 3));
            setCollapsed(false);
            for (const d of newlyDone) {
              if (d.status === 'succeeded' || d.status === 'partial') {
                notify.success(`「${d.trackName ?? '采集任务'}」已完成，共入库 ${d.acceptedCount} 条商品`);
              } else if (d.status === 'blocked' || d.status === 'failed') {
                notify.warning(`「${d.trackName ?? '采集任务'}」未完成：${d.message ?? RUN_STATUS_LABELS[d.status]}`);
              }
            }
          }
        })
        .catch(() => undefined);
    }
  }, [overview.data, activeRuns, qc]);

  if (activeRuns.length === 0 && recentDone.length === 0 && pausedPlatforms.length === 0 && pausedCount === 0) return null;

  return (
    <div className="live-run-widget">
      <div className="live-run-head" onClick={() => setCollapsed((c) => !c)}>
        <Space size={8}>
          {activeRuns.length > 0 ? (
            <LoadingOutlined style={{ color: '#2563eb', fontSize: 15 }} />
          ) : pausedPlatforms.length > 0 || pausedCount > 0 ? (
            <ExclamationCircleFilled style={{ color: '#d97706', fontSize: 15 }} />
          ) : (
            <CheckCircleFilled style={{ color: '#16a34a', fontSize: 15 }} />
          )}
          <span className="live-run-head-title">
            {activeRuns.length > 0
              ? `正在实时抓取 (${activeRuns.length})`
              : pausedPlatforms.length > 0 || pausedCount > 0
                ? `平台风控熔断 (${pausedCount || pausedPlatforms.length})`
                : '最近采集已完成'}
          </span>
          {activeRuns.length > 0 && activeRuns[0] && (
            <Tag color="blue" style={{ margin: 0 }}>
              已抓 {Math.max(activeRuns[0].acceptedCount, activeRuns[0].observedCount, activeRuns[0].progress.observed ?? 0)} /{' '}
              {activeRuns[0].targetCount} 条
            </Tag>
          )}
        </Space>

        <Space size={4} onClick={(e) => e.stopPropagation()}>
          <Button
            type="text"
            size="small"
            icon={collapsed ? <UpOutlined /> : <DownOutlined />}
            onClick={() => setCollapsed((c) => !c)}
          />
          {activeRuns.length === 0 && pausedPlatforms.length === 0 && pausedCount === 0 && (
            <Button
              type="text"
              size="small"
              icon={<CloseOutlined />}
              onClick={() => setRecentDone([])}
            />
          )}
        </Space>
      </div>

      {!collapsed && (
        <div className="live-run-body">
          {pausedPlatforms.length > 0 && (
            <div className="live-paused-box">
              <div style={{ fontSize: 12, fontWeight: 600, color: '#9a3412', marginBottom: 6 }}>
                风控熔断暂停中（可单平台一键解冷续跑）：
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {pausedPlatforms.map((plat) => (
                  <span key={plat} className="paused-plat-pill">
                    <span>{PLATFORM_LABELS[plat]} 已熔断暂停</span>
                    <Button
                      size="small"
                      type="link"
                      icon={<FireOutlined />}
                      style={{ padding: '0 2px', height: 20, fontSize: 12, color: '#c2410c', fontWeight: 600 }}
                      loading={recoveringPlatform === plat}
                      onClick={() => void handleRecoverPlatform(plat)}
                    >
                      解冷恢复
                    </Button>
                  </span>
                ))}
              </div>
            </div>
          )}
          {activeRuns.map((run) => {
            const doneCount = Math.max(run.acceptedCount, run.observedCount, run.progress.observed ?? 0);
            const pct = run.targetCount > 0 ? Math.min(100, Math.round((doneCount / run.targetCount) * 100)) : 0;
            const verifyId = run.progress.interactiveSessionId ?? null;
            const recentItems = run.progress.recentItems ?? [];

            return (
              <div key={run.id} className={`live-run-item ${verifyId ? 'is-blocked' : ''}`}>
                <div className="live-run-item-top">
                  <Space size={6} style={{ minWidth: 0, flex: 1 }}>
                    <PlatformTag platform={run.platform} site={run.site} />
                    <span className="live-run-name ellipsis" title={run.trackName ?? undefined}>
                      {run.trackName ?? '采集任务'}
                    </span>
                  </Space>
                  <span className="muted" style={{ fontSize: 12, flexShrink: 0 }}>
                    {fmtDuration(run.leasedAt)}
                  </span>
                </div>

                <div className="live-run-counter-row">
                  <div>
                    <span className="live-run-big-num">{fmtInt(doneCount)}</span>
                    <span className="live-run-target"> / 目标 {fmtInt(run.targetCount)} 条</span>
                    {run.acceptedCount > 0 && (
                      <span className="live-run-saved">（已落库 {fmtInt(run.acceptedCount)}）</span>
                    )}
                  </div>
                  <Space size={6}>
                    <span className="muted" style={{ fontSize: 12 }}>
                      第 {run.progress.page ?? Math.max(1, run.pages)} 页
                    </span>
                    <Popconfirm
                      title="停止该采集任务？"
                      onConfirm={() => cancel.mutate(run.id, { onSuccess: () => notify.info('已发送停止指令') })}
                    >
                      <Button size="small" type="text" danger icon={<StopOutlined />} loading={cancel.isPending}>
                        停止
                      </Button>
                    </Popconfirm>
                  </Space>
                </div>

                <Progress
                  percent={pct}
                  size="small"
                  status={verifyId ? 'exception' : 'active'}
                  strokeColor={verifyId ? '#f59e0b' : '#2563eb'}
                />

                <div className="live-run-stage">
                  <span>{run.progress.message || '正在解析商品列表…'}</span>
                  {verifyId && (
                    <Button
                      size="small"
                      type="primary"
                      icon={<SafetyCertificateOutlined />}
                      onClick={() => onOpenSession(verifyId)}
                    >
                      弹出过码
                    </Button>
                  )}
                </div>

                {recentItems.length > 0 && (
                  <div className="live-run-samples">
                    <div className="live-run-samples-label">最新抓到商品：</div>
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
          })}

          {activeRuns.length === 0 &&
            recentDone.map((done) => {
              const ok = done.status === 'succeeded' || done.status === 'partial';
              return (
                <div key={done.id} className="live-run-done">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <Space size={6} style={{ minWidth: 0, flex: 1 }}>
                      {ok ? (
                        <CheckCircleFilled style={{ color: '#16a34a' }} />
                      ) : (
                        <ExclamationCircleFilled style={{ color: '#d97706' }} />
                      )}
                      <PlatformTag platform={done.platform} site={done.site} />
                      <span className="live-run-name ellipsis">{done.trackName ?? '采集任务'}</span>
                    </Space>
                    <Tag color={ok ? 'success' : 'warning'} style={{ margin: 0 }}>
                      {RUN_STATUS_LABELS[done.status]}
                    </Tag>
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, gap: 8 }}>
                    <span style={{ fontSize: 13, color: '#0f172a' }}>
                      共入库 <b style={{ fontSize: 16, color: ok ? '#15803d' : '#b45309' }}>{fmtInt(done.acceptedCount)}</b> /{' '}
                      {fmtInt(done.targetCount)} 条
                    </span>
                    {done.trackId && done.acceptedCount > 0 && (
                      <Button
                        size="small"
                        type="primary"
                        onClick={() => {
                          navigate(`/discover?trackId=${done.trackId}&sort=lastSeen&order=desc`);
                          setRecentDone((prev) => prev.filter((x) => x.id !== done.id));
                        }}
                      >
                        查看这 {fmtInt(done.acceptedCount)} 条商品 <RightOutlined />
                      </Button>
                    )}
                  </div>
                  {done.message && !ok && <div className="cell-sub text-warn" style={{ marginTop: 4 }}>{done.message}</div>}
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}
