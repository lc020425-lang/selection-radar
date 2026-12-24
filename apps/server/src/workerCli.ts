/**
 * 免 Docker / 免 PostgreSQL 轻量级独立远程采集机启动入口（供迁移到新 Windows 迷你主机直接使用）：
 * 用法：配置 .env.worker（WORKER_HUB_URL / WORKER_TOKEN / WORKER_PROXY_URL）后执行 node apps/server/dist/worker.js
 */
import { createHash } from 'node:crypto';
import os from 'node:os';
import { resolveWorkerProxy, parseWorkerProxyMap } from './workerProxy';
import { runWeeklyAgent, runWeeklyAgentDrain } from './weeklyAgent';
import type { CollectorConfig, Observation, ObservationSource, Platform } from '@radar/contracts';
import type { StoredScraperConfig } from './scraper/config';
import { directJsonPost } from './scraper/directHttp';
import { classifyGateType } from './scraper/gateCenter';
import {
  OBSERVATION_SOURCE_PRIORITY,
  runPatchrightScrape,
  type ScrapeProgressPayload,
} from './scraper/patchrightEngine';

const HUB_URL = (process.env.WORKER_HUB_URL || '').trim().replace(/\/+$/, '');
const TOKEN = (process.env.WORKER_TOKEN || '').trim();
const LABEL = (process.env.WORKER_LABEL || `专用采集机-${os.hostname().slice(0, 20)}`).trim();
const PROXY_URL = (process.env.WORKER_PROXY_URL || '').trim() || null;
const HEADLESS = process.env.WORKER_HEADLESS === 'true';
const PACE_START = Math.max(8, Number(process.env.WORKER_PACE_SEC || 45));
const TEMU_CDP_ENABLED = process.env.WORKER_TEMU_CDP_ENABLED === 'true';
const TEMU_CDP_SCOPE = process.env.WORKER_TEMU_CDP_SCOPE === 'all_temu' ? 'all_temu' : 'shop_only';
const TEMU_CDP_ENDPOINT = (process.env.WORKER_TEMU_CDP_ENDPOINT || 'http://127.0.0.1:9222').trim();

const mode = process.env.WEEKLY_AGENT_ENABLED ?? 'false';
if (mode !== 'true' && mode !== 'false') {
  console.error('[weekly] WEEKLY_AGENT_ENABLED 仅接受 true 或 false');
  process.exit(1);
}
const drain = process.argv.includes('--drain') || process.env.WEEKLY_AGENT_DRAIN === 'true';
const weeklyMode = mode === 'true' || drain;
let proxyMap: ReturnType<typeof parseWorkerProxyMap>;
try {
  proxyMap = parseWorkerProxyMap(process.env.WORKER_PROXY_MAP);
} catch {
  console.error('[worker] WORKER_PROXY_MAP 无效');
  process.exit(1);
}
if (!weeklyMode && (!HUB_URL || !TOKEN)) {
  console.error(
    '[worker] 缺少环境变量 WORKER_HUB_URL 或 WORKER_TOKEN，请先在 .env.worker 中填写云端地址与 srw_ 令牌',
  );
  process.exit(1);
}

const WORKER_ID = createHash('md5')
  .update(`standalone:${os.hostname()}:${process.cwd()}`)
  .digest('hex')
  .slice(0, 12);
const activeRuns = new Set<string>();
const busyPlatforms = new Set<Platform>();
const lastEndMap = new Map<Platform, number>();

const baseCfg: StoredScraperConfig = {
  engine: 'patchright',
  autoSchedule: false,
  maxConcurrency: 2,
  headless: HEADLESS,
  browserChannel: 'auto',
  timeoutSec: 150,
  persistProfile: true,
  manualIntervention: !HEADLESS,
  manualTimeoutSec: 240,
  governorEnabled: true,
  paceStartSec: PACE_START,
  paceFloorSec: 15,
  paceCeilSec: 240,
  restAfterRuns: 3,
  circuitBreakOnGate: true,
  sessionWarmup: true,
  gateWebhookUrl: '',
  workerBridgeEnabled: true,
  workerHubUrl: HUB_URL,
  workerToken: TOKEN,
  workerLabel: LABEL,
  hubWorkerToken: '',
  apiProvider: 'scraperapi',
  apiKey: '',
  apiEndpoint: '',
  brightDataZone: 'web_unlocker1',
  renderJs: true,
  premiumProxy: true,
  temuCdpEnabled: TEMU_CDP_ENABLED,
  temuCdpScope: TEMU_CDP_SCOPE,
  temuCdpEndpoint: TEMU_CDP_ENDPOINT,
};

async function hubPost<T>(path: string, payload: unknown, timeoutMs = 15_000): Promise<T> {
  return directJsonPost<T>(`${HUB_URL}${path}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'X-Radar-Client': 'worker',
    },
    body: payload,
    timeoutMs,
  });
}

interface StandaloneLeased {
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

async function runTask(
  job: Required<Pick<StandaloneLeased, 'runId' | 'track' | 'collector'>> & { fromBatch?: boolean },
) {
  const { runId, track, collector } = job;
  activeRuns.add(runId);
  busyPlatforms.add(track.platform);
  let cancelFlag = false;
  console.info(`[worker] 领单开始: [${track.platform.toUpperCase()} ${track.site}] ${track.name}`);

  try {
    const flushedRank = new Map<string, number>();
    let lastPage = 1;
    let lastObserved = 0;
    let lastRecentItems: ScrapeProgressPayload['recentItems'] = [];
    const nodeSummary = `独立采集机「${LABEL}」${PROXY_URL ? ' · 代理已挂载' : ''}`;

    const result = await runPatchrightScrape({
      platform: track.platform,
      site: track.site,
      url: track.url,
      targetCount: track.targetCount,
      maxPages: track.maxPages,
      riskKeywords: collector.riskKeywords,
      pacing: collector.pacing,
      proxyUrl: PROXY_URL,
      profileKey: `standalone_${track.platform}_${track.site.toLowerCase()}`,
      config: baseCfg,
      runId,
      trackName: track.name,
      backgroundWindow: Boolean(job.fromBatch && HEADLESS),
      isCancelled: async () => cancelFlag,
      onProgress: async (info) => {
        lastPage = Math.max(lastPage, info.page);
        lastObserved = Math.max(lastObserved, info.observed);
        if (info.recentItems.length) lastRecentItems = info.recentItems;
        const r = await hubPost<{ cancelRequested: boolean }>('/api/worker/progress', {
          runId,
          state: info.state,
          page: info.page,
          scrolls: info.scrolls,
          observed: info.observed,
          message: `[${LABEL}] ${info.message}`,
          recentItems: info.recentItems,
          workerNodeSummary: nodeSummary,
        }).catch(() => null);
        if (r?.cancelRequested) cancelFlag = true;
      },
      onBatch: async (batch: { source: ObservationSource; pageUrl: string; items: Observation[] }) => {
        const rank = OBSERVATION_SOURCE_PRIORITY[batch.source] ?? 1;
        const fresh = batch.items.filter((i) => (flushedRank.get(i.externalId) ?? 0) < rank);
        if (!fresh.length) return;
        const r = await hubPost<{ cancelRequested: boolean }>('/api/worker/progress', {
          runId,
          state: 'collecting',
          page: lastPage,
          scrolls: 0,
          observed: lastObserved + fresh.length,
          message: `实时回传新增 ${fresh.length} 条商品…`,
          recentItems: lastRecentItems,
          workerNodeSummary: nodeSummary,
          batchItems: {
            platform: track.platform,
            site: track.site,
            source: batch.source,
            pageUrl: batch.pageUrl || track.url,
            items: fresh,
          },
        });
        for (const it of fresh) flushedRank.set(it.externalId, rank);
        if (r.cancelRequested) cancelFlag = true;
      },
      onGateDetected: async (gate) => {
        const gateType = classifyGateType(gate.triggerUrl, gate.pageTitle, gate.htmlSnippet, gate.message);
        await hubPost('/api/worker/gate', {
          runId,
          trackId: track.id,
          trackName: track.name,
          accountLabel: LABEL,
          platform: track.platform,
          site: track.site,
          gateType,
          triggerUrl: gate.triggerUrl,
          pageTitle: gate.pageTitle,
          message: gate.message,
          jpegBase64: gate.jpegBuffer ? gate.jpegBuffer.toString('base64') : null,
        }).catch(() => undefined);
      },
    });

    const finalRank = OBSERVATION_SOURCE_PRIORITY[result.source] ?? 1;
    const remainingItems = result.items.filter((i) => (flushedRank.get(i.externalId) ?? 0) < finalRank);
    const fin = await hubPost<{ status: string; accepted: number }>('/api/worker/finish', {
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
      workerNodeSummary: nodeSummary,
    });
    console.info(`[worker] 完成: ${track.name} -> status=${fin.status}, 入库=${fin.accepted}`);
  } catch {
    console.error('[worker] 采集失败');
    await hubPost('/api/worker/finish', {
      runId,
      trackId: track.id,
      platform: track.platform,
      site: track.site,
      source: 'dom',
      pageUrl: track.url,
      pages: 0,
      reason: 'error',
      message: 'collector_error',
      remainingItems: [],
    }).catch(() => undefined);
  } finally {
    lastEndMap.set(track.platform, Date.now());
    activeRuns.delete(runId);
    busyPlatforms.delete(track.platform);
  }
}

async function main() {
  console.info(`[worker] 独立远程采集机「${LABEL}」已启动，连接云端主库: ${HUB_URL}`);
  let lastHb = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      const now = Date.now();
      if (now - lastHb >= 8000) {
        await hubPost('/api/worker/heartbeat', {
          workerId: WORKER_ID,
          label: LABEL,
          hostname: os.hostname(),
          platformOs: `${process.platform} (${os.release()})`,
          activeRuns: activeRuns.size,
          accountCount: 0,
          proxyCount: PROXY_URL ? 1 : 0,
        });
        lastHb = now;
      }
      if (activeRuns.size < 2) {
        const cooling = new Set<Platform>([...busyPlatforms]);
        for (const [p, endMs] of lastEndMap.entries()) {
          const gap = (p === 'amazon' || p === 'walmart' ? 12 : PACE_START) * 1000;
          if (now - endMs < gap) cooling.add(p);
        }
        const leased = await hubPost<StandaloneLeased>('/api/worker/lease', {
          workerId: WORKER_ID,
          workerLabel: LABEL,
          busyPlatforms: [...cooling],
        });
        if (leased.leased && leased.runId && leased.track && leased.collector) {
          void runTask({
            runId: leased.runId,
            track: leased.track,
            collector: leased.collector,
            fromBatch: leased.fromBatch,
          });
        }
      }
    } catch {
      console.warn('[worker] 心跳/轮询重试中');
    }
    await new Promise((r) => setTimeout(r, 2200));
  }
}

if (weeklyMode) {
  const weeklyToken = process.env.WEEKLY_AGENT_TOKEN ?? '';
  if (!weeklyToken || weeklyToken === TOKEN) {
    console.error('[weekly] 需要独立的 WEEKLY_AGENT_TOKEN');
    process.exitCode = 1;
  } else {
    const run = drain ? runWeeklyAgentDrain : runWeeklyAgent;
    void run(HUB_URL, weeklyToken, (input) =>
      runPatchrightScrape({
        ...input,
        config: {
          ...baseCfg,
          workerToken: '',
          manualIntervention: false,
          sessionWarmup: false,
          temuCdpEnabled: false,
        },
        weekly: true,
        proxyUrl: resolveWorkerProxy(input.platform, input.site, proxyMap, PROXY_URL),
        profileKey: `standalone_${input.platform}_${input.site.toLowerCase()}`,
      }),
    )
      .then((status) => {
        console.info('[weekly]', status);
        if (status !== 'idle' && status !== 'published' && status !== 'drain-complete' && status !== 'drain-limit')
          process.exitCode = 1;
      })
      .catch(() => {
        console.error('[weekly] 传输或配置异常，请核对服务端任务状态');
        process.exitCode = 1;
      });
  }
} else {
  void main();
}
