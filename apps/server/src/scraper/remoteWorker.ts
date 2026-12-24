import { policy, pausedKeys, allowedSql } from '../config';
import { ensureRunnable } from '../collectionPolicy';
import { createHash } from 'node:crypto';
import os from 'node:os';
import type {
  BatchQueueStatus,
  BatchRunRequest,
  CollectorConfig,
  FinishReason,
  GateType,
  Observation,
  ObservationSource,
  Platform,
  RemoteWorkerNode,
  WorkerBridgeStatus,
} from '@radar/contracts';
import type { Db } from '../db';
import { withTx } from '../db';
import { ingestBatch } from '../services/ingest';
import { completeScrapeRun } from '../services/runs';
import { getSettings, loadRates, logEvent } from '../services/settings';
import { loadScraperConfig, type StoredScraperConfig } from './config';
import { directJsonPost } from './directHttp';
import { classifyGateType, recordGateEvent } from './gateCenter';
import { OBSERVATION_SOURCE_PRIORITY, runPatchrightScrape, type ScrapeProgressPayload } from './patchrightEngine';
import {
  computeGovernorWaitMs,
  interleaveByPlatform,
  pickAccountForTrack,
  pickProxyForTrack,
  recordGovernorOutcome,
  settleAccountStatus,
  settleProxyHealth,
} from './service';

// ====================================================================== 云端主库侧（Hub）：在线采集机注册表 + 远程领单队列 + 实时入库

interface WorkerRegistryEntry {
  workerId: string;
  label: string;
  hostname: string;
  platformOs: string;
  activeRuns: number;
  accountCount: number;
  proxyCount: number;
  lastSeenMs: number;
}

interface RemoteQueuedTrack {
  id: number;
  platform: Platform;
  name: string;
}

const onlineWorkersMap = new Map<string, WorkerRegistryEntry>();

const hubRemoteQueue = {
  priorityQueue: [] as RemoteQueuedTrack[],
  batchQueue: [] as RemoteQueuedTrack[],
  pausedQueue: [] as RemoteQueuedTrack[],
  activeBatchRunMap: new Map<string, { trackId: number; platform: Platform }>(),
  totalEnqueued: 0,
  completedCount: 0,
  succeededCount: 0,
  blockedCount: 0,
  failedCount: 0,
  acceptedItems: 0,
  startedAt: null as string | null,
};

export function recordWorkerHeartbeat(input: {
  workerId: string;
  label: string;
  hostname: string;
  platformOs: string;
  activeRuns: number;
  accountCount: number;
  proxyCount: number;
}): RemoteWorkerNode[] {
  const now = Date.now();
  onlineWorkersMap.set(input.workerId, {
    ...input,
    lastSeenMs: now,
  });
  for (const [k, v] of onlineWorkersMap.entries()) {
    if (now - v.lastSeenMs > 10 * 60_000) onlineWorkersMap.delete(k);
  }
  return listOnlineWorkersOnHub();
}

export function listOnlineWorkersOnHub(): RemoteWorkerNode[] {
  const now = Date.now();
  return [...onlineWorkersMap.values()]
    .filter((w) => now - w.lastSeenMs <= 5 * 60_000)
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
    .map((w) => ({
      workerId: w.workerId,
      label: w.label,
      hostname: w.hostname,
      platformOs: w.platformOs,
      activeRuns: w.activeRuns,
      accountCount: w.accountCount,
      proxyCount: w.proxyCount,
      online: now - w.lastSeenMs <= 30_000,
      lastSeenAt: new Date(w.lastSeenMs).toISOString(),
    }));
}

export function getHubRemoteBatchStatus(): BatchQueueStatus {
  const queuedCount = hubRemoteQueue.priorityQueue.length + hubRemoteQueue.batchQueue.length;
  const activeCount = hubRemoteQueue.activeBatchRunMap.size;
  return {
    running: queuedCount > 0 || activeCount > 0,
    queuedCount,
    activeCount,
    totalEnqueued: hubRemoteQueue.totalEnqueued,
    completedCount: hubRemoteQueue.completedCount,
    succeededCount: hubRemoteQueue.succeededCount,
    blockedCount: hubRemoteQueue.blockedCount,
    failedCount: hubRemoteQueue.failedCount,
    acceptedItems: hubRemoteQueue.acceptedItems,
    startedAt: hubRemoteQueue.startedAt,
    pausedCount: hubRemoteQueue.pausedQueue.length,
    pausedPlatforms: [...new Set(hubRemoteQueue.pausedQueue.map((q) => q.platform))],
    coolingWaitSec: null,
  };
}

export async function enqueueSingleTrackForRemoteWorker(db: Db, trackId: number): Promise<void> {
  await ensureRunnable(db,trackId);
  const { rows } = await db.query<{ id: number; platform: Platform; name: string }>(
    `SELECT id, platform, name FROM tracks WHERE id = $1 AND archived_at IS NULL AND weekly_executor IS NULL`,
    [trackId],
  );
  const t = rows[0];
  if (!t) return;
  hubRemoteQueue.pausedQueue = hubRemoteQueue.pausedQueue.filter((q) => q.id !== t.id);
  if (!hubRemoteQueue.priorityQueue.some((q) => q.id === t.id)) {
    hubRemoteQueue.priorityQueue.push(t);
  }
}

export async function enqueueRemoteBatchTracks(
  db: Db,
  input: BatchRunRequest,
): Promise<{ enqueued: number; status: BatchQueueStatus }> {
  const conds: string[] = ['t.weekly_executor IS NULL', 't.archived_at IS NULL', 't.enabled = TRUE'];
  const params: unknown[] = [pausedKeys(policy(db))];
  conds.push(allowedSql('t','$1'));

  if (input.trackIds && input.trackIds.length > 0) {
    params.push(input.trackIds);
    conds.push(`t.id = ANY($${params.length}::int[])`);
  }
  if (input.platform) {
    params.push(input.platform);
    conds.push(`t.platform = $${params.length}`);
  }
  if (input.onlyUnscraped) {
    conds.push(`NOT EXISTS (SELECT 1 FROM runs r WHERE r.track_id = t.id AND r.accepted_count > 0)`);
  }

  const { rows } = await db.query<{ id: number; platform: Platform; name: string }>(
    `SELECT t.id, t.platform, t.name
     FROM tracks t
     WHERE ${conds.join(' AND ')}
     ORDER BY
       EXISTS (SELECT 1 FROM runs r WHERE r.track_id = t.id AND r.accepted_count > 0) ASC,
       t.priority DESC,
       t.id ASC`,
    params,
  );

  const activeTrackIds = new Set([...hubRemoteQueue.activeBatchRunMap.values()].map((v) => v.trackId));
  const existingIds = new Set<number>([
    ...hubRemoteQueue.priorityQueue.map((q) => q.id),
    ...hubRemoteQueue.batchQueue.map((q) => q.id),
    ...activeTrackIds,
  ]);
  const freshIds = new Set(rows.map((r) => r.id));
  hubRemoteQueue.pausedQueue = hubRemoteQueue.pausedQueue.filter((q) => !freshIds.has(q.id));

  const fresh = interleaveByPlatform(rows.filter((r) => !existingIds.has(r.id)));
  if (
    hubRemoteQueue.batchQueue.length === 0 &&
    hubRemoteQueue.priorityQueue.length === 0 &&
    hubRemoteQueue.activeBatchRunMap.size === 0
  ) {
    hubRemoteQueue.totalEnqueued = 0;
    hubRemoteQueue.completedCount = 0;
    hubRemoteQueue.succeededCount = 0;
    hubRemoteQueue.blockedCount = 0;
    hubRemoteQueue.failedCount = 0;
    hubRemoteQueue.acceptedItems = 0;
    hubRemoteQueue.startedAt = fresh.length > 0 ? new Date().toISOString() : null;
  }

  hubRemoteQueue.batchQueue.push(...fresh);
  hubRemoteQueue.totalEnqueued += fresh.length;
  return { enqueued: fresh.length, status: getHubRemoteBatchStatus() };
}

export async function cancelRemoteBatchTracks(db: Db): Promise<BatchQueueStatus> {
  hubRemoteQueue.priorityQueue = [];
  hubRemoteQueue.batchQueue = [];
  const activeRunIds = [...hubRemoteQueue.activeBatchRunMap.keys()];
  if (activeRunIds.length > 0) {
    await db.query(`UPDATE runs SET cancel_requested = TRUE WHERE id = ANY($1::uuid[]) AND status = 'leased'`, [
      activeRunIds,
    ]);
  }
  return getHubRemoteBatchStatus();
}

export function resumeRemotePausedTracks(platform?: Platform): { resumed: number; status: BatchQueueStatus } {
  const toResume = platform
    ? hubRemoteQueue.pausedQueue.filter((q) => q.platform === platform)
    : [...hubRemoteQueue.pausedQueue];
  hubRemoteQueue.pausedQueue = platform
    ? hubRemoteQueue.pausedQueue.filter((q) => q.platform !== platform)
    : [];

  if (toResume.length > 0) {
    const interleaved = interleaveByPlatform(toResume);
    hubRemoteQueue.batchQueue.push(...interleaved);
    hubRemoteQueue.totalEnqueued += interleaved.length;
    hubRemoteQueue.startedAt = hubRemoteQueue.startedAt ?? new Date().toISOString();
  }
  return { resumed: toResume.length, status: getHubRemoteBatchStatus() };
}

export interface LeasedWorkerTask {
  leased: boolean;
  runId?: string;
  fromBatch?: boolean;
  track?: {
    id: number;
    platform: Platform;
    site: string;
    name: string;
    url: string;
    targetCount: number;
    maxPages: number;
  };
  collector?: CollectorConfig;
}

export async function leaseNextTaskForWorker(
  db: Db,
  input: { workerId: string; workerLabel: string; busyPlatforms: Platform[] },
): Promise<LeasedWorkerTask> {
  const busySet = new Set(input.busyPlatforms);
  const [scraperCfg, settings] = await Promise.all([loadScraperConfig(db), getSettings(db)]);

  let chosenId: number | null = null;
  let fromBatch = false;

  // 1) 优先消费单点手动「运行」队列
  const pIdx = hubRemoteQueue.priorityQueue.findIndex((q) => !busySet.has(q.platform));
  if (pIdx >= 0) {
    chosenId = hubRemoteQueue.priorityQueue.splice(pIdx, 1)[0]!.id;
  }

  // 2) 其次消费云端「一键批量抓取」队列
  if (chosenId == null) {
    const bIdx = hubRemoteQueue.batchQueue.findIndex((q) => !busySet.has(q.platform));
    if (bIdx >= 0) {
      chosenId = hubRemoteQueue.batchQueue.splice(bIdx, 1)[0]!.id;
      fromBatch = true;
    }
  }

  // 3) 若开启了到期自动排程且当前主引擎为远程采集机，自动分配已到期监控任务
  if (chosenId == null && scraperCfg.engine === 'remote_worker' && scraperCfg.autoSchedule) {
    const dueRes = await db.query<{ id: number }>(
      `SELECT t.id
       FROM tracks t
       WHERE t.weekly_executor IS NULL AND t.enabled = TRUE
         AND t.archived_at IS NULL
         AND t.next_due_at <= now()
         AND NOT (t.platform = ANY($1::text[])) AND ${allowedSql('t','$2')}
         AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.track_id = t.id AND r.status = 'leased')
       ORDER BY t.priority DESC, t.next_due_at ASC, t.id ASC
       LIMIT 1`,
      [[...busySet],pausedKeys(policy(db))],
    );
    if (dueRes.rows[0]) {
      chosenId = Number(dueRes.rows[0].id);
    }
  }

  if (chosenId == null) return { leased: false };

  return withTx(db, async (tx) => {
    const trRes = await tx.query<{
      id: number;
      platform: Platform;
      site: string;
      name: string;
      url: string;
      target_count: number;
      max_pages: number;
    }>(
      `SELECT id, platform, site, name, url, target_count, max_pages
       FROM tracks t
       WHERE id = $1 AND archived_at IS NULL AND weekly_executor IS NULL AND ${allowedSql('t','$2')}
       FOR UPDATE SKIP LOCKED`,
      [chosenId,pausedKeys(policy(db))],
    );
    const track = trRes.rows[0];
    if (!track) return { leased: false };

    const active = await tx.query(`SELECT id FROM runs WHERE track_id = $1 AND status = 'leased' LIMIT 1`, [track.id]);
    if (active.rows[0]) return { leased: false };

    const site = String(track.site).trim().toUpperCase();
    const initialProgress = JSON.stringify({
      state: 'opening',
      page: 1,
      scrolls: 0,
      observed: 0,
      message: `远程采集机「${input.workerLabel}」已领单，正在拉起真桌面 Chrome…`,
      interactiveSessionId: null,
      waitUntil: null,
      recentItems: [],
    });

    const ins = await tx.query<{ id: string }>(
      `INSERT INTO runs (
         track_id, platform, site, status, target_count, allocation_mode,
         bit_profile_name, exit_ip, progress, lease_expires_at
       )
       VALUES ($1, $2, $3, 'leased', $4, 'specified', $5, $6, $7::jsonb, now() + interval '6 minutes')
       RETURNING id`,
      [
        track.id,
        track.platform,
        site,
        track.target_count,
        `远程采集机 · ${input.workerLabel}`.slice(0, 120),
        input.workerLabel.slice(0, 160),
        initialProgress,
      ],
    );
    const runId = ins.rows[0]!.id;
    if (fromBatch) {
      hubRemoteQueue.activeBatchRunMap.set(runId, { trackId: track.id, platform: track.platform });
    }

    return {
      leased: true,
      runId,
      fromBatch,
      track: {
        id: Number(track.id),
        platform: track.platform,
        site,
        name: track.name,
        url: track.url,
        targetCount: Number(track.target_count),
        maxPages: Number(track.max_pages),
      },
      collector: settings.collector,
    };
  });
}

export async function handleWorkerProgressReport(
  db: Db,
  timeZone: string,
  input: {
    runId: string;
    state: 'opening' | 'collecting' | 'blocked';
    page: number;
    scrolls: number;
    observed: number;
    message: string;
    recentItems: Array<{ id: string; title: string; price: string | null }>;
    workerNodeSummary?: string;
    batchItems?: {
      platform: Platform;
      site: string;
      source: ObservationSource;
      pageUrl: string;
      items: Observation[];
    };
  },
): Promise<{ ok: boolean; cancelRequested: boolean }> {
  if (input.batchItems && input.batchItems.items.length > 0) {
    const rates = await loadRates(db);
    await ingestBatch(
      db,
      {
        runId: input.runId,
        platform: input.batchItems.platform,
        site: input.batchItems.site,
        source: input.batchItems.source,
        pageUrl: input.batchItems.pageUrl,
        capturedAt: new Date().toISOString(),
        items: input.batchItems.items,
      },
      {
        nodeId: 0,
        rates,
        timeZone,
        passiveEnabled: true,
      },
    );
  }

  await db.query(
    `UPDATE runs SET
       heartbeat_at = now(),
       lease_expires_at = GREATEST(lease_expires_at, now() + interval '5 minutes'),
       pages = GREATEST(pages, $2),
       observed_count = GREATEST(observed_count, $3),
       bit_profile_name = COALESCE($4, bit_profile_name),
       progress = $5::jsonb
     WHERE id = $1 AND status = 'leased'`,
    [
      input.runId,
      input.page,
      input.observed,
      input.workerNodeSummary ? input.workerNodeSummary.slice(0, 120) : null,
      JSON.stringify({
        state: input.state,
        page: input.page,
        scrolls: input.scrolls,
        observed: input.observed,
        message: input.message,
        interactiveSessionId: null,
        waitUntil: null,
        recentItems: input.recentItems,
      }),
    ],
  );

  const cur = await db.query<{ status: string; cancel_requested: boolean }>(
    `SELECT status, cancel_requested FROM runs WHERE id = $1`,
    [input.runId],
  );
  const row = cur.rows[0];
  return {
    ok: true,
    cancelRequested: !row || row.status !== 'leased' || Boolean(row.cancel_requested),
  };
}

export async function handleWorkerGateReport(
  db: Db,
  input: {
    runId?: string | null;
    trackId?: number | null;
    trackName?: string | null;
    accountLabel?: string | null;
    platform: Platform;
    site: string;
    gateType: GateType;
    triggerUrl: string;
    pageTitle?: string | null;
    message: string;
    jpegBase64?: string | null;
  },
): Promise<{ ok: boolean }> {
  const cfg = await loadScraperConfig(db);
  const jpegBuffer = input.jpegBase64 ? Buffer.from(input.jpegBase64, 'base64') : null;
  await recordGateEvent(db, {
    runId: input.runId ?? null,
    trackId: input.trackId ?? null,
    trackName: input.trackName ?? null,
    accountId: null,
    accountLabel: input.accountLabel ?? null,
    platform: input.platform,
    site: input.site,
    gateType: input.gateType,
    triggerUrl: input.triggerUrl,
    pageTitle: input.pageTitle ?? null,
    message: input.message,
    jpegBuffer,
    webhookUrl: cfg.gateWebhookUrl,
  });
  return { ok: true };
}

export async function handleWorkerFinishReport(
  db: Db,
  timeZone: string,
  input: {
    runId: string;
    trackId: number;
    platform: Platform;
    site: string;
    source: ObservationSource;
    pageUrl: string;
    pages: number;
    reason: FinishReason;
    message: string | null;
    remainingItems: Observation[];
    workerNodeSummary?: string;
    exitLabel?: string;
  },
): Promise<{ ok: boolean; status: string; accepted: number }> {
  if (input.workerNodeSummary || input.exitLabel) {
    await db.query(
      `UPDATE runs SET
         bit_profile_name = COALESCE($2, bit_profile_name),
         exit_ip = COALESCE($3, exit_ip)
       WHERE id = $1`,
      [
        input.runId,
        input.workerNodeSummary ? input.workerNodeSummary.slice(0, 120) : null,
        input.exitLabel ? input.exitLabel.slice(0, 160) : null,
      ],
    );
  }

  const written = await completeScrapeRun(
    db,
    {
      runId: input.runId,
      trackId: input.trackId,
      platform: input.platform,
      site: input.site,
      source: input.source,
      pageUrl: input.pageUrl,
      pages: input.pages,
      reason: input.reason,
      message: input.message,
      items: input.remainingItems,
    },
    timeZone,
  );

  const batchEntry = hubRemoteQueue.activeBatchRunMap.get(input.runId);
  if (batchEntry) {
    hubRemoteQueue.activeBatchRunMap.delete(input.runId);
    hubRemoteQueue.completedCount += 1;
    hubRemoteQueue.acceptedItems += Math.max(0, written.accepted || 0);
    if (written.status === 'succeeded' || written.status === 'partial') {
      hubRemoteQueue.succeededCount += 1;
    } else if (written.status === 'blocked') {
      hubRemoteQueue.blockedCount += 1;
      const cfg = await loadScraperConfig(db);
      if (cfg.circuitBreakOnGate) {
        const samePlat = hubRemoteQueue.batchQueue.filter((q) => q.platform === input.platform);
        if (samePlat.length > 0) {
          hubRemoteQueue.batchQueue = hubRemoteQueue.batchQueue.filter((q) => q.platform !== input.platform);
          const pausedIds = new Set(hubRemoteQueue.pausedQueue.map((q) => q.id));
          let moved = 0;
          for (const item of samePlat) {
            if (!pausedIds.has(item.id)) {
              hubRemoteQueue.pausedQueue.push(item);
              pausedIds.add(item.id);
              moved++;
            }
          }
          hubRemoteQueue.totalEnqueued = Math.max(hubRemoteQueue.completedCount, hubRemoteQueue.totalEnqueued - moved);
        }
      }
    } else {
      hubRemoteQueue.failedCount += 1;
    }
  }

  return { ok: true, status: written.status, accepted: written.accepted };
}

// ====================================================================== 采集机侧（Worker Client）：后台自动连接云端主库领单 → 真窗抓取 → 实时回传

const WORKER_ID = createHash('md5')
  .update(`${os.hostname()}:${process.cwd()}`)
  .digest('hex')
  .slice(0, 12);

const workerClientState = {
  connected: false,
  activeRemoteRuns: new Set<string>(),
  busyPlatforms: new Set<Platform>(),
  lastPlatformEndMs: new Map<Platform, number>(),
  nextPlatformGapMs: new Map<Platform, number>(),
  completedSinceBoot: 0,
  pushedItemsSinceBoot: 0,
  lastPollAt: null as string | null,
  lastError: null as string | null,
  stopFn: null as (() => void) | null,
};

export async function getWorkerBridgeStatus(db: Db): Promise<WorkerBridgeStatus> {
  const cfg = await loadScraperConfig(db);
  return {
    enabled: cfg.workerBridgeEnabled,
    connected: cfg.workerBridgeEnabled && workerClientState.connected,
    hubUrl: cfg.workerHubUrl,
    workerLabel: cfg.workerLabel,
    activeRemoteRuns: workerClientState.activeRemoteRuns.size,
    completedSinceBoot: workerClientState.completedSinceBoot,
    pushedItemsSinceBoot: workerClientState.pushedItemsSinceBoot,
    lastPollAt: workerClientState.lastPollAt,
    lastError: workerClientState.lastError,
    onlineWorkersOnHub: listOnlineWorkersOnHub(),
  };
}

export async function hubPost<T>(cfg: StoredScraperConfig, path: string, payload: unknown, timeoutMs = 15_000): Promise<T> {
  return directJsonPost<T>(`${cfg.workerHubUrl}${path}`, {
    headers: {
      Authorization: `Bearer ${cfg.workerToken}`,
      'X-Radar-Client': 'worker',
    },
    body: payload,
    timeoutMs,
  });
}

export async function testWorkerHubConnection(
  db: Db,
  draft?: { workerHubUrl?: string; workerToken?: string; workerLabel?: string },
): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const saved = await loadScraperConfig(db);
  const hubUrl = (draft?.workerHubUrl ?? saved.workerHubUrl).trim().replace(/\/+$/, '');
  const token = (draft?.workerToken?.trim() || saved.workerToken).trim();
  const label = (draft?.workerLabel?.trim() || saved.workerLabel).trim();

  if (!hubUrl) return { ok: false, latencyMs: 0, message: '请填写云端主库地址（例如 http://203.0.113.10:3380）' };
  if (!token) return { ok: false, latencyMs: 0, message: '请填写云端采集机通信令牌（srw_...）' };

  const t0 = Date.now();
  try {
    const [accCnt, pxCnt] = await Promise.all([
      db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM platform_accounts WHERE enabled = TRUE`),
      db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM proxies WHERE enabled = TRUE`),
    ]);
    await hubPost(
      { ...saved, workerHubUrl: hubUrl, workerToken: token, workerLabel: label },
      '/api/worker/heartbeat',
      {
        workerId: WORKER_ID,
        label,
        hostname: os.hostname(),
        platformOs: `${process.platform} (${os.release()})`,
        activeRuns: workerClientState.activeRemoteRuns.size,
        accountCount: Number(accCnt.rows[0]?.c ?? 0),
        proxyCount: Number(pxCnt.rows[0]?.c ?? 0),
      },
      8000,
    );
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      message: `与云端主库（${hubUrl}）握手成功！当前采集机「${label}」已上线待命`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      message: `连接云端主库失败：${(err as Error).message}`,
    };
  }
}

async function executeLeasedRemoteTask(
  db: Db,
  cfg: StoredScraperConfig,
  leased: Required<Pick<LeasedWorkerTask, 'runId' | 'track' | 'collector'>> & { fromBatch?: boolean },
): Promise<void> {
  const { runId, track, collector } = leased;
  workerClientState.activeRemoteRuns.add(runId);
  workerClientState.busyPlatforms.add(track.platform);

  let accountId: number | null = null;
  let proxyId: number | null = null;
  let cancelFlag = false;
  let detectedGate: { gateType: GateType; triggerUrl: string } | null = null;

  try {
    let pickedAccount = await pickAccountForTrack(db, {
      account_id: null,
      platform: track.platform,
      site: track.site,
    });
    accountId = pickedAccount?.accountId ?? null;

    const flushedRank = new Map<string, number>();
    let lastPage = 1;
    let lastObserved = 0;
    let lastRecentItems: ScrapeProgressPayload['recentItems'] = [];

    const triedProxyIds: number[] = [];
    const triedAccountIds: number[] = [];
    const maxIpAttempts = 3;
    const isStrictAccountPlatform =
      track.platform === 'temu' || track.platform === 'mercadolibre' || track.platform === 'ebay';
    let pickedProxy = await pickProxyForTrack(db, {
      proxy_id: pickedAccount?.proxyId ?? null,
      proxy_url: pickedAccount?.proxyUrl ?? null,
      proxy_label: pickedAccount?.proxyLabel ?? null,
      site: track.site,
      platform: track.platform,
    });
    proxyId = pickedProxy.proxyId;

    const buildSummary = (exitLabel: string) =>
      [
        `采集机「${cfg.workerLabel}」`,
        pickedAccount ? `账号「${pickedAccount.label}」` : null,
        exitLabel,
      ]
        .filter(Boolean)
        .join(' · ');

    let workerNodeSummary = buildSummary(pickedProxy.exitLabel);
    let result!: Awaited<ReturnType<typeof runPatchrightScrape>>;

    for (let ipAttempt = 0; ipAttempt < maxIpAttempts; ipAttempt++) {
      if (ipAttempt > 0) {
        let rotatedAccount = false;
        if (isStrictAccountPlatform && pickedAccount) {
          const prevAccount = pickedAccount;
          const excludeAccounts = [...new Set([...triedAccountIds, prevAccount.accountId])];
          const altAccount = await pickAccountForTrack(db, {
            account_id: null,
            platform: track.platform,
            site: track.site,
            excludeAccountIds: excludeAccounts,
          });
          if (altAccount) {
            triedAccountIds.push(prevAccount.accountId);
            await settleAccountStatus(
              db,
              prevAccount.accountId,
              'blocked',
              result.message || '当前账号触发限流，已自动轮换健康备用账号',
              cfg,
              detectedGate,
            ).catch(() => undefined);
            pickedAccount = altAccount;
            accountId = altAccount.accountId;
            rotatedAccount = true;
          }
        }

        const nextProxy = await pickProxyForTrack(db, {
          proxy_id: rotatedAccount ? (pickedAccount?.proxyId ?? null) : null,
          proxy_url: rotatedAccount ? (pickedAccount?.proxyUrl ?? null) : null,
          proxy_label: rotatedAccount ? (pickedAccount?.proxyLabel ?? null) : null,
          site: track.site,
          platform: track.platform,
          excludeProxyIds: triedProxyIds,
          ignoreSpecifiedProxy: !rotatedAccount,
        });
        if (!rotatedAccount && (!nextProxy.proxyUrl || (nextProxy.proxyId != null && triedProxyIds.includes(nextProxy.proxyId)))) {
          break;
        }
        pickedProxy = nextProxy;
        proxyId = nextProxy.proxyId;
        workerNodeSummary = buildSummary(pickedProxy.exitLabel);
        detectedGate = null;

        await hubPost(
          cfg,
          '/api/worker/progress',
          {
            runId,
            state: 'opening',
            page: 1,
            scrolls: 0,
            observed: lastObserved,
            message: rotatedAccount && pickedAccount
              ? `[${cfg.workerLabel}] 已自动轮换健康账号「${pickedAccount.label}」及出口（第 ${ipAttempt + 1}/${maxIpAttempts} 次：${pickedProxy.exitLabel}）重试…`
              : `[${cfg.workerLabel}] 上一出口触发限流或断连，已自动换 IP（第 ${ipAttempt + 1}/${maxIpAttempts} 次：${pickedProxy.exitLabel}）重试…`,
            recentItems: lastRecentItems,
            workerNodeSummary,
          },
          10_000,
        ).catch(() => undefined);
      }

      const profileKey = pickedAccount
        ? pickedAccount.profileKey
        : `worker-${track.platform}-${track.site}-${proxyId ?? 'direct'}`;

      const onBatch: NonNullable<Parameters<typeof runPatchrightScrape>[0]['onBatch']> = async (batch) => {
        const batchRank = OBSERVATION_SOURCE_PRIORITY[batch.source] ?? 1;
        const freshOnly = batch.items.filter((it) => (flushedRank.get(it.externalId) ?? 0) < batchRank);
        if (freshOnly.length === 0) return;
        const newlyAddedCount = freshOnly.filter((it) => !flushedRank.has(it.externalId)).length;
        const rep = await hubPost<{ ok: boolean; cancelRequested: boolean }>(
          cfg,
          '/api/worker/progress',
          {
            runId,
            state: 'collecting',
            page: lastPage,
            scrolls: 0,
            observed: lastObserved + newlyAddedCount,
            message: `采集机实时回传第 ${lastPage} 页${batch.source === 'api' ? '（API JSON）' : ''} ${freshOnly.length} 条商品…`,
            recentItems: lastRecentItems,
            workerNodeSummary,
            batchItems: {
              platform: track.platform,
              site: track.site,
              source: batch.source,
              pageUrl: batch.pageUrl || track.url,
              items: freshOnly,
            },
          },
          20_000,
        );
        for (const it of freshOnly) flushedRank.set(it.externalId, batchRank);
        workerClientState.pushedItemsSinceBoot += newlyAddedCount;
        if (rep.cancelRequested) cancelFlag = true;
      };

      const onProgress = async (info: ScrapeProgressPayload) => {
        lastPage = Math.max(lastPage, info.page);
        lastObserved = Math.max(lastObserved, info.observed);
        if (info.recentItems.length > 0) lastRecentItems = info.recentItems;
        const rep = await hubPost<{ ok: boolean; cancelRequested: boolean }>(
          cfg,
          '/api/worker/progress',
          {
            runId,
            state: info.state,
            page: info.page,
            scrolls: info.scrolls,
            observed: info.observed,
            message: `[${cfg.workerLabel}] ${info.message}`,
            recentItems: info.recentItems,
            workerNodeSummary,
          },
          10_000,
        ).catch(() => null);
        if (rep?.cancelRequested) cancelFlag = true;
      };

      const onManualWait = async (info: { sessionId: string; message: string; waitUntil: string }) => {
        await hubPost(
          cfg,
          '/api/worker/progress',
          {
            runId,
            state: 'blocked',
            page: lastPage,
            scrolls: 0,
            observed: lastObserved,
            message: `已将采集机「${cfg.workerLabel}」Chrome 弹窗拉至屏幕中央等待过码：${info.message}`,
            recentItems: lastRecentItems,
            workerNodeSummary,
          },
          10_000,
        ).catch(() => undefined);
      };

      const onGateDetected: NonNullable<Parameters<typeof runPatchrightScrape>[0]['onGateDetected']> = async (gate) => {
        const gateType = classifyGateType(gate.triggerUrl, gate.pageTitle, gate.htmlSnippet, gate.message);
        detectedGate = { gateType, triggerUrl: gate.triggerUrl };
        await recordGateEvent(db, {
          runId: null,
          trackId: null,
          trackName: `[云端派单] ${track.name}`,
          accountId,
          accountLabel: pickedAccount?.label ?? null,
          platform: track.platform,
          site: track.site,
          gateType,
          triggerUrl: gate.triggerUrl,
          pageTitle: gate.pageTitle,
          message: gate.message,
          jpegBuffer: gate.jpegBuffer,
          webhookUrl: '',
        }).catch(() => undefined);

        await hubPost(
          cfg,
          '/api/worker/gate',
          {
            runId,
            trackId: track.id,
            trackName: track.name,
            accountLabel: pickedAccount ? `${cfg.workerLabel} · ${pickedAccount.label}` : cfg.workerLabel,
            platform: track.platform,
            site: track.site,
            gateType,
            triggerUrl: gate.triggerUrl,
            pageTitle: gate.pageTitle,
            message: gate.message,
            jpegBase64: gate.jpegBuffer ? gate.jpegBuffer.toString('base64') : null,
          },
          15_000,
        ).catch(() => undefined);
      };

      const onManualResumed = async () => {
        detectedGate = null;
      };

      result = await runPatchrightScrape({
        db,
        platform: track.platform,
        site: track.site,
        url: track.url,
        targetCount: track.targetCount,
        maxPages: track.maxPages,
        riskKeywords: collector.riskKeywords,
        pacing: collector.pacing,
        proxyUrl: pickedProxy.proxyUrl,
        profileKey,
        config: {
          ...cfg,
          persistProfile: true,
        },
        runId,
        trackName: track.name,
        accountId,
        accountLabel: pickedAccount?.label ?? null,
        // 混合模式 A+B：平时静默藏在屏幕外不打扰桌面（A）；一旦真出验证码/滑块，patchrightEngine 自动拉回屏幕中央供秒滑（B），过完自动隐身回 A
        backgroundWindow: true,
        isCancelled: async () => cancelFlag,
        onProgress,
        onBatch,
        onManualWait,
        onManualResumed,
        onGateDetected,
      });

      const isTransientIpFailure =
        !cancelFlag &&
        result.reason !== 'aborted' &&
        result.items.length === 0 &&
        (Boolean(result.transientIpBlock) ||
          result.reason === 'list_exhausted' ||
          /ERR_CONNECTION|ERR_PROXY|ERR_TUNNEL|ERR_TIMED_OUT|ERR_EMPTY_RESPONSE|ECONNRESET|Error Page \| eBay|Access Denied|临时限流|The system is busy|页面加载失败/i.test(
            result.message || '',
          ));

      if (isTransientIpFailure && ipAttempt + 1 < maxIpAttempts) {
        if (proxyId != null) {
          triedProxyIds.push(proxyId);
          await settleProxyHealth(
            db,
            proxyId,
            'blocked',
            result.message || '出口节点断连或触发限流，已自动换 IP',
            Math.min(25, collector.pacing.blockedCooldownMin ?? 25),
            track.platform,
          ).catch(() => undefined);
          proxyId = null;
        }
        continue;
      }

      break;
    }

    const remainingItems = result.items.filter((it) => !flushedRank.has(it.externalId));
    const fin = await hubPost<{ ok: boolean; status: string; accepted: number }>(
      cfg,
      '/api/worker/finish',
      {
        runId,
        trackId: track.id,
        platform: track.platform,
        site: track.site,
        source: result.source,
        pageUrl: track.url,
        pages: result.pages,
        reason: result.reason,
        message: result.message,
        remainingItems,
        workerNodeSummary,
        exitLabel: pickedProxy.exitLabel,
      },
      25_000,
    );

    workerClientState.completedSinceBoot += 1;
    workerClientState.pushedItemsSinceBoot += remainingItems.length;

    recordGovernorOutcome(track.platform, fin.status, cfg);
    workerClientState.nextPlatformGapMs.set(track.platform, computeGovernorWaitMs(track.platform, cfg));

    await settleProxyHealth(
      db,
      proxyId,
      fin.status,
      result.message,
      collector.pacing.blockedCooldownMin ?? 45,
      track.platform,
    );
    await settleAccountStatus(db, accountId, fin.status, result.message, cfg, detectedGate);
  } catch (err) {
    const msg = (err as Error).message;
    await hubPost(
      cfg,
      '/api/worker/finish',
      {
        runId,
        trackId: track.id,
        platform: track.platform,
        site: track.site,
        source: 'dom',
        pageUrl: track.url,
        pages: 0,
        reason: 'error',
        message: `远程采集机异常：${msg.slice(0, 300)}`,
        remainingItems: [],
      },
      15_000,
    ).catch(() => undefined);
    await settleProxyHealth(db, proxyId, 'failed', msg.slice(0, 250), 30, track.platform).catch(() => undefined);
    await settleAccountStatus(db, accountId, 'failed', msg.slice(0, 240), cfg, null).catch(() => undefined);
    await logEvent(db, {
      level: 'warn',
      kind: 'worker.error',
      actor: 'worker',
      message: `执行云端任务「${track.name}」异常：${msg.slice(0, 200)}`,
    }).catch(() => undefined);
  } finally {
    workerClientState.lastPlatformEndMs.set(track.platform, Date.now());
    workerClientState.activeRemoteRuns.delete(runId);
    workerClientState.busyPlatforms.delete(track.platform);
  }
}

export function startRemoteWorkerDaemon(db: Db): () => void {
  if (process.env.NODE_ENV === 'test') return () => undefined;
  let stopped = false;
  let lastHeartbeatMs = 0;

  const tick = async () => {
    while (!stopped) {
      try {
        const cfg = await loadScraperConfig(db);
        if (!cfg.workerBridgeEnabled || !cfg.workerHubUrl || !cfg.workerToken) {
          workerClientState.connected = false;
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        const now = Date.now();
        if (now - lastHeartbeatMs >= 8000) {
          const [accCnt, pxCnt] = await Promise.all([
            db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM platform_accounts WHERE enabled = TRUE`),
            db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM proxies WHERE enabled = TRUE`),
          ]);
          await hubPost(
            cfg,
            '/api/worker/heartbeat',
            {
              workerId: WORKER_ID,
              label: cfg.workerLabel,
              hostname: os.hostname(),
              platformOs: `${process.platform} (${os.release()})`,
              activeRuns: workerClientState.activeRemoteRuns.size,
              accountCount: Number(accCnt.rows[0]?.c ?? 0),
              proxyCount: Number(pxCnt.rows[0]?.c ?? 0),
            },
            7000,
          );
          lastHeartbeatMs = now;
          workerClientState.connected = true;
          workerClientState.lastError = null;
        }

        if (workerClientState.activeRemoteRuns.size < Math.max(1, cfg.maxConcurrency || 2)) {
          // 结合本机调速器（Governor）：尚在调速间隔冷却中的平台暂不领单，优先领其他已过冷却的平台任务
          const coolingOrBusy = new Set<Platform>([...workerClientState.busyPlatforms]);
          for (const [plat, endMs] of workerClientState.lastPlatformEndMs.entries()) {
            const reqGap = workerClientState.nextPlatformGapMs.get(plat) ?? 2600;
            if (now - endMs < reqGap) coolingOrBusy.add(plat);
          }

          workerClientState.lastPollAt = new Date().toISOString();
          const leased = await hubPost<LeasedWorkerTask>(
            cfg,
            '/api/worker/lease',
            {
              workerId: WORKER_ID,
              workerLabel: cfg.workerLabel,
              busyPlatforms: [...coolingOrBusy],
            },
            10_000,
          );
          workerClientState.connected = true;
          workerClientState.lastError = null;

          if (leased.leased && leased.runId && leased.track && leased.collector) {
            void executeLeasedRemoteTask(db, cfg, {
              runId: leased.runId,
              track: leased.track,
              collector: leased.collector,
              fromBatch: leased.fromBatch,
            });
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
        }
      } catch (err) {
        workerClientState.connected = false;
        workerClientState.lastError = (err as Error).message.slice(0, 200);
      }
      await new Promise((r) => setTimeout(r, 2200));
    }
  };

  void tick();
  const stop = () => {
    stopped = true;
  };
  workerClientState.stopFn = stop;
  return stop;
}
