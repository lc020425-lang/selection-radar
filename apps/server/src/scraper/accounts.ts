import { randomBytes } from 'node:crypto';
import {
  PLATFORM_LABELS,
  type AccountLoginState,
  type AccountStatus,
  type BatchInitAccountsInput,
  type BatchInitAccountsResponse,
  type InteractiveFrame,
  type Platform,
  type PlatformAccount,
  type PlatformAccountCreateInput,
  type PlatformAccountUpdateInput,
} from '@radar/contracts';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest, conflict, notFound } from '../http';
import { parseProxySpec } from '../services/proxySpec';
import {
  closeManagedWindow,
  ensureWindowVisible,
  launchManagedBrowserWindow,
  withSingleFlight,
} from './browserManager';
import { loadScraperConfig } from './config';
import { markGateEventsResolved } from './gateCenter';
import {
  captureInteractiveFrame,
  closeInteractiveSession,
  findActiveLoginSessionForAccount,
  getManagedSession,
  registerInteractiveSession,
} from './interactive';
import { parseActivePlatformCooldowns } from './service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

function defaultPlatformDomain(platform: Platform, site: string): string {
  const s = site.trim().toUpperCase();
  if (platform === 'temu') return '.temu.com';
  if (platform === 'amazon') {
    const amzMap: Record<string, string> = {
      CA: '.amazon.ca',
      MX: '.amazon.com.mx',
      GB: '.amazon.co.uk',
      UK: '.amazon.co.uk',
      DE: '.amazon.de',
      FR: '.amazon.fr',
      IT: '.amazon.it',
      ES: '.amazon.es',
      JP: '.amazon.co.jp',
      AU: '.amazon.com.au',
      BR: '.amazon.com.br',
    };
    return amzMap[s] ?? '.amazon.com';
  }
  if (platform === 'walmart') {
    if (s === 'CA') return '.walmart.ca';
    if (s === 'MX') return '.walmart.com.mx';
    return '.walmart.com';
  }
  if (platform === 'ebay') {
    const map: Record<string, string> = {
      GB: '.ebay.co.uk',
      UK: '.ebay.co.uk',
      DE: '.ebay.de',
      AU: '.ebay.com.au',
      CA: '.ebay.ca',
      FR: '.ebay.fr',
      IT: '.ebay.it',
      ES: '.ebay.es',
    };
    return map[s] ?? '.ebay.com';
  }
  const mlMap: Record<string, string> = {
    BR: '.mercadolivre.com.br',
    AR: '.mercadolibre.com.ar',
    CL: '.mercadolibre.cl',
    CO: '.mercadolibre.com.co',
    PE: '.mercadolibre.com.pe',
    UY: '.mercadolibre.com.uy',
  };
  return mlMap[s] ?? '.mercadolibre.com.mx';
}

export function defaultAccountLoginUrl(platform: Platform, site: string): string {
  const s = site.trim().toUpperCase();
  if (platform === 'temu') {
    const prefix = s && s !== 'US' ? `/${s === 'GB' ? 'uk' : s.toLowerCase()}` : '';
    return `https://www.temu.com${prefix}/login.html`;
  }
  if (platform === 'walmart') {
    if (s === 'CA') return 'https://www.walmart.ca/sign-in';
    if (s === 'MX') return 'https://www.walmart.com.mx/inicio-sesion';
    return 'https://www.walmart.com/account/login';
  }
  if (platform === 'ebay') {
    const hostMap: Record<string, string> = {
      GB: 'signin.ebay.co.uk',
      UK: 'signin.ebay.co.uk',
      DE: 'signin.ebay.de',
      AU: 'signin.ebay.com.au',
      CA: 'signin.ebay.ca',
      FR: 'signin.ebay.fr',
      IT: 'signin.ebay.it',
      ES: 'signin.ebay.es',
    };
    return `https://${hostMap[s] ?? 'signin.ebay.com'}/`;
  }
  if (platform === 'amazon') {
    const domain = defaultPlatformDomain('amazon', s).replace(/^\./, '');
    return `https://www.${domain}/`;
  }
  const domain = defaultPlatformDomain('mercadolibre', s).replace(/^\./, '');
  return `https://www.${domain}/`;
}

function computeBoundProxyHealth(
  r: Row,
  platform: Platform,
  site: string,
  nowMs: number,
): { boundProxyHealthy: boolean; boundProxyWarning: string | null } {
  if (r.proxy_id == null) {
    return { boundProxyHealthy: true, boundProxyWarning: null };
  }
  const proxyName = r.proxy_name ? String(r.proxy_name) : null;
  if (!proxyName) {
    return {
      boundProxyHealthy: false,
      boundProxyWarning: '绑定的代理节点已不存在，建议重新选择健康节点',
    };
  }
  if (r.bound_proxy_enabled === false) {
    return {
      boundProxyHealthy: false,
      boundProxyWarning: `绑定代理「${proxyName}」已停用，建议切换健康 ${site} 节点`,
    };
  }
  if (r.bound_proxy_status === 'error') {
    const errHint = r.bound_proxy_last_error ? `（${String(r.bound_proxy_last_error).slice(0, 60)}）` : '';
    return {
      boundProxyHealthy: false,
      boundProxyWarning: `绑定代理「${proxyName}」当前不可用/报错${errHint}，建议切换健康 ${site} 节点`,
    };
  }
  const boundCooldownMs = r.bound_proxy_cooldown_until ? new Date(r.bound_proxy_cooldown_until).getTime() : 0;
  if (r.bound_proxy_status === 'cooldown' && boundCooldownMs > nowMs) {
    return {
      boundProxyHealthy: false,
      boundProxyWarning: `绑定代理「${proxyName}」处于全局冷却中，采集时将自动切换同区备用节点`,
    };
  }
  const activePlatformCooldowns = parseActivePlatformCooldowns(r.bound_proxy_platform_cooldowns, nowMs);
  if (activePlatformCooldowns[platform]) {
    return {
      boundProxyHealthy: false,
      boundProxyWarning: `绑定代理「${proxyName}」在 ${PLATFORM_LABELS[platform]} 平台冷却中，采集时将自动切换同区备用节点`,
    };
  }
  return { boundProxyHealthy: true, boundProxyWarning: null };
}

function mapAccount(r: Row): PlatformAccount {
  const id = Number(r.id);
  const platform = r.platform as Platform;
  const site = String(r.site).trim().toUpperCase();
  const activeLogin = findActiveLoginSessionForAccount(id);
  const nowMs = Date.now();
  const coolingMs = r.cooling_until ? new Date(r.cooling_until).getTime() : 0;
  let rawStatus: AccountStatus = (r.status as AccountStatus) || 'idle';
  if (rawStatus === 'cooling' && coolingMs <= nowMs) rawStatus = 'idle';
  const status: AccountStatus = activeLogin ? 'logging_in' : rawStatus;
  const { boundProxyHealthy, boundProxyWarning } = computeBoundProxyHealth(r, platform, site, nowMs);
  return {
    id,
    platform,
    site,
    label: String(r.label),
    accountHint: r.account_hint ? String(r.account_hint) : null,
    proxyId: r.proxy_id != null ? Number(r.proxy_id) : null,
    proxyName: r.proxy_name ? String(r.proxy_name) : null,
    proxyLabel: r.proxy_label ? String(r.proxy_label) : null,
    hasCustomProxy: Boolean(r.proxy_url),
    boundProxyHealthy,
    boundProxyWarning,
    enabled: Boolean(r.enabled),
    loginState: (r.login_state as AccountLoginState) || 'unverified',
    status,
    cookieCount: Number(r.cookie_count ?? 0),
    govIntervalSec: Number(r.gov_interval_sec ?? 45),
    okStreak: Number(r.ok_streak ?? 0),
    verifyCount: Number(r.verify_count ?? 0),
    coolingUntil: coolingMs > nowMs ? new Date(coolingMs).toISOString() : null,
    lastGate: r.last_gate ? String(r.last_gate) : null,
    lastGateUrl: r.last_gate_url ? String(r.last_gate_url) : null,
    lastLoginAt: iso(r.last_login_at),
    lastUsedAt: iso(r.last_used_at),
    lastError: r.last_error ? String(r.last_error) : null,
    activeSessionId: activeLogin?.sessionId ?? null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

const ACCOUNT_SELECT = `
  SELECT a.*,
         px.label AS proxy_name,
         px.enabled AS bound_proxy_enabled,
         px.status AS bound_proxy_status,
         px.cooldown_until AS bound_proxy_cooldown_until,
         px.platform_cooldowns AS bound_proxy_platform_cooldowns,
         px.last_error AS bound_proxy_last_error,
         px.country AS bound_proxy_country
  FROM platform_accounts a
  LEFT JOIN proxies px ON px.id = a.proxy_id
`;

export async function reconcilePlatformAccounts(db: Queryable): Promise<void> {
  await db.query(
    `UPDATE platform_accounts a SET
       status = 'idle',
       cooling_until = CASE WHEN a.status = 'cooling' THEN NULL ELSE a.cooling_until END,
       updated_at = now()
     WHERE (a.status = 'busy' AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.account_id = a.id AND r.status = 'leased'))
        OR (a.status = 'cooling' AND (a.cooling_until IS NULL OR a.cooling_until <= now()))`,
  );
}

export function extractAccountPrefix(hint: string | null | undefined): string | null {
  const s = (hint ?? '').trim();
  if (!s) return null;
  if (s.includes('@')) {
    const prefix = s.split('@')[0]?.trim();
    return prefix || null;
  }
  return null;
}

export function formatPlatformAccountLabel(platform: Platform, hint: string | null | undefined, fallbackLabel: string): string {
  const prefix = extractAccountPrefix(hint);
  if (prefix) return `${PLATFORM_LABELS[platform]} · ${prefix}`;
  return fallbackLabel.trim();
}

export async function listPlatformAccounts(db: Queryable): Promise<PlatformAccount[]> {
  await reconcilePlatformAccounts(db).catch(() => undefined);
  const { rows } = await db.query<Row>(
    `${ACCOUNT_SELECT}
     ORDER BY
       a.enabled DESC,
       LOWER(COALESCE(NULLIF(split_part(TRIM(COALESCE(a.account_hint, '')), '@', 1), ''), a.label)) ASC,
       a.platform ASC,
       a.id ASC`,
  );
  return rows.map(mapAccount);
}

export async function getPlatformAccount(db: Queryable, id: number): Promise<PlatformAccount | null> {
  const { rows } = await db.query<Row>(`${ACCOUNT_SELECT} WHERE a.id = $1`, [id]);
  return rows[0] ? mapAccount(rows[0]) : null;
}

export async function createPlatformAccount(db: Db, input: PlatformAccountCreateInput): Promise<PlatformAccount> {
  const site = (input.site || (input.platform === 'mercadolibre' ? 'MX' : 'US')).trim().toUpperCase();
  const profileKey = `acct_${input.platform}_${randomBytes(8).toString('hex')}`;
  const parsedProxy = input.proxyUrl?.trim() ? parseProxySpec(input.proxyUrl.trim()) : null;

  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO platform_accounts (
       platform, site, label, account_hint, profile_key, proxy_id, proxy_url, proxy_label
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [
      input.platform,
      site,
      input.label.trim(),
      input.accountHint?.trim() || null,
      profileKey,
      input.proxyId ?? null,
      parsedProxy?.canonicalUrl ?? null,
      parsedProxy?.maskedLabel ?? null,
    ],
  );
  return (await getPlatformAccount(db, rows[0]!.id))!;
}

export async function updatePlatformAccount(
  db: Db,
  id: number,
  input: PlatformAccountUpdateInput,
): Promise<PlatformAccount | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];

  const push = (col: string, val: unknown) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };

  if (input.site !== undefined) push('site', input.site.trim().toUpperCase());
  if (input.label !== undefined) push('label', input.label.trim());
  if (input.accountHint !== undefined) push('account_hint', input.accountHint?.trim() || null);
  if (input.proxyId !== undefined) push('proxy_id', input.proxyId ?? null);
  if (input.enabled !== undefined) push('enabled', input.enabled);
  if (input.loginState !== undefined) push('login_state', input.loginState);

  if (input.clearProxy) {
    sets.push('proxy_url = NULL', 'proxy_label = NULL');
  } else if (input.proxyUrl !== undefined) {
    if (!input.proxyUrl?.trim()) {
      sets.push('proxy_url = NULL', 'proxy_label = NULL');
    } else {
      const parsed = parseProxySpec(input.proxyUrl.trim());
      push('proxy_url', parsed.canonicalUrl);
      push('proxy_label', parsed.maskedLabel);
    }
  }

  if (sets.length > 0) {
    await db.query(`UPDATE platform_accounts SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }
  return getPlatformAccount(db, id);
}

export async function deletePlatformAccount(db: Db, id: number): Promise<boolean> {
  const active = findActiveLoginSessionForAccount(id);
  if (active) await closeInteractiveSession(active.sessionId);
  const { rowCount } = await db.query('DELETE FROM platform_accounts WHERE id = $1', [id]);
  return (rowCount ?? 0) > 0;
}

async function resolveAccountProxyUrl(db: Queryable, account: Row): Promise<string | null> {
  if (account.proxy_url) return String(account.proxy_url);
  if (account.proxy_id) {
    const px = await db.query<{ proxy_url: string }>('SELECT proxy_url FROM proxies WHERE id = $1', [account.proxy_id]);
    if (px.rows[0]?.proxy_url) return px.rows[0].proxy_url;
  }
  return null;
}

/**
 * 启动可视化浏览器登录窗口：
 * - 在本地电脑运行时自动弹出真实 Chrome 窗口，同时也支持在网页弹窗内远程键鼠操控；
 * - 登录完成后调用 finishAccountLoginSession 将完整 Cookie + 本地存储落盘。
 */
export async function startAccountLoginSession(db: Db, accountId: number): Promise<InteractiveFrame> {
  return withSingleFlight(`account-login::${accountId}`, async () => {
    const existing = findActiveLoginSessionForAccount(accountId);
    if (existing) {
      if (existing.window) {
        const live = existing.window.getLivePage();
        if (live) {
          await ensureWindowVisible(existing.window.context, live).catch(() => undefined);
          existing.window.state = 'open';
        }
      } else {
        await existing.page.bringToFront().catch(() => undefined);
      }
      return captureInteractiveFrame(existing.sessionId);
    }

    await reconcilePlatformAccounts(db);
    const { rows } = await db.query<Row>('SELECT * FROM platform_accounts WHERE id = $1', [accountId]);
    const acc = rows[0];
    if (!acc) throw notFound('平台账号不存在');
    if (acc.status === 'busy') {
      throw conflict('该账号当前正在执行采集任务，请等本次抓取结束后再打开登录窗口');
    }

    const [scraperCfg, proxyUrl] = await Promise.all([loadScraperConfig(db), resolveAccountProxyUrl(db, acc)]);
    const site = String(acc.site).trim().toUpperCase();
    const platform = acc.platform as Platform;

    await db.query(`UPDATE platform_accounts SET status = 'logging_in', updated_at = now() WHERE id = $1`, [accountId]);

    let win: Awaited<ReturnType<typeof launchManagedBrowserWindow>>;
    try {
      win = await launchManagedBrowserWindow({
        db,
        config: scraperCfg,
        kind: 'login',
        label: `登录窗 · ${String(acc.label)}`,
        platform,
        site,
        proxyUrl,
        profileKey: String(acc.profile_key),
        forcePersist: true,
        forceVisible: true,
        accountId,
      });
    } catch (err) {
      await db.query(
        `UPDATE platform_accounts SET status = 'idle', last_error = $2, updated_at = now() WHERE id = $1`,
        [accountId, (err as Error).message.slice(0, 250)],
      );
      throw err;
    }

    const resetAccountIdle = async () => {
      await db
        .query(`UPDATE platform_accounts SET status = 'idle', updated_at = now() WHERE id = $1 AND status = 'logging_in'`, [accountId])
        .catch(() => undefined);
    };
    win.onClosed(resetAccountIdle);

    const page = win.getLivePage() ?? (await win.context.newPage());
    const loginUrl = defaultAccountLoginUrl(platform, site);
    await ensureWindowVisible(win.context, page).catch(() => undefined);

    // 使用 commit 迅速拿到首跳响应，避免悬空的 domcontentloaded 与后续人工操作竞争
    await page.goto(loginUrl, { waitUntil: 'commit', timeout: 15_000 }).catch(() => undefined);
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => undefined);

    const session = registerInteractiveSession({
      purpose: 'login',
      platform,
      site,
      promptMessage: `请在窗口中完成 ${platform.toUpperCase()} (${site}) 买家账号登录（也可顺手设置前台收货邮编），完成后点击「保存登录态并退出」`,
      accountId,
      accountLabel: String(acc.label),
      page,
      window: win,
      viewport: win.viewport,
      ttlMs: 10 * 60_000,
      cleanup: async () => {
        await closeManagedWindow(win.windowId);
        await resetAccountIdle();
      },
    });

    return captureInteractiveFrame(session.sessionId);
  });
}

function detectPlatformAuthCookies(platform: Platform, cookies: Array<{ name: string; value: string }>): boolean {
  const names = new Set(cookies.filter((c) => c.value && c.value.length >= 2).map((c) => c.name));
  if (platform === 'mercadolibre') {
    return names.has('ssid') || names.has('orgnickp') || names.has('orguseridp') || names.has('nsa_rotok');
  }
  if (platform === 'temu') {
    return names.has('AccessToken') || names.has('api_uid') && cookies.length >= 6;
  }
  if (platform === 'ebay') {
    return names.has('s') || names.has('cid') || (names.has('nonsession') && cookies.length >= 8);
  }
  if (platform === 'walmart') {
    return names.has('CID') || names.has('auth') || cookies.length >= 10;
  }
  return cookies.length >= 5;
}

export async function finishAccountLoginSession(
  db: Db,
  sessionId: string,
  opts: { saveLogin: boolean },
): Promise<{ ok: boolean; account: PlatformAccount | null; cookieCount: number }> {
  const s = getManagedSession(sessionId);
  if (!s) throw notFound('登录窗口已关闭或已超时');
  if (s.purpose !== 'login' || !s.accountId) {
    throw badRequest('该会话不是平台账号登录窗口');
  }

  let cookieCount = 0;
  let autoDetectedLogin = false;
  try {
    const cookies = await s.page.context().cookies();
    cookieCount = cookies.length;
    autoDetectedLogin = detectPlatformAuthCookies(s.platform, cookies);
  } catch {
    /* context may already be closed */
  }

  const accountId = s.accountId;
  await closeInteractiveSession(sessionId);

  if (opts.saveLogin || autoDetectedLogin) {
    await db.query(
      `UPDATE platform_accounts SET
         login_state = 'logged_in',
         status = 'idle',
         cooling_until = NULL,
         last_gate = NULL,
         last_gate_url = NULL,
         cookie_count = GREATEST($2, cookie_count),
         last_login_at = now(),
         last_error = NULL,
         updated_at = now()
       WHERE id = $1`,
      [accountId, cookieCount],
    );
    await markGateEventsResolved(db, { accountId });
  } else {
    await db.query(`UPDATE platform_accounts SET status = 'idle', updated_at = now() WHERE id = $1`, [accountId]);
  }

  return {
    ok: true,
    account: await getPlatformAccount(db, accountId),
    cookieCount,
  };
}

interface NormalizedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

function extractCookieHeaderFromCurlOrFetch(raw: string): string | null {
  // 还原 Windows Copy as cURL (cmd) 的 ^ 转义符
  const unescaped = raw.includes('^"') || raw.includes('^&')
    ? raw.replace(/\^\r?\n/g, ' ').replace(/\^(.)/g, '$1')
    : raw;

  // 1) curl -b '...' / --cookie "..."
  const dashB = unescaped.match(/(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/m);
  if (dashB?.[2]?.includes('=')) return dashB[2];

  // 2) curl -H 'cookie: ...' / -H "Cookie: ..."
  const dashH = unescaped.match(/(?:-H|--header)\s+(['"])cookie:\s*([\s\S]*?)\1/im);
  if (dashH?.[2]?.includes('=')) return dashH[2];

  // 3) Copy as fetch JSON headers: "cookie": "..."
  const fetchCookie = unescaped.match(/["']cookie["']\s*:\s*(["'])([\s\S]*?)\1/i);
  if (fetchCookie?.[2]?.includes('=')) {
    try {
      if (fetchCookie[1] === '"') return JSON.parse(`"${fetchCookie[2]}"`) as string;
    } catch {
      /* fallback below */
    }
    return fetchCookie[2];
  }

  // 4) 多行请求头中包含 Cookie: ...
  const headerLine = unescaped.match(/^\s*cookie:\s*(.+)$/im);
  if (headerLine?.[1]?.includes('=')) return headerLine[1].trim();

  return null;
}

function parseTabSeparatedCookies(raw: string, fallbackDomain: string): NormalizedCookie[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: NormalizedCookie[] = [];
  for (const line of lines) {
    if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
    const cleanLine = line.replace(/^#HttpOnly_/, '');
    const cols = cleanLine.split('\t');
    if (cols.length < 2) continue;

    // Netscape cookies.txt 格式：domain \t flag \t path \t secure \t expiration \t name \t value
    if (cols.length >= 7 && /^(TRUE|FALSE)$/i.test(cols[1]!) && /^(TRUE|FALSE)$/i.test(cols[3]!)) {
      const domain = cols[0]!.trim() || fallbackDomain;
      const path = cols[2]!.trim() || '/';
      const secure = cols[3]!.toUpperCase() === 'TRUE';
      const exp = Number(cols[4]);
      const name = cols[5]!.trim();
      const value = cols[6] ?? '';
      if (!name || name.toLowerCase() === 'name') continue;
      out.push({
        name,
        value,
        domain,
        path,
        secure,
        ...(Number.isFinite(exp) && exp > 0 ? { expires: Math.floor(exp) } : {}),
      });
      continue;
    }

    // Chrome/Edge DevTools Application -> Cookies 整表复制格式：
    // Name(0) \t Value(1) \t Domain(2) \t Path(3) \t Expires(4) \t Size(5) \t HttpOnly(6) \t Secure(7) \t SameSite(8)
    const name = cols[0]!.trim();
    const value = cols[1] ?? '';
    if (!name || name.toLowerCase() === 'name' || name === '名称' || name.includes(' ')) continue;
    const rawDomain = cols[2]?.trim();
    const domain = rawDomain && rawDomain.includes('.') ? rawDomain : fallbackDomain;
    const path = cols[3]?.trim().startsWith('/') ? cols[3]!.trim() : '/';
    const expRaw = cols[4]?.trim() ?? '';
    const parsedMs = expRaw && !/session|会话/i.test(expRaw) ? Date.parse(expRaw) : NaN;
    const expires = Number.isFinite(parsedMs) && parsedMs > 0 ? Math.floor(parsedMs / 1000) : undefined;
    const httpOnly = cols[6]?.trim() === '✓';
    const sameSiteCol = (cols[8]?.trim() ?? '').toLowerCase();
    const sameSite: 'Strict' | 'Lax' | 'None' | undefined =
      sameSiteCol === 'none'
        ? 'None'
        : sameSiteCol === 'lax'
          ? 'Lax'
          : sameSiteCol === 'strict'
            ? 'Strict'
            : undefined;
    const secure = cols[7]?.trim() === '✓' || sameSite === 'None' || !cols[7];

    out.push({
      name,
      value,
      domain,
      path,
      httpOnly,
      secure,
      ...(expires ? { expires } : {}),
      ...(sameSite ? { sameSite } : {}),
    });
  }
  return out;
}

function expandSubdomainCookies(cookies: NormalizedCookie[], fallbackDomain: string): NormalizedCookie[] {
  const rootNoDot = fallbackDomain.replace(/^\./, '').toLowerCase();
  const rootWithDot = `.${rootNoDot}`;
  const seen = new Set(cookies.map((c) => `${c.domain}|${c.path}|${c.name}`));
  const extra: NormalizedCookie[] = [];

  for (const c of cookies) {
    const dom = c.domain.toLowerCase();
    // 若导出时 domain 为 www.mercadolibre.com.mx，自动补一份 .mercadolibre.com.mx 以便 listado. 子域名共享登录态
    if (dom === `www.${rootNoDot}` || dom === rootNoDot) {
      const key = `${rootWithDot}|/|${c.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        extra.push({ ...c, domain: rootWithDot, path: '/' });
      }
    }
  }
  return [...cookies, ...extra];
}

export function parseRawCookies(raw: string, fallbackDomain: string): NormalizedCookie[] {
  const trimmed = raw.trim();

  // 1) 先识别 Copy as cURL / Copy as fetch / 多行 HTTP Headers
  const extractedHeader = extractCookieHeaderFromCurlOrFetch(trimmed);
  if (extractedHeader) {
    const out: NormalizedCookie[] = [];
    for (const part of extractedHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (!name) continue;
      out.push({
        name,
        value,
        domain: fallbackDomain,
        path: '/',
        secure: true,
      });
    }
    if (out.length > 0) return expandSubdomainCookies(out, fallbackDomain);
  }

  if (/^\s*curl\b/i.test(trimmed) || /^\s*fetch\s*\(/i.test(trimmed)) {
    throw badRequest(
      '你粘贴的 cURL / fetch 命令里没有包含 Cookie（新版 Chrome 默认会在普通 Copy as cURL 中脱敏隐藏 Cookie）！请改用：按 F12 → 顶栏「应用 (Application)」→ 左侧「Cookie」点网站域名 → 点右侧表格按 Ctrl+A 全选、Ctrl+C 复制粘贴',
    );
  }

  // 2) JSON 数组或 { cookies: [...] }（Cookie-Editor / EditThisCookie）
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw badRequest('Cookie JSON 格式不正确，请粘贴完整的 JSON 数组、Copy as cURL 或 Cookie 键值对');
    }
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cookies?: unknown[] }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!arr) throw badRequest('Cookie JSON 须为数组格式（如 Cookie-Editor 导出格式）');

    const out: NormalizedCookie[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim() : '';
      const value = c.value != null ? String(c.value) : '';
      if (!name) continue;
      const domain = typeof c.domain === 'string' && c.domain.trim() ? c.domain.trim() : fallbackDomain;
      const path = typeof c.path === 'string' && c.path.trim() ? c.path.trim() : '/';
      const rawExp = Number(c.expirationDate ?? c.expires);
      const sameSiteRaw = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : '';
      const sameSite: 'Strict' | 'Lax' | 'None' | undefined =
        sameSiteRaw === 'strict'
          ? 'Strict'
          : sameSiteRaw === 'none' || sameSiteRaw === 'no_restriction'
            ? 'None'
            : sameSiteRaw === 'lax'
              ? 'Lax'
              : undefined;
      out.push({
        name,
        value,
        domain,
        path,
        ...(Number.isFinite(rawExp) && rawExp > 0 ? { expires: Math.floor(rawExp) } : {}),
        ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
        ...(typeof c.secure === 'boolean' ? { secure: c.secure } : sameSite === 'None' ? { secure: true } : {}),
        ...(sameSite ? { sameSite } : {}),
      });
    }
    if (out.length === 0) throw badRequest('未解析到有效的 Cookie 条目');
    return expandSubdomainCookies(out, fallbackDomain);
  }

  // 3) Tab 分隔表格（DevTools Application -> Cookies Ctrl+A 复制 或 Netscape cookies.txt）
  if (trimmed.includes('\t')) {
    const tsv = parseTabSeparatedCookies(trimmed, fallbackDomain);
    if (tsv.length > 0) return expandSubdomainCookies(tsv, fallbackDomain);
  }

  // 4) 普通浏览器请求头格式：Cookie: k1=v1; k2=v2
  const stripped = trimmed.replace(/^cookie:\s*/i, '');
  const out: NormalizedCookie[] = [];
  for (const part of stripped.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name || name.includes('\n')) continue;
    out.push({
      name,
      value,
      domain: fallbackDomain,
      path: '/',
      secure: true,
    });
  }
  if (out.length === 0) {
    throw badRequest('未能识别 Cookie 内容，支持粘贴：Copy as cURL、F12 Cookies 整表复制、Cookie-Editor JSON 或 key=value 字符串');
  }
  return expandSubdomainCookies(out, fallbackDomain);
}

const SITE_COOKIE_TZ: Record<string, string> = {
  US: 'America%2FNew_York',
  CA: 'America%2FToronto',
  MX: 'America%2FMexico_City',
  BR: 'America%2FSao_Paulo',
  GB: 'Europe%2FLondon',
  UK: 'Europe%2FLondon',
  DE: 'Europe%2FBerlin',
  FR: 'Europe%2FParis',
  ES: 'Europe%2FMadrid',
  IT: 'Europe%2FRome',
  AU: 'Australia%2FSydney',
  JP: 'Asia%2FTokyo',
};

function sanitizeCookiesForSite(cookies: NormalizedCookie[], platform: Platform, site: string): NormalizedCookie[] {
  const targetTz = SITE_COOKIE_TZ[site];
  return cookies
    .filter((c) => c.name !== '__cf_bm')
    .map((c) => {
      if (c.name === 'timezone' && targetTz && /asia/i.test(c.value)) {
        return { ...c, value: targetTz };
      }
      if (platform === 'temu' && c.name === 'language' && /^zh/i.test(c.value) && ['US', 'CA', 'GB', 'UK', 'AU'].includes(site)) {
        return { ...c, value: 'en' };
      }
      return c;
    });
}

export async function importAccountCookies(
  db: Db,
  accountId: number,
  cookiesRaw: string,
): Promise<{ account: PlatformAccount; importedCount: number }> {
  const active = findActiveLoginSessionForAccount(accountId);
  if (active) await closeInteractiveSession(active.sessionId);

  const { rows } = await db.query<Row>('SELECT * FROM platform_accounts WHERE id = $1', [accountId]);
  const acc = rows[0];
  if (!acc) throw notFound('平台账号不存在');
  if (acc.status === 'busy') throw conflict('该账号正在执行采集任务，请稍后再导入 Cookie');

  const platform = acc.platform as Platform;
  const site = String(acc.site).trim().toUpperCase();
  const fallbackDomain = defaultPlatformDomain(platform, site);
  const cookies = sanitizeCookiesForSite(parseRawCookies(cookiesRaw, fallbackDomain), platform, site);

  const scraperCfg = await loadScraperConfig(db);
  const win = await launchManagedBrowserWindow({
    db,
    config: { ...scraperCfg, headless: true },
    kind: 'login',
    label: `导入 Cookie · ${String(acc.label)}`,
    platform,
    site,
    proxyUrl: null,
    profileKey: String(acc.profile_key),
    forcePersist: true,
    accountId,
    lockWaitMs: 3000,
  });

  let totalCookies = cookies.length;
  try {
    await win.context.addCookies(cookies);
    const all = await win.context.cookies();
    totalCookies = all.length;
  } finally {
    await closeManagedWindow(win.windowId);
  }

  await db.query(
    `UPDATE platform_accounts SET
       login_state = 'logged_in',
       status = 'idle',
       cooling_until = NULL,
       last_gate = NULL,
       last_gate_url = NULL,
       cookie_count = $2,
       last_login_at = now(),
       last_error = NULL,
       updated_at = now()
     WHERE id = $1`,
    [accountId, totalCookies],
  );
  await markGateEventsResolved(db, { accountId });

  return {
    account: (await getPlatformAccount(db, accountId))!,
    importedCount: cookies.length,
  };
}

/**
 * 人工过完验证或完成检查后，一键解除账号 needs_human / cooling 熔断状态并重置调速器至初始节奏。
 */
export async function resetAccountReady(db: Db, id: number): Promise<PlatformAccount> {
  const existing = await getPlatformAccount(db, id);
  if (!existing) throw notFound('平台账号不存在');
  if (existing.status === 'busy') throw conflict('该账号当前正在执行采集中');

  const cfg = await loadScraperConfig(db);
  await db.query(
    `UPDATE platform_accounts SET
       status = 'idle',
       cooling_until = NULL,
       last_gate = NULL,
       last_gate_url = NULL,
       last_error = NULL,
       gov_interval_sec = $2,
       updated_at = now()
     WHERE id = $1`,
    [id, cfg.paceStartSec],
  );
  await markGateEventsResolved(db, { accountId: id });
  return (await getPlatformAccount(db, id))!;
}

/**
 * 一键批量初始化「持久化浏览器槽位池（acc01..accN）」并 1 对 1 固定绑定多行 SOCKS5/HTTP 代理。
 */
export async function batchInitPlatformAccounts(
  db: Db,
  input: BatchInitAccountsInput,
): Promise<BatchInitAccountsResponse> {
  const site = (input.site || (input.platform === 'mercadolibre' ? 'MX' : 'US')).trim().toUpperCase();
  const proxyLines = (input.proxyUrls || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('#'));

  const parsedProxies = proxyLines.map((line) => parseProxySpec(line));
  const cfg = await loadScraperConfig(db);
  const customPrefix = input.labelPrefix?.trim();

  let createdCount = 0;
  let updatedCount = 0;
  let proxyBoundCount = 0;
  const touchedIds: number[] = [];

  await withTx(db, async (tx) => {
    for (let i = 1; i <= input.slotCount; i++) {
      const code = String(i).padStart(2, '0');
      const label = customPrefix
        ? `${customPrefix.replace(/[-_\s]+$/, '')}-${code}`
        : `${input.platform.toUpperCase()}-${site}-acc${code}`;
      const profileKey = `slot_${input.platform}_${site.toLowerCase()}_acc${code}`;
      const pSpec = parsedProxies[i - 1] ?? null;

      let proxyId: number | null = null;
      if (pSpec) {
        const dupPx = await tx.query<{ id: number }>('SELECT id FROM proxies WHERE proxy_url = $1 LIMIT 1', [
          pSpec.canonicalUrl,
        ]);
        if (dupPx.rows[0]) {
          proxyId = Number(dupPx.rows[0].id);
        } else {
          const pxLabel = `${site} 槽位代理-${code} (${pSpec.host}:${pSpec.port})`;
          const insPx = await tx.query<{ id: number }>(
            `INSERT INTO proxies (label, proxy_url, masked_label, country)
             VALUES ($1, $2, $3, $4) RETURNING id`,
            [pxLabel, pSpec.canonicalUrl, pSpec.maskedLabel, site],
          );
          proxyId = Number(insPx.rows[0]!.id);
        }
        proxyBoundCount++;
      }

      const existing = await tx.query<{ id: number }>(
        `SELECT id FROM platform_accounts
         WHERE (platform = $1 AND site = $2 AND label = $3) OR profile_key = $4
         LIMIT 1`,
        [input.platform, site, label, profileKey],
      );

      if (existing.rows[0]) {
        const accId = Number(existing.rows[0].id);
        if (pSpec) {
          await tx.query(
            `UPDATE platform_accounts SET
               enabled = TRUE,
               proxy_id = $2,
               proxy_url = $3,
               proxy_label = $4,
               updated_at = now()
             WHERE id = $1`,
            [accId, proxyId, pSpec.canonicalUrl, pSpec.maskedLabel],
          );
        } else {
          await tx.query(`UPDATE platform_accounts SET enabled = TRUE, updated_at = now() WHERE id = $1`, [accId]);
        }
        updatedCount++;
        touchedIds.push(accId);
      } else {
        const ins = await tx.query<{ id: number }>(
          `INSERT INTO platform_accounts (
             platform, site, label, profile_key, proxy_id, proxy_url, proxy_label, gov_interval_sec
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id`,
          [
            input.platform,
            site,
            label,
            profileKey,
            proxyId,
            pSpec?.canonicalUrl ?? null,
            pSpec?.maskedLabel ?? null,
            cfg.paceStartSec,
          ],
        );
        createdCount++;
        touchedIds.push(Number(ins.rows[0]!.id));
      }
    }
  });

  const all = await listPlatformAccounts(db);
  const idSet = new Set(touchedIds);
  return {
    createdCount,
    updatedCount,
    proxyBoundCount,
    accounts: all.filter((a) => idSet.has(a.id)),
  };
}
