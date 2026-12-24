import type { Platform } from '@radar/contracts';
import { PLATFORM_LABELS } from '@radar/contracts';

const EBAY_COLORS = ['#e53238', '#0064d2', '#f5af02', '#86b817'];

/** 平台小标签：Temu 橙、Walmart 蓝、eBay 四色。可带站点。 */
export function PlatformTag({ platform, site }: { platform: Platform; site?: string | null }) {
  const label = PLATFORM_LABELS[platform] ?? platform;
  return (
    <span className={`platform-tag platform-${platform}`}>
      {platform === 'ebay' ? (
        <span className="platform-name">
          {label.split('').map((ch, i) => (
            <span key={i} style={{ color: EBAY_COLORS[i % EBAY_COLORS.length] }}>
              {ch}
            </span>
          ))}
        </span>
      ) : (
        <span className="platform-name">{label}</span>
      )}
      {site ? <span className="platform-site">{site}</span> : null}
    </span>
  );
}
