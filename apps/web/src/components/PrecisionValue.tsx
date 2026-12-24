import type { ProductRow, SoldPrecision } from '@radar/contracts';
import { Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { DASH, fmtInt } from '../lib/format';

type BadgeKind = 'approx' | 'estimated' | 'capped' | 'interpolated';

const BADGE_TEXT: Record<BadgeKind, string> = {
  approx: '约',
  estimated: '估',
  capped: '封顶',
  interpolated: '补齐',
};

const BADGE_TIP: Record<BadgeKind, string> = {
  approx: '平台显示的是约数或区间（如 1.2K+），真实值可能更高',
  estimated: '系统推算值，非平台公开数据',
  capped: '平台显示上限，无法计算日销',
  interpolated: '这几天没有采集到，按前后两次的差值均摊补齐',
};

export const REVIEW_BASIS_TIP = '按评论增量 × 评销比推算（平台不公开销量）';

/** 精度小角标：约 / 估 / 封顶 / 补齐，悬停显示说明。 */
export function PrecisionBadge({ kind, tip }: { kind: BadgeKind; tip?: ReactNode }) {
  return (
    <Tooltip title={tip ?? BADGE_TIP[kind]}>
      <span className={`pv-badge pv-${kind}`}>{BADGE_TEXT[kind]}</span>
    </Tooltip>
  );
}

/**
 * 数字 + 精度标注：approx 在数字前加「约」，estimated 在数字后加「估」，exact 原样显示。
 */
export function PrecisionNumber({
  value,
  precision,
  estimatedTip,
  capped,
  suffix,
}: {
  value: number | null | undefined;
  precision: SoldPrecision | null | undefined;
  estimatedTip?: string;
  capped?: boolean;
  suffix?: ReactNode;
}) {
  if (value == null) return <span className="muted">{DASH}</span>;
  return (
    <span className="pv">
      {precision === 'approx' && <PrecisionBadge kind="approx" />}
      <span className="pv-num">
        {fmtInt(value)}
        {capped ? '+' : ''}
      </span>
      {suffix}
      {precision === 'estimated' && <PrecisionBadge kind="estimated" tip={estimatedTip} />}
      {capped && <PrecisionBadge kind="capped" />}
    </span>
  );
}

/** 近 7 天销量。basis=reviews 是按评论增量估算的。 */
export function Sales7dValue({ sales7d, sold }: { sales7d: ProductRow['sales7d']; sold?: ProductRow['sold'] }) {
  if (!sales7d) {
    if (sold?.capped) {
      return (
        <span className="pv">
          <span className="muted">{DASH}</span>
          <PrecisionBadge kind="capped" />
        </span>
      );
    }
    return (
      <Tooltip title="需要至少两次相隔一天以上的采集才能算出近 7 天销量">
        <span className="muted">{DASH}</span>
      </Tooltip>
    );
  }
  const estimated = sales7d.basis === 'reviews' || sales7d.precision === 'estimated';
  return (
    <PrecisionNumber
      value={sales7d.value}
      precision={estimated ? 'estimated' : sales7d.precision}
      estimatedTip={sales7d.basis === 'reviews' ? REVIEW_BASIS_TIP : undefined}
    />
  );
}

/** 累计销量。 */
export function SoldTotalValue({ sold }: { sold: ProductRow['sold'] }) {
  if (!sold) return <span className="muted">{DASH}</span>;
  return <PrecisionNumber value={sold.total} precision={sold.precision} capped={sold.capped} />;
}
