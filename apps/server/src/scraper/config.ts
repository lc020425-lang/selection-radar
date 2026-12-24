import os from 'node:os';
import type {
  BrowserChannel,
  CommercialApiProvider,
  ScraperConfigUpdate,
  ScraperEngine,
  ScraperPublicConfig,
  TemuCdpScope,
} from '@radar/contracts';
import { randomToken } from '../auth/crypto';
import type { Queryable } from '../db';
import { legacyWorkerDisabled, policy } from '../config';
import { validateSafeWebhookUrl } from './gateCenter';

export interface StoredScraperConfig {
  engine: ScraperEngine;
  autoSchedule: boolean;
  maxConcurrency: number;
  headless: boolean;
  browserChannel: BrowserChannel;
  timeoutSec: number;
  persistProfile: boolean;
  manualIntervention: boolean;
  manualTimeoutSec: number;
  governorEnabled: boolean;
  paceStartSec: number;
  paceFloorSec: number;
  paceCeilSec: number;
  restAfterRuns: number;
  circuitBreakOnGate: boolean;
  sessionWarmup: boolean;
  gateWebhookUrl: string;
  temuCdpEnabled: boolean;
  temuCdpScope: TemuCdpScope;
  temuCdpEndpoint: string;
  workerBridgeEnabled: boolean;
  workerHubUrl: string;
  workerToken: string;
  workerLabel: string;
  hubWorkerToken: string;
  apiProvider: CommercialApiProvider;
  apiKey: string;
  apiEndpoint: string;
  brightDataZone: string;
  renderJs: boolean;
  premiumProxy: boolean;
}

function maskSecret(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

export function isCommercialApiConfigured(cfg: StoredScraperConfig): boolean {
  if (cfg.apiProvider === 'custom_http') {
    return Boolean(cfg.apiEndpoint.trim());
  }
  return Boolean(cfg.apiKey.trim());
}

const VALID_ENGINES = new Set<ScraperEngine>(['patchright', 'remote_worker', 'commercial_api']);
const VALID_CHANNELS = new Set<BrowserChannel>(['auto', 'chrome', 'chromium', 'msedge']);
const VALID_PROVIDERS = new Set<CommercialApiProvider>(['scraperapi', 'scrapingbee', 'brightdata', 'decodo', 'custom_http']);
const VALID_TEMU_CDP_SCOPES = new Set<TemuCdpScope>(['shop_only', 'all_temu']);

function isValidHubWorkerToken(raw: unknown): raw is string {
  return typeof raw === 'string' && /^(?:srw|srr)_[A-Za-z0-9_-]{16,}$/.test(raw.trim());
}

export async function loadScraperConfig(db: Queryable): Promise<StoredScraperConfig> {
  const { rows } = await db.query<{ value: Partial<StoredScraperConfig> }>(`SELECT value FROM settings WHERE key = 'scraper'`);
  const v = rows[0]?.value ?? {};

  let hubWorkerToken = isValidHubWorkerToken(v.hubWorkerToken) ? v.hubWorkerToken.trim() : '';
  let dirtyToken = false;
  if (!hubWorkerToken && !legacyWorkerDisabled(policy(db))) {
    // 兼容存量库：若之前已为远程采集机配置过令牌，自动平滑迁移一次避免已有采集机断联
    const legacy = await db
      .query<{ token: string | null }>(`SELECT value->>'rpaToken' AS token FROM settings WHERE key = 'yingdao'`)
      .catch(() => ({ rows: [] as Array<{ token: string | null }> }));
    const legacyToken = legacy.rows[0]?.token;
    hubWorkerToken = isValidHubWorkerToken(legacyToken) ? legacyToken.trim() : `srw_${randomToken(24)}`;
    dirtyToken = true;
  }

  const rawEngine = v.engine as string | undefined;
  const engine: ScraperEngine = rawEngine && VALID_ENGINES.has(rawEngine as ScraperEngine) ? (rawEngine as ScraperEngine) : 'patchright';

  const cfg: StoredScraperConfig = {
    engine,
    autoSchedule: Boolean(v.autoSchedule),
    maxConcurrency: Math.min(8, Math.max(1, Number(v.maxConcurrency ?? 2))),
    headless: v.headless === undefined ? false : Boolean(v.headless),
    browserChannel: v.browserChannel && VALID_CHANNELS.has(v.browserChannel) ? v.browserChannel : 'auto',
    timeoutSec: Math.min(300, Math.max(20, Number(v.timeoutSec ?? 120))),
    persistProfile: v.persistProfile === undefined ? true : Boolean(v.persistProfile),
    manualIntervention: v.manualIntervention === undefined ? true : Boolean(v.manualIntervention),
    manualTimeoutSec: Math.min(900, Math.max(30, Number(v.manualTimeoutSec ?? 180))),
    governorEnabled: v.governorEnabled === undefined ? true : Boolean(v.governorEnabled),
    paceStartSec: Math.min(600, Math.max(5, Number(v.paceStartSec ?? 45))),
    paceFloorSec: Math.min(300, Math.max(3, Number(v.paceFloorSec ?? 15))),
    paceCeilSec: Math.min(900, Math.max(15, Number(v.paceCeilSec ?? 240))),
    restAfterRuns: Math.min(30, Math.max(1, Number(v.restAfterRuns ?? 3))),
    circuitBreakOnGate: v.circuitBreakOnGate === undefined ? true : Boolean(v.circuitBreakOnGate),
    sessionWarmup: v.sessionWarmup === undefined ? true : Boolean(v.sessionWarmup),
    gateWebhookUrl: typeof v.gateWebhookUrl === 'string' ? v.gateWebhookUrl.trim() : '',
    temuCdpEnabled: Boolean(v.temuCdpEnabled),
    temuCdpScope:
      v.temuCdpScope && VALID_TEMU_CDP_SCOPES.has(v.temuCdpScope) ? v.temuCdpScope : 'shop_only',
    temuCdpEndpoint:
      typeof v.temuCdpEndpoint === 'string' && v.temuCdpEndpoint.trim()
        ? v.temuCdpEndpoint.trim().replace(/\/+$/, '')
        : 'http://127.0.0.1:9222',
    workerBridgeEnabled:
      v.workerBridgeEnabled === undefined ? process.env.WORKER_BRIDGE_ENABLED === 'true' : Boolean(v.workerBridgeEnabled),
    workerHubUrl:
      typeof v.workerHubUrl === 'string' && v.workerHubUrl.trim()
        ? v.workerHubUrl.trim().replace(/\/+$/, '')
        : (process.env.WORKER_HUB_URL || '').trim().replace(/\/+$/, ''),
    workerToken:
      typeof v.workerToken === 'string' && v.workerToken.trim()
        ? v.workerToken.trim()
        : (process.env.WORKER_TOKEN || '').trim(),
    workerLabel:
      typeof v.workerLabel === 'string' && v.workerLabel.trim()
        ? v.workerLabel.trim()
        : (process.env.WORKER_LABEL || '').trim() || `采集机-${os.hostname().slice(0, 24)}`,
    hubWorkerToken,
    apiProvider: v.apiProvider && VALID_PROVIDERS.has(v.apiProvider) ? v.apiProvider : 'scraperapi',
    apiKey: typeof v.apiKey === 'string' ? v.apiKey.trim() : '',
    apiEndpoint: typeof v.apiEndpoint === 'string' ? v.apiEndpoint.trim() : '',
    brightDataZone: typeof v.brightDataZone === 'string' && v.brightDataZone.trim() ? v.brightDataZone.trim() : 'web_unlocker1',
    renderJs: v.renderJs === undefined ? true : Boolean(v.renderJs),
    premiumProxy: v.premiumProxy === undefined ? true : Boolean(v.premiumProxy),
  };

  if (dirtyToken) {
    await db
      .query(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('scraper', $1::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify(cfg)],
      )
      .catch(() => undefined);
  }

  return cfg;
}

export function mergeScraperConfig(cur: StoredScraperConfig, patch: ScraperConfigUpdate): StoredScraperConfig {
  const next: StoredScraperConfig = {
    ...cur,
    ...(patch.engine !== undefined ? { engine: patch.engine } : {}),
    ...(patch.autoSchedule !== undefined ? { autoSchedule: patch.autoSchedule } : {}),
    ...(patch.maxConcurrency !== undefined ? { maxConcurrency: patch.maxConcurrency } : {}),
    ...(patch.headless !== undefined ? { headless: patch.headless } : {}),
    ...(patch.browserChannel !== undefined ? { browserChannel: patch.browserChannel } : {}),
    ...(patch.timeoutSec !== undefined ? { timeoutSec: patch.timeoutSec } : {}),
    ...(patch.persistProfile !== undefined ? { persistProfile: patch.persistProfile } : {}),
    ...(patch.manualIntervention !== undefined ? { manualIntervention: patch.manualIntervention } : {}),
    ...(patch.manualTimeoutSec !== undefined ? { manualTimeoutSec: patch.manualTimeoutSec } : {}),
    ...(patch.governorEnabled !== undefined ? { governorEnabled: patch.governorEnabled } : {}),
    ...(patch.paceStartSec !== undefined ? { paceStartSec: patch.paceStartSec } : {}),
    ...(patch.paceFloorSec !== undefined ? { paceFloorSec: patch.paceFloorSec } : {}),
    ...(patch.paceCeilSec !== undefined ? { paceCeilSec: patch.paceCeilSec } : {}),
    ...(patch.restAfterRuns !== undefined ? { restAfterRuns: patch.restAfterRuns } : {}),
    ...(patch.circuitBreakOnGate !== undefined ? { circuitBreakOnGate: patch.circuitBreakOnGate } : {}),
    ...(patch.sessionWarmup !== undefined ? { sessionWarmup: patch.sessionWarmup } : {}),
    ...(patch.gateWebhookUrl !== undefined ? { gateWebhookUrl: patch.gateWebhookUrl.trim() } : {}),
    ...(patch.temuCdpEnabled !== undefined ? { temuCdpEnabled: patch.temuCdpEnabled } : {}),
    ...(patch.temuCdpScope !== undefined ? { temuCdpScope: patch.temuCdpScope } : {}),
    ...(patch.temuCdpEndpoint !== undefined
      ? { temuCdpEndpoint: patch.temuCdpEndpoint.trim().replace(/\/+$/, '') || 'http://127.0.0.1:9222' }
      : {}),
    ...(patch.workerBridgeEnabled !== undefined ? { workerBridgeEnabled: patch.workerBridgeEnabled } : {}),
    ...(patch.workerHubUrl !== undefined ? { workerHubUrl: patch.workerHubUrl.trim().replace(/\/+$/, '') } : {}),
    ...(patch.workerLabel !== undefined
      ? { workerLabel: patch.workerLabel.trim() || `采集机-${os.hostname().slice(0, 24)}` }
      : {}),
    ...(patch.rotateHubWorkerToken ? { hubWorkerToken: `srw_${randomToken(24)}` } : {}),
    ...(patch.apiProvider !== undefined ? { apiProvider: patch.apiProvider } : {}),
    ...(patch.apiEndpoint !== undefined ? { apiEndpoint: patch.apiEndpoint.trim() } : {}),
    ...(patch.brightDataZone !== undefined ? { brightDataZone: patch.brightDataZone.trim() || 'web_unlocker1' } : {}),
    ...(patch.renderJs !== undefined ? { renderJs: patch.renderJs } : {}),
    ...(patch.premiumProxy !== undefined ? { premiumProxy: patch.premiumProxy } : {}),
  };
  if (patch.clearApiKey) next.apiKey = '';
  else if (patch.apiKey && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim();
  if (patch.clearWorkerToken) next.workerToken = '';
  else if (patch.workerToken && patch.workerToken.trim()) next.workerToken = patch.workerToken.trim();
  return next;
}

export async function saveScraperConfig(db: Queryable, patch: ScraperConfigUpdate): Promise<StoredScraperConfig> {
  if (patch.gateWebhookUrl !== undefined && patch.gateWebhookUrl.trim()) {
    validateSafeWebhookUrl(patch.gateWebhookUrl);
  }
  const cur = await loadScraperConfig(db);
  const next = mergeScraperConfig(cur, patch);
  await db.query(
    `INSERT INTO settings (key, value, updated_at)
     VALUES ('scraper', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(next)],
  );
  return next;
}

export function toPublicScraperConfig(cfg: StoredScraperConfig, legacyDisabled = false): ScraperPublicConfig {
  return {
    engine: cfg.engine,
    autoSchedule: cfg.autoSchedule,
    maxConcurrency: cfg.maxConcurrency,
    headless: cfg.headless,
    browserChannel: cfg.browserChannel,
    timeoutSec: cfg.timeoutSec,
    persistProfile: cfg.persistProfile,
    manualIntervention: cfg.manualIntervention,
    manualTimeoutSec: cfg.manualTimeoutSec,
    governorEnabled: cfg.governorEnabled,
    paceStartSec: cfg.paceStartSec,
    paceFloorSec: cfg.paceFloorSec,
    paceCeilSec: cfg.paceCeilSec,
    restAfterRuns: cfg.restAfterRuns,
    circuitBreakOnGate: cfg.circuitBreakOnGate,
    sessionWarmup: cfg.sessionWarmup,
    gateWebhookUrl: cfg.gateWebhookUrl,
    temuCdpEnabled: cfg.temuCdpEnabled,
    temuCdpScope: cfg.temuCdpScope,
    temuCdpEndpoint: cfg.temuCdpEndpoint,
    workerBridgeEnabled: cfg.workerBridgeEnabled,
    workerHubUrl: cfg.workerHubUrl,
    hasWorkerToken: Boolean(cfg.workerToken),
    workerTokenMasked: maskSecret(cfg.workerToken),
    workerLabel: cfg.workerLabel,
    hubWorkerToken: legacyDisabled ? '' : cfg.hubWorkerToken,
    apiProvider: cfg.apiProvider,
    apiConfigured: isCommercialApiConfigured(cfg),
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyMasked: maskSecret(cfg.apiKey),
    apiEndpoint: cfg.apiEndpoint,
    brightDataZone: cfg.brightDataZone,
    renderJs: cfg.renderJs,
    premiumProxy: cfg.premiumProxy,
  };
}
