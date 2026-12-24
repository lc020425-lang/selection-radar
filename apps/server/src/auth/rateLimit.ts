/**
 * Bounded in-memory login failure rate limiter keyed by client IP + username.
 * Protects POST /api/auth/login against brute-force password guessing with zero external deps.
 */

export const LOGIN_RATE_MAX_FAILURES = 10;
export const LOGIN_RATE_WINDOW_MS = 15 * 60_000;
const MAX_BUCKETS = 10_000;

interface RateBucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, RateBucket>();

function makeKey(clientIp: string, username: string): string {
  const ip = (clientIp || 'unknown').trim().toLowerCase();
  const user = (username || '').trim().toLowerCase();
  return `${ip}::${user}`;
}

function pruneExpired(now: number): void {
  for (const [k, b] of buckets) {
    if (b.resetAt <= now) buckets.delete(k);
  }
  if (buckets.size >= MAX_BUCKETS) {
    // Drop oldest inserted entries to keep memory strictly bounded
    const dropCount = Math.ceil(MAX_BUCKETS * 0.1);
    let dropped = 0;
    for (const k of buckets.keys()) {
      buckets.delete(k);
      dropped++;
      if (dropped >= dropCount) break;
    }
  }
}

export function checkLoginRateLimit(
  clientIp: string,
  username: string,
  now = Date.now(),
): { allowed: boolean; retryAfterSec: number; remaining: number } {
  const key = makeKey(clientIp, username);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    if (b) buckets.delete(key);
    return { allowed: true, retryAfterSec: 0, remaining: LOGIN_RATE_MAX_FAILURES };
  }
  if (b.count >= LOGIN_RATE_MAX_FAILURES) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
      remaining: 0,
    };
  }
  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.max(0, LOGIN_RATE_MAX_FAILURES - b.count),
  };
}

export function recordLoginFailure(clientIp: string, username: string, now = Date.now()): void {
  if (buckets.size >= MAX_BUCKETS) {
    pruneExpired(now);
  }
  const key = makeKey(clientIp, username);
  const b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + LOGIN_RATE_WINDOW_MS });
    return;
  }
  b.count += 1;
}

export function clearLoginRateLimit(clientIp: string, username: string): void {
  buckets.delete(makeKey(clientIp, username));
}

export function resetLoginRateLimiter(): void {
  buckets.clear();
}
