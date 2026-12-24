import { describe, expect, it } from 'vitest';
import {
  BUILTIN_DISCOVER_PRESETS,
  DEFAULT_FILTERS,
  filtersToParams,
  filtersToSavedView,
  hasActiveFilters,
  matchesSavedViewFilters,
  parseFilters,
  savedViewToFilters,
  toListQuery,
} from '../src/lib/discoverFilters';

describe('discoverFilters category sync', () => {
  it('parses single and comma-separated categories with deduplication', () => {
    const f = parseFilters(new URLSearchParams('category=3C数码, 家居厨卫 ,3C数码,all,'));
    expect(f.categories).toEqual(['3C数码', '家居厨卫']);
    expect(hasActiveFilters(f)).toBe(true);
  });

  it('roundtrips categories through URLSearchParams and ProductListQuery', () => {
    const sp = filtersToParams({
      ...DEFAULT_FILTERS,
      platform: 'temu',
      categories: ['家居厨卫', '宠物用品'],
    });
    expect(sp.get('category')).toBe('家居厨卫,宠物用品');
    expect(sp.get('platform')).toBe('temu');

    const parsed = parseFilters(sp);
    expect(parsed.categories).toEqual(['家居厨卫', '宠物用品']);

    const query = toListQuery(parsed);
    expect(query.category).toBe('家居厨卫,宠物用品');
  });

  it('omits category param when empty and reports inactive filters', () => {
    const sp = filtersToParams(DEFAULT_FILTERS);
    expect(sp.has('category')).toBe(false);
    expect(toListQuery(DEFAULT_FILTERS).category).toBeUndefined();
    expect(hasActiveFilters(DEFAULT_FILTERS)).toBe(false);
  });

  it('roundtrips saved view contract payloads and matches presets regardless of category order', () => {
    const src = {
      ...DEFAULT_FILTERS,
      view: 'new' as const,
      platform: 'amazon' as const,
      site: 'US',
      categories: ['家居厨卫', '3C数码'],
      priceMinUsd: 12,
      priceMaxUsd: 65,
      reviewsMax: 300.9,
      excludePlatformSeller: true,
      crossBorderOnly: true,
      sort: 'sales7d' as const,
      order: 'desc' as const,
      page: 3,
      pageSize: 100,
    };
    const saved = filtersToSavedView(src);
    expect(saved).toEqual({
      view: 'new',
      platform: 'amazon',
      site: 'US',
      categories: ['家居厨卫', '3C数码'],
      priceMin: 12,
      priceMax: 65,
      reviewsMax: 300,
      excludeSelf: true,
      crossBorderOnly: true,
      sort: 'sales7d',
      order: 'desc',
    });

    const restored = savedViewToFilters(saved, 100);
    expect(restored.page).toBe(1);
    expect(restored.pageSize).toBe(100);
    expect(restored.priceMinUsd).toBe(12);
    expect(restored.priceMaxUsd).toBe(65);
    expect(restored.reviewsMax).toBe(300);
    expect(restored.excludePlatformSeller).toBe(true);
    expect(
      matchesSavedViewFilters(
        { ...restored, categories: ['3C数码', '家居厨卫'] },
        saved,
      ),
    ).toBe(true);

    expect(BUILTIN_DISCOVER_PRESETS.length).toBe(5);
    const blueOcean = BUILTIN_DISCOVER_PRESETS[0]!;
    expect(matchesSavedViewFilters(savedViewToFilters(blueOcean.filters), blueOcean.filters)).toBe(true);
  });
});
