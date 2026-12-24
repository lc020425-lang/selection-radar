import type { ObservationSource, RunState, RunStatus, WatchLevel } from '@radar/contracts';

/** 界面文案与颜色（契约里没有的纯展示信息）。 */

export const WATCH_LABELS: Record<WatchLevel, string> = {
  starred: '关注',
  candidate: '备选',
  ignored: '忽略',
};

export const WATCH_COLORS: Record<WatchLevel, string> = {
  starred: 'gold',
  candidate: 'blue',
  ignored: 'default',
};

export const SOURCE_LABELS: Record<ObservationSource, string> = {
  api: '接口数据',
  ssr: '服务端渲染',
  fiber: '页面组件数据',
  dom: '页面元素',
};

export const RUN_STATE_LABELS: Record<RunState, string> = {
  opening: '打开页面',
  collecting: '采集中',
  paging: '翻页中',
  blocked: '遇到风控',
  finishing: '收尾中',
};

export const RUN_STATUS_COLORS: Record<RunStatus, string> = {
  leased: 'processing',
  succeeded: 'success',
  partial: 'warning',
  blocked: 'magenta',
  failed: 'error',
  expired: 'orange',
  cancelled: 'default',
};

export const COMMON_SITES = ['US', 'GB', 'DE', 'FR', 'IT', 'ES', 'CA', 'AU', 'MX', 'JP', 'KR', 'BR', 'NL', 'PL'];

export const CATEGORY_SOURCE_LABELS: Record<string, string> = {
  manual: '手动指定',
  ai: 'AI 归类',
  track: '榜单类目',
  path: '路径识别',
  rule: '规则识别',
  uncategorized: '未分类',
};

export const STANDARD_CATEGORY_FALLBACK: readonly string[] = [
  '家居厨卫',
  '3C数码',
  '庭院园艺',
  '灯具照明',
  '汽摩配件',
  '五金工具',
  '美妆个护',
  '宠物用品',
  '运动户外',
  '服饰鞋包',
  '母婴玩具',
  '玩具配饰',
  '收纳清洁',
  '食品日用',
  '全站趋势',
  '未分类',
];

export interface CategoryTone {
  bg: string;
  border: string;
  text: string;
  dot: string;
}

const KNOWN_CATEGORY_TONES: Record<string, CategoryTone> = {
  家居厨卫: { bg: '#fff7ed', border: '#fed7aa', text: '#c2410c', dot: '#ea580c' },
  '3C数码': { bg: '#eff6ff', border: '#bfdbfe', text: '#1d4ed8', dot: '#2563eb' },
  庭院园艺: { bg: '#f0fdf4', border: '#bbf7d0', text: '#15803d', dot: '#16a34a' },
  灯具照明: { bg: '#fefce8', border: '#fef08a', text: '#a16207', dot: '#ca8a04' },
  汽摩配件: { bg: '#eef2ff', border: '#c7d2fe', text: '#3730a3', dot: '#4f46e5' },
  五金工具: { bg: '#fef3c7', border: '#fde68a', text: '#92400e', dot: '#d97706' },
  美妆个护: { bg: '#fdf2f8', border: '#fbcfe8', text: '#be185d', dot: '#db2777' },
  宠物用品: { bg: '#f0fdfa', border: '#99f6e4', text: '#0f766e', dot: '#0d9488' },
  运动户外: { bg: '#ecfdf5', border: '#a7f3d0', text: '#047857', dot: '#059669' },
  服饰鞋包: { bg: '#f5f3ff', border: '#ddd6fe', text: '#6d28d9', dot: '#7c3aed' },
  母婴玩具: { bg: '#fff1f2', border: '#fecdd3', text: '#be123c', dot: '#e11d48' },
  玩具配饰: { bg: '#faf5ff', border: '#e9d5ff', text: '#7e22ce', dot: '#9333ea' },
  收纳清洁: { bg: '#ecfeff', border: '#a5f3fc', text: '#0e7490', dot: '#0891b2' },
  食品日用: { bg: '#f7fee7', border: '#bef264', text: '#3f6212', dot: '#65a30d' },
  全站趋势: { bg: '#f0f9ff', border: '#bae6fd', text: '#0369a1', dot: '#0284c7' },
  未分类: { bg: '#f1f5f9', border: '#e2e8f0', text: '#475569', dot: '#94a3b8' },
};

const CUSTOM_TONE_PALETTE: readonly CategoryTone[] = [
  { bg: '#eff6ff', border: '#bfdbfe', text: '#1d4ed8', dot: '#2563eb' },
  { bg: '#ecfdf5', border: '#a7f3d0', text: '#047857', dot: '#059669' },
  { bg: '#fff7ed', border: '#fed7aa', text: '#c2410c', dot: '#ea580c' },
  { bg: '#f5f3ff', border: '#ddd6fe', text: '#6d28d9', dot: '#7c3aed' },
  { bg: '#fdf2f8', border: '#fbcfe8', text: '#be185d', dot: '#db2777' },
  { bg: '#ecfeff', border: '#a5f3fc', text: '#0e7490', dot: '#0891b2' },
];

export function getCategoryTone(name?: string | null): CategoryTone {
  const key = (name || '未分类').trim() || '未分类';
  const known = KNOWN_CATEGORY_TONES[key];
  if (known) return known;
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return CUSTOM_TONE_PALETTE[hash % CUSTOM_TONE_PALETTE.length]!;
}

export function validateCategoryInput(raw: string): { value: string; error?: string } {
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value) return { value: '', error: '请输入分类名称' };
  if (value.length > 40) return { value, error: '分类名称最多 40 个字符' };
  if (value.includes(',') || value.includes('，')) {
    return { value, error: '分类名称不能包含逗号' };
  }
  return { value };
}
