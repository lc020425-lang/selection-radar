import { describe, expect, it } from 'vitest';
import {
  buildDailySeries,
  computeRankDelta,
  computeScore,
  computeWindowMetrics,
  decideRunStatus,
  detectCurrency,
  fromMinorUnits,
  isNewProduct,
  nextDueAt,
  parseCount,
  parseDecimal,
  parseMoney,
  resolveSales7d,
  type DayAggregate,
} from '../src';

describe('parseDecimal', () => {
  it.each([
    ['1,299.50', 1299.5],
    ['19,99 €', 19.99],
    ['1.234,56', 1234.56],
    ['4.6 out of 5 stars', 4.6],
    ['$19.99 - $24.99', 19.99],
    ['1,299', 1299],
    ['1.234.567', 1234567],
    [12.5, 12.5],
    ['abc', null],
    ['', null],
  ])('%s → %s', (input, expected) => {
    expect(parseDecimal(input)).toBe(expected);
  });
});

describe('parseCount', () => {
  it.each([
    ['1,243 sold', { value: 1243, approx: false }],
    ['1.2K+ sold', { value: 1200, approx: true }],
    ['10万+', { value: 100000, approx: true }],
    ['1.2만+ 판매', { value: 12000, approx: true }],
    ['+100mil vendidos', { value: 100000, approx: true }],
    ['+500 vendidos', { value: 500, approx: true }],
    ['100+ bought since yesterday', { value: 100, approx: true }],
    ['1.234 verkauft', { value: 1234, approx: false }],
    ['2M+', { value: 2000000, approx: true }],
    ['Over 500 sold', { value: 500, approx: true }],
    [85, { value: 85, approx: false }],
  ])('%s', (input, expected) => {
    expect(parseCount(input)).toEqual(expected);
  });

  it('returns null for text without numbers', () => {
    expect(parseCount('sold out')).toBeNull();
  });
});

describe('currency', () => {
  it('detects currencies and resolves ambiguous symbols by site', () => {
    expect(detectCurrency('US $12.00', 'GBP')).toBe('USD');
    expect(detectCurrency('£15.50', 'USD')).toBe('GBP');
    expect(detectCurrency('$12', 'CAD')).toBe('CAD');
    expect(detectCurrency('$12', 'KRW')).toBe('USD');
    expect(detectCurrency('₩34,900', 'USD')).toBe('KRW');
    expect(detectCurrency('¥1,280', 'JPY')).toBe('JPY');
    expect(detectCurrency('19,99', 'EUR')).toBeNull();
  });

  it('converts minor units per currency', () => {
    expect(fromMinorUnits(399, 'USD')).toBe(3.99);
    expect(fromMinorUnits(34900, 'KRW')).toBe(34900);
    expect(fromMinorUnits(1280, 'JPY')).toBe(1280);
  });

  it('parses money with site fallback', () => {
    expect(parseMoney('₩34,900', 'KRW')).toEqual({ amount: 34900, currency: 'KRW' });
    expect(parseMoney('19,99 €', 'EUR')).toEqual({ amount: 19.99, currency: 'EUR' });
    expect(parseMoney('$7.49', 'USD')).toEqual({ amount: 7.49, currency: 'USD' });
  });
});

function day(d: string, sold: DayAggregate['sold'], reviews: number | null = null): DayAggregate {
  return { day: d, sold, reviews, rating: 4.5, priceUsd: 10 };
}

describe('buildDailySeries', () => {
  it('has no daily sales on the first observed day', () => {
    const rows = buildDailySeries([day('2026-11-01', { value: 5000, precision: 'exact', capped: false })], { maxGapDays: 30 });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dailySold).toBeNull();
  });

  it('spreads deltas evenly across gaps and marks filled days', () => {
    const rows = buildDailySeries(
      [
        day('2026-11-10', { value: 100, precision: 'exact', capped: false }),
        day('2026-11-14', { value: 180, precision: 'exact', capped: false }),
      ],
      { maxGapDays: 30 },
    );
    expect(rows.map((r) => r.day)).toEqual(['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14']);
    expect(rows.slice(1).map((r) => r.dailySold)).toEqual([20, 20, 20, 20]);
    expect(rows.filter((r) => r.interpolated).map((r) => r.day)).toEqual(['2026-11-11', '2026-11-12', '2026-11-13']);
  });

  it('ignores approximate figures when exact anchors exist (precision lock)', () => {
    const rows = buildDailySeries(
      [
        day('2026-11-01', { value: 1285, precision: 'exact', capped: false }),
        day('2026-11-02', { value: 1200, precision: 'approx', capped: false }),
        day('2026-11-03', { value: 1310, precision: 'exact', capped: false }),
      ],
      { maxGapDays: 30 },
    );
    expect(rows.map((r) => r.dailySold)).toEqual([null, 12.5, 12.5]);
    expect(rows.every((r) => r.dailySold == null || r.dailySold >= 0)).toBe(true);
  });

  it('never derives sales from capped figures', () => {
    const rows = buildDailySeries(
      [
        day('2026-11-01', { value: 100000, precision: 'approx', capped: true }),
        day('2026-11-02', { value: 100000, precision: 'approx', capped: true }),
      ],
      { maxGapDays: 30 },
    );
    expect(rows.every((r) => r.dailySold === null)).toBe(true);
  });

  it('clamps negative deltas to zero and skips gaps that are too long', () => {
    const rows = buildDailySeries(
      [
        day('2026-01-01', { value: 500, precision: 'exact', capped: false }),
        day('2026-01-02', { value: 480, precision: 'exact', capped: false }),
        day('2026-03-01', { value: 900, precision: 'exact', capped: false }),
      ],
      { maxGapDays: 30 },
    );
    expect(rows.find((r) => r.day === '2026-01-02')!.dailySold).toBe(0);
    expect(rows.find((r) => r.day === '2026-03-01')!.dailySold).toBeNull();
    expect(rows).toHaveLength(3);
  });
});

describe('window metrics', () => {
  const rows = buildDailySeries(
    Array.from({ length: 15 }, (_, i) =>
      day(`2026-11-${String(i + 1).padStart(2, '0')}`, { value: 1000 + i * 10 + (i >= 8 ? (i - 7) * 10 : 0), precision: 'exact', capped: false }, 200 + i),
    ),
    { maxGapDays: 30 },
  );

  it('sums 7-day windows ending on the latest real observation', () => {
    const m = computeWindowMetrics(rows);
    expect(m.anchorDay).toBe('2026-11-15');
    expect(m.sold7d).toBe(140);
    expect(m.sold7dPrev).toBe(70);
    expect(m.growth7d).toBe(1);
    expect(m.soldPrecision).toBe('exact');
    expect(m.reviews7d).toBe(7);
  });

  it('falls back to review-based estimates', () => {
    const m = computeWindowMetrics(buildDailySeries([day('2026-11-01', null, 100), day('2026-11-08', null, 114)], { maxGapDays: 30 }));
    expect(resolveSales7d(m, 45)).toEqual({ value: 630, basis: 'reviews', precision: 'estimated' });
  });
});

describe('rank delta', () => {
  it('treats products absent from a complete run a week ago as new entries', () => {
    expect(computeRankDelta({ latest: { day: 'd', rank: 30 }, weekAgo: null, trackCompleteWeekAgo: true, targetCount: 200 })).toEqual({
      delta7d: 171,
      newEntry: true,
    });
    expect(computeRankDelta({ latest: { day: 'd', rank: 30 }, weekAgo: null, trackCompleteWeekAgo: false, targetCount: 200 }).delta7d).toBeNull();
    expect(computeRankDelta({ latest: { day: 'd', rank: 25 }, weekAgo: { day: 'w', rank: 180 }, trackCompleteWeekAgo: true, targetCount: 200 }).delta7d).toBe(155);
  });
});

describe('newness', () => {
  const now = new Date('2026-11-20T00:00:00Z');
  it('does not mark everything new on the first tracking day', () => {
    expect(
      isNewProduct({ listedAt: null, firstSeenAt: new Date('2026-11-19'), trackingSince: new Date('2026-11-19'), now, windowDays: 30 }),
    ).toBe(false);
  });
  it('accepts products appearing after the warm-up period', () => {
    expect(
      isNewProduct({ listedAt: null, firstSeenAt: new Date('2026-11-15'), trackingSince: new Date('2026-11-01'), now, windowDays: 30 }),
    ).toBe(true);
  });
  it('trusts real listing dates', () => {
    expect(isNewProduct({ listedAt: new Date('2026-08-01'), firstSeenAt: new Date('2026-11-19'), trackingSince: null, now, windowDays: 30 })).toBe(false);
    expect(isNewProduct({ listedAt: new Date('2026-11-10'), firstSeenAt: new Date('2026-11-19'), trackingSince: null, now, windowDays: 30 })).toBe(true);
  });
});

describe('score', () => {
  it('stays within 0-100 and penalises platform sellers', () => {
    const base = { ageDays: 10, sales7d: 5000, rank: 1, rankDelta7d: 150, rankScale: 200, reviews: 20, rating: 3.9, badges: ['Best seller'] };
    const third = computeScore({ ...base, sellerType: 'third_party' });
    const platform = computeScore({ ...base, sellerType: 'platform' });
    expect(third.total).toBeLessThanOrEqual(100);
    expect(platform.total).toBeLessThan(third.total);
    expect(computeScore({ ageDays: null, sales7d: null, rank: null, rankDelta7d: null, rankScale: 200, reviews: null, rating: null, sellerType: null, badges: [] }).freshness).toBe(4);
  });
});

describe('run outcome', () => {
  it.each([
    [{ reason: 'target_reached', accepted: 200, targetCount: 200 }, 'succeeded'],
    [{ reason: 'target_reached', accepted: 150, targetCount: 200 }, 'partial'],
    [{ reason: 'list_exhausted', accepted: 80, targetCount: 200 }, 'succeeded'],
    [{ reason: 'list_exhausted', accepted: 5, targetCount: 200 }, 'partial'],
    [{ reason: 'list_exhausted', accepted: 0, targetCount: 200 }, 'failed'],
    [{ reason: 'blocked', accepted: 120, targetCount: 200 }, 'blocked'],
    [{ reason: 'error', accepted: 31, targetCount: 200 }, 'partial'],
  ] as const)('%o → %s', (input, expected) => {
    expect(decideRunStatus(input)).toBe(expected);
  });

  it('backs off after failures', () => {
    const now = new Date('2026-11-20T00:00:00Z');
    expect(nextDueAt({ status: 'succeeded', now, intervalHours: 24, failStreak: 0 }).toISOString()).toBe('2026-11-21T00:00:00.000Z');
    expect(nextDueAt({ status: 'blocked', now, intervalHours: 24, failStreak: 1 }).toISOString()).toBe('2026-11-20T00:30:00.000Z');
    expect(nextDueAt({ status: 'blocked', now, intervalHours: 24, failStreak: 3 }).toISOString()).toBe('2026-11-20T02:00:00.000Z');
    expect(nextDueAt({ status: 'expired', now, intervalHours: 24, failStreak: 2 }).getTime()).toBe(now.getTime());
  });
});
