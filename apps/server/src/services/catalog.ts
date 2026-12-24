import { allowedSql, isTargetPaused, pausedKeys, policy } from '../config';
import { ensureRunnable } from '../collectionPolicy';
import type {
  ImportPresetsRequest,
  ImportPresetsResponse,
  Overview,
  Platform,
  RunSummary,
  Track,
  TrackInput,
  TrackKind,
  TrackUpdate,
} from '@radar/contracts';
import { HOT_CATEGORY_PRESETS, normalizeShopInputUrl, trackInputSchema } from '@radar/contracts';
import { normalizeTrackCategoryGroup } from '@radar/domain';
import type { Db, Queryable } from '../db';
import { badRequest, conflict } from '../http';
import { getManagedWindowCount } from '../scraper/browserManager';
import { getBatchQueueStatus } from '../scraper/service';
import { inferTrackCategoryGroup, recomputeProductCategories } from './categories';
import { parseProxySpec } from './proxySpec';
import { excludedShopProductSql, normalizeShopTag } from './shopIsolation';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

// ---------------------------------------------------------------- 运行记录

export const RUN_SELECT = `
  SELECT r.*, t.name AS track_name
  FROM runs r
  LEFT JOIN tracks t ON t.id = r.track_id`;

export function mapRun(r: Row): RunSummary {
  const p = r.progress ?? {};
  return {
    id: r.id,
    trackId: r.track_id,
    trackName: r.track_name ?? null,
    platform: r.platform,
    site: String(r.site).trim(),
    status: r.status,
    endReason: r.end_reason,
    message: r.message,
    allocationMode: r.allocation_mode === 'specified' || r.allocation_mode === 'random_idle' ? r.allocation_mode : null,
    profileLabel: r.bit_profile_name ?? null,
    exitIp: r.exit_ip ?? null,
    targetCount: r.target_count,
    acceptedCount: r.accepted_count,
    observedCount: r.observed_count,
    pages: r.pages,
    leasedAt: new Date(r.leased_at).toISOString(),
    heartbeatAt: iso(r.heartbeat_at),
    finishedAt: iso(r.finished_at),
    progress: {
      state: p.state ?? null,
      page: p.page ?? null,
      scrolls: p.scrolls ?? null,
      observed: typeof p.observed === 'number' ? p.observed : null,
      message: p.message ?? null,
      interactiveSessionId: p.interactiveSessionId ?? null,
      waitUntil: p.waitUntil ?? null,
      recentItems: Array.isArray(p.recentItems) ? p.recentItems : [],
    },
  };
}

export async function listRuns(db: Db, q: { trackId?: number; status?: string; limit: number }): Promise<RunSummary[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (q.trackId != null) {
    params.push(q.trackId);
    where.push(`r.track_id = $${params.length}`);
  }
  if (q.status) {
    params.push(q.status);
    where.push(`r.status = $${params.length}`);
  }
  params.push(q.limit);
  const { rows } = await db.query(
    `${RUN_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.leased_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(mapRun);
}

// ---------------------------------------------------------------- 采集任务

export function inferSite(platform: string, rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return 'US';
  }
  const host = url.hostname.toLowerCase();
  if (platform === 'ebay') {
    const map: Array<[RegExp, string]> = [
      [/\.co\.uk$/, 'GB'],
      [/\.de$/, 'DE'],
      [/\.com\.au$/, 'AU'],
      [/\.ca$/, 'CA'],
      [/\.fr$/, 'FR'],
      [/\.it$/, 'IT'],
      [/\.es$/, 'ES'],
    ];
    return map.find(([re]) => re.test(host))?.[1] ?? 'US';
  }
  if (platform === 'walmart') return host.endsWith('walmart.ca') ? 'CA' : host.endsWith('walmart.com.mx') ? 'MX' : 'US';
  if (platform === 'temu') {
    const region = url.pathname.match(/^\/([a-z]{2})(?:-[a-z]{2,8})*(?:\/|$)/i)?.[1]?.toUpperCase();
    if (!region) return 'US';
    return region === 'UK' ? 'GB' : region;
  }
  if (platform === 'mercadolibre') {
    const map: Array<[RegExp, string]> = [
      [/\.com\.mx$/, 'MX'],
      [/\.com\.br$/, 'BR'],
      [/\.com\.ar$/, 'AR'],
      [/\.cl$/, 'CL'],
      [/\.com\.co$/, 'CO'],
      [/\.com\.pe$/, 'PE'],
      [/\.com\.uy$/, 'UY'],
    ];
    return map.find(([re]) => re.test(host))?.[1] ?? 'MX';
  }
  if (platform === 'amazon') {
    const map: Array<[RegExp, string]> = [
      [/\.co\.uk$/, 'GB'],
      [/\.com\.mx$/, 'MX'],
      [/\.co\.jp$/, 'JP'],
      [/\.com\.au$/, 'AU'],
      [/\.com\.br$/, 'BR'],
      [/\.ca$/, 'CA'],
      [/\.de$/, 'DE'],
      [/\.fr$/, 'FR'],
      [/\.it$/, 'IT'],
      [/\.es$/, 'ES'],
    ];
    return map.find(([re]) => re.test(host))?.[1] ?? 'US';
  }
  return 'US';
}

function mapTrack(r: Row): Track {
  return {
    id: r.id,
    kind: r.kind === 'shop' ? 'shop' : 'list',
    platform: r.platform,
    site: String(r.site).trim(),
    name: r.name,
    categoryGroup: r.category_group ?? null,
    shopTag: r.shop_tag ?? null,
    excludeFromDiscover: Boolean(r.exclude_from_discover),
    shopKey: r.shop_key ?? null,
    url: r.url,
    targetCount: r.target_count,
    maxPages: r.max_pages,
    intervalHours: r.interval_hours,
    priority: r.priority,
    enabled: r.enabled,
    reviewToSaleRatio: r.review_to_sale_ratio,
    accountId: r.account_id != null ? Number(r.account_id) : null,
    accountName: r.account_name ?? null,
    proxyId: r.proxy_id != null ? Number(r.proxy_id) : null,
    proxyName: r.proxy_name ?? null,
    proxyLabel: r.proxy_label ?? null,
    hasCustomProxy: Boolean(r.proxy_url),
    nextDueAt: new Date(r.next_due_at).toISOString(),
    failStreak: r.fail_streak,
    productCount: r.product_count ?? 0,
    lastRun: r.last_run ? mapRun(r.last_run) : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

const TRACK_SELECT = `
  SELECT t.*,
    px.label AS proxy_name,
    pa.label AS account_name,
    (SELECT count(DISTINCT rr.product_id)::int FROM run_ranks rr
      WHERE rr.track_id = t.id AND rr.run_id = (
        SELECT id FROM runs WHERE track_id=t.id AND accepted_count>0
          AND (${allowedSql('t', '$1')} OR status='succeeded')
        ORDER BY CASE WHEN NOT (${allowedSql('t', '$1')}) THEN finished_at END DESC NULLS LAST,
                 leased_at DESC, id DESC LIMIT 1)) AS product_count,
    (SELECT to_jsonb(x) FROM (
      SELECT r.*, t.name AS track_name FROM runs r
      WHERE r.track_id = t.id ORDER BY r.leased_at DESC LIMIT 1) x) AS last_run
  FROM tracks t
  LEFT JOIN proxies px ON px.id = t.proxy_id
  LEFT JOIN platform_accounts pa ON pa.id = t.account_id`;

export async function listTracks(db: Queryable): Promise<Track[]> {
  const { rows } = await db.query(`${TRACK_SELECT} WHERE t.archived_at IS NULL ORDER BY t.platform, t.priority DESC, t.name`, [pausedKeys(policy(db))]);
  return rows.map(mapTrack);
}

export async function getTrack(db: Queryable, id: number): Promise<Track | null> {
  const { rows } = await db.query(`${TRACK_SELECT} WHERE t.id = $2 AND t.archived_at IS NULL`, [pausedKeys(policy(db)), id]);
  return rows[0] ? mapTrack(rows[0]) : null;
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string }).code === '23505';
}

function assertHttpUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    return u.href;
  } catch {
    throw badRequest('请输入完整的网址（以 https:// 开头）');
  }
}

export async function createTrack(db: Db, input: TrackInput): Promise<Track> {
  const t = trackInputSchema.parse(input);
  const shopNorm = t.kind === 'shop' ? normalizeShopInputUrl(t.platform, t.url, t.site) : null;
  const finalUrl = assertHttpUrl(shopNorm ? shopNorm.url : t.url);
  const finalShopKey = t.kind === 'shop' ? (t.shopKey?.trim() || shopNorm?.shopKey || null) : null;
  const finalShopTag = t.kind === 'shop' ? (normalizeShopTag(t.shopTag) ?? '竞品') : null;
  const finalExcludeFromDiscover = t.kind === 'shop' ? Boolean(t.excludeFromDiscover ?? false) : false;
  const finalCategoryGroup = inferTrackCategoryGroup(finalUrl, t.name, t.categoryGroup, t.kind);
  const parsedProxy = t.proxyUrl ? parseProxySpec(t.proxyUrl) : null;
  try {
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO tracks (
         kind, platform, site, name, category_group, shop_tag, exclude_from_discover, shop_key, url, target_count, max_pages, interval_hours, priority, enabled, review_to_sale_ratio,
         account_id, proxy_id, proxy_url, proxy_label
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) RETURNING id`,
      [
        t.kind,
        t.platform,
        t.site ?? inferSite(t.platform, finalUrl),
        t.name,
        finalCategoryGroup,
        finalShopTag,
        finalExcludeFromDiscover,
        finalShopKey,
        finalUrl,
        t.targetCount,
        t.maxPages,
        t.intervalHours,
        t.priority,
        t.enabled,
        t.reviewToSaleRatio,
        t.accountId ?? null,
        t.proxyId ?? null,
        parsedProxy?.canonicalUrl ?? null,
        parsedProxy?.maskedLabel ?? null,
      ],
    );
    return (await getTrack(db, rows[0]!.id))!;
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('这个平台下已经有相同 URL 的任务');
    throw err;
  }
}

export async function updateTrack(db: Db, id: number, input: TrackUpdate): Promise<Track | null> {
  const existing = await db.query<{ kind: TrackKind; platform: Platform; site: string }>(
    'SELECT kind, platform, site FROM tracks WHERE id = $1 AND archived_at IS NULL',
    [id],
  );
  const cur = existing.rows[0];
  if (!cur) return null;

  const effectiveKind: TrackKind = input.kind ?? (cur.kind === 'shop' ? 'shop' : 'list');
  const effectivePlatform: Platform = input.platform ?? cur.platform;
  const effectiveSite = input.site ?? String(cur.site).trim();

  const normalizedPatch: Record<string, unknown> = { ...input };
  if (input.url !== undefined) {
    if (effectiveKind === 'shop') {
      const shopNorm = normalizeShopInputUrl(effectivePlatform, input.url, effectiveSite);
      normalizedPatch.url = assertHttpUrl(shopNorm.url);
      if (input.shopKey === undefined && shopNorm.shopKey) {
        normalizedPatch.shopKey = shopNorm.shopKey;
      }
    } else {
      normalizedPatch.url = assertHttpUrl(input.url);
    }
  }
  if (input.kind === 'list' && input.shopKey === undefined) {
    normalizedPatch.shopKey = null;
  }
  if (effectiveKind === 'list') {
    if (input.kind === 'list' || input.shopTag !== undefined) normalizedPatch.shopTag = null;
    if (input.kind === 'list' || input.excludeFromDiscover !== undefined) normalizedPatch.excludeFromDiscover = false;
  } else if (input.shopTag !== undefined) {
    normalizedPatch.shopTag = normalizeShopTag(input.shopTag);
  }
  if (input.categoryGroup !== undefined) {
    normalizedPatch.categoryGroup = normalizeTrackCategoryGroup(input.categoryGroup);
  }

  const map: Record<string, string> = {
    kind: 'kind',
    platform: 'platform',
    site: 'site',
    name: 'name',
    categoryGroup: 'category_group',
    shopTag: 'shop_tag',
    excludeFromDiscover: 'exclude_from_discover',
    shopKey: 'shop_key',
    url: 'url',
    targetCount: 'target_count',
    maxPages: 'max_pages',
    intervalHours: 'interval_hours',
    priority: 'priority',
    enabled: 'enabled',
    reviewToSaleRatio: 'review_to_sale_ratio',
    accountId: 'account_id',
    proxyId: 'proxy_id',
  };
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [key, col] of Object.entries(map)) {
    const v = normalizedPatch[key];
    if (v === undefined) continue;
    params.push(v === '' ? null : v);
    sets.push(`${col} = $${params.length}`);
  }
  if (input.proxyUrl !== undefined) {
    if (!input.proxyUrl) {
      sets.push('proxy_url = NULL', 'proxy_label = NULL');
    } else {
      const parsed = parseProxySpec(input.proxyUrl);
      params.push(parsed.canonicalUrl);
      sets.push(`proxy_url = $${params.length}`);
      params.push(parsed.maskedLabel);
      sets.push(`proxy_label = $${params.length}`);
    }
  }
  if (sets.length) {
    try {
      await db.query(`UPDATE tracks SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND archived_at IS NULL`, params);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('这个平台下已经有相同 URL 的任务');
      throw err;
    }
  }
  if (input.categoryGroup !== undefined) {
    const linked = await db.query<{ id: number }>(
      `SELECT DISTINCT p.id
       FROM products p
       WHERE p.category_manual IS NULL
         AND (p.rank_track_id = $1 OR EXISTS (SELECT 1 FROM run_ranks rr WHERE rr.product_id = p.id AND rr.track_id = $1))`,
      [id],
    );
    if (linked.rows.length > 0) {
      await recomputeProductCategories(
        db,
        linked.rows.map((r) => Number(r.id)),
      );
    }
  }
  return getTrack(db, id);
}

export async function archiveTrack(db: Db, id: number): Promise<boolean> {
  await db.query(`UPDATE runs SET cancel_requested = TRUE WHERE track_id = $1 AND status = 'leased'`, [id]);
  const { rowCount } = await db.query(
    `UPDATE tracks SET archived_at = now(), enabled = FALSE, updated_at = now() WHERE id = $1 AND archived_at IS NULL`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}

export async function runTrackNow(db: Db, id: number): Promise<boolean> {
  await ensureRunnable(db,id);
  const { rowCount } = await db.query(
    `UPDATE tracks SET next_due_at = now(), fail_streak = 0, last_triggered_at = NULL, updated_at = now() WHERE id = $1 AND archived_at IS NULL`,
    [id],
  );
  return (rowCount ?? 0) > 0;
}

export async function importPresetTracks(db: Db, input: ImportPresetsRequest): Promise<ImportPresetsResponse> {
  const keySet = input.keys && input.keys.length > 0 ? new Set(input.keys) : null;
  const selected = keySet ? HOT_CATEGORY_PRESETS.filter((p) => keySet.has(p.key)) : [...HOT_CATEGORY_PRESETS];

  let added = 0;
  let skipped = 0;
  for (const p of selected) {
    const res = await db.query<{ id: number }>(
      `INSERT INTO tracks (
         kind, platform, site, name, category_group, url, target_count, max_pages, interval_hours, priority, enabled, review_to_sale_ratio
       )
       VALUES ('list', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (platform, url) WHERE archived_at IS NULL DO NOTHING
       RETURNING id`,
      [
        p.platform,
        p.site,
        p.name,
        normalizeTrackCategoryGroup(p.categoryGroup),
        p.url,
        p.targetCount,
        p.maxPages,
        p.intervalHours,
        p.priority,
        isTargetPaused(policy(db), p.platform, p.site) ? false : input.enabled ?? true,
        p.reviewToSaleRatio,
      ],
    );
    if (res.rowCount && res.rowCount > 0) added++;
    else skipped++;
  }
  return { added, skipped, total: selected.length };
}

// ---------------------------------------------------------------- 总览

export async function getOverview(db: Db, timeZone: string, translationEnabled: boolean): Promise<Overview> {
  const [products, runsToday, active, problems, proxiesRes, tracks, titles] = await Promise.all([
    db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE (p.last_seen_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date)::int AS seen_today,
              count(*) FILTER (WHERE (p.first_seen_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date)::int AS new_today
       FROM products p
       WHERE NOT (${excludedShopProductSql('p')})`,
      [timeZone],
    ),
    db.query(
      `SELECT status, count(*)::int AS n FROM runs
       WHERE (leased_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date GROUP BY status`,
      [timeZone],
    ),
    db.query(`${RUN_SELECT} WHERE r.status = 'leased' ORDER BY r.leased_at DESC`),
    db.query(
      `${RUN_SELECT} WHERE r.status IN ('blocked', 'failed', 'expired', 'partial') AND r.leased_at >= now() - interval '3 days'
       ORDER BY r.leased_at DESC LIMIT 10`,
    ),
    db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE enabled AND status IN ('idle', 'error') AND (cooldown_until IS NULL OR cooldown_until <= now()))::int AS ready,
              count(*) FILTER (WHERE enabled AND status = 'busy')::int AS busy
       FROM proxies`,
    ),
    db.query(
      `SELECT count(*) FILTER (WHERE enabled)::int AS enabled,
              count(*) FILTER (WHERE enabled AND next_due_at <= now())::int AS due
       FROM tracks WHERE archived_at IS NULL`,
    ),
    db.query(
      `SELECT count(*) FILTER (WHERE title_zh IS NULL AND title_retry_at <> 'infinity')::int AS pending,
              count(*) FILTER (WHERE title_zh IS NULL AND title_retry_at = 'infinity')::int AS review
       FROM products`,
    ),
  ]);
  const statuses = ['leased', 'succeeded', 'partial', 'blocked', 'failed', 'expired', 'cancelled'] as const;
  const byStatus = Object.fromEntries(statuses.map((s) => [s, 0])) as Overview['runsToday'];
  for (const r of runsToday.rows) byStatus[r.status as keyof typeof byStatus] = r.n;
  const p = products.rows[0];
  const proxyRow = proxiesRes.rows[0] ?? { ready: 0, busy: 0, total: 0 };
  return {
    products: { total: p.total, seenToday: p.seen_today, newToday: p.new_today },
    runsToday: byStatus,
    activeRuns: active.rows.map(mapRun),
    recentProblems: problems.rows.map(mapRun),
    proxies: { ready: proxyRow.ready, busy: proxyRow.busy, total: proxyRow.total },
    tracks: { enabled: tracks.rows[0].enabled, due: tracks.rows[0].due },
    translation: { enabled: translationEnabled, pending: titles.rows[0].pending, review: titles.rows[0].review },
    activeWindows: getManagedWindowCount(),
    batchQueue: getBatchQueueStatus(),
  };
}
