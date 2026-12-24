import { PictureOutlined } from '@ant-design/icons';
import type { RunStatus } from '@radar/contracts';
import { RUN_STATUS_LABELS } from '@radar/contracts';
import { Tag, Tooltip, Typography } from 'antd';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { fmtFullTime, fmtRelative, isStale } from '../lib/format';
import { RUN_STATUS_COLORS } from '../lib/labels';

/** 页面顶部：标题 + 一句说明 + 右侧操作。 */
export function PageHeader({ title, desc, extra }: { title: ReactNode; desc?: ReactNode; extra?: ReactNode }) {
  return (
    <div className="page-header">
      <div>
        <Typography.Title level={3} className="page-title">
          {title}
        </Typography.Title>
        {desc && <div className="page-desc">{desc}</div>}
      </div>
      {extra && <div className="page-extra">{extra}</div>}
    </div>
  );
}

export function RunStatusTag({ status }: { status: RunStatus }) {
  return <Tag color={RUN_STATUS_COLORS[status]}>{RUN_STATUS_LABELS[status] ?? status}</Tag>;
}

/** 相对时间；超过 staleDays 天标黄。 */
export function TimeAgo({ iso, staleDays }: { iso: string | null | undefined; staleDays?: number }) {
  if (!iso) return <span className="muted">—</span>;
  const stale = staleDays != null && isStale(iso, staleDays);
  return (
    <Tooltip title={stale ? `${fmtFullTime(iso)}（超过 ${staleDays} 天没有更新）` : fmtFullTime(iso)}>
      <span className={stale ? 'time-stale' : 'time-ago'}>{fmtRelative(iso)}</span>
    </Tooltip>
  );
}

function isDisplayableImageUrl(src: string | null | undefined): src is string {
  if (!src) return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  const low = trimmed.toLowerCase();
  if (low.startsWith('data:image/gif') || low.startsWith('about:') || low.startsWith('javascript:')) {
    return false;
  }
  return true;
}

/** 商品缩略图，加载失败或占位图 URI 时显示占位图标。 */
export function ProductThumb({ src, size = 56, alt }: { src: string | null; size?: number; alt?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [src]);
  if (!isDisplayableImageUrl(src) || failed) {
    return (
      <div className="thumb thumb-empty" style={{ width: size, height: size }}>
        <PictureOutlined />
      </div>
    );
  }
  return (
    <img
      className="thumb"
      src={src.trim()}
      alt={alt ?? ''}
      width={size}
      height={size}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      style={{ width: size, height: size }}
    />
  );
}

/** 小号统计块，用于状态条。 */
export function StatBlock({
  label,
  value,
  sub,
  tone,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  tone?: 'default' | 'good' | 'warn' | 'bad';
}) {
  return (
    <div className={`stat-block tone-${tone ?? 'default'}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}
