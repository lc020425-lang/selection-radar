import { ArrowDownOutlined, ArrowUpOutlined } from '@ant-design/icons';
import type { ProductRow } from '@radar/contracts';
import { Tooltip } from 'antd';
import { DASH, fmtInt } from '../lib/format';

/** 排名变化：正数 = 名次上升。 */
export function RankDelta({
  delta,
  newEntry,
  days,
}: {
  days?: number | null;
  delta: number | null;
  newEntry?: boolean;
}) {
  if (newEntry) return <span className="rank-new">{days ? `较${days}天前` : ''}新上榜</span>;
  if (delta == null) return null;
  if (delta === 0) return <span className="rank-flat">持平</span>;
  return delta > 0 ? (
    <Tooltip title={`相隔 ${days ?? 7} 天上升 ${fmtInt(delta)} 名`}>
      <span className="rank-up">
        <ArrowUpOutlined />
        {fmtInt(delta)}
      </span>
    </Tooltip>
  ) : (
    <Tooltip title={`相隔 ${days ?? 7} 天下降 ${fmtInt(-delta)} 名`}>
      <span className="rank-down">
        <ArrowDownOutlined />
        {fmtInt(-delta)}
      </span>
    </Tooltip>
  );
}

/** 排名单元格：最佳名次 + 7 天变化 + 所属任务。natural 与 best 不同说明含广告位。 */
export function RankCell({ rank, showTrack = true }: { rank: ProductRow['rank']; showTrack?: boolean }) {
  if (!rank) return <span className="muted">{DASH}</span>;
  const hasAds = rank.natural != null && rank.natural !== rank.best;
  const main = (
    <span className="rank-main">
      #{fmtInt(rank.best)}
      {hasAds && <span className="rank-natural">自然 #{fmtInt(rank.natural)}</span>}
    </span>
  );
  return (
    <div className="rank-cell">
      <div className="rank-line">
        {hasAds ? (
          <Tooltip title={`#${rank.best} 是在列表里的位置（含广告位）；剔除广告后的自然排名是 #${rank.natural}`}>
            {main}
          </Tooltip>
        ) : (
          main
        )}
        <RankDelta delta={rank.delta7d} newEntry={rank.newEntry} days={rank.intervalDays} />
      </div>
      {showTrack && rank.trackName ? (
        <Tooltip title={rank.trackName}>
          <div className="cell-sub ellipsis">{rank.trackName}</div>
        </Tooltip>
      ) : null}
    </div>
  );
}
