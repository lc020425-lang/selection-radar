import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function str(name: string, fallback = ''): string {
  return (process.env[name] ?? fallback).trim();
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : fallback;
  return Number.isFinite(n) ? n : fallback;
}

export interface Config {
  databaseUrl: string;
  host: string;
  port: number;
  /** 业务日期使用的时区（日指标、今天的统计）。 */
  timeZone: string;
  adminUsername: string;
  /** 首次启动、库里还没有账号时用来创建管理员。 */
  adminPassword: string;
  /** llama.cpp 兼容的翻译服务地址，留空则关闭机翻。 */
  translatorUrl: string;
  /** auto：根据请求是否 HTTPS 决定 */
  cookieSecure: 'auto' | 'true' | 'false';
  trustProxy: boolean;
  publicDir: string;
  sessionDays: number;
  /** 单次采集任务租约最长容忍秒数（超时未回传结果自动回收）。 */
  leaseSec: number;
  disableJobs: boolean;
  pausedTargets: string[];
  disableLocalScraper?: boolean;
  disableLegacyWorker?: boolean;
  weeklyEnabled?: boolean;
  weeklyWorkers?: string;
}

export function loadConfig(env: Partial<Config> = {}): Config {
  const hubOnly = str('RADAR_HUB') === 'true';
  const legacy = str('DISABLE_LEGACY_WORKER');
  const disableLegacyWorker = legacy === '' ? undefined : legacy !== 'false';
  return {
    databaseUrl: str('DATABASE_URL', 'postgresql://radar:radar@127.0.0.1:5440/radar'),
    host: str('HOST', '127.0.0.1'),
    port: int('PORT', 3380),
    timeZone: str('TIMEZONE', 'Asia/Shanghai'),
    adminUsername: str('ADMIN_USERNAME', 'radar'),
    adminPassword: str('ADMIN_PASSWORD'),
    translatorUrl: str('TRANSLATOR_URL').replace(/\/+$/, ''),
    cookieSecure: (['true', 'false'].includes(str('COOKIE_SECURE'))
      ? str('COOKIE_SECURE')
      : 'auto') as Config['cookieSecure'],
    trustProxy: str('TRUST_PROXY') === 'true',
    publicDir: str('PUBLIC_DIR', path.resolve(here, '../../web/dist')),
    sessionDays: int('SESSION_DAYS', 30),
    leaseSec: int('LEASE_SEC', 600),
    pausedTargets: str('PAUSED_TARGETS')
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean),
    disableLocalScraper: hubOnly || str('DISABLE_LOCAL_SCRAPER') === 'true',
    disableLegacyWorker: hubOnly || disableLegacyWorker,
    weeklyEnabled: str('WEEKLY_ENABLED') === 'true',
    weeklyWorkers: str('WEEKLY_WORKERS', '[]'),
    disableJobs: str('DISABLE_JOBS') === 'true',
    ...env,
  };
}

// Each pool serves one application, including isolated test instances and MCP calls.
type Policy = Pick<Config, 'pausedTargets' | 'disableLocalScraper' | 'disableLegacyWorker'>;
export function legacyWorkerDisabled(config: Policy): boolean {
  return config.disableLegacyWorker ?? !!config.disableLocalScraper;
}
const policies = new WeakMap<object, Policy>();
export function bindPolicy(db: object, config: Policy) {
  policies.set(db, config);
}
export function policy(db: object): Policy {
  return policies.get(db) ?? loadConfig();
}
export function pausedKeys(config: Policy) {
  return config.pausedTargets.map((x) => x.trim().toLowerCase());
}
export function isTargetPaused(config: Policy, platform: string, site: string) {
  const keys = pausedKeys(config);
  return keys.includes(platform.toLowerCase()) || keys.includes((platform + ':' + site.trim()).toLowerCase());
}
export function allowedSql(alias: string, param: string) {
  return `NOT (lower(${alias}.platform)=ANY(${param}::text[]) OR lower(${alias}.platform||':'||trim(${alias}.site))=ANY(${param}::text[]))`;
}
