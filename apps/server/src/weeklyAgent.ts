import { collectorConfigSchema, type Platform } from '@radar/contracts';
import { z } from 'zod';
import { directJsonPost } from './scraper/directHttp';
import type { ScrapeExecutionInput, ScrapeExecutionResult } from './scraper/patchrightEngine';
import {
  lease,
  snapshot,
  specSchema,
  matchesSpec,
  minimumCount,
  trimAndValidateWeeklyItems,
} from './weeklyContract';

const renewal = z.object({ expiresAt: z.string().datetime() });
const taskSchema = lease.extend({
  expiresAt: renewal.shape.expiresAt,
  spec: specSchema,
  collector: collectorConfigSchema,
});
const claim = z.object({ task: taskSchema.nullable(), paused: z.boolean().optional() });
type Collect = (
  input: Pick<
    ScrapeExecutionInput,
    'platform' | 'site' | 'url' | 'targetCount' | 'maxPages' | 'runId' | 'riskKeywords' | 'pacing' | 'isCancelled'
  >,
) => Promise<ScrapeExecutionResult>;

// Exactly one claim. No background legacy dispatcher and no retry after an ambiguous write.
export async function runWeeklyAgent(
  hub: string,
  token: string,
  collect: Collect,
  heartbeatMs = 60_000,
  excludePlatforms: Platform[] = [],
  onClaim?: (p: Platform) => void,
  onPause?: (p: Platform) => void,
) {
  const base = new URL(hub);
  if (
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && base.hostname === 'localhost')) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== '/' ||
    !/^[A-Za-z0-9_-]{32,128}$/.test(token)
  )
    throw Error('Invalid weekly configuration');
  const post = (action: string, body: object) =>
    directJsonPost<unknown>(base.origin + '/api/weekly/agent/' + action, {
      headers: { Authorization: 'Bearer ' + token },
      body,
      timeoutMs: action === 'ingest' ? 120_000 : 15_000,
    });
  const { task, paused } = claim.parse(await post('claim', excludePlatforms.length ? { excludePlatforms } : {}));
  if (!task) return paused ? 'paused' : 'idle';
  const { spec, collector, expiresAt, ...key } = task;
  onClaim?.(spec.platform);
  let deadline = Date.parse(expiresAt);
  const cancelled = () => Date.now() >= deadline;
  async function renew() {
    if (cancelled()) return;
    try {
      deadline = Date.parse(renewal.parse(await post('heartbeat', key)).expiresAt);
    } catch {
      deadline = 0;
    }
  }
  await renew();
  if (cancelled()) return 'lease-lost';

  let pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (!pending)
      pending = renew().finally(() => {
        pending = undefined;
      });
  }, heartbeatMs);
  let body: z.infer<typeof snapshot> | undefined;
  let failure = 'collector-error';
  let reasonCode = 'collector_error';
  let permanent = false;
  let retryAfterSeconds: number | undefined;
  let restricted = false;
  try {
    const result = await collect({
      platform: spec.platform,
      site: spec.site,
      url: spec.url,
      targetCount: spec.expected,
      maxPages: spec.maxPages,
      runId: key.runId,
      riskKeywords: collector.riskKeywords,
      pacing: collector.pacing,
      isCancelled: async () => cancelled(),
    });
    if (result.reason === 'blocked' || result.transientIpBlock || result.httpStatus) {
      failure = 'incomplete';
      restricted = true;
      onPause?.(spec.platform);
      reasonCode = result.httpStatus === 429 ? 'http_429' : result.httpStatus === 403 ? 'http_403' : 'challenge';
      retryAfterSeconds = result.retryAfterSeconds;
      permanent = reasonCode !== 'http_429' || retryAfterSeconds === undefined;
    } else if (result.reason === 'target_reached' || result.reason === 'list_exhausted') {
      const items = trimAndValidateWeeklyItems(result.items, spec.expected);
      const exhausted = result.reason === 'list_exhausted' && items.length < spec.expected;
      const parsed = snapshot.safeParse({
        ...key,
        platform: spec.platform,
        site: spec.site,
        pageUrl: spec.url,
        source: result.source,
        complete: true,
        items,
        exhausted,
      });
      if (exhausted && items.length < minimumCount(spec)) {
        failure = 'incomplete';
        reasonCode = 'insufficient_items';
      } else if (!parsed.success) {
        permanent = true;
        reasonCode = 'invalid_field';
        const path = parsed.error.issues[0]?.path.slice(0, 3).join('.');
        failure = 'invalid-field: ' + path;
      } else if (!matchesSpec(spec, parsed.data)) {
        failure = 'invalid-count-position-or-shop';
        reasonCode = 'invalid_snapshot';
        permanent = true;
      } else body = parsed.data;
    } else {
      failure = 'incomplete';
      reasonCode = 'incomplete';
      permanent = result.reason === 'aborted';
    }
  } catch (err) {
    if (/403|429|challenge|captcha|forbidden/i.test(String((err as Error)?.message))) {
      permanent = true;
      reasonCode = 'blocked';
      restricted = true;
      onPause?.(spec.platform);
    }
    // Never log raw collector exceptions or send them to the hub.
  } finally {
    clearInterval(timer);
    await pending;
  }
  // A concurrent 429 can already be rejecting renewals. Report a stricter
  // restriction under the original lease and let the hub fence stale reports.
  if (!restricted) {
    if (cancelled()) return 'lease-lost';
    await renew();
    if (cancelled()) return 'lease-lost';
  }
  if (!body) {
    await post('fail', { ...key, reasonCode, permanent, retryAfterSeconds });
    return failure;
  }
  z.object({ ok: z.literal(true) }).parse(await post('ingest', body));
  return 'published';
}

export async function runWeeklyAgentDrain(
  hub: string,
  token: string,
  collect: Collect,
  options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pace?: number;
    limit?: number;
  } = {},
) {
  const limit = options.limit ?? Number(process.env.WEEKLY_MAX_TASKS || 100);
  const pace = options.pace ?? Math.max(8, Number(process.env.WORKER_PACE_SEC || 45));
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isFinite(pace))
    throw Error('Invalid drain configuration');
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const lastPlatformFinishMs = new Map<Platform, number>();
  let sawRestriction = false;
  let count = 0;
  while (count < limit) {
    const exclude = new Set<Platform>();
    let wait = Infinity;
    for (const [p, end] of lastPlatformFinishMs) {
      const left = end + 1000 * (p === 'amazon' ? Math.max(20, pace) : pace) - now();
      if (left > 0) {
        exclude.add(p);
        wait = Math.min(wait, left);
      }
    }
    let platform: Platform | undefined;
    const status = await runWeeklyAgent(
      hub,
      token,
      collect,
      60000,
      [...exclude],
      (p) => {
        platform = p;
      },
      () => { sawRestriction = true; },
    );
    if (status === 'paused') return 'drain-paused';
    if (status === 'idle') {
      if (!Number.isFinite(wait)) return sawRestriction ? 'drain-paused' : 'drain-complete';
      await sleep(Math.min(wait, 15000));
      continue;
    }
    if (status === 'lease-lost' || !platform) return 'lease-lost';
    lastPlatformFinishMs.set(platform, now());
    count++;
  }
  return sawRestriction ? 'drain-paused' : 'drain-limit';
}
