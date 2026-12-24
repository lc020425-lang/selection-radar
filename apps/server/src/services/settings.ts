import type { Settings } from '@radar/contracts';
import { settingsSchema } from '@radar/contracts';
import { DEFAULT_USD_RATES } from '@radar/domain';
import type { Db, Queryable } from '../db';

export const DEFAULT_SETTINGS: Settings = {
  collector: {
    passiveEnabled: true,
    riskKeywords: ['captcha', 'verification', 'robot or human', 'pardon our interruption', 'access denied', 'blocked'],
    pacing: {
      scrollMinPx: 600,
      scrollMaxPx: 1100,
      waitMinMs: 1800,
      waitMaxMs: 4200,
      idleScrollsBeforeEnd: 6,
      pageLoadTimeoutSec: 45,
      blockedCooldownMin: 45,
      betweenRunsSec: 20,
    },
  },
  newProductDays: 30,
  painRatingMax: 4.2,
  painMinReviews: 30,
};

const KEY = 'app';

export async function getSettings(db: Queryable): Promise<Settings> {
  const { rows } = await db.query<{ value: unknown }>('SELECT value FROM settings WHERE key = $1', [KEY]);
  if (!rows[0]) return DEFAULT_SETTINGS;
  // 新版本增加字段时，用默认值补齐旧配置
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(rows[0].value as object),
    collector: {
      ...DEFAULT_SETTINGS.collector,
      ...((rows[0].value as Partial<Settings>).collector ?? {}),
      pacing: { ...DEFAULT_SETTINGS.collector.pacing, ...((rows[0].value as Partial<Settings>).collector?.pacing ?? {}) },
    },
  };
  const parsed = settingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_SETTINGS;
}

export async function saveSettings(db: Queryable, value: Settings): Promise<Settings> {
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [KEY, JSON.stringify(value)],
  );
  return value;
}

export async function seedDefaults(db: Db): Promise<void> {
  const entries = Object.entries(DEFAULT_USD_RATES);
  await db.query(
    `INSERT INTO exchange_rates (currency, usd_per_unit)
     SELECT * FROM unnest($1::text[], $2::numeric[]) ON CONFLICT (currency) DO NOTHING`,
    [entries.map(([c]) => c), entries.map(([, r]) => r)],
  );
}

export async function loadRates(db: Queryable): Promise<Map<string, number>> {
  const { rows } = await db.query<{ currency: string; usd_per_unit: number }>('SELECT currency, usd_per_unit FROM exchange_rates');
  return new Map(rows.map((r) => [r.currency.trim(), r.usd_per_unit]));
}

export async function logEvent(
  db: Queryable,
  e: { level?: 'info' | 'warn' | 'error'; kind: string; actor?: string | null; message: string; detail?: unknown },
): Promise<void> {
  await db.query('INSERT INTO events (level, kind, actor, message, detail) VALUES ($1, $2, $3, $4, $5::jsonb)', [
    e.level ?? 'info',
    e.kind,
    e.actor ?? null,
    e.message,
    JSON.stringify(e.detail ?? {}),
  ]);
}
