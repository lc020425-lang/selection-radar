import { text } from '../util';

/** Temu 为瀑布流无限滚动列表，无固定页码 URL。 */
export function temuPageNumber(): number {
  return 1;
}

export function temuPageUrl(): string | null {
  return null;
}

/** 瀑布流暂停时尝试点击底部的「查看更多 / See more」按钮。 */
export function findTemuLoadMore(doc: Document): HTMLElement | null {
  for (const el of doc.querySelectorAll<HTMLElement>('button, div[role="button"], span[role="button"]')) {
    if (/^(see more|view more|load more|show more|查看更多|显示更多|더 보기)$/i.test(text(el))) return el;
  }
  return null;
}
