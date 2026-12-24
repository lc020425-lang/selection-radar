import { ExportOutlined, EyeOutlined, StarFilled } from '@ant-design/icons';
import type { ProductRow } from '@radar/contracts';
import { SELLER_TYPE_LABELS } from '@radar/contracts';
import { Button, Modal, Space, Tag, Tooltip } from 'antd';
import { fmtInt, fmtMoney, fmtRating, fmtUsd } from '../lib/format';
import { getCategoryTone, WATCH_COLORS, WATCH_LABELS } from '../lib/labels';
import { ProductThumb, TimeAgo } from './common';
import { PlatformTag } from './PlatformTag';
import { Sales7dValue, SoldTotalValue } from './PrecisionValue';
import { RankCell } from './RankCell';

export interface CompareProductsModalProps {
  open: boolean;
  products: ProductRow[];
  onClose: () => void;
  onOpenProduct: (id: number) => void;
  onRemove?: (id: number) => void;
}

/** 2~4 款商品横向核心指标对比弹窗。 */
export function CompareProductsModal({
  open,
  products,
  onClose,
  onOpenProduct,
  onRemove,
}: CompareProductsModalProps) {
  const prices = products.map((p) => p.priceUsd).filter((v): v is number => v != null);
  const minPrice = prices.length >= 2 ? Math.min(...prices) : null;

  const scores = products.map((p) => p.score);
  const maxScore = scores.length >= 2 ? Math.max(...scores) : null;

  const sales7ds = products.map((p) => p.sales7d?.value).filter((v): v is number => v != null && v > 0);
  const maxSales7d = sales7ds.length >= 2 ? Math.max(...sales7ds) : null;

  const ratings = products.map((p) => p.rating).filter((v): v is number => v != null);
  const maxRating = ratings.length >= 2 ? Math.max(...ratings) : null;

  return (
    <Modal
      open={open}
      title={`商品横向对比（${products.length} 款）`}
      onCancel={onClose}
      footer={
        <Button type="primary" onClick={onClose}>
          关闭
        </Button>
      }
      width={Math.min(1040, 260 + products.length * 220)}
      destroyOnClose
    >
      <div className="compare-table-wrap">
        <table className="compare-table">
          <thead>
            <tr>
              <th className="compare-row-label">对比维度</th>
              {products.map((row) => (
                <th key={row.id} className="compare-col-head">
                  <div className="compare-head-card">
                    <div className="compare-head-img" onClick={() => { onClose(); onOpenProduct(row.id); }}>
                      <ProductThumb src={row.image} size={84} alt={row.title} />
                    </div>
                    <a
                      href={`/discover/${row.id}`}
                      className="compare-head-title"
                      title={row.title}
                      onClick={(e) => {
                        e.preventDefault();
                        onClose();
                        onOpenProduct(row.id);
                      }}
                    >
                      {row.title}
                    </a>
                    <Space size={4} wrap>
                      <Button
                        size="small"
                        type="link"
                        icon={<EyeOutlined />}
                        style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                        onClick={() => {
                          onClose();
                          onOpenProduct(row.id);
                        }}
                      >
                        详情
                      </Button>
                      {row.url && (
                        <Button
                          size="small"
                          type="link"
                          icon={<ExportOutlined />}
                          href={row.url}
                          target="_blank"
                          rel="noreferrer"
                          style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                        >
                          原链接
                        </Button>
                      )}
                      {onRemove && products.length > 2 && (
                        <Button
                          size="small"
                          type="link"
                          danger
                          style={{ padding: '0 4px', height: 'auto', fontSize: 12 }}
                          onClick={() => onRemove(row.id)}
                        >
                          移出
                        </Button>
                      )}
                    </Space>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="compare-row-label">平台 · 站点</td>
              {products.map((row) => (
                <td key={row.id}>
                  <Space size={4} wrap>
                    <PlatformTag platform={row.platform} site={row.site} />
                    {row.isNew && (
                      <Tag color="green" className="mini-tag" style={{ margin: 0 }}>
                        新品
                      </Tag>
                    )}
                    {row.isCrossBorder && (
                      <Tag color="cyan" className="mini-tag" style={{ margin: 0 }}>
                        ✈️ 跨境店
                      </Tag>
                    )}
                  </Space>
                </td>
              ))}
            </tr>

            <tr>
              <td className="compare-row-label">商品类目</td>
              {products.map((row) => {
                const cat = row.category || '未分类';
                const tone = getCategoryTone(cat);
                return (
                  <td key={row.id}>
                    <span
                      className="cat-pill-btn is-compact"
                      style={{
                        backgroundColor: tone.bg,
                        borderColor: tone.border,
                        color: tone.text,
                        cursor: 'default',
                      }}
                    >
                      <span className="cat-dot" style={{ background: tone.dot }} />
                      <span className="cat-pill-text">{cat}</span>
                    </span>
                  </td>
                );
              })}
            </tr>

            <tr>
              <td className="compare-row-label">美元售价</td>
              {products.map((row) => {
                const isLowest = minPrice != null && row.priceUsd === minPrice;
                return (
                  <td key={row.id} className={isLowest ? 'compare-cell-best' : undefined}>
                    <div className="num-strong">
                      {row.priceUsd != null ? fmtUsd(row.priceUsd) : fmtMoney(row.price, row.currency)}
                      {isLowest && (
                        <Tag color="green" className="mini-tag" style={{ marginLeft: 6 }}>
                          最低价
                        </Tag>
                      )}
                    </div>
                    {row.currency && row.currency !== 'USD' && row.price != null && (
                      <div className="cell-sub">原币 {fmtMoney(row.price, row.currency)}</div>
                    )}
                  </td>
                );
              })}
            </tr>

            <tr>
              <td className="compare-row-label">近 7 天销量</td>
              {products.map((row) => {
                const isBest = maxSales7d != null && row.sales7d?.value === maxSales7d;
                return (
                  <td key={row.id} className={isBest ? 'compare-cell-best' : undefined}>
                    <Sales7dValue sales7d={row.sales7d} sold={row.sold} />
                    {isBest && (
                      <Tag color="blue" className="mini-tag" style={{ marginLeft: 6 }}>
                        最高动销
                      </Tag>
                    )}
                  </td>
                );
              })}
            </tr>

            <tr>
              <td className="compare-row-label">累计销量</td>
              {products.map((row) => (
                <td key={row.id}>
                  <SoldTotalValue sold={row.sold} />
                </td>
              ))}
            </tr>

            <tr>
              <td className="compare-row-label">评分 / 评论</td>
              {products.map((row) => {
                const isBest = maxRating != null && row.rating === maxRating;
                return (
                  <td key={row.id} className={isBest ? 'compare-cell-best' : undefined}>
                    <div>
                      {row.rating != null ? (
                        <span className="rating">
                          <StarFilled /> {fmtRating(row.rating)}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                      {isBest && (
                        <Tag color="gold" className="mini-tag" style={{ marginLeft: 6 }}>
                          最高分
                        </Tag>
                      )}
                    </div>
                    <div className="cell-sub">
                      {row.reviews != null ? `${fmtInt(row.reviews)} 条` : '— 条'}
                      {row.reviews7d != null && row.reviews7d > 0 && (
                        <span className="delta-up"> +{fmtInt(row.reviews7d)}</span>
                      )}
                    </div>
                  </td>
                );
              })}
            </tr>

            <tr>
              <td className="compare-row-label">排名 · 变化</td>
              {products.map((row) => (
                <td key={row.id}>
                  <RankCell rank={row.rank} />
                </td>
              ))}
            </tr>

            <tr>
              <td className="compare-row-label">潜力分</td>
              {products.map((row) => {
                const isBest = maxScore != null && row.score === maxScore;
                const tone = row.score >= 70 ? 'high' : row.score >= 50 ? 'mid' : 'low';
                return (
                  <td key={row.id} className={isBest ? 'compare-cell-best' : undefined}>
                    <Space size={6}>
                      <span className={`score score-${tone}`}>{Math.round(row.score)}</span>
                      {isBest && (
                        <Tag color="green" className="mini-tag" style={{ margin: 0 }}>
                          最高分
                        </Tag>
                      )}
                    </Space>
                  </td>
                );
              })}
            </tr>

            <tr>
              <td className="compare-row-label">卖家类型 · 店铺</td>
              {products.map((row) => (
                <td key={row.id}>
                  <div>
                    {row.sellerType ? (
                      <Tag color={row.sellerType === 'platform' ? 'purple' : undefined} className="mini-tag" style={{ margin: 0 }}>
                        {SELLER_TYPE_LABELS[row.sellerType]}
                      </Tag>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </div>
                  {row.shopName && (
                    <Tooltip title={row.shopName}>
                      <div className="cell-sub ellipsis" style={{ maxWidth: 180 }}>
                        {row.shopName}
                      </div>
                    </Tooltip>
                  )}
                </td>
              ))}
            </tr>

            <tr>
              <td className="compare-row-label">状态 · 更新</td>
              {products.map((row) => (
                <td key={row.id}>
                  <Space size={4} wrap>
                    {row.watch ? (
                      <Tag color={WATCH_COLORS[row.watch]} className="mini-tag" style={{ margin: 0 }}>
                        {WATCH_LABELS[row.watch]}
                      </Tag>
                    ) : (
                      <span className="muted">未标记</span>
                    )}
                    <span className="muted">·</span>
                    <TimeAgo iso={row.lastSeenAt} staleDays={3} />
                  </Space>
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    </Modal>
  );
}
