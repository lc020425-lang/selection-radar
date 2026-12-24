import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { mkdir, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  ProxyRow,
  ProxySubscription,
  ProxySubscriptionCreateInput,
  ProxySubscriptionSyncResponse,
  ProxySubscriptionUpdateInput,
} from '@radar/contracts';
import type { Db, Queryable } from '../db';
import { withTx } from '../db';
import { badRequest, notFound } from '../http';
import { parseProxySpec } from '../services/proxySpec';
import { testProxyConnectivity } from './socksBridge';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const IS_TEST = process.env.NODE_ENV === 'test';
const CONTROLLER_HOST = '127.0.0.1';
const CONTROLLER_PORT = Number(
  process.env.MIHOMO_CONTROLLER_PORT || (IS_TEST ? 43500 + (process.pid % 400) : 42990),
);
const LISTENER_PORT_BASE = Number(
  process.env.MIHOMO_PORT_BASE || (IS_TEST ? 45001 + ((process.pid % 20) * 100) : 42001),
);
const MAX_MANAGED_NODES = 240;

let mihomoProc: ChildProcess | null = null;
let controllerSecret = randomBytes(12).toString('hex');

export function resolveMihomoWorkDir(): string {
  if (process.env.MIHOMO_WORK_DIR?.trim()) {
    return path.resolve(process.env.MIHOMO_WORK_DIR.trim());
  }
  if (process.env.SCRAPER_PROFILES_DIR?.trim()) {
    return path.resolve(path.dirname(process.env.SCRAPER_PROFILES_DIR.trim()), 'mihomo');
  }
  if (process.env.NODE_ENV === 'test') {
    return path.join(os.tmpdir(), `radar-test-mihomo-${process.pid}`);
  }
  return path.resolve(process.cwd(), '.mihomo');
}

export function resolveMihomoBinary(): string | null {
  if (process.env.MIHOMO_BIN !== undefined) {
    const customBin = process.env.MIHOMO_BIN.trim();
    return customBin && existsSync(customBin) ? customBin : null;
  }

  const workDir = resolveMihomoWorkDir();
  const localBin = path.join(workDir, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
  if (existsSync(localBin)) {
    return localBin;
  }

  const systemCandidates = [
    process.platform === 'win32' ? 'D:\\Clash Verge\\verge-mihomo.exe' : '/usr/local/bin/mihomo',
    process.platform === 'win32' ? 'C:\\Program Files\\Clash Verge\\verge-mihomo.exe' : '/usr/bin/mihomo',
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Clash Verge', 'verge-mihomo.exe')
      : '/app/.mihomo/mihomo',
  ].filter((p): p is string => Boolean(p));

  for (const p of systemCandidates) {
    if (!existsSync(p)) continue;
    // Clash Verge Service refuses to start its core if any external `verge-mihomo.exe` is running.
    // Copy to an isolated `mihomo.exe` inside workDir so both coexist without conflict.
    if (process.platform === 'win32' && /verge-mihomo(?:-alpha)?\.exe$/i.test(p)) {
      try {
        mkdirSync(workDir, { recursive: true });
        copyFileSync(p, localBin);
        return localBin;
      } catch {
        return p;
      }
    }
    return p;
  }
  return null;
}

export function maskSubscriptionUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    const tail = segs[segs.length - 1] || '';
    const maskedTail =
      tail.length > 8 ? `${tail.slice(0, 4)}***${tail.slice(-3)}` : tail ? `${tail.slice(0, 2)}***` : '';
    const prefix = segs.length > 1 ? `/${segs.slice(0, -1).join('/')}/${maskedTail}` : `/${maskedTail}`;
    return `${u.protocol}//${u.host}${prefix}`;
  } catch {
    return `${rawUrl.slice(0, 18)}***`;
  }
}

export function isInfoPseudoNode(name: string): boolean {
  return /剩余流量|套餐到期|距离下次重置|到期时间|官网|群组|频道|重置|维护|过期|失联|倍率说明|使用说明|traffic|expire|website|reset\s*in/i.test(
    name,
  );
}

export function inferNodeCountryAndTier(name: string): {
  country: string | null;
  qualityTier: 'residential' | 'iepl' | 'high_multiplier' | 'standard';
} {
  const s = name.trim();
  const rules: Array<[string, RegExp]> = [
    [
      'US',
      /🇺🇸|\bUS\b|\bUSA\b|美国|美西|美东|洛杉矶|圣何塞|硅谷|西雅图|纽约|芝加哥|达拉斯|亚特兰大|凤凰城|波特兰|弗吉尼亚|迈阿密|丹佛|Los\s*Angeles|San\s*Jose|Seattle|New\s*York|Dallas|Chicago|Silicon/i,
    ],
    ['MX', /🇲🇽|\bMX\b|\bMEX\b|墨西哥|Mexico/i],
    ['BR', /🇧🇷|\bBR\b|\bBRA\b|巴西|圣保罗|Brazil|Paulo/i],
    ['AR', /🇦🇷|\bAR\b|\bARG\b|阿根廷|Argentina/i],
    ['CL', /🇨🇱|\bCL\b|\bCHL\b|智利|Chile/i],
    ['CO', /🇨🇴|\bCO\b|\bCOL\b|哥伦比亚|Colombia/i],
    ['CA', /🇨🇦|\bCA\b|\bCAN\b|加拿大|多伦多|温哥华|蒙特利尔|Toronto|Vancouver|Canada/i],
    ['GB', /🇬🇧|\bUK\b|\bGB\b|\bGBR\b|英国|伦敦|曼彻斯特|London|Britain/i],
    ['DE', /🇩🇪|\bDE\b|\bDEU\b|德国|法兰克福|慕尼黑|柏林|Frankfurt|Germany/i],
    ['FR', /🇫🇷|\bFR\b|\bFRA\b|法国|巴黎|马赛|Paris|France/i],
    ['IT', /🇮🇹|\bIT\b|\bITA\b|意大利|米兰|罗马|Milan|Italy/i],
    ['ES', /🇪🇸|\bES\b|\bESP\b|西班牙|马德里|Madrid|Spain/i],
    ['NL', /🇳🇱|\bNL\b|\bNLD\b|荷兰|阿姆斯特丹|Netherlands|Amsterdam/i],
    ['JP', /🇯🇵|\bJP\b|\bJPN\b|日本|东京|大阪|埼玉|名古屋|Tokyo|Osaka|Japan/i],
    ['KR', /🇰🇷|\bKR\b|\bKOR\b|韩国|首尔|春川|Seoul|Korea/i],
    ['SG', /🇸🇬|\bSG\b|\bSGP\b|新加坡|狮城|Singapore/i],
    ['AU', /🇦🇺|\bAU\b|\bAUS\b|澳大利亚|澳洲|悉尼|墨尔本|Sydney|Melbourne|Australia/i],
    ['TW', /🇹🇼|\bTW\b|\bTWN\b|台湾|台北|新北|彰化|Taiwan|Taipei/i],
    ['HK', /🇭🇰|\bHK\b|\bHKG\b|香港|深港|沪港|广港|Hong\s*Kong/i],
    ['TR', /🇹🇷|\bTR\b|\bTUR\b|土耳其|伊斯坦布尔|Turkey/i],
    ['IN', /🇮🇳|\bIN\b|\bIND\b|印度|孟买|India/i],
    ['MY', /🇲🇾|\bMY\b|\bMYS\b|马来西亚|大马|吉隆坡|Malaysia/i],
    ['SG', /🇸🇬|\bSG\b|\bSGP\b|新加坡|狮城|Singapore/i],
    ['TH', /🇹🇭|\bTH\b|\bTHA\b|泰国|曼谷|Thailand/i],
    ['VN', /🇻🇳|\bVN\b|\bVNM\b|越南|胡志明|河内|Vietnam/i],
    ['PH', /🇵🇭|\bPH\b|\bPHL\b|菲律宾|马尼拉|Philippines/i],
    ['ID', /🇮🇩|\bID\b|\bIDN\b|印尼|印度尼西亚|雅加达|Indonesia/i],
    ['AE', /🇦🇪|\bAE\b|\bUAE\b|阿联酋|迪拜|Dubai/i],
  ];

  let country: string | null = null;
  for (const [code, re] of rules) {
    if (re.test(s)) {
      country = code;
      break;
    }
  }

  let qualityTier: 'residential' | 'iepl' | 'high_multiplier' | 'standard' = 'standard';
  if (/家宽|住宅|原生|双\s*ISP|\bISP\b|Residential|Native|AT&T|Verizon|Comcast|T-Mobile/i.test(s)) {
    qualityTier = 'residential';
  } else if (/(?:[5-9]|\d{2,})\s*[xX倍]|[xX]\s*(?:[5-9]|\d{2,})/.test(s)) {
    qualityTier = 'high_multiplier';
  } else if (/IEPL|IPLC|专线|BGP|唯云|深港|沪日|广港/i.test(s)) {
    qualityTier = 'iepl';
  }

  return { country, qualityTier };
}

function parseUserInfoHeader(raw: string | null): {
  trafficUsedGb: number | null;
  trafficTotalGb: number | null;
  expiresAt: string | null;
} {
  if (!raw) return { trafficUsedGb: null, trafficTotalGb: null, expiresAt: null };
  const kv: Record<string, number> = {};
  for (const part of raw.split(';')) {
    const [k, v] = part.split('=').map((x) => x?.trim().toLowerCase());
    if (k && v && Number.isFinite(Number(v))) kv[k] = Number(v);
  }
  const usedBytes = (kv.upload ?? 0) + (kv.download ?? 0);
  const totalBytes = kv.total ?? 0;
  const trafficUsedGb = usedBytes > 0 ? Math.round((usedBytes / 1024 ** 3) * 100) / 100 : null;
  const trafficTotalGb = totalBytes > 0 ? Math.round((totalBytes / 1024 ** 3) * 100) / 100 : null;
  const expiresAt = kv.expire && kv.expire > 1_000_000_000 ? new Date(kv.expire * 1000).toISOString() : null;
  return { trafficUsedGb, trafficTotalGb, expiresAt };
}

async function fetchViaLocalProxyCurl(
  url: string,
  proxyCandidates: string[],
): Promise<{ content: string; userInfoHeader: string | null } | null> {
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  for (const px of proxyCandidates) {
    const out = await new Promise<string | null>((resolve) => {
      execFile(
        curlBin,
        ['-fsSL', '-i', '--max-time', '20', '-A', 'clash-verge/v2.0.2 mihomo/1.19.0', '-x', px, url],
        { maxBuffer: 12 * 1024 * 1024, windowsHide: true },
        (err, stdout) => resolve(err ? null : stdout),
      );
    });
    if (out && out.length > 20) {
      const splitIdx = out.lastIndexOf('\r\n\r\n');
      const headerBlock = splitIdx > 0 ? out.slice(0, splitIdx) : '';
      const body = (splitIdx > 0 ? out.slice(splitIdx + 4) : out).trim();
      const m = headerBlock.match(/^subscription-userinfo:\s*(.+)$/im);
      if (body.length >= 10) {
        return { content: body, userInfoHeader: m?.[1]?.trim() ?? null };
      }
    }
  }
  return null;
}

async function fetchSubscriptionContent(
  db: Queryable,
  url: string,
): Promise<{ content: string; trafficUsedGb: number | null; trafficTotalGb: number | null; expiresAt: string | null }> {
  const headers = {
    'User-Agent': 'clash-verge/v2.0.2 mihomo/1.19.0',
    Accept: '*/*',
  };

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) {
      throw badRequest(`机场订阅返回 HTTP ${res.status}，请检查订阅链接是否过期`);
    }
    const content = (await res.text()).trim();
    if (content.length < 10) {
      throw badRequest('机场订阅返回内容为空');
    }
    const meta = parseUserInfoHeader(res.headers.get('subscription-userinfo'));
    return { content, ...meta };
  } catch (directErr) {
    // 若国内本地网络直连订阅域名被阻断，自动尝试借道本机已开启的代理端口拉取订阅
    const pxRows = await db
      .query<{ proxy_url: string }>(
        `SELECT proxy_url FROM proxies WHERE enabled = TRUE AND subscription_id IS NULL ORDER BY health_score DESC LIMIT 3`,
      )
      .catch(() => ({ rows: [] as Array<{ proxy_url: string }> }));
    const candidates = [
      ...new Set([
        ...pxRows.rows.map((r) => r.proxy_url).filter((u) => /^https?:\/\//i.test(u)),
        'http://127.0.0.1:17891',
        'http://127.0.0.1:7897',
        'http://127.0.0.1:7890',
      ]),
    ];
    const fallback = await fetchViaLocalProxyCurl(url, candidates);
    if (fallback) {
      const meta = parseUserInfoHeader(fallback.userInfoHeader);
      return { content: fallback.content, ...meta };
    }
    if ((directErr as { statusCode?: number }).statusCode === 400) throw directErr;
    throw badRequest(`拉取机场订阅失败（请检查订阅链接是否有效或网络是否可达）：${(directErr as Error).message}`);
  }
}

function tryDecodeBase64Text(raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]{24,}$/.test(compact) || raw.includes('proxies:')) return raw;
  try {
    const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64').toString('utf8').trim();
    if (/^(?:ss|ssr|vmess|vless|trojan|hy2|hysteria2|tuic|socks5|http|https):\/\//im.test(decoded)) {
      return decoded;
    }
  } catch {
    /* keep raw */
  }
  return raw;
}

/**
 * 纯 Node 直解兜底：当订阅返回标准 socks5:// 或 http:// 节点列表（或测试环境无 mihomo 二进制）时直接解析。
 */
function parseDirectStandardNodes(rawContent: string): Array<{
  name: string;
  proxyUrl: string;
  maskedLabel: string;
  protocol: string;
}> {
  const decoded = tryDecodeBase64Text(rawContent);
  const out: Array<{ name: string; proxyUrl: string; maskedLabel: string; protocol: string }> = [];

  for (const rawLine of decoded.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^(?:socks5|http|https):\/\//i.test(line)) {
      let hashName = '';
      let cleanUrl = line;
      const hashIdx = line.indexOf('#');
      if (hashIdx > 0) {
        cleanUrl = line.slice(0, hashIdx).trim();
        try {
          hashName = decodeURIComponent(line.slice(hashIdx + 1).trim());
        } catch {
          hashName = line.slice(hashIdx + 1).trim();
        }
      }
      try {
        const parsed = parseProxySpec(cleanUrl);
        const name = hashName || `${parsed.host}:${parsed.port}`;
        if (isInfoPseudoNode(name)) continue;
        out.push({
          name,
          proxyUrl: parsed.canonicalUrl,
          maskedLabel: parsed.maskedLabel,
          protocol: parsed.proxyType,
        });
      } catch {
        /* skip malformed line */
      }
    }
  }
  return out;
}

async function controllerFetch(
  pathname: string,
  init?: RequestInit,
  timeoutMs = 6000,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const res = await fetch(`http://${CONTROLLER_HOST}:${CONTROLLER_PORT}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${controllerSecret}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`Mihomo controller ${pathname} HTTP ${res.status}: ${txt.slice(0, 120)}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function isControllerAlive(): Promise<boolean> {
  if (!mihomoProc || mihomoProc.killed) return false;
  try {
    await controllerFetch('/version', undefined, 1800);
    return true;
  } catch {
    return false;
  }
}

export interface ListenerAssignment {
  subId: number;
  nodeName: string;
  port: number;
  listenerProxyKey: string;
}

function escapeMihomoFilterRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMihomoConfigYaml(
  subIds: number[],
  listeners: ListenerAssignment[],
): string {
  const lines: string[] = [
    'mixed-port: 0',
    'mode: rule',
    'log-level: warning',
    'ipv6: false',
    `external-controller: ${CONTROLLER_HOST}:${CONTROLLER_PORT}`,
    `secret: ${JSON.stringify(controllerSecret)}`,
  ];

  if (subIds.length > 0) {
    lines.push('proxy-providers:');
    for (const id of subIds) {
      lines.push(`  sub_${id}:`);
      lines.push('    type: file');
      lines.push(`    path: ./providers/sub_${id}.yaml`);
    }
  }

  if (listeners.length > 0) {
    lines.push('proxy-groups:');
    for (const l of listeners) {
      lines.push(`  - name: G_${l.port}`);
      lines.push('    type: select');
      lines.push('    use:');
      lines.push(`      - sub_${l.subId}`);
      lines.push(`    filter: ${JSON.stringify(`^${escapeMihomoFilterRegex(l.nodeName)}$`)}`);
    }
    lines.push('listeners:');
    for (const l of listeners) {
      lines.push(`  - name: L_${l.port}`);
      lines.push('    type: mixed');
      lines.push(`    port: ${l.port}`);
      lines.push('    listen: 127.0.0.1');
      lines.push(`    proxy: G_${l.port}`);
    }
  }

  lines.push('rules:', '  - MATCH,DIRECT', '');
  return lines.join('\n');
}

async function startOrReloadMihomo(configYaml: string): Promise<void> {
  const bin = resolveMihomoBinary();
  if (!bin) throw new Error('未检测到 Mihomo (Clash.Meta) 内核');

  const workDir = resolveMihomoWorkDir();
  await mkdir(path.join(workDir, 'providers'), { recursive: true });
  const configPath = path.join(workDir, 'config.yaml');
  await writeFile(configPath, configYaml, 'utf8');

  if (await isControllerAlive()) {
    await controllerFetch(
      '/configs?force=true',
      {
        method: 'PUT',
        body: JSON.stringify({ path: configPath }),
      },
      8000,
    );
    return;
  }

  if (mihomoProc) {
    mihomoProc.kill();
    mihomoProc = null;
  }

  controllerSecret = randomBytes(12).toString('hex');
  const freshYaml = configYaml.replace(/^secret:.*$/m, `secret: ${JSON.stringify(controllerSecret)}`);
  await writeFile(configPath, freshYaml, 'utf8');

  const child = spawn(bin, ['-d', workDir, '-f', configPath], {
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  child.on('exit', () => {
    if (mihomoProc === child) mihomoProc = null;
  });
  mihomoProc = child;

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (await isControllerAlive()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('启动 Mihomo 多端口订阅网关超时');
}

export function shutdownSubscriptionBridge(): void {
  if (mihomoProc) {
    try {
      mihomoProc.kill();
    } catch {
      /* ignore */
    }
    mihomoProc = null;
  }
}

let inFlightMihomoEnsure: Promise<void> | null = null;

/**
 * 若目标代理指向本机 Mihomo 托管多端口区间（127.0.0.1:LISTENER_PORT_BASE..），
 * 在拉起内置浏览器前校验 Mihomo 控制面是否存活，若意外退出则自动单飞重建，防止窗口报 ERR_PROXY_CONNECTION_FAILED。
 */
export async function ensureMihomoAliveForProxy(db: Queryable, proxyUrl: string | null | undefined): Promise<void> {
  if (!proxyUrl) return;
  let parsed: URL;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    return;
  }
  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port);
  if ((host !== '127.0.0.1' && host !== 'localhost') || !Number.isInteger(port)) return;
  if (port < LISTENER_PORT_BASE || port >= LISTENER_PORT_BASE + 800) return;

  if (await isControllerAlive()) return;
  if (!inFlightMihomoEnsure) {
    inFlightMihomoEnsure = rebuildSubscriptionBridgeFromDb(db)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        inFlightMihomoEnsure = null;
      });
  }
  await inFlightMihomoEnsure;
}

function stablePortForNode(usedPorts: Set<number>, subId: number, nodeName: string, preferredPort?: number | null): number {
  if (preferredPort && preferredPort >= LISTENER_PORT_BASE && preferredPort < LISTENER_PORT_BASE + 800 && !usedPorts.has(preferredPort)) {
    usedPorts.add(preferredPort);
    return preferredPort;
  }
  const hash = createHash('md5').update(`${subId}:${nodeName}`).digest();
  const offset = ((hash[0]! << 8) | hash[1]!) % 500;
  for (let step = 0; step < 600; step++) {
    const candidate = LISTENER_PORT_BASE + ((offset + step) % 600);
    if (!usedPorts.has(candidate)) {
      usedPorts.add(candidate);
      return candidate;
    }
  }
  const fallback = LISTENER_PORT_BASE + usedPorts.size;
  usedPorts.add(fallback);
  return fallback;
}

/**
 * 根据数据库内当前启用的全部订阅与节点，重建并热重载 Mihomo 多端口网关（服务启动或订阅变更时调用）。
 */
export async function rebuildSubscriptionBridgeFromDb(db: Queryable): Promise<{ running: boolean; listeners: number }> {
  const bin = resolveMihomoBinary();
  if (!bin) return { running: false, listeners: 0 };

  const subsRes = await db.query<{ id: number }>(
    `SELECT id FROM proxy_subscriptions WHERE enabled = TRUE ORDER BY id ASC`,
  );
  const workDir = resolveMihomoWorkDir();
  const activeSubIds = subsRes.rows
    .map((r) => Number(r.id))
    .filter((id) => existsSync(path.join(workDir, 'providers', `sub_${id}.yaml`)));

  if (activeSubIds.length === 0) {
    shutdownSubscriptionBridge();
    return { running: false, listeners: 0 };
  }

  const nodesRes = await db.query<{
    id: number;
    subscription_id: number;
    sub_node_name: string;
    sub_port: number | null;
  }>(
    `SELECT id, subscription_id, sub_node_name, sub_port
     FROM proxies
     WHERE subscription_id = ANY($1::int[])
       AND sub_node_name IS NOT NULL
       AND sub_port IS NOT NULL
       AND enabled = TRUE
     ORDER BY id ASC
     LIMIT $2`,
    [activeSubIds, MAX_MANAGED_NODES],
  );

  const listeners: ListenerAssignment[] = nodesRes.rows.map((r) => ({
    subId: Number(r.subscription_id),
    nodeName: String(r.sub_node_name),
    port: Number(r.sub_port),
    listenerProxyKey: String(r.sub_node_name),
  }));

  const yaml = buildMihomoConfigYaml(activeSubIds, listeners);
  await startOrReloadMihomo(yaml);
  return { running: true, listeners: listeners.length };
}

async function mapSubscriptionRow(db: Queryable, r: Row): Promise<ProxySubscription> {
  const counts = await db.query<{ total: string; healthy: string }>(
    `SELECT COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE enabled AND status = 'idle' AND health_score >= 60)::text AS healthy
     FROM proxies WHERE subscription_id = $1`,
    [r.id],
  );
  return {
    id: Number(r.id),
    name: String(r.name),
    maskedUrl: String(r.masked_url),
    enabled: Boolean(r.enabled),
    autoRefreshHours: Number(r.auto_refresh_hours ?? 12),
    nodeCount: Number(counts.rows[0]?.total ?? 0),
    healthyCount: Number(counts.rows[0]?.healthy ?? 0),
    trafficUsedGb: r.traffic_used_gb != null ? Number(r.traffic_used_gb) : null,
    trafficTotalGb: r.traffic_total_gb != null ? Number(r.traffic_total_gb) : null,
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    lastSyncedAt: r.last_synced_at ? new Date(r.last_synced_at).toISOString() : null,
    lastError: r.last_error ? String(r.last_error) : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export async function listProxySubscriptions(db: Queryable): Promise<ProxySubscription[]> {
  const { rows } = await db.query<Row>(`SELECT * FROM proxy_subscriptions ORDER BY id ASC`);
  return Promise.all(rows.map((r) => mapSubscriptionRow(db, r)));
}

async function runWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = items[idx++]!;
      await worker(cur);
    }
  });
  await Promise.all(runners);
}

/**
 * 对代理池内所有启用节点（或指定订阅节点）执行高速并发延迟测速与死节点自动隔离。
 */
export async function probeAllProxiesHealth(
  db: Db,
  opts?: { subscriptionId?: number },
): Promise<{ probed: number; healthy: number; dead: number }> {
  await rebuildSubscriptionBridgeFromDb(db).catch(() => undefined);
  const controllerUp = await isControllerAlive();

  const conds = ['enabled = TRUE'];
  const params: unknown[] = [];
  if (opts?.subscriptionId) {
    params.push(opts.subscriptionId);
    conds.push(`subscription_id = $${params.length}`);
  }

  const { rows } = await db.query<{
    id: number;
    proxy_url: string;
    country: string | null;
    sub_node_name: string | null;
    sub_port: number | null;
  }>(`SELECT id, proxy_url, country, sub_node_name, sub_port FROM proxies WHERE ${conds.join(' AND ')} ORDER BY id ASC`, params);

  let healthy = 0;
  let dead = 0;

  await runWithConcurrency(rows, 10, async (row) => {
    if (controllerUp && row.sub_node_name && row.sub_port) {
      try {
        const groupName = encodeURIComponent(`G_${row.sub_port}`);
        const target = encodeURIComponent('https://www.gstatic.com/generate_204');
        const res = (await controllerFetch(`/proxies/${groupName}/delay?url=${target}&timeout=5500`, undefined, 6500)) as {
          delay?: number;
        } | null;
        const delay = Number(res?.delay ?? 0);
        if (delay > 0) {
          healthy++;
          const score = delay <= 220 ? 100 : delay <= 500 ? 92 : 82;
          await db.query(
            `UPDATE proxies SET
               status = CASE WHEN status = 'busy' THEN 'busy' ELSE 'idle' END,
               cooldown_until = NULL,
               latency_ms = $2,
               health_score = $3,
               last_error = NULL,
               updated_at = now()
             WHERE id = $1`,
            [row.id, delay, score],
          );
          return;
        }
      } catch {
        /* mark error below */
      }
      dead++;
      await db.query(
        `UPDATE proxies SET
           status = CASE WHEN status = 'busy' THEN 'busy' ELSE 'error' END,
           latency_ms = NULL,
           health_score = 25,
           last_error = '机场节点测速超时或不可达（分配器自动跳过）',
           updated_at = now()
         WHERE id = $1`,
        [row.id],
      );
      return;
    }

    const res = await testProxyConnectivity(row.proxy_url);
    if (res.ok) {
      healthy++;
      await db.query(
        `UPDATE proxies SET
           country = COALESCE($2, country),
           status = CASE WHEN status = 'busy' THEN 'busy' ELSE 'idle' END,
           cooldown_until = NULL,
           latency_ms = $3,
           health_score = LEAST(100, GREATEST(85, health_score + 8)),
           last_error = NULL,
           updated_at = now()
         WHERE id = $1`,
        [row.id, res.country, res.latencyMs],
      );
    } else {
      dead++;
      await db.query(
        `UPDATE proxies SET
           status = CASE WHEN status = 'busy' THEN 'busy' ELSE 'error' END,
           latency_ms = NULL,
           health_score = GREATEST(20, health_score - 25),
           last_error = $2,
           updated_at = now()
         WHERE id = $1`,
        [row.id, res.message.slice(0, 200)],
      );
    }
  });

  return { probed: rows.length, healthy, dead };
}

export async function syncProxySubscriptionById(
  db: Db,
  subId: number,
  opts?: { probeAfterSync?: boolean },
): Promise<ProxySubscriptionSyncResponse> {
  const subRes = await db.query<Row>(`SELECT * FROM proxy_subscriptions WHERE id = $1`, [subId]);
  const sub = subRes.rows[0];
  if (!sub) throw notFound('机场订阅不存在');

  let fetched: Awaited<ReturnType<typeof fetchSubscriptionContent>>;
  try {
    fetched = await fetchSubscriptionContent(db, String(sub.sub_url));
  } catch (err) {
    const msg = (err as Error).message.slice(0, 240);
    await db.query(`UPDATE proxy_subscriptions SET last_error = $2, updated_at = now() WHERE id = $1`, [subId, msg]);
    throw err;
  }

  const mihomoBin = resolveMihomoBinary();
  let added = 0;
  let updated = 0;
  let removed = 0;
  let engineReady = false;
  let engineMessage = '';

  if (mihomoBin) {
    const workDir = resolveMihomoWorkDir();
    const providersDir = path.join(workDir, 'providers');
    await mkdir(providersDir, { recursive: true });
    await writeFile(path.join(providersDir, `sub_${subId}.yaml`), fetched.content, 'utf8');

    // 先把 provider 挂入 Mihomo，借助 Mihomo 原生内核解析任意 SS/VMess/VLESS/Trojan/Hysteria2/AnyTLS 协议节点
    const allSubs = await db.query<{ id: number }>(
      `SELECT id FROM proxy_subscriptions WHERE enabled = TRUE OR id = $1 ORDER BY id ASC`,
      [subId],
    );
    const activeIds = allSubs.rows
      .map((r) => Number(r.id))
      .filter((id) => existsSync(path.join(providersDir, `sub_${id}.yaml`)));

    await startOrReloadMihomo(buildMihomoConfigYaml(activeIds, []));
    const provData = (await controllerFetch('/providers/proxies', undefined, 8000)) as {
      providers?: Record<string, { proxies?: Array<{ name: string; type: string }> }>;
    } | null;

    const rawList = provData?.providers?.[`sub_${subId}`]?.proxies ?? [];
    const skipTypes = new Set([
      'Direct',
      'Reject',
      'RejectDrop',
      'Pass',
      'Compatible',
      'Selector',
      'URLTest',
      'Fallback',
      'LoadBalance',
      'Relay',
    ]);
    const validNodes = rawList
      .filter((n) => n?.name && !skipTypes.has(n.type) && !isInfoPseudoNode(n.name))
      .slice(0, MAX_MANAGED_NODES);

    if (validNodes.length === 0) {
      throw badRequest('订阅解析成功但未发现可用代理节点（请确认该订阅链接返回 Clash 或 V2Ray 节点列表）');
    }

    const otherPortsRes = await db.query<{ sub_port: number }>(
      `SELECT sub_port FROM proxies WHERE subscription_id <> $1 AND sub_port IS NOT NULL`,
      [subId],
    );
    const usedPorts = new Set<number>(otherPortsRes.rows.map((r) => Number(r.sub_port)));

    const existingRes = await db.query<Row>(`SELECT * FROM proxies WHERE subscription_id = $1`, [subId]);
    const existingByName = new Map<string, Row>(existingRes.rows.map((r) => [String(r.sub_node_name || r.label), r]));
    const seenNames = new Set<string>();

    await withTx(db, async (tx) => {
      for (const n of validNodes) {
        const nodeName = n.name.trim();
        if (seenNames.has(nodeName)) continue;
        seenNames.add(nodeName);

        const prev = existingByName.get(nodeName);
        const port = stablePortForNode(usedPorts, subId, nodeName, prev?.sub_port ? Number(prev.sub_port) : null);
        const localUrl = `http://127.0.0.1:${port}`;
        const maskedLabel = `${n.type.toLowerCase()} → 127.0.0.1:${port}`;
        const { country, qualityTier } = inferNodeCountryAndTier(nodeName);
        const displayLabel = `[${sub.name}] ${nodeName}`.slice(0, 110);

        if (prev) {
          await tx.query(
            `UPDATE proxies SET
               label = $2,
               proxy_url = $3,
               masked_label = $4,
               country = COALESCE($5, country),
               sub_node_name = $6,
               sub_port = $7,
               protocol = $8,
               quality_tier = $9,
               updated_at = now()
             WHERE id = $1`,
            [prev.id, displayLabel, localUrl, maskedLabel, country, nodeName, port, n.type.toLowerCase(), qualityTier],
          );
          updated++;
        } else {
          await tx.query(
            `INSERT INTO proxies (
               label, proxy_url, masked_label, country,
               subscription_id, sub_node_name, sub_port, protocol, quality_tier
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [displayLabel, localUrl, maskedLabel, country, subId, nodeName, port, n.type.toLowerCase(), qualityTier],
          );
          added++;
        }
      }

      for (const [oldName, oldRow] of existingByName.entries()) {
        if (!seenNames.has(oldName)) {
          await tx.query(`DELETE FROM proxies WHERE id = $1`, [oldRow.id]);
          removed++;
        }
      }
    });

    const bridge = await rebuildSubscriptionBridgeFromDb(db);
    engineReady = bridge.running;
    engineMessage = `Mihomo 多端口隧道已就绪（共挂载 ${bridge.listeners} 个独立节点端口）`;
  } else {
    const directNodes = parseDirectStandardNodes(fetched.content);
    if (directNodes.length === 0) {
      throw badRequest(
        '该机场订阅为加密协议（SS/VMess/VLESS/Trojan/Hysteria2），当前环境尚未安装 mihomo 内核（请安装 mihomo 后重试）',
      );
    }

    const existingRes = await db.query<Row>(`SELECT * FROM proxies WHERE subscription_id = $1`, [subId]);
    const existingByName = new Map<string, Row>(existingRes.rows.map((r) => [String(r.sub_node_name || r.label), r]));
    const seenNames = new Set<string>();

    await withTx(db, async (tx) => {
      for (const n of directNodes) {
        if (seenNames.has(n.name)) continue;
        seenNames.add(n.name);
        const prev = existingByName.get(n.name);
        const { country, qualityTier } = inferNodeCountryAndTier(n.name);
        const displayLabel = `[${sub.name}] ${n.name}`.slice(0, 110);

        if (prev) {
          await tx.query(
            `UPDATE proxies SET
               label = $2,
               proxy_url = $3,
               masked_label = $4,
               country = COALESCE($5, country),
               sub_node_name = $6,
               protocol = $7,
               quality_tier = $8,
               updated_at = now()
             WHERE id = $1`,
            [prev.id, displayLabel, n.proxyUrl, n.maskedLabel, country, n.name, n.protocol, qualityTier],
          );
          updated++;
        } else {
          await tx.query(
            `INSERT INTO proxies (
               label, proxy_url, masked_label, country,
               subscription_id, sub_node_name, protocol, quality_tier
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [displayLabel, n.proxyUrl, n.maskedLabel, country, subId, n.name, n.protocol, qualityTier],
          );
          added++;
        }
      }
      for (const [oldName, oldRow] of existingByName.entries()) {
        if (!seenNames.has(oldName)) {
          await tx.query(`DELETE FROM proxies WHERE id = $1`, [oldRow.id]);
          removed++;
        }
      }
    });

    engineReady = true;
    engineMessage = `已直接导入 ${directNodes.length} 个标准 SOCKS5/HTTP 订阅节点`;
  }

  await db.query(
    `UPDATE proxy_subscriptions SET
       traffic_used_gb = COALESCE($2, traffic_used_gb),
       traffic_total_gb = COALESCE($3, traffic_total_gb),
       expires_at = COALESCE($4, expires_at),
       last_synced_at = now(),
       last_error = NULL,
       updated_at = now()
     WHERE id = $1`,
    [subId, fetched.trafficUsedGb, fetched.trafficTotalGb, fetched.expiresAt],
  );

  let healthyCount = added + updated;
  if (opts?.probeAfterSync !== false) {
    const probeRes = await probeAllProxiesHealth(db, { subscriptionId: subId });
    healthyCount = probeRes.healthy;
  }

  const updatedSubRow = (await db.query<Row>(`SELECT * FROM proxy_subscriptions WHERE id = $1`, [subId])).rows[0]!;
  return {
    subscription: await mapSubscriptionRow(db, updatedSubRow),
    added,
    updated,
    removed,
    healthy: healthyCount,
    engineReady,
    engineMessage,
  };
}

export async function createAndSyncProxySubscription(
  db: Db,
  input: ProxySubscriptionCreateInput,
): Promise<ProxySubscriptionSyncResponse> {
  const cleanUrl = input.url.trim();
  const masked = maskSubscriptionUrl(cleanUrl);
  let defaultName = input.name?.trim() || '';
  if (!defaultName) {
    try {
      defaultName = `机场订阅 (${new URL(cleanUrl).hostname})`;
    } catch {
      defaultName = '机场订阅';
    }
  }

  const up = await db.query<{ id: number }>(
    `INSERT INTO proxy_subscriptions (name, sub_url, masked_url, auto_refresh_hours)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (sub_url) DO UPDATE SET
       name = COALESCE(EXCLUDED.name, proxy_subscriptions.name),
       auto_refresh_hours = EXCLUDED.auto_refresh_hours,
       enabled = TRUE,
       updated_at = now()
     RETURNING id`,
    [defaultName.slice(0, 60), cleanUrl, masked, input.autoRefreshHours ?? 12],
  );
  const subId = Number(up.rows[0]!.id);
  return syncProxySubscriptionById(db, subId, { probeAfterSync: input.probeAfterSync ?? true });
}

export async function updateProxySubscription(
  db: Db,
  id: number,
  patch: ProxySubscriptionUpdateInput,
): Promise<ProxySubscription | null> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const push = (col: string, val: unknown) => {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  };

  if (patch.name !== undefined) push('name', patch.name.trim());
  if (patch.url !== undefined) {
    push('sub_url', patch.url.trim());
    push('masked_url', maskSubscriptionUrl(patch.url.trim()));
  }
  if (patch.enabled !== undefined) push('enabled', patch.enabled);
  if (patch.autoRefreshHours !== undefined) push('auto_refresh_hours', patch.autoRefreshHours);

  if (sets.length > 0) {
    await db.query(`UPDATE proxy_subscriptions SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
  }
  if (patch.enabled !== undefined) {
    await db.query(`UPDATE proxies SET enabled = $2, updated_at = now() WHERE subscription_id = $1`, [id, patch.enabled]);
    await rebuildSubscriptionBridgeFromDb(db).catch(() => undefined);
  }

  const { rows } = await db.query<Row>(`SELECT * FROM proxy_subscriptions WHERE id = $1`, [id]);
  return rows[0] ? mapSubscriptionRow(db, rows[0]) : null;
}

export async function deleteProxySubscription(db: Db, id: number): Promise<boolean> {
  const { rowCount } = await db.query(`DELETE FROM proxy_subscriptions WHERE id = $1`, [id]);
  if ((rowCount ?? 0) === 0) return false;

  const provFile = path.join(resolveMihomoWorkDir(), 'providers', `sub_${id}.yaml`);
  await unlink(provFile).catch(() => undefined);
  await rebuildSubscriptionBridgeFromDb(db).catch(() => undefined);
  return true;
}

export async function refreshDueProxySubscriptions(db: Db): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `SELECT id FROM proxy_subscriptions
     WHERE enabled = TRUE
       AND auto_refresh_hours > 0
       AND (last_synced_at IS NULL OR last_synced_at + auto_refresh_hours * interval '1 hour' <= now())
     ORDER BY id ASC`,
  );
  let refreshed = 0;
  for (const r of rows) {
    try {
      await syncProxySubscriptionById(db, Number(r.id), { probeAfterSync: true });
      refreshed++;
    } catch {
      /* error already logged in last_error */
    }
  }
  return refreshed;
}

export async function cleanupTestMihomoDir(dir: string): Promise<void> {
  shutdownSubscriptionBridge();
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}
