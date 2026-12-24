import { policy, pausedKeys } from '../config';
import { ensureRunnable, ensureLocal, ensureLegacyWorker, legacyAllowedSql } from '../collectionPolicy';
import type {
  BatchQueueStatus,
  BatchRunRequest,
  GateType,
  Platform,
  ProxyCreateInput,
  ProxyPlatformCooldown,
  ProxyRow,
  ProxyTestResponse,
  ProxyUpdateInput,
  ScraperTestRequest,
  ScraperTestResponse,
} from '@radar/contracts';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest, notFound } from '../http';
import { ingestBatch } from '../services/ingest';
import { parseProxySpec } from '../services/proxySpec';
import { completeScrapeRun } from '../services/runs';
import { getSettings, loadRates, logEvent } from '../services/settings';
import { fetchHtmlViaCommercialApi, parseHtmlWithAdapters, runCommercialApiScrape } from './commercialApiEngine';
import { loadScraperConfig, mergeScraperConfig, type StoredScraperConfig } from './config';
import { classifyGateType, markGateEventsResolved, recordGateEvent } from './gateCenter';
import { findActiveLoginSessionForAccount } from './interactive';
import {
  OBSERVATION_SOURCE_PRIORITY,
  runPatchrightScrape,
  verifyPatchrightEngine,
  type ScrapeProgressPayload,
} from './patchrightEngine';
import {
  cancelRemoteBatchTracks,
  enqueueRemoteBatchTracks,
  getHubRemoteBatchStatus,
  listOnlineWorkersOnHub,
  resumeRemotePausedTracks,
} from './remoteWorker';
import { testProxyConnectivity } from './socksBridge';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const runningTrackIds = new Set<number>();
const activeProfileKeys = new Set<string>();
const activePlatforms = new Set<Platform>();

function isTodayDate(r: Row): boolean {
  if (typeof r.is_today === 'boolean') return r.is_today;
  const v = r.daily_runs_date;
  if (!v) return false;
  const localToday = new Date();
  const lt = `${localToday.getFullYear()}-${String(localToday.getMonth() + 1).padStart(2, '0')}-${String(localToday.getDate()).padStart(2, '0')}`;
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}` === lt || v.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);
  }
  return String(v).slice(0, 10) === lt || String(v).slice(0, 10) === new Date().toISOString().slice(0, 10);
}

export function parseActivePlatformCooldowns(
  raw: unknown,
  nowMs = Date.now(),
): Record<string, ProxyPlatformCooldown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, ProxyPlatformCooldown> = {};
  for (const [plat, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as { until?: unknown; error?: unknown; hits?: unknown };
    const untilStr = typeof obj.until === 'string' ? obj.until : '';
    const untilMs = untilStr ? Date.parse(untilStr) : Number.NaN;
    if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
    out[plat] = {
      until: new Date(untilMs).toISOString(),
      error: typeof obj.error === 'string' ? obj.error : null,
      ...(typeof obj.hits === 'number' && Number.isFinite(obj.hits) ? { hits: Math.max(1, Math.trunc(obj.hits)) } : {}),
    };
  }
  return out;
}

export function isProxyCoolingForPlatform(r: Row, platform: Platform, nowMs = Date.now()): boolean {
  const active = parseActivePlatformCooldowns(r.platform_cooldowns, nowMs);
  return Boolean(active[platform]);
}

export function isNetworkProxyFailure(errorMsg: string | null | undefined): boolean {
  if (!errorMsg) return false;
  return /页面加载失败|ERR_PROXY|ERR_TUNNEL|ERR_SOCKS|ERR_TIMED_OUT|ERR_CONNECTION|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|SOCKS/i.test(
    errorMsg,
  );
}

function platformErrorRegex(platform: Platform): string {
  switch (platform) {
    case 'temu':
      return 'temu';
    case 'ebay':
      return 'ebay';
    case 'walmart':
      return 'walmart';
    case 'amazon':
      return 'amazon';
    case 'mercadolibre':
      return 'mercado|美客多';
  }
}

function mapProxy(r: Row): ProxyRow {
  const now = Date.now();
  const cooldownMs = r.cooldown_until ? new Date(r.cooldown_until).getTime() : 0;
  let status = r.status as ProxyRow['status'];
  if (status === 'cooldown' && cooldownMs <= now) status = 'idle';
  const platformCooldowns = parseActivePlatformCooldowns(r.platform_cooldowns, now);
  return {
    id: Number(r.id),
    label: String(r.label),
    maskedLabel: String(r.masked_label),
    country: r.country ? String(r.country).trim() : null,
    enabled: Boolean(r.enabled),
    status,
    cooldownUntil: cooldownMs > now ? new Date(cooldownMs).toISOString() : null,
    platformCooldowns,
    healthScore: Number(r.health_score ?? 100),
    dailyRuns: isTodayDate(r) ? Number(r.daily_runs ?? 0) : 0,
    latencyMs: r.latency_ms != null ? Number(r.latency_ms) : null,
    protocol: r.protocol ? String(r.protocol) : null,
    subscriptionId: r.subscription_id != null ? Number(r.subscription_id) : null,
    subscriptionName: r.subscription_name ? String(r.subscription_name) : null,
    qualityTier: r.quality_tier ? String(r.quality_tier) : null,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    lastError: r.last_error ?? null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

// ====================================================================== 代理 IP 池管理

export async function listProxies(db: Queryable): Promise<ProxyRow[]> {
  const { rows } = await db.query<Row>(
    `SELECT p.*, (p.daily_runs_date = CURRENT_DATE) AS is_today, s.name AS subscription_name
     FROM proxies p
     LEFT JOIN proxy_subscriptions s ON s.id = p.subscription_id
     ORDER BY p.enabled DESC, p.health_score DESC, COALESCE(p.latency_ms, 9999) ASC, p.id ASC`,
  );
  return rows.map(mapProxy);
}

export async function createProxies(db: Db, input: ProxyCreateInput): Promise<ProxyRow[]> {
  const lines = input.proxyUrls
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('#'));
  if (lines.length === 0) throw badRequest('请至少填写一条代理 IP 地址');

  const country = input.country ? input.country.trim().toUpperCase().slice(0, 2) : null;
  const created: ProxyRow[] = [];

  await withTx(db, async (tx) => {
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseProxySpec(lines[i]!);
      const baseLabel = input.label?.trim()
        ? lines.length > 1
          ? `${input.label.trim()}-${i + 1}`
          : input.label.trim()
        : `${country ? `${country} ` : ''}代理 ${parsed.host}:${parsed.port}`;

      const dup = await tx.query<Row>('SELECT * FROM proxies WHERE proxy_url = $1 LIMIT 1', [parsed.canonicalUrl]);
      if (dup.rows[0]) {
        const up = await tx.query<Row>(
          `UPDATE proxies SET label = $2, country = COALESCE($3, country), enabled = TRUE, updated_at = now() WHERE id = $1 RETURNING *`,
          [dup.rows[0].id, baseLabel, country],
        );
        created.push(mapProxy(up.rows[0]!));
        continue;
      }

      const ins = await tx.query<Row>(
        `INSERT INTO proxies (label, proxy_url, masked_label, country)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [baseLabel, parsed.canonicalUrl, parsed.maskedLabel, country],
      );
      created.push(mapProxy(ins.rows[0]!));
    }
  });
  return created;
}

export async function updateProxy(db: Db, id: number, input: ProxyUpdateInput): Promise<ProxyRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];

  if (input.label !== undefined) {
    params.push(input.label.trim());
    sets.push(`label = $${params.length}`);
  }
  if (input.proxyUrl !== undefined) {
    const parsed = parseProxySpec(input.proxyUrl);
    params.push(parsed.canonicalUrl);
    sets.push(`proxy_url = $${params.length}`);
    params.push(parsed.maskedLabel);
    sets.push(`masked_label = $${params.length}`);
  }
  if (input.country !== undefined) {
    params.push(input.country ? input.country.trim().toUpperCase().slice(0, 2) : null);
    sets.push(`country = $${params.length}`);
  }
  if (input.enabled !== undefined) {
    params.push(input.enabled);
    sets.push(`enabled = $${params.length}`);
  }
  if (input.clearCooldown) {
    sets.push(
      `status = 'idle'`,
      `cooldown_until = NULL`,
      `platform_cooldowns = '{}'::jsonb`,
      `last_error = NULL`,
      `health_score = GREATEST(health_score, 80)`,
    );
  }
  if (sets.length === 0) {
    const cur = await db.query<Row>('SELECT * FROM proxies WHERE id = $1', [id]);
    return cur.rows[0] ? mapProxy(cur.rows[0]) : null;
  }
  const { rows } = await db.query<Row>(`UPDATE proxies SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, params);
  return rows[0] ? mapProxy(rows[0]) : null;
}

export async function deleteProxy(db: Db, id: number): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM proxies WHERE id = $1', [id]);
  return (rowCount ?? 0) > 0;
}

export async function testProxyById(db: Db, id: number): Promise<ProxyTestResponse> {
  const { rows } = await db.query<{ proxy_url: string; country: string | null }>('SELECT proxy_url, country FROM proxies WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw notFound('代理不存在');
  const res = await testProxyConnectivity(row.proxy_url);
  await db.query(
    `UPDATE proxies SET
       country = COALESCE($2, country),
       status = CASE WHEN $3 THEN CASE WHEN status = 'busy' THEN 'busy' ELSE 'idle' END ELSE 'error' END,
       health_score = CASE WHEN $3 THEN LEAST(100, health_score + 5) ELSE GREATEST(20, health_score - 15) END,
       last_error = $4,
       updated_at = now()
     WHERE id = $1`,
    [id, res.country, res.ok, res.ok ? null : res.message],
  );
  return res;
}

export async function resetProxyCooldowns(
  db: Queryable,
  platform?: Platform,
): Promise<{ ok: true; resetCount: number }> {
  if (platform) {
    const errRegex = platformErrorRegex(platform);
    const { rowCount } = await db.query(
      `UPDATE proxies SET
         platform_cooldowns = COALESCE(platform_cooldowns, '{}'::jsonb) - $1::text,
         status = CASE
           WHEN status = 'cooldown' AND (COALESCE(last_error, '') ~* $2 OR cooldown_until IS NULL OR cooldown_until <= now())
           THEN 'idle'
           ELSE status
         END,
         cooldown_until = CASE
           WHEN status = 'cooldown' AND (COALESCE(last_error, '') ~* $2 OR cooldown_until IS NULL OR cooldown_until <= now())
           THEN NULL
           ELSE cooldown_until
         END,
         last_error = CASE
           WHEN COALESCE(last_error, '') ~* $2 THEN NULL
           ELSE last_error
         END,
         health_score = GREATEST(health_score, 75),
         updated_at = now()
       WHERE (COALESCE(platform_cooldowns, '{}'::jsonb) ? $1::text)
          OR (status = 'cooldown' AND (COALESCE(last_error, '') ~* $2 OR cooldown_until IS NULL OR cooldown_until <= now()))`,
      [platform, errRegex],
    );
    return { ok: true, resetCount: rowCount ?? 0 };
  }

  const { rowCount } = await db.query(
    `UPDATE proxies SET
       platform_cooldowns = '{}'::jsonb,
       status = CASE WHEN status = 'cooldown' THEN 'idle' ELSE status END,
       cooldown_until = NULL,
       last_error = CASE WHEN status = 'cooldown' THEN NULL ELSE last_error END,
       health_score = GREATEST(health_score, 80),
       updated_at = now()
     WHERE status = 'cooldown'
        OR cooldown_until IS NOT NULL
        OR COALESCE(platform_cooldowns, '{}'::jsonb) <> '{}'::jsonb`,
  );
  return { ok: true, resetCount: rowCount ?? 0 };
}

export async function reconcileProxies(db: Queryable): Promise<void> {
  await db.query(
    `UPDATE proxies p SET status = 'idle', cooldown_until = NULL, updated_at = now()
     WHERE (p.status = 'cooldown' AND (p.cooldown_until IS NULL OR p.cooldown_until <= now()))
        OR (p.status = 'busy' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.proxy_id = p.id AND r.status = 'leased'))`,
  );
}

// ====================================================================== 统一采集执行器 + 智能分情况节点分配器

const AMERICAS_NEIGHBORS: Record<string, string[]> = {
  US: ['CA', 'MX'],
  CA: ['US'],
  MX: ['BR', 'AR', 'CL', 'CO', 'US', 'CA'],
  BR: ['AR', 'CL', 'CO', 'MX', 'US'],
  AR: ['BR', 'CL', 'MX', 'US'],
  CL: ['BR', 'AR', 'MX', 'US'],
  CO: ['MX', 'BR', 'US'],
};

const AMERICAS_COUNTRIES = new Set(['US', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'UY']);
const EUROPE_SITES = new Set(['GB', 'UK', 'DE', 'FR', 'IT', 'ES', 'NL', 'PL', 'SE', 'CH', 'IE', 'AT', 'BE', 'PT', 'CZ']);
const WESTERN_ECOMMERCE_SITES = new Set(['US', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'GB', 'UK', 'DE', 'FR', 'IT', 'ES', 'AU']);
const GREATER_CHINA_CODES = new Set(['CN', 'HK', 'MO', 'TW']);

function isStrictPlatform(platform: Platform): boolean {
  return platform === 'temu' || platform === 'mercadolibre' || platform === 'ebay';
}

function isRegionalProxyMatch(proxyCountry: string | null | undefined, targetSite: string): boolean {
  const c = proxyCountry ? String(proxyCountry).trim().toUpperCase() : '';
  if (!c) return false;
  if (AMERICAS_COUNTRIES.has(targetSite)) return AMERICAS_COUNTRIES.has(c);
  if (EUROPE_SITES.has(targetSite)) return EUROPE_SITES.has(c);
  return c === targetSite;
}

/**
 * 强反爬平台（Temu / 美客多 / eBay）严格区域地理围栏：
 * 当目标站点位于美洲（US/CA/MX/BR 等）或欧洲且候选池存在同大区节点时，
 * 硬排除跨大洲节点（如马来西亚/日本/新加坡/荷兰），杜绝已登录买家账号跨洲漂移触发风控。
 */
export function applyStrictGeoFence(candidates: Row[], targetSite: string, platform: Platform): Row[] {
  if (!isStrictPlatform(platform) || candidates.length === 0) return candidates;
  const site = targetSite.trim().toUpperCase();
  if (AMERICAS_COUNTRIES.has(site)) {
    const americas = candidates.filter((p) => {
      const c = p.country ? String(p.country).trim().toUpperCase() : '';
      return Boolean(c) && AMERICAS_COUNTRIES.has(c);
    });
    if (americas.length > 0) return americas;
  }
  if (EUROPE_SITES.has(site)) {
    const europe = candidates.filter((p) => {
      const c = p.country ? String(p.country).trim().toUpperCase() : '';
      return Boolean(c) && EUROPE_SITES.has(c);
    });
    if (europe.length > 0) return europe;
  }
  return candidates;
}

function scoreProxyForSituation(p: Row, targetSite: string, platform: Platform): number {
  const pCountry = p.country ? String(p.country).trim().toUpperCase() : null;
  const daily = isTodayDate(p) ? Number(p.daily_runs ?? 0) : 0;
  const health = Number(p.health_score ?? 100);
  const latency = p.latency_ms != null ? Number(p.latency_ms) : null;
  const tier = p.quality_tier ? String(p.quality_tier) : null;
  const isManualDedicated =
    p.subscription_id == null &&
    (!/127\.0\.0\.1|localhost/i.test(String(p.proxy_url || '')) || /住宅|isp|resid/i.test(String(p.label || '')));

  // 1) 地理站点亲和度：精准同国优先 -> 邻近大区兜底 -> 强烈规避港台节点访问欧美/拉美站点引发连接中断或重定向
  const strictPlatform = platform === 'temu' || platform === 'mercadolibre' || platform === 'ebay';
  let geoScore = 10;
  if (pCountry === targetSite || (targetSite === 'GB' && pCountry === 'UK') || (targetSite === 'UK' && pCountry === 'GB')) {
    geoScore = strictPlatform ? 115 : 85;
  } else if (pCountry && AMERICAS_NEIGHBORS[targetSite]?.includes(pCountry)) {
    geoScore = 44;
  } else if (pCountry && EUROPE_SITES.has(targetSite) && EUROPE_SITES.has(pCountry)) {
    geoScore = 40;
  } else if (pCountry && WESTERN_ECOMMERCE_SITES.has(targetSite) && GREATER_CHINA_CODES.has(pCountry)) {
    geoScore = -160;
  }

  // 2) 平台风控敏感度与节点品质匹配：
  //    - Temu / 美客多 / eBay：高敏反爬平台，强烈优先分配「静态独享住宅 / 原生家宽 ISP」节点；
  //    - 亚马逊 / Walmart：公开榜单对干净美区节点友好，住宅节点保持高可用兜底
  let tierScore = 0;
  if (tier === 'residential' || isManualDedicated) {
    tierScore = strictPlatform ? 55 : 25;
  } else if (tier === 'iepl') {
    tierScore = 14;
  } else if (tier === 'high_multiplier') {
    tierScore = -10;
  }

  // 3) 实测 RTT 延迟加分
  let latencyScore = 0;
  if (latency != null && latency > 0) {
    latencyScore = latency <= 200 ? 15 : latency <= 420 ? 9 : latency <= 850 ? 2 : -8;
  }

  // 4) 健康度与当日负载均衡：避免某单一平台（如 eBay）的历史限流残留永久拖垮美区节点导致 Temu 被迫跨区走东南亚 IP
  const rawErr = p.last_error ? String(p.last_error).toLowerCase() : '';
  const samePlatformErr =
    Boolean(rawErr) &&
    ((platform === 'temu' && rawErr.includes('temu')) ||
      (platform === 'ebay' && rawErr.includes('ebay')) ||
      (platform === 'walmart' && rawErr.includes('walmart')) ||
      (platform === 'amazon' && rawErr.includes('amazon')) ||
      (platform === 'mercadolibre' && (rawErr.includes('美客多') || rawErr.includes('mercado'))));
  const errPenalty = p.status === 'error' ? 42 : samePlatformErr ? 14 : 0;
  return geoScore + tierScore + latencyScore + health * 0.45 - Math.min(18, daily * 1.5) - errPenalty;
}

export async function pickProxyForTrack(
  db: Db,
  track: {
    proxy_id: number | null;
    proxy_url: string | null;
    proxy_label: string | null;
    site: string;
    platform: Platform;
    excludeProxyIds?: number[];
    ignoreSpecifiedProxy?: boolean;
  },
): Promise<{
  proxyId: number | null;
  proxyUrl: string | null;
  exitLabel: string;
  allocationMode: 'specified' | 'random_idle';
}> {
  if (track.proxy_url && !track.ignoreSpecifiedProxy) {
    return {
      proxyId: null,
      proxyUrl: track.proxy_url,
      exitLabel: track.proxy_label || '任务专属代理',
      allocationMode: 'specified',
    };
  }

  const excluded = new Set((track.excludeProxyIds ?? []).filter((id) => Number.isFinite(id)));

  return withTx(db, async (tx) => {
    await tx.query(
      `UPDATE proxies SET status = 'idle', cooldown_until = NULL, last_error = NULL
       WHERE status = 'cooldown' AND (cooldown_until IS NULL OR cooldown_until <= now())`,
    );

    if (track.proxy_id && !track.ignoreSpecifiedProxy && !excluded.has(track.proxy_id)) {
      const { rows } = await tx.query<Row>(
        `SELECT * FROM proxies WHERE id = $1 AND enabled FOR UPDATE`,
        [track.proxy_id],
      );
      const p = rows[0];
      // 若账号/任务指定的节点当前健康可用（非断连故障、非全局冷却、且未在当前平台冷却），优先固定沿用；否则自动故障转移到同区健康节点
      if (
        p &&
        p.status !== 'error' &&
        (!p.cooldown_until || new Date(p.cooldown_until).getTime() <= Date.now()) &&
        !isProxyCoolingForPlatform(p, track.platform)
      ) {
        await tx.query(`UPDATE proxies SET status = 'busy', last_used_at = now(), updated_at = now() WHERE id = $1`, [p.id]);
        return {
          proxyId: Number(p.id),
          proxyUrl: String(p.proxy_url),
          exitLabel: `${p.label} · ${p.masked_label}`,
          allocationMode: 'specified' as const,
        };
      }
    }

    const site = track.site.trim().toUpperCase();
    const excludeArr = [...excluded];
    const idleRes = await tx.query<Row>(
      `SELECT * FROM proxies
       WHERE enabled AND status = 'idle'
         AND (cooldown_until IS NULL OR cooldown_until <= now())
         AND ($1::int[] = '{}'::int[] OR NOT (id = ANY($1::int[])))
       FOR UPDATE SKIP LOCKED`,
      [excludeArr],
    );
    let rows = idleRes.rows.filter((p) => !isProxyCoolingForPlatform(p, track.platform));

    // 若强反爬平台（Temu / 美客多 / eBay）在 idle 节点里没有同大区可用节点，优先复用同大区健康的 busy 节点（如正跑 Amazon/Walmart 的美区节点），绝不轻易跳往跨洲节点
    const needRegionalBusy =
      isStrictPlatform(track.platform) &&
      (AMERICAS_COUNTRIES.has(site) || EUROPE_SITES.has(site)) &&
      !rows.some((p) => isRegionalProxyMatch(p.country, site));

    if (rows.length === 0 || needRegionalBusy) {
      const busyFallback = await tx.query<Row>(
        `SELECT * FROM proxies
         WHERE enabled
           AND status <> 'error'
           AND (cooldown_until IS NULL OR cooldown_until <= now())
           AND ($1::int[] = '{}'::int[] OR NOT (id = ANY($1::int[])))
           AND (
             (subscription_id IS NULL AND (proxy_url LIKE '%127.0.0.1%' OR proxy_url LIKE '%localhost%'))
             OR (status = 'busy' AND health_score >= 55)
           )
         ORDER BY health_score DESC, id ASC
         LIMIT 12`,
        [excludeArr],
      );
      const healthyBusy = busyFallback.rows.filter((p) => !isProxyCoolingForPlatform(p, track.platform));
      if (healthyBusy.length > 0) {
        const seenIds = new Set(rows.map((r) => Number(r.id)));
        for (const cand of healthyBusy) {
          if (!seenIds.has(Number(cand.id))) {
            rows.push(cand);
            seenIds.add(Number(cand.id));
          }
        }
      }
    }

    if (rows.length === 0) {
      // 最后兜底：若全部可用节点均已耗尽，仅在无更好选择时回退先前报错但未在当前平台冷却的节点
      const lastResort = await tx.query<Row>(
        `SELECT * FROM proxies
         WHERE enabled
           AND (cooldown_until IS NULL OR cooldown_until <= now())
           AND ($1::int[] = '{}'::int[] OR NOT (id = ANY($1::int[])))
           AND status = 'error'
         ORDER BY health_score DESC, id ASC
         LIMIT 6`,
        [excludeArr],
      );
      rows = lastResort.rows.filter((p) => !isProxyCoolingForPlatform(p, track.platform));
    }

    if (rows.length === 0) {
      return {
        proxyId: null,
        proxyUrl: null,
        exitLabel: '本机/服务器直连',
        allocationMode: 'random_idle' as const,
      };
    }

    const fencedRows = applyStrictGeoFence(rows, site, track.platform);
    const scored = fencedRows
      .map((p) => ({ p, score: scoreProxyForSituation(p, site, track.platform) }))
      .sort((a, b) => b.score - a.score);

    const topScore = scored[0]!.score;
    const topTier = scored.filter((s) => topScore - s.score <= 8).map((s) => s.p);
    const picked = topTier[Math.floor(Math.random() * topTier.length)]!;

    await tx.query(`UPDATE proxies SET status = 'busy', last_used_at = now(), updated_at = now() WHERE id = $1`, [picked.id]);
    return {
      proxyId: Number(picked.id),
      proxyUrl: String(picked.proxy_url),
      exitLabel: `${picked.label}${picked.country ? ` (${String(picked.country).trim()})` : ''}${picked.latency_ms ? ` · ${picked.latency_ms}ms` : ''}`,
      allocationMode: 'random_idle' as const,
    };
  });
}

export async function settleProxyHealth(
  db: Db,
  proxyId: number | null,
  status: string,
  errorMsg: string | null,
  cooldownMin: number,
  platform?: Platform,
): Promise<void> {
  if (!proxyId) return;
  const pInfo = await db.query<{
    proxy_url: string;
    label: string;
    subscription_id: number | null;
    platform_cooldowns: unknown;
    total_enabled: string;
    still_leased: boolean;
  }>(
    `SELECT p.proxy_url,
            p.label,
            p.subscription_id,
            p.platform_cooldowns,
            (SELECT COUNT(*)::text FROM proxies WHERE enabled = TRUE) AS total_enabled,
            EXISTS (SELECT 1 FROM runs r WHERE r.proxy_id = p.id AND r.status = 'leased') AS still_leased
     FROM proxies p WHERE p.id = $1`,
    [proxyId],
  );
  const row = pInfo.rows[0];
  if (!row) return;
  const proxyUrl = row.proxy_url ?? '';
  const proxyLabel = row.label ?? '';
  const isSubscriptionNode = row.subscription_id != null;
  const totalEnabled = Number(row.total_enabled ?? 1);
  const stillLeased = Boolean(row.still_leased);
  // 本地住宅网关 / 手动住宅代理不因为单站偶发限流被长时间锁死（仅短冷 1 分钟且健康分保底 75）
  const isManualResidential =
    !isSubscriptionNode && (/127\.0\.0\.1|localhost/i.test(proxyUrl) || /住宅|isp|resid/i.test(proxyLabel));
  const isSingleLocalGateway = !isSubscriptionNode && totalEnabled <= 1 && /127\.0\.0\.1|localhost/i.test(proxyUrl);
  const nextFreeStatus = stillLeased ? 'busy' : 'idle';
  const activeCooldowns = parseActivePlatformCooldowns(row.platform_cooldowns);

  if (status === 'succeeded' || status === 'partial') {
    if (platform) delete activeCooldowns[platform];
    await db.query(
      `UPDATE proxies SET
         status = $2,
         cooldown_until = NULL,
         platform_cooldowns = $3::jsonb,
         health_score = LEAST(100, health_score + 4),
         daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
         daily_runs_date = CURRENT_DATE,
         last_error = NULL,
         updated_at = now()
       WHERE id = $1`,
      [proxyId, nextFreeStatus, JSON.stringify(activeCooldowns)],
    );
    return;
  }

  // 真正的底层 TCP/隧道/代理连接失败才标记全局 error；单平台风控/限流仅隔离该平台，绝不误伤其他平台！
  if (isNetworkProxyFailure(errorMsg)) {
    await db.query(
      `UPDATE proxies SET
         status = 'error',
         health_score = GREATEST(15, health_score - 20),
         daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
         daily_runs_date = CURRENT_DATE,
         last_error = $2,
         updated_at = now()
       WHERE id = $1`,
      [proxyId, (errorMsg ?? '代理连接失败').slice(0, 260)],
    );
    return;
  }

  if (status === 'blocked') {
    if (isSingleLocalGateway) {
      await db.query(
        `UPDATE proxies SET
           status = $2,
           daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
           daily_runs_date = CURRENT_DATE,
           updated_at = now()
         WHERE id = $1`,
        [proxyId, nextFreeStatus],
      );
      return;
    }

    const effectiveCooldownMin = isManualResidential ? 1 : Math.min(12, Math.max(3, cooldownMin));

    if (platform) {
      const prevHits = activeCooldowns[platform]?.hits ?? 0;
      activeCooldowns[platform] = {
        until: new Date(Date.now() + effectiveCooldownMin * 60_000).toISOString(),
        error: (errorMsg || `${platform} 触发风控或验证码`).slice(0, 220),
        hits: prevHits + 1,
      };
      const floorHealth = isManualResidential ? 80 : 50;
      const penalty = isManualResidential ? 4 : 8;
      await db.query(
        `UPDATE proxies SET
           status = $2,
           platform_cooldowns = $3::jsonb,
           health_score = GREATEST($4, health_score - $5),
           daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
           daily_runs_date = CURRENT_DATE,
           updated_at = now()
         WHERE id = $1`,
        [proxyId, nextFreeStatus, JSON.stringify(activeCooldowns), floorHealth, penalty],
      );
      return;
    }

    const floorHealth = isManualResidential ? 75 : 25;
    await db.query(
      `UPDATE proxies SET
         status = 'cooldown',
         cooldown_until = now() + $2 * interval '1 minute',
         health_score = GREATEST($4, health_score - $5),
         daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
         daily_runs_date = CURRENT_DATE,
         last_error = $3,
         updated_at = now()
       WHERE id = $1`,
      [proxyId, effectiveCooldownMin, errorMsg || '触发风控或验证码', floorHealth, isManualResidential ? 8 : 20],
    );
    return;
  }

  await db.query(
    `UPDATE proxies SET
       status = $3,
       health_score = GREATEST(25, health_score - 3),
       daily_runs = CASE WHEN daily_runs_date = CURRENT_DATE THEN daily_runs + 1 ELSE 1 END,
       daily_runs_date = CURRENT_DATE,
       last_error = COALESCE($2, last_error),
       updated_at = now()
     WHERE id = $1`,
    [proxyId, errorMsg ? errorMsg.slice(0, 260) : null, nextFreeStatus],
  );
}

export async function pickAccountForTrack(
  db: Db,
  track: { account_id: number | null; platform: Platform; site: string; excludeAccountIds?: number[] },
): Promise<{
  accountId: number;
  label: string;
  profileKey: string;
  proxyId: number | null;
  proxyUrl: string | null;
  proxyLabel: string | null;
  govIntervalSec: number;
} | null> {
  const excluded = (track.excludeAccountIds ?? []).filter((id) => Number.isFinite(id));
  return withTx(db, async (tx) => {
    await tx.query(
      `UPDATE platform_accounts a SET
         status = 'idle',
         cooling_until = CASE WHEN a.status = 'cooling' THEN NULL ELSE a.cooling_until END
       WHERE (a.status = 'busy' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.account_id = a.id AND r.status = 'leased'))
          OR (a.status = 'cooling' AND (a.cooling_until IS NULL OR a.cooling_until <= now()))`,
    );

    if (track.account_id) {
      if (excluded.includes(track.account_id) || findActiveLoginSessionForAccount(track.account_id)) return null;
      const { rows } = await tx.query<Row>(
        `SELECT * FROM platform_accounts WHERE id = $1 AND enabled AND status = 'idle' FOR UPDATE`,
        [track.account_id],
      );
      const a = rows[0];
      if (!a) return null;
      await tx.query(`UPDATE platform_accounts SET status = 'busy', last_used_at = now(), updated_at = now() WHERE id = $1`, [a.id]);
      return {
        accountId: Number(a.id),
        label: String(a.label),
        profileKey: String(a.profile_key),
        proxyId: a.proxy_id != null ? Number(a.proxy_id) : null,
        proxyUrl: a.proxy_url ? String(a.proxy_url) : null,
        proxyLabel: a.proxy_label ? String(a.proxy_label) : null,
        govIntervalSec: Number(a.gov_interval_sec ?? 45),
      };
    }

    // 未指定账号时：优先挑选「已登录 + 绑定代理健康」且空闲的买家账号；跳过 needs_human / cooling 及已尝试过的账号
    const site = track.site.trim().toUpperCase();
    const { rows } = await tx.query<Row>(
      `SELECT a.*,
              (px.id IS NULL OR (px.enabled = TRUE AND px.status <> 'error')) AS bound_proxy_ok
       FROM platform_accounts a
       LEFT JOIN proxies px ON px.id = a.proxy_id
       WHERE a.platform = $1 AND a.site = $2 AND a.enabled AND a.status = 'idle'
         AND (a.login_state = 'logged_in' OR a.proxy_url IS NOT NULL OR a.proxy_id IS NOT NULL)
         AND ($3::int[] = '{}'::int[] OR NOT (a.id = ANY($3::int[])))
       ORDER BY (a.login_state = 'logged_in') DESC,
                (px.id IS NULL OR (px.enabled = TRUE AND px.status <> 'error')) DESC,
                a.last_used_at ASC NULLS FIRST,
                a.id ASC
       FOR UPDATE OF a SKIP LOCKED`,
      [track.platform, site, excluded],
    );
    const picked = rows.find((a) => !findActiveLoginSessionForAccount(Number(a.id)));
    if (!picked) return null;
    await tx.query(`UPDATE platform_accounts SET status = 'busy', last_used_at = now(), updated_at = now() WHERE id = $1`, [picked.id]);
    return {
      accountId: Number(picked.id),
      label: String(picked.label),
      profileKey: String(picked.profile_key),
      proxyId: picked.proxy_id != null ? Number(picked.proxy_id) : null,
      proxyUrl: picked.proxy_url ? String(picked.proxy_url) : null,
      proxyLabel: picked.proxy_label ? String(picked.proxy_label) : null,
      govIntervalSec: Number(picked.gov_interval_sec ?? 45),
    };
  });
}

export async function settleAccountStatus(
  db: Db,
  accountId: number | null,
  status: string,
  errorMsg: string | null,
  cfg: StoredScraperConfig,
  detectedGate: { gateType: GateType; triggerUrl: string } | null,
): Promise<void> {
  if (!accountId) return;

  if (status === 'succeeded' || status === 'partial') {
    await db.query(
      `UPDATE platform_accounts SET
         status = 'idle',
         cooling_until = NULL,
         ok_streak = ok_streak + 1,
         gov_interval_sec = CASE
           WHEN $2 AND ok_streak + 1 >= 2 THEN GREATEST($3, ROUND(gov_interval_sec * 0.85)::int)
           ELSE gov_interval_sec
         END,
         last_gate = NULL,
         last_gate_url = NULL,
         last_error = NULL,
         updated_at = now()
       WHERE id = $1`,
      [accountId, cfg.governorEnabled, cfg.paceFloorSec],
    );
    return;
  }

  if (status === 'blocked') {
    const gateType: GateType =
      detectedGate?.gateType ??
      (/the system is busy|系统繁忙/i.test(errorMsg || '')
        ? 'system_busy'
        : /503|临时限流|error page \| ebay/i.test(errorMsg || '')
          ? 'rate_limit'
          : /要求登录|请登录|login\.html|\/lgz\/login|signin\.ebay|account\/login|\/ap\/signin/i.test(errorMsg || '')
            ? 'login'
            : 'verify');

    const expiredHint = gateType === 'login';
    const isSoftThrottle = gateType === 'system_busy' || gateType === 'rate_limit';
    const nextStatus = isSoftThrottle ? 'cooling' : 'needs_human';

    await db.query(
      `UPDATE platform_accounts SET
         status = $2,
         login_state = CASE WHEN $3 THEN 'expired' ELSE login_state END,
         ok_streak = 0,
         verify_count = verify_count + 1,
         gov_interval_sec = LEAST($4, GREATEST($5, ROUND(GREATEST(gov_interval_sec, $5) * 1.65)::int)),
         cooling_until = CASE
           WHEN $2 = 'cooling' THEN now() + LEAST($4, GREATEST($5, ROUND(GREATEST(gov_interval_sec, $5) * 1.65)::int)) * interval '1 second'
           ELSE NULL
         END,
         last_gate = $6,
         last_gate_url = COALESCE($7, last_gate_url),
         last_error = COALESCE($8, last_error),
         updated_at = now()
       WHERE id = $1`,
      [
        accountId,
        nextStatus,
        expiredHint,
        cfg.paceCeilSec,
        cfg.paceStartSec,
        gateType,
        detectedGate?.triggerUrl?.slice(0, 800) ?? null,
        errorMsg ? errorMsg.slice(0, 240) : '触发风控或验证拦截',
      ],
    );
    return;
  }

  await db.query(
    `UPDATE platform_accounts SET
       status = 'idle',
       last_error = COALESCE($2, last_error),
       updated_at = now()
     WHERE id = $1`,
    [accountId, errorMsg ? errorMsg.slice(0, 240) : null],
  );
}

/**
 * 使用内置反指纹引擎（Patchright）或商业抓取 API 执行单个任务的完整采集并一次性事务落库。
 */
export async function executeTrackRun(
  db: Db,
  opts: { trackId: number; triggerSource: 'manual' | 'schedule' | 'batch'; timeZone: string; silentBackground?: boolean },
): Promise<{ ok: boolean; runId: string | null; status: string; accepted: number; message: string | null }> {
  await ensureRunnable(db,opts.trackId);
  ensureLocal(db);
  if (runningTrackIds.has(opts.trackId)) {
    return { ok: false, runId: null, status: 'leased', accepted: 0, message: '该任务已在执行中' };
  }

  const [scraperCfg, settings, trRes] = await Promise.all([
    loadScraperConfig(db),
    getSettings(db),
    db.query<{
      id: number;
      platform: Platform;
      site: string;
      name: string;
      url: string;
      target_count: number;
      max_pages: number;
      account_id: number | null;
      proxy_id: number | null;
      proxy_url: string | null;
      proxy_label: string | null;
    }>(
      `SELECT id, platform, site, name, url, target_count, max_pages, account_id, proxy_id, proxy_url, proxy_label
       FROM tracks WHERE id = $1 AND archived_at IS NULL AND weekly_executor IS NULL`,
      [opts.trackId],
    ),
  ]);

  const track = trRes.rows[0];
  if (!track) throw notFound('任务不存在');

  const alreadyLeased = await db.query(`SELECT id FROM runs WHERE track_id = $1 AND status = 'leased' LIMIT 1`, [track.id]);
  if (alreadyLeased.rows[0]) {
    return { ok: false, runId: null, status: 'leased', accepted: 0, message: '该任务已有正在执行的运行记录' };
  }

  runningTrackIds.add(track.id);
  activePlatforms.add(track.platform);
  let accountId: number | null = null;
  let proxyId: number | null = null;
  let runId: string | null = null;
  let lockedProfileKey: string | null = null;

  try {
    const site = track.site.trim().toUpperCase();
    const useCommercial = scraperCfg.engine === 'commercial_api';
    let pickedAccount = useCommercial ? null : await pickAccountForTrack(db, track);
    accountId = pickedAccount?.accountId ?? null;

    // 若绑定/匹配了平台买家账号且任务自身未强行覆盖代理，优先沿用该账号绑定的固定代理（防串 IP 掉线）
    const proxySpecForRun = {
      proxy_id: track.proxy_id ?? pickedAccount?.proxyId ?? null,
      proxy_url: track.proxy_url ?? pickedAccount?.proxyUrl ?? null,
      proxy_label: track.proxy_label ?? pickedAccount?.proxyLabel ?? null,
      site: track.site,
      platform: track.platform,
    };

    let pickedProxy = useCommercial
      ? {
          proxyId: null,
          proxyUrl: null,
          exitLabel: `商业API (${scraperCfg.apiProvider}) · ${site}`,
          allocationMode: 'random_idle' as const,
        }
      : await pickProxyForTrack(db, proxySpecForRun);
    proxyId = pickedProxy.proxyId;

    const buildEngineDisplay = () =>
      useCommercial
        ? `商业API · ${scraperCfg.apiProvider}`
        : pickedAccount
          ? `账号「${pickedAccount.label}」· ${pickedProxy.exitLabel}`
          : `反指纹内核 · ${pickedProxy.exitLabel}`;

    const engineDisplay = buildEngineDisplay();

    const rates = await loadRates(db);
    const initialProgress = JSON.stringify({
      state: 'opening',
      page: 1,
      scrolls: 0,
      observed: 0,
      message: '正在启动采集环境与代理通道…',
      interactiveSessionId: null,
      waitUntil: null,
      recentItems: [],
    });

    const ins = await db.query<{ id: string }>(
      `INSERT INTO runs (
         track_id, platform, site, status, account_id, proxy_id, target_count,
         allocation_mode, bit_profile_name, exit_ip, progress, lease_expires_at
       )
       SELECT $1, $2, $3, 'leased', $4, $5, $6, $7, $8, $9, $10::jsonb, now() + $11 * interval '1 second'
       FROM tracks t WHERE t.id=$1 AND t.weekly_executor IS NULL AND t.archived_at IS NULL
       AND t.platform=$2 AND t.site=$3 AND ${legacyAllowedSql('t', '$12')} FOR UPDATE
       RETURNING id`,
      [
        track.id,
        track.platform,
        site,
        accountId,
        proxyId,
        track.target_count,
        pickedAccount ? 'specified' : pickedProxy.allocationMode,
        engineDisplay.slice(0, 120),
        pickedProxy.exitLabel.slice(0, 160),
        initialProgress,
        Math.max(180, scraperCfg.timeoutSec + (scraperCfg.manualIntervention ? scraperCfg.manualTimeoutSec : 0) + 60),
        pausedKeys(policy(db)),
      ],
    );
    if (!ins.rows[0]) throw badRequest('任务配置已变更');
    runId = ins.rows[0].id;

    const isCancelled = async () => {
      const { rows } = await db.query<{ cancel_requested: boolean; status: string }>(
        'SELECT cancel_requested, status FROM runs WHERE id = $1',
        [runId],
      );
      return !rows[0] || rows[0].status !== 'leased' || Boolean(rows[0].cancel_requested);
    };

    const flushedRank = new Map<string, number>();
    const onBatch: NonNullable<Parameters<typeof runPatchrightScrape>[0]['onBatch']> = async (batch) => {
      if (!runId || batch.items.length === 0) return;
      const batchRank = OBSERVATION_SOURCE_PRIORITY[batch.source] ?? 1;
      const freshOnly = batch.items.filter((it) => (flushedRank.get(it.externalId) ?? 0) < batchRank);
      if (freshOnly.length === 0) return;
      await ingestBatch(
        db,
        {
          runId,
          platform: track.platform,
          site,
          source: batch.source,
          pageUrl: batch.pageUrl || track.url,
          capturedAt: new Date().toISOString(),
          items: freshOnly,
        },
        {
          nodeId: 0,
          rates,
          timeZone: opts.timeZone,
          passiveEnabled: false,
        },
      );
      for (const it of freshOnly) flushedRank.set(it.externalId, batchRank);
    };

    let lastPage = 1;
    let lastObserved = 0;
    let lastRecentItems: ScrapeProgressPayload['recentItems'] = [];

    const onProgress = async (info: ScrapeProgressPayload) => {
      lastPage = Math.max(lastPage, info.page);
      lastObserved = Math.max(lastObserved, info.observed);
      if (info.recentItems.length > 0) lastRecentItems = info.recentItems;
      await db.query(
        `UPDATE runs SET heartbeat_at = now(), pages = GREATEST(pages, $2), observed_count = GREATEST(observed_count, $3),
           progress = $4::jsonb
         WHERE id = $1 AND status = 'leased'`,
        [
          runId,
          info.page,
          info.observed,
          JSON.stringify({
            state: info.state,
            page: info.page,
            scrolls: info.scrolls,
            observed: info.observed,
            message: info.message,
            interactiveSessionId: null,
            waitUntil: null,
            recentItems: info.recentItems,
          }),
        ],
      );
    };

    const onManualWait = async (info: { sessionId: string; message: string; waitUntil: string }) => {
      await db.query(
        `UPDATE runs SET
           heartbeat_at = now(),
           lease_expires_at = GREATEST(lease_expires_at, $2::timestamptz + interval '90 seconds'),
           progress = $3::jsonb
         WHERE id = $1 AND status = 'leased'`,
        [
          runId,
          info.waitUntil,
          JSON.stringify({
            state: 'blocked',
            page: lastPage,
            scrolls: 0,
            observed: lastObserved,
            message: info.message,
            interactiveSessionId: info.sessionId,
            waitUntil: info.waitUntil,
            recentItems: lastRecentItems,
          }),
        ],
      );
      await logEvent(db, {
        level: 'warn',
        kind: 'run.manual_wait',
        actor: 'scraper',
        message: `任务「${track.name}」等待人工过验证/登录：${info.message}`,
        detail: { runId, trackId: track.id, sessionId: info.sessionId },
      }).catch(() => undefined);
    };

    let detectedGate: { gateType: GateType; triggerUrl: string } | null = null;

    const onGateDetected: NonNullable<Parameters<typeof runPatchrightScrape>[0]['onGateDetected']> = async (gate) => {
      const gateType = classifyGateType(gate.triggerUrl, gate.pageTitle, gate.htmlSnippet, gate.message);
      detectedGate = { gateType, triggerUrl: gate.triggerUrl };
      await recordGateEvent(db, {
        runId,
        trackId: track.id,
        trackName: track.name,
        accountId,
        accountLabel: pickedAccount?.label ?? null,
        platform: track.platform,
        site,
        gateType,
        triggerUrl: gate.triggerUrl,
        pageTitle: gate.pageTitle,
        message: gate.message,
        jpegBuffer: gate.jpegBuffer,
        webhookUrl: scraperCfg.gateWebhookUrl,
      }).catch(() => undefined);
    };

    const onManualResumed = async (info: { page: number; observed: number }) => {
      detectedGate = null;
      lastPage = Math.max(lastPage, info.page);
      lastObserved = Math.max(lastObserved, info.observed);
      await db.query(
        `UPDATE runs SET heartbeat_at = now(), progress = $2::jsonb WHERE id = $1 AND status = 'leased'`,
        [
          runId,
          JSON.stringify({
            state: 'collecting',
            page: lastPage,
            scrolls: 0,
            observed: lastObserved,
            message: '人工验证已完成，正在继续抓取商品…',
            interactiveSessionId: null,
            waitUntil: null,
            recentItems: lastRecentItems,
          }),
        ],
      );
      await markGateEventsResolved(db, { runId, accountId });
      if (accountId) {
        await db
          .query(
            `UPDATE platform_accounts SET
               login_state = 'logged_in',
               last_login_at = COALESCE(last_login_at, now()),
               last_gate = NULL,
               last_gate_url = NULL,
               last_error = NULL,
               updated_at = now()
             WHERE id = $1`,
            [accountId],
          )
          .catch(() => undefined);
      }
    };

    let result!: Awaited<ReturnType<typeof runPatchrightScrape>>;
    if (useCommercial) {
      result = await runCommercialApiScrape({
        platform: track.platform,
        site,
        url: track.url,
        targetCount: track.target_count,
        maxPages: track.max_pages,
        riskKeywords: settings.collector.riskKeywords,
        config: scraperCfg,
        isCancelled,
        onProgress,
        onBatch,
      });
    } else {
      const triedProxyIds: number[] = [];
      const triedAccountIds: number[] = [];
      const maxIpAttempts = 2;

      for (let ipAttempt = 0; ipAttempt < maxIpAttempts; ipAttempt++) {
        if (ipAttempt > 0) {
          if (lockedProfileKey) {
            activeProfileKeys.delete(lockedProfileKey);
            lockedProfileKey = null;
          }

          let rotatedAccount = false;
          if (isStrictPlatform(track.platform) && pickedAccount && !track.account_id) {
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
                scraperCfg,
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
          detectedGate = null;

          await db
            .query(
              `UPDATE runs SET account_id = $2, proxy_id = $3, bit_profile_name = $4, exit_ip = $5 WHERE id = $1`,
              [runId, accountId, proxyId, buildEngineDisplay().slice(0, 120), pickedProxy.exitLabel.slice(0, 160)],
            )
            .catch(() => undefined);
        }

        const baseProfileKey = pickedAccount ? pickedAccount.profileKey : `${track.platform}-${site}-${proxyId ?? 'direct'}`;
        const profileCollision = activeProfileKeys.has(baseProfileKey);
        const effectiveProfileKey = profileCollision ? `${baseProfileKey}-run-${track.id}-${Date.now()}` : baseProfileKey;
        if (!profileCollision) {
          activeProfileKeys.add(baseProfileKey);
          lockedProfileKey = baseProfileKey;
        }

        const baseCfg = pickedAccount ? { ...scraperCfg, persistProfile: true } : scraperCfg;
        const effectiveCfg = {
          ...baseCfg,
          persistProfile: profileCollision ? false : baseCfg.persistProfile,
          ...(opts.triggerSource === 'batch' ? { manualIntervention: false } : {}),
        };

        result = await runPatchrightScrape({
          db,
          platform: track.platform,
          site,
          url: track.url,
          targetCount: track.target_count,
          maxPages: track.max_pages,
          riskKeywords: settings.collector.riskKeywords,
          pacing: settings.collector.pacing,
          proxyUrl: pickedProxy.proxyUrl,
          profileKey: effectiveProfileKey,
          config: effectiveCfg,
          runId,
          trackName: track.name,
          accountId,
          accountLabel: pickedAccount?.label ?? null,
          backgroundWindow: opts.silentBackground ?? opts.triggerSource === 'batch',
          isCancelled,
          onProgress,
          onBatch,
          onManualWait,
          onManualResumed,
          onGateDetected,
        });

        const isTransientIpFailure =
          result.reason !== 'aborted' &&
          result.items.length === 0 &&
          !(await isCancelled().catch(() => false)) &&
          (Boolean(result.transientIpBlock) || isNetworkProxyFailure(result.message));

        if (isTransientIpFailure && ipAttempt + 1 < maxIpAttempts) {
          if (proxyId != null) {
            triedProxyIds.push(proxyId);
            await settleProxyHealth(
              db,
              proxyId,
              isNetworkProxyFailure(result.message) ? 'failed' : 'blocked',
              result.message || '出口节点断连或触发限流，已自动换 IP',
              Math.min(25, settings.collector.pacing.blockedCooldownMin ?? 25),
              track.platform,
            ).catch(() => undefined);
            proxyId = null;
          }
          continue;
        }
        break;
      }
    }

    if (useCommercial && result.reason === 'blocked') {
      const gateType = classifyGateType(track.url, '', '', result.message || '商业API返回风控拦截');
      detectedGate = { gateType, triggerUrl: track.url };
      await recordGateEvent(db, {
        runId,
        trackId: track.id,
        trackName: track.name,
        accountId: null,
        accountLabel: null,
        platform: track.platform,
        site,
        gateType,
        triggerUrl: track.url,
        pageTitle: null,
        message: result.message || '商业API返回风控拦截',
        jpegBuffer: null,
        webhookUrl: scraperCfg.gateWebhookUrl,
      }).catch(() => undefined);
    }

    const remainingItems = result.items.filter((it) => !flushedRank.has(it.externalId));
    const written = await completeScrapeRun(
      db,
      {
        runId,
        trackId: track.id,
        platform: track.platform,
        site,
        source: result.source,
        pageUrl: track.url,
        pages: result.pages,
        reason: result.reason,
        message: result.message,
        items: remainingItems,
      },
      opts.timeZone,
    );

    await settleProxyHealth(
      db,
      proxyId,
      written.status,
      result.message,
      settings.collector.pacing.blockedCooldownMin ?? 45,
      track.platform,
    );
    await settleAccountStatus(db, accountId, written.status, result.message, scraperCfg, detectedGate);
    return {
      ok: written.status === 'succeeded' || written.status === 'partial',
      runId,
      status: written.status,
      accepted: written.accepted,
      message: result.message,
    };
  } catch (err) {
    const msg = (err as Error).message;
    if (runId) {
      await completeScrapeRun(
        db,
        {
          runId,
          trackId: track.id,
          platform: track.platform,
          site: track.site.trim().toUpperCase(),
          pageUrl: track.url,
          pages: 0,
          reason: 'error',
          message: msg.slice(0, 500),
          items: [],
        },
        opts.timeZone,
      ).catch(() => undefined);
    }
    await settleProxyHealth(
      db,
      proxyId,
      'failed',
      msg.slice(0, 300),
      settings.collector.pacing.blockedCooldownMin ?? 45,
      track.platform,
    ).catch(() => undefined);
    await settleAccountStatus(db, accountId, 'failed', msg.slice(0, 240), scraperCfg, null).catch(() => undefined);
    await logEvent(db, {
      level: 'warn',
      kind: 'scraper.error',
      actor: 'scraper',
      message: `任务「${track.name}」执行失败：${msg.slice(0, 200)}`,
    }).catch(() => undefined);
    return { ok: false, runId, status: 'failed', accepted: 0, message: msg };
  } finally {
    if (lockedProfileKey) activeProfileKeys.delete(lockedProfileKey);
    activePlatforms.delete(track.platform);
    runningTrackIds.delete(track.id);
  }
}

// ====================================================================== 智能跨平台交错批量队列 + 自适应调速器（Governor）+ 风控熔断保护

interface QueuedBatchItem {
  id: number;
  platform: Platform;
  name: string;
}

interface PlatformGovernorState {
  intervalSec: number;
  okStreak: number;
  runCounter: number;
  consecutiveBlocks: number;
  extraRestSec: number;
}

const platformGovernors = new Map<Platform, PlatformGovernorState>();

function defaultPlatformBaseSec(platform: Platform, cfg: StoredScraperConfig): { start: number; floor: number; ceil: number } {
  // 亚马逊公开畅销榜 / Walmart 公开分类风控宽松，默认起步更轻快；Temu / 美客多 / eBay 采用完整调速起步间隔
  if (platform === 'amazon' || platform === 'walmart') {
    return {
      start: Math.max(6, Math.min(cfg.paceStartSec, 14)),
      floor: Math.max(4, Math.min(cfg.paceFloorSec, 8)),
      ceil: cfg.paceCeilSec,
    };
  }
  return {
    start: cfg.paceStartSec,
    floor: cfg.paceFloorSec,
    ceil: cfg.paceCeilSec,
  };
}

function getOrInitPlatformGovernor(platform: Platform, cfg: StoredScraperConfig): PlatformGovernorState {
  const existing = platformGovernors.get(platform);
  if (existing) return existing;
  const bounds = defaultPlatformBaseSec(platform, cfg);
  const created: PlatformGovernorState = {
    intervalSec: bounds.start,
    okStreak: 0,
    runCounter: 0,
    consecutiveBlocks: 0,
    extraRestSec: 0,
  };
  platformGovernors.set(platform, created);
  return created;
}

export function recordGovernorOutcome(platform: Platform, status: string, cfg: StoredScraperConfig): void {
  const g = getOrInitPlatformGovernor(platform, cfg);
  const bounds = defaultPlatformBaseSec(platform, cfg);

  if (status === 'succeeded' || status === 'partial') {
    g.okStreak += 1;
    g.runCounter += 1;
    g.consecutiveBlocks = 0;
    if (cfg.governorEnabled && g.okStreak >= 2) {
      g.intervalSec = Math.max(bounds.floor, Math.round(g.intervalSec * 0.85));
    }
    if (cfg.governorEnabled && cfg.restAfterRuns > 0 && g.runCounter % cfg.restAfterRuns === 0) {
      g.extraRestSec = 10 + Math.floor(Math.random() * 14);
    } else {
      g.extraRestSec = 0;
    }
  } else if (status === 'blocked') {
    g.okStreak = 0;
    g.consecutiveBlocks += 1;
    g.intervalSec = Math.min(bounds.ceil, Math.round(Math.max(g.intervalSec, bounds.start) * 1.65));
    g.extraRestSec = 12;
  }
}

export function computeGovernorWaitMs(platform: Platform, cfg: StoredScraperConfig): number {
  if (!cfg.governorEnabled) return 2600;
  const g = getOrInitPlatformGovernor(platform, cfg);
  const baseSec = g.intervalSec + g.extraRestSec;
  g.extraRestSec = 0;
  const jitter = 0.84 + Math.random() * 0.32;
  return Math.max(2600, Math.round(baseSec * jitter * 1000));
}

async function hasRemainingIdleSlotForPlatform(db: Queryable, platform: Platform): Promise<boolean> {
  const { rows } = await db.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM platform_accounts
     WHERE platform = $1 AND enabled AND status = 'idle'
       AND (login_state = 'logged_in' OR proxy_url IS NOT NULL OR proxy_id IS NOT NULL)`,
    [platform],
  );
  return Number(rows[0]?.cnt ?? 0) > 0;
}

const batchState = {
  running: false,
  cancelRequested: false,
  silentBackground: true,
  queue: [] as QueuedBatchItem[],
  pausedQueue: [] as QueuedBatchItem[],
  activeBatchIds: new Set<number>(),
  coolingWaitUntilMs: null as number | null,
  totalEnqueued: 0,
  completedCount: 0,
  succeededCount: 0,
  blockedCount: 0,
  failedCount: 0,
  acceptedItems: 0,
  startedAt: null as string | null,
};

export function getBatchQueueStatus(): BatchQueueStatus {
  const remoteStatus = getHubRemoteBatchStatus();
  if (remoteStatus.running || (remoteStatus.totalEnqueued > 0 && !batchState.running && batchState.totalEnqueued === 0)) {
    return remoteStatus;
  }
  const now = Date.now();
  const coolingWaitSec =
    batchState.coolingWaitUntilMs && batchState.coolingWaitUntilMs > now
      ? Math.ceil((batchState.coolingWaitUntilMs - now) / 1000)
      : null;
  return {
    running: batchState.running || batchState.activeBatchIds.size > 0,
    queuedCount: batchState.queue.length,
    activeCount: batchState.activeBatchIds.size,
    totalEnqueued: batchState.totalEnqueued,
    completedCount: batchState.completedCount,
    succeededCount: batchState.succeededCount,
    blockedCount: batchState.blockedCount,
    failedCount: batchState.failedCount,
    acceptedItems: batchState.acceptedItems,
    startedAt: batchState.startedAt,
    pausedCount: batchState.pausedQueue.length,
    pausedPlatforms: [...new Set(batchState.pausedQueue.map((q) => q.platform))],
    coolingWaitSec,
  };
}

export async function cancelBatchTrackRuns(db: Db): Promise<BatchQueueStatus> {
  await cancelRemoteBatchTracks(db);
  batchState.cancelRequested = true;
  batchState.queue = [];
  batchState.coolingWaitUntilMs = null;
  const activeIds = [...batchState.activeBatchIds];
  if (activeIds.length > 0) {
    await db.query(`UPDATE runs SET cancel_requested = TRUE WHERE track_id = ANY($1::int[]) AND status = 'leased'`, [activeIds]);
  }
  batchState.running = false;
  return getBatchQueueStatus();
}

export async function resumePausedBatchRuns(
  db: Db,
  opts: { platform?: Platform; timeZone: string },
): Promise<{ resumed: number; status: BatchQueueStatus }> {
  const cfgCheck = await loadScraperConfig(db);
  if (cfgCheck.engine === 'remote_worker') {
    ensureLegacyWorker(db);
    return resumeRemotePausedTracks(opts.platform);
  }
  ensureLocal(db);
  const toResume = opts.platform
    ? batchState.pausedQueue.filter((item) => item.platform === opts.platform)
    : [...batchState.pausedQueue];

  if (toResume.length === 0) {
    return { resumed: 0, status: getBatchQueueStatus() };
  }

  batchState.pausedQueue = opts.platform
    ? batchState.pausedQueue.filter((item) => item.platform !== opts.platform)
    : [];

  const cfg = await loadScraperConfig(db);
  for (const p of new Set(toResume.map((i) => i.platform))) {
    const g = getOrInitPlatformGovernor(p, cfg);
    g.consecutiveBlocks = 0;
    g.intervalSec = defaultPlatformBaseSec(p, cfg).start;
  }

  // 自动恢复已过冷却期的同平台槽位
  await db
    .query(
      `UPDATE platform_accounts
       SET status = 'idle', cooling_until = NULL, updated_at = now()
       WHERE status = 'cooling' AND ($1::text IS NULL OR platform = $1)`,
      [opts.platform ?? null],
    )
    .catch(() => undefined);

  const existingIds = new Set<number>([
    ...batchState.queue.map((q) => q.id),
    ...batchState.activeBatchIds,
    ...runningTrackIds,
  ]);
  const deduped = interleaveByPlatform(toResume.filter((r) => !existingIds.has(r.id)));

  if (!batchState.running && batchState.activeBatchIds.size === 0 && batchState.queue.length === 0) {
    batchState.startedAt = batchState.startedAt ?? new Date().toISOString();
  }
  batchState.cancelRequested = false;
  batchState.queue.push(...deduped);
  batchState.totalEnqueued += deduped.length;

  if (deduped.length > 0 && !batchState.running) {
    batchState.running = true;
    void drainBatchQueue(db, opts.timeZone);
  }

  return { resumed: deduped.length, status: getBatchQueueStatus() };
}

export function interleaveByPlatform(items: QueuedBatchItem[]): QueuedBatchItem[] {
  const order: Platform[] = ['amazon', 'walmart', 'ebay', 'mercadolibre', 'temu'];
  const buckets = new Map<Platform, QueuedBatchItem[]>();
  for (const p of order) buckets.set(p, []);
  for (const item of items) {
    const arr = buckets.get(item.platform) ?? [];
    arr.push(item);
    buckets.set(item.platform, arr);
  }
  const out: QueuedBatchItem[] = [];
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (const p of order) {
      const arr = buckets.get(p);
      if (arr && arr.length > 0) {
        out.push(arr.shift()!);
        if (arr.length > 0) remaining = true;
      }
    }
  }
  return out;
}

export async function enqueueBatchTrackRuns(
  db: Db,
  input: BatchRunRequest,
  timeZone: string,
): Promise<{ enqueued: number; status: BatchQueueStatus }> {
  const curCfg = await loadScraperConfig(db);
  if (curCfg.engine === 'remote_worker') {
    return enqueueRemoteBatchTracks(db, input);
  }
  ensureLocal(db);
  const conds: string[] = ['t.weekly_executor IS NULL', 't.archived_at IS NULL', 't.enabled = TRUE'];
  const params: unknown[] = [pausedKeys(policy(db))];
  conds.push(legacyAllowedSql('t','$1'));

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

  const existingSet = new Set<number>([
    ...batchState.queue.map((q) => q.id),
    ...batchState.activeBatchIds,
    ...runningTrackIds,
  ]);
  const freshIds = new Set(rows.map((r) => r.id));
  // 若用户手动重新发起批量抓取，自动将对应任务从已挂起池移回正常队列
  batchState.pausedQueue = batchState.pausedQueue.filter((p) => !freshIds.has(p.id));
  const freshItems = interleaveByPlatform(rows.filter((r) => !existingSet.has(r.id)));

  if (!batchState.running && batchState.activeBatchIds.size === 0) {
    batchState.totalEnqueued = 0;
    batchState.completedCount = 0;
    batchState.succeededCount = 0;
    batchState.blockedCount = 0;
    batchState.failedCount = 0;
    batchState.acceptedItems = 0;
    batchState.startedAt = freshItems.length > 0 ? new Date().toISOString() : null;
  }

  batchState.cancelRequested = false;
  batchState.silentBackground = input.silentBackground ?? true;
  batchState.queue.push(...freshItems);
  batchState.totalEnqueued += freshItems.length;

  if (freshItems.length > 0 && !batchState.running) {
    batchState.running = true;
    void drainBatchQueue(db, timeZone);
  }

  return { enqueued: freshItems.length, status: getBatchQueueStatus() };
}

async function drainBatchQueue(db: Db, timeZone: string): Promise<void> {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const lastPlatformEnd = new Map<Platform, number>();
  const nextPlatformWaitMs = new Map<Platform, number>();

  const waitResponsive = async (ms: number) => {
    const until = Date.now() + ms;
    batchState.coolingWaitUntilMs = Math.max(batchState.coolingWaitUntilMs ?? 0, until);
    while (!batchState.cancelRequested && Date.now() < until) {
      await sleep(Math.min(1000, until - Date.now()));
    }
    if ((batchState.coolingWaitUntilMs ?? 0) <= Date.now()) {
      batchState.coolingWaitUntilMs = null;
    }
  };

  const runWorker = async () => {
    while (!batchState.cancelRequested) {
      if (batchState.queue.length === 0) break;

      const now = Date.now();
      // 优先挑选「同平台未在跑」且「已过调速器间隔」的其他平台任务，充分利用跨平台交错不空等
      let idx = batchState.queue.findIndex((item) => {
        if (activePlatforms.has(item.platform) || runningTrackIds.has(item.id)) return false;
        const prevEnd = lastPlatformEnd.get(item.platform) ?? 0;
        const reqWait = nextPlatformWaitMs.get(item.platform) ?? 0;
        return prevEnd === 0 || now - prevEnd >= reqWait;
      });

      if (idx < 0) {
        // 其次挑选同平台未在跑的任务（进入自适应调速等待）
        idx = batchState.queue.findIndex((item) => !activePlatforms.has(item.platform) && !runningTrackIds.has(item.id));
      }

      if (idx < 0) {
        if (batchState.activeBatchIds.size > 0) {
          await sleep(1200);
          continue;
        }
        idx = 0;
      }

      const [nextItem] = batchState.queue.splice(idx, 1);
      if (!nextItem) break;

      const liveCfg = await loadScraperConfig(db);
      const prevEnd = lastPlatformEnd.get(nextItem.platform) ?? 0;
      const requiredGapMs = prevEnd > 0 ? (nextPlatformWaitMs.get(nextItem.platform) ?? 2600) : 0;
      const elapsed = Date.now() - prevEnd;
      if (prevEnd > 0 && elapsed < requiredGapMs) {
        await waitResponsive(requiredGapMs - elapsed);
      }
      if (batchState.cancelRequested) break;

      batchState.activeBatchIds.add(nextItem.id);
      try {
        const res = await executeTrackRun(db, {
          trackId: nextItem.id,
          triggerSource: 'batch',
          timeZone,
          silentBackground: batchState.silentBackground,
        });
        batchState.completedCount += 1;
        batchState.acceptedItems += Math.max(0, res.accepted || 0);
        recordGovernorOutcome(nextItem.platform, res.status, liveCfg);
        nextPlatformWaitMs.set(nextItem.platform, computeGovernorWaitMs(nextItem.platform, liveCfg));

        if (res.status === 'succeeded' || res.status === 'partial') {
          batchState.succeededCount += 1;
        } else if (res.status === 'blocked') {
          batchState.blockedCount += 1;
          // 风控熔断保护（Circuit Breaker）：若开启熔断，且该平台无剩余空闲健康槽位（或已连续 2 次触发拦截），自动挂起同平台剩余排队任务
          if (liveCfg.circuitBreakOnGate) {
            const gov = getOrInitPlatformGovernor(nextItem.platform, liveCfg);
            const hasOtherSlot = await hasRemainingIdleSlotForPlatform(db, nextItem.platform).catch(() => false);
            if (!hasOtherSlot || gov.consecutiveBlocks >= 2) {
              const remainSamePlat = batchState.queue.filter((q) => q.platform === nextItem.platform);
              if (remainSamePlat.length > 0) {
                batchState.queue = batchState.queue.filter((q) => q.platform !== nextItem.platform);
                const pausedIds = new Set(batchState.pausedQueue.map((p) => p.id));
                let moved = 0;
                for (const item of remainSamePlat) {
                  if (!pausedIds.has(item.id)) {
                    batchState.pausedQueue.push(item);
                    pausedIds.add(item.id);
                    moved++;
                  }
                }
                batchState.totalEnqueued = Math.max(batchState.completedCount, batchState.totalEnqueued - moved);
                await logEvent(db, {
                  level: 'warn',
                  kind: 'scraper.circuit_break',
                  actor: 'governor',
                  message: `风控熔断保护：${nextItem.platform.toUpperCase()} 触发登录/验证拦截，已自动挂起剩余 ${moved} 个同平台排队任务（过完验证或补入 Cookie 后可一键恢复续跑）`,
                }).catch(() => undefined);
              }
            }
          }
        } else {
          batchState.failedCount += 1;
        }
      } catch {
        batchState.completedCount += 1;
        batchState.failedCount += 1;
      } finally {
        lastPlatformEnd.set(nextItem.platform, Date.now());
        batchState.activeBatchIds.delete(nextItem.id);
      }
    }
  };

  try {
    const cfg = await loadScraperConfig(db);
    const workerCount = Math.max(1, Math.min(2, cfg.maxConcurrency || 2));
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  } finally {
    batchState.coolingWaitUntilMs = null;
    batchState.running = false;
  }
}

/** 后台定时排程器：当 engine 为 patchright 或 commercial_api 且 autoSchedule 开启时，按并发上限拉起过期任务。 */
export async function scheduleDueScraperTracks(db: Db, timeZone: string): Promise<number> {
  const cfg = await loadScraperConfig(db);
  if (!cfg.autoSchedule || cfg.engine === 'remote_worker') return 0;

  const activeCount = runningTrackIds.size;
  const slots = Math.max(0, cfg.maxConcurrency - activeCount);
  if (slots <= 0) return 0;

  const { rows } = await db.query<{ id: number }>(
    `SELECT t.id FROM tracks t
     WHERE t.weekly_executor IS NULL AND ${legacyAllowedSql('t','$2')} AND t.enabled AND t.archived_at IS NULL AND t.next_due_at <= now()
       AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.track_id = t.id AND r.status = 'leased')
     ORDER BY t.priority DESC, t.next_due_at ASC, t.id
     LIMIT $1`,
    [slots,pausedKeys(policy(db))],
  );

  let launched = 0;
  for (const r of rows) {
    if (runningTrackIds.has(r.id)) continue;
    launched++;
    void executeTrackRun(db, { trackId: r.id, triggerSource: 'schedule', timeZone });
  }
  return launched;
}

/** 看板「测试当前采集引擎」：实测内置 Patchright 启动（含代理池校验）或商业 API 拉取解析。 */
export async function testScraperEngine(db: Db, req: ScraperTestRequest): Promise<ScraperTestResponse> {
  const saved = await loadScraperConfig(db);
  const cfg = req.draft ? mergeScraperConfig(saved, req.draft) : saved;
  const t0 = Date.now();

  try {
    if (cfg.engine === 'commercial_api') {
      const testUrl = req.testUrl || 'https://www.ebay.com/b/Womens-Activewear/185098/bn_114990355';
      const fetched = await fetchHtmlViaCommercialApi(cfg, { url: testUrl, country: req.country || 'US' });
      const parsed = parseHtmlWithAdapters(fetched.html, fetched.finalUrl, [], 1);
      return {
        ok: true,
        engine: 'commercial_api',
        latencyMs: Date.now() - t0,
        message: `商业抓取 API（${cfg.apiProvider}）连通成功！返回 HTML ${(fetched.html.length / 1024).toFixed(0)} KB${parsed.supported ? `，解析到 ${parsed.items.length} 条商品样本` : ''}`,
        sampleCount: parsed.items.length,
      };
    }

    if (cfg.engine === 'patchright') {
      const proxyRows = await db.query<{ proxy_url: string; country: string | null }>(
        `SELECT proxy_url, country FROM proxies WHERE enabled ORDER BY health_score DESC, id ASC LIMIT 1`,
      );
      const res = await verifyPatchrightEngine(cfg, {
        db,
        proxyUrl: proxyRows.rows[0]?.proxy_url ?? null,
        testUrl: req.testUrl,
        country: req.country || proxyRows.rows[0]?.country?.trim() || 'US',
      });
      return {
        ok: res.ok,
        engine: 'patchright',
        latencyMs: res.latencyMs,
        browserInfo: res.browserInfo,
        message: res.message,
      };
    }

    const workers = listOnlineWorkersOnHub().filter((w) => w.online);
    return {
      ok: workers.length > 0,
      engine: 'remote_worker',
      latencyMs: Date.now() - t0,
      message:
        workers.length > 0
          ? `已连接 ${workers.length} 台在线专用采集机（${workers.map((w) => w.label).join('、')}），可随时下发采集任务`
          : '当前暂无在线远程采集机心跳（请在你的专用采集机开启「连接云端主库领单」开关）',
    };
  } catch (err) {
    return {
      ok: false,
      engine: cfg.engine,
      latencyMs: Date.now() - t0,
      message: (err as Error).message,
    };
  }
}
