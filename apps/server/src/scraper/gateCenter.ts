import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  GATE_TYPE_LABELS,
  PLATFORM_LABELS,
  type GateEventRow,
  type GateType,
  type Platform,
} from '@radar/contracts';
import type { Queryable } from '../db';
import { badRequest } from '../http';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

export function resolveGateShotsDir(): string {
  if (process.env.SCRAPER_GATE_SHOTS_DIR?.trim()) {
    return path.resolve(process.env.SCRAPER_GATE_SHOTS_DIR.trim());
  }
  if (process.env.SCRAPER_PROFILES_DIR?.trim()) {
    return path.resolve(path.dirname(process.env.SCRAPER_PROFILES_DIR.trim()), 'gate-shots');
  }
  return path.resolve(process.cwd(), '.gate-shots');
}

export function classifyGateType(url: string, title: string, html: string, message: string): GateType {
  const combined = `${url} ${title} ${message}`.toLowerCase();
  if (
    /the system is busy|please try again later|系统繁忙|稍后再试/i.test(html) ||
    /system is busy|系统繁忙/i.test(message)
  ) {
    return 'system_busy';
  }
  if (
    /503|临时限流|error page \| ebay|something went wrong|too many requests|rate limit/i.test(combined)
  ) {
    return 'rate_limit';
  }
  if (
    /login\.html|\/lgz\/login|signin\.ebay|account\/login|\/ap\/signin|要求登录|要求买家账号登录|请登录/i.test(
      combined,
    )
  ) {
    return 'login';
  }
  return 'verify';
}

async function pruneOldScreenshots(dir: string, keepMax = 120): Promise<void> {
  try {
    const names = (await readdir(dir)).filter((n) => /\.(?:jpg|jpeg|png)$/i.test(n));
    if (names.length <= keepMax) return;
    const stats = await Promise.all(
      names.map(async (name) => {
        const full = path.join(dir, name);
        const st = await stat(full).catch(() => null);
        return { full, mtimeMs: st?.mtimeMs ?? 0 };
      }),
    );
    stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of stats.slice(keepMax)) {
      await unlink(old.full).catch(() => undefined);
    }
  } catch {
    /* ignore cleanup errors */
  }
}

export async function saveGateScreenshot(
  jpegBuffer: Buffer | null | undefined,
  platform: Platform,
  gateType: GateType,
): Promise<string | null> {
  if (!jpegBuffer || jpegBuffer.length === 0) return null;
  try {
    const dir = resolveGateShotsDir();
    await mkdir(dir, { recursive: true });
    const filename = `gate_${platform}_${gateType}_${Date.now()}_${randomBytes(3).toString('hex')}.jpg`;
    await writeFile(path.join(dir, filename), jpegBuffer);
    void pruneOldScreenshots(dir);
    return filename;
  } catch {
    return null;
  }
}

export async function readGateScreenshot(filename: string): Promise<Buffer | null> {
  const clean = filename.trim();
  if (!/^[a-zA-Z0-9_.-]+\.(?:jpg|jpeg|png)$/i.test(clean) || clean.includes('..')) {
    return null;
  }
  try {
    return await readFile(path.join(resolveGateShotsDir(), clean));
  } catch {
    return null;
  }
}

function isPrivateOrBlockedIpv4(a: number, b: number, _c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0) return true; // 192.0.0.0/16 IETF/TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isBlockedHost(rawHostname: string): boolean {
  const host = rawHostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').trim().toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata' ||
    host === 'metadata.google.internal'
  ) {
    return true;
  }

  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    return isPrivateOrBlockedIpv4(parts[0]!, parts[1]!, parts[2]!, parts[3]!);
  }

  if (ipVer === 6) {
    if (host === '::' || host === '::1' || /^(?:0+:){7}0*1?$/.test(host)) return true;
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if (/^(?:f[cd]|fe[89ab]|ff)/i.test(host)) return true;
    // IPv4-mapped IPv6 in dotted form: ::ffff:127.0.0.1
    const v4Dotted = host.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i);
    if (v4Dotted) {
      return isPrivateOrBlockedIpv4(Number(v4Dotted[1]), Number(v4Dotted[2]), Number(v4Dotted[3]), Number(v4Dotted[4]));
    }
    // IPv4-mapped IPv6 in WHATWG canonical hex form: ::ffff:7f00:1 or ::ffff:a9fe:a9fe
    const v4Hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4Hex) {
      const hi = Number.parseInt(v4Hex[1]!, 16);
      const lo = Number.parseInt(v4Hex[2]!, 16);
      return isPrivateOrBlockedIpv4((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
  }

  return false;
}

/**
 * Validate outbound webhook URLs against SSRF:
 * only http/https to public hostnames/IPs are permitted (blocks localhost, RFC1918, link-local, metadata, IPv6 private).
 */
export function validateSafeWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw badRequest('Webhook 地址不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('Webhook 地址格式无效，请输入完整的 http(s):// 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('Webhook 仅支持 http:// 或 https:// 协议');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw badRequest('Webhook 地址禁止指向本机、内网或云元数据地址');
  }
  return parsed.href;
}

export async function sendGateWebhookAlert(
  webhookUrl: string,
  payload: {
    platform: Platform;
    site: string;
    gateType: GateType;
    trackName?: string | null;
    accountLabel?: string | null;
    message: string;
    triggerUrl: string;
  },
): Promise<{ ok: boolean; status?: number; message: string }> {
  const rawTarget = webhookUrl.trim();
  if (!rawTarget) return { ok: false, message: '未配置 Webhook 地址' };

  let target: string;
  try {
    target = validateSafeWebhookUrl(rawTarget);
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }

  const text = [
    `🚨【Selection Radar 风控拦截提醒】`,
    `平台站点：${PLATFORM_LABELS[payload.platform]} (${payload.site.toUpperCase()})`,
    `拦截类型：${GATE_TYPE_LABELS[payload.gateType]}`,
    `监控任务：${payload.trackName || '采集测试'}`,
    `账号槽位：${payload.accountLabel || '默认公共环境'}`,
    `拦截原因：${payload.message}`,
    `触发地址：${payload.triggerUrl.slice(0, 220)}`,
  ].join('\n');

  const low = target.toLowerCase();
  let body: Record<string, unknown>;
  if (low.includes('open.feishu.cn') || low.includes('open.larksuite.com')) {
    body = { msg_type: 'text', content: { text } };
  } else if (low.includes('qyapi.weixin.qq.com')) {
    body = { msgtype: 'text', text: { content: text } };
  } else if (low.includes('oapi.dingtalk.com')) {
    body = { msgtype: 'text', text: { content: text } };
  } else {
    body = {
      event: 'scraper.gate_detected',
      text,
      ...payload,
      timestamp: new Date().toISOString(),
    };
  }

  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(6500),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, message: `Webhook 返回 HTTP ${res.status}` };
    }
    return { ok: true, status: res.status, message: `告警推送成功（HTTP ${res.status}）` };
  } catch (err) {
    return { ok: false, message: `Webhook 推送失败：${(err as Error).message}` };
  }
}

function mapGateEvent(r: Row): GateEventRow {
  const shotName = r.screenshot_name ? String(r.screenshot_name) : null;
  return {
    id: Number(r.id),
    runId: r.run_id ? String(r.run_id) : null,
    trackId: r.track_id != null ? Number(r.track_id) : null,
    trackName: r.track_name ? String(r.track_name) : null,
    accountId: r.account_id != null ? Number(r.account_id) : null,
    accountLabel: r.account_label ? String(r.account_label) : null,
    platform: r.platform as Platform,
    site: String(r.site).trim().toUpperCase(),
    gateType: r.gate_type as GateType,
    triggerUrl: String(r.trigger_url),
    pageTitle: r.page_title ? String(r.page_title) : null,
    message: String(r.message),
    screenshotUrl: shotName ? `/api/scraper/gate-shots/${encodeURIComponent(shotName)}` : null,
    webhookSent: Boolean(r.webhook_sent),
    resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export async function recordGateEvent(
  db: Queryable,
  input: {
    runId?: string | null;
    trackId?: number | null;
    trackName?: string | null;
    accountId?: number | null;
    accountLabel?: string | null;
    platform: Platform;
    site: string;
    gateType: GateType;
    triggerUrl: string;
    pageTitle?: string | null;
    message: string;
    jpegBuffer?: Buffer | null;
    webhookUrl?: string;
  },
): Promise<GateEventRow> {
  const screenshotName = await saveGateScreenshot(input.jpegBuffer, input.platform, input.gateType);
  let webhookSent = false;
  if (input.webhookUrl?.trim()) {
    const wh = await sendGateWebhookAlert(input.webhookUrl, {
      platform: input.platform,
      site: input.site,
      gateType: input.gateType,
      trackName: input.trackName,
      accountLabel: input.accountLabel,
      message: input.message,
      triggerUrl: input.triggerUrl,
    });
    webhookSent = wh.ok;
  }

  const { rows } = await db.query<Row>(
    `INSERT INTO gate_events (
       run_id, track_id, track_name, account_id, account_label,
       platform, site, gate_type, trigger_url, page_title, message, screenshot_name, webhook_sent
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING *`,
    [
      input.runId ?? null,
      input.trackId ?? null,
      input.trackName ?? null,
      input.accountId ?? null,
      input.accountLabel ?? null,
      input.platform,
      input.site.trim().toUpperCase().slice(0, 2),
      input.gateType,
      input.triggerUrl.slice(0, 1500),
      input.pageTitle ? input.pageTitle.slice(0, 300) : null,
      input.message.slice(0, 500),
      screenshotName,
      webhookSent,
    ],
  );
  return mapGateEvent(rows[0]!);
}

export async function markGateEventsResolved(
  db: Queryable,
  filter: { runId?: string | null; accountId?: number | null },
): Promise<void> {
  if (filter.runId) {
    await db
      .query(`UPDATE gate_events SET resolved_at = now() WHERE run_id = $1 AND resolved_at IS NULL`, [filter.runId])
      .catch(() => undefined);
  }
  if (filter.accountId) {
    await db
      .query(`UPDATE gate_events SET resolved_at = now() WHERE account_id = $1 AND resolved_at IS NULL`, [
        filter.accountId,
      ])
      .catch(() => undefined);
  }
}

export async function listGateEvents(
  db: Queryable,
  opts?: { platform?: Platform; limit?: number },
): Promise<GateEventRow[]> {
  const limit = Math.min(200, Math.max(1, opts?.limit ?? 60));
  if (opts?.platform) {
    const { rows } = await db.query<Row>(
      `SELECT * FROM gate_events WHERE platform = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [opts.platform, limit],
    );
    return rows.map(mapGateEvent);
  }
  const { rows } = await db.query<Row>(`SELECT * FROM gate_events ORDER BY created_at DESC, id DESC LIMIT $1`, [limit]);
  return rows.map(mapGateEvent);
}

export async function clearGateEvents(db: Queryable): Promise<{ deleted: number }> {
  const { rowCount } = await db.query(`DELETE FROM gate_events`);
  try {
    const dir = resolveGateShotsDir();
    const names = await readdir(dir).catch(() => []);
    await Promise.all(
      names
        .filter((n) => /\.(?:jpg|jpeg|png)$/i.test(n))
        .map((n) => unlink(path.join(dir, n)).catch(() => undefined)),
    );
  } catch {
    /* ignore */
  }
  return { deleted: rowCount ?? 0 };
}
