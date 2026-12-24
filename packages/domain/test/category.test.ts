import { describe, expect, it } from 'vitest';
import { HOT_CATEGORY_PRESETS } from '@radar/contracts';
import {
  STANDARD_CATEGORIES,
  UNCATEGORIZED,
  buildAllCategories,
  inferCategoryFromText,
  normalizeTrackCategoryGroup,
  parseCategoryFilter,
  resolveProductCategory,
  validateCategoryName,
} from '../src';

describe('category taxonomy & validation', () => {
  it('exposes expected STANDARD_CATEGORIES with 食品日用 and 未分类 last', () => {
    expect(STANDARD_CATEGORIES).toContain('家居厨卫');
    expect(STANDARD_CATEGORIES).toContain('3C数码');
    expect(STANDARD_CATEGORIES).toContain('宠物用品');
    expect(STANDARD_CATEGORIES).toContain('食品日用');
    expect(STANDARD_CATEGORIES[STANDARD_CATEGORIES.length - 1]).toBe(UNCATEGORIZED);
  });

  it('validates category names and rejects empty, overlong, or comma-containing names', () => {
    expect(validateCategoryName('  冬季  爆品 ')).toBe('冬季 爆品');
    expect(() => validateCategoryName('')).toThrow();
    expect(() => validateCategoryName('   ')).toThrow();
    expect(() => validateCategoryName('3C数码,家居厨卫')).toThrow(/逗号/);
    expect(() => validateCategoryName('a'.repeat(41))).toThrow(/40/);
  });

  it('parses comma-separated ?category= filter params cleanly', () => {
    expect(parseCategoryFilter('3C数码, 家居厨卫 , 3C数码, all, 全部分类')).toEqual(['3C数码', '家居厨卫']);
    expect(parseCategoryFilter('')).toEqual([]);
    expect(parseCategoryFilter(undefined)).toEqual([]);
  });

  it('maps every HOT_CATEGORY_PRESETS categoryGroup cleanly into a standard category', () => {
    for (const preset of HOT_CATEGORY_PRESETS) {
      const norm = normalizeTrackCategoryGroup(preset.categoryGroup);
      expect(norm, `preset ${preset.key} (${preset.categoryGroup})`).not.toBeNull();
      expect(STANDARD_CATEGORIES as readonly string[]).toContain(norm!);
    }
    expect(normalizeTrackCategoryGroup('家居细分·跨境')).toBe('家居厨卫');
    expect(normalizeTrackCategoryGroup('家居灯饰·跨境')).toBe('灯具照明');
    expect(normalizeTrackCategoryGroup('花园细分·跨境')).toBe('庭院园艺');
    expect(normalizeTrackCategoryGroup('未分类')).toBeNull();
  });

  it('merges custom categories before 未分类 in buildAllCategories', () => {
    const all = buildAllCategories(['冬季爆品', '3C数码', '黑五重点']);
    expect(all[all.length - 1]).toBe(UNCATEGORIZED);
    expect(all.filter((x) => x === '3C数码')).toHaveLength(1);
    expect(all.indexOf('冬季爆品')).toBeGreaterThan(-1);
    expect(all.indexOf('冬季爆品')).toBeLessThan(all.indexOf(UNCATEGORIZED));
  });
});

describe('resolveProductCategory priority & multilingual classification', () => {
  it('enforces priority: manual > ai > specific track > path > rule > 全站趋势 > 未分类', () => {
    // 1. manual beats everything while preserving categoryAuto
    const manualRes = resolveProductCategory({
      manual: '重点测试品',
      aiCategoryStd: '家居厨房 > 备餐切配',
      trackCategoryGroup: '3C数码',
      categoryPath: 'Pet Supplies > Dog Toys',
      title: 'Car Jump Starter with Air Pump',
    });
    expect(manualRes).toEqual({
      category: '重点测试品',
      categorySource: 'manual',
      categoryAuto: '家居厨卫',
    });

    // 2. ai beats specific track
    const aiRes = resolveProductCategory({
      aiCategoryStd: '消费电子 > 便携电源',
      trackCategoryGroup: '家居厨卫',
      title: 'Portable Power Station',
    });
    expect(aiRes).toEqual({
      category: '3C数码',
      categorySource: 'ai',
      categoryAuto: '3C数码',
    });

    // 3. specific track beats path & title rule
    const trackRes = resolveProductCategory({
      trackCategoryGroup: '宠物用品',
      categoryPath: 'Home & Kitchen',
      title: 'LED Night Light',
    });
    expect(trackRes).toEqual({
      category: '宠物用品',
      categorySource: 'track',
      categoryAuto: '宠物用品',
    });

    // 4. 全站趋势 does NOT override specific categoryPath or title rule
    const trendWithTitle = resolveProductCategory({
      trackCategoryGroup: '全站趋势',
      trackName: 'Temu 美国 · 全站飙升热销榜',
      title: '10000A Car Jump Starter with Air Pump, Vehicle Emergency Kit',
    });
    expect(trendWithTitle).toEqual({
      category: '汽摩配件',
      categorySource: 'rule',
      categoryAuto: '汽摩配件',
    });

    // 4b. 食品日用 broad track allows specific product rules (cookware / cleaning) to win, while falling back to 食品日用 for groceries
    const groceryCookware = resolveProductCategory({
      trackCategoryGroup: '食品日用',
      trackName: 'Walmart 美国 · 食品日用榜',
      title: '12-Piece Nonstick Cookware Set Frying Pan Pots with Glass Lids',
    });
    expect(groceryCookware).toEqual({
      category: '家居厨卫',
      categorySource: 'rule',
      categoryAuto: '家居厨卫',
    });
    const groceryFood = resolveProductCategory({
      trackCategoryGroup: '食品日用',
      trackName: 'Walmart 美国 · 食品日用榜',
      title: 'Great Value Organic Whole Milk 1 Gallon Dairy',
    });
    expect(groceryFood).toEqual({
      category: '食品日用',
      categorySource: 'rule',
      categoryAuto: '食品日用',
    });
    const groceryFallback = resolveProductCategory({
      trackCategoryGroup: '食品日用',
      title: 'Unbranded Seasonal Mystery Bundle Pack',
    });
    expect(groceryFallback).toEqual({
      category: '食品日用',
      categorySource: 'track',
      categoryAuto: '食品日用',
    });

    // 5. path beats rule
    const pathRes = resolveProductCategory({
      trackCategoryGroup: '全站趋势',
      categoryPath: 'Patio, Lawn & Garden > Outdoor Lighting',
      title: 'Unknown Generic Widget',
    });
    expect(pathRes).toEqual({
      category: '庭院园艺',
      categorySource: 'path',
      categoryAuto: '庭院园艺',
    });

    // 6. 全站趋势 acts as fallback when neither path nor title matches
    const trendFallback = resolveProductCategory({
      trackCategoryGroup: '全站趋势',
      title: 'Mystery Unbranded Zzzqwx Item',
    });
    expect(trendFallback).toEqual({
      category: '全站趋势',
      categorySource: 'track',
      categoryAuto: '全站趋势',
    });

    // 7. 未分类 fallback when nothing matches
    const uncat = resolveProductCategory({
      title: 'Mystery Unbranded Zzzqwx Item',
    });
    expect(uncat).toEqual({
      category: UNCATEGORIZED,
      categorySource: 'uncategorized',
      categoryAuto: UNCATEGORIZED,
    });
  });

  it('classifies multilingual EN / ZH / ES product titles across platforms accurately', () => {
    const cases: Array<[string, string]> = [
      // English Temu/Amazon/Walmart/eBay titles (including SEO tail spam)
      ['10000A Car Jump Starter with Air Pump, 150PSI Car Battery Starter for Home & Outdoor', '汽摩配件'],
      ['2-Pack 8.0Ah High Capacity Replacement for Dewalt 20V Max Lithium Battery Power Tools', '五金工具'],
      ['ECOFLOW 20W GaN-C Charger with Portable Power Station 1024Wh Solar Power Bank', '3C数码'],
      ['SEHMUA 4G LTE Cellular Solar Security Camera Wireless Outdoor Hunting Trail Camera', '3C数码'],
      ['Outdoor Solar Torch Lamp, 8/12 Pack Solar Garden Lamp with Flickering Flames', '灯具照明'],
      ['Outdoor Solar Flame Torch Lights 8-Pack IP65 Waterproof Garden Pathway', '灯具照明'],
      ['High-Pressure Steam Cleaner Handheld for Kitchen Fumes and Sofas', '收纳清洁'],
      ['16pcs Glass Food Storage Containers with Lids, Lunch Box', '家居厨卫'],
      ['Automatic Wrist Blood Pressure Monitor LCD Screen USB Charging', '美妆个护'],
      ['Interactive Dog Chew Toy Squeaky Plush Pet Supplies for Puppy', '宠物用品'],
      ['Portable Night Vision Binoculars for Camping, Hiking & Fishing', '运动户外'],
      ['Men Cargo Pants Multi Pocket Tactical Streetwear Pants', '服饰鞋包'],
      ['Foldable Baby Stroller Lightweight Diaper Bag Travel System', '母婴玩具'],
      ['1000pcs Building Blocks Educational Toys Gift for Kids', '玩具配饰'],
      ['Raised Garden Bed Planter Box with Trellis for Patio Lawn', '庭院园艺'],
      // Spanish Mercado Libre titles
      ['Taladro Percutor Inalámbrico Caja de Herramientas 20V', '五金工具'],
      ['Audífonos Bluetooth Inalámbricos con Estuche Cargador', '3C数码'],
      ['Cama para Perro Grande Lavable Mascotas Gatos', '宠物用品'],
      ['Lámpara Solar Exterior Jardín Reflector LED Sensor Movimiento', '灯具照明'],
      ['Organizador de Zapatos Zapatera Plegable 6 Niveles', '收纳清洁'],
      // Temu apparel & clothing gaps from real catalog audit
      ['Women Casual Pullover Sweatshirt Crewneck Graphic Tee Tops', '服饰鞋包'],
      ['Men Short Sleeve Button Down Polo Shirt Slim Fit Outerwear', '服饰鞋包'],
      ['Womens Maxi Sundress Floral Cardigan Sweater Loungewear', '服饰鞋包'],
      ['Unisex Cotton Crew Socks 6 Pairs Slippers Flip Flops', '服饰鞋包'],
      // Walmart grocery vs cookware/cleaning
      ['Great Value Bottled Spring Water 40 Pack 16.9 fl oz', '食品日用'],
      ['Keurig K-Cup Coffee Pods Dark Roast Espresso 32 Count', '食品日用'],
      ['Heavy Duty Scrub Sponges Dishwashing Cleaning Cloths 12 Pack', '收纳清洁'],
      // eBay car & truck accessories + hardware/tools
      ['Car Truck Accessories Heavy Duty Front Floor Mats 4pc Set', '汽摩配件'],
      ['Tools & Home Improvement Cordless Impact Wrench Socket Set', '五金工具'],
      // Spanish Mercado Libre MX pet food & furniture/storage
      ['Croquetas para Perro Adulto Alimento Seco 20kg Razas Medianas', '宠物用品'],
      ['Arena para Gato Aglutinante 15kg Control de Olores', '宠物用品'],
      ['Zapatera Armario Estante Organizador de Ropa Plegable', '收纳清洁'],
      ['Silla Gamer Ergonómica Escritorio Oficina Mesa Reclinable', '家居厨卫'],
      // Chinese titles
      ['新款多功能便携式车载应急启动电源充气泵一体机', '汽摩配件'],
      ['家用无线手持吸尘器大吸力除螨拖把一体机', '收纳清洁'],
    ];

    for (const [title, expected] of cases) {
      expect(inferCategoryFromText(title), title).toBe(expected);
    }

    // Track group normalization for eBay & Tools & Grocery
    expect(normalizeTrackCategoryGroup('eBay Car Truck Accessories')).toBe('汽摩配件');
    expect(normalizeTrackCategoryGroup('Tools & Home Improvement')).toBe('五金工具');
    expect(normalizeTrackCategoryGroup('Walmart 美国 · 食品日用榜')).toBe('食品日用');
  });
});
