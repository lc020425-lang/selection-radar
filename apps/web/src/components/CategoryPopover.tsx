import { CheckOutlined, DownOutlined, PlusOutlined, RollbackOutlined } from '@ant-design/icons';
import { Button, Input, Popover, Tooltip } from 'antd';
import { useState } from 'react';
import { CATEGORY_SOURCE_LABELS, getCategoryTone, validateCategoryInput } from '../lib/labels';
import { notify } from '../lib/notify';

export interface CategoryPopoverProps {
  category: string;
  categorySource?: string | null;
  categoryAuto?: string | null;
  allCategories: string[];
  customCategories?: string[];
  loading?: boolean;
  onAssign: (category: string | null) => void | Promise<unknown>;
  compact?: boolean;
}

/**
 * 表格行 / 商品卡片 / 抽屉共用的点击式类目徽章 + 内联改类目浮层。
 * 内置 stopPropagation，点击不会误触发外层卡片/行打开详情抽屉。
 */
export function CategoryPopover({
  category,
  categorySource,
  categoryAuto,
  allCategories,
  customCategories = [],
  loading = false,
  onAssign,
  compact = false,
}: CategoryPopoverProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');

  const displayCategory = (category || '未分类').trim() || '未分类';
  const sourceKey = categorySource || 'uncategorized';
  const sourceLabel = CATEGORY_SOURCE_LABELS[sourceKey] ?? sourceKey;
  const isManual = sourceKey === 'manual';
  const tone = getCategoryTone(displayCategory);

  const candidates = Array.from(new Set([...allCategories, displayCategory]));
  const customSet = new Set(customCategories);

  const pick = (next: string | null) => {
    setOpen(false);
    setDraft('');
    void onAssign(next);
  };

  const submitCustom = () => {
    const { value, error } = validateCategoryInput(draft);
    if (error) {
      notify.warning(error);
      return;
    }
    pick(value);
  };

  const content = (
    <div
      className="cat-popover-body"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="cat-popover-head">
        <span className="cat-popover-current" title={`${displayCategory} · ${sourceLabel}`}>
          当前：<b>{displayCategory}</b>
        </span>
        <span className={`cat-source-badge ${isManual ? 'is-manual' : ''}`}>{sourceLabel}</span>
      </div>

      <div className="cat-popover-create">
        <Input
          size="small"
          value={draft}
          maxLength={40}
          placeholder="输入新分类按回车创建并归类…"
          onChange={(e) => setDraft(e.target.value)}
          onPressEnter={submitCustom}
          disabled={loading}
        />
        <Button size="small" type="primary" icon={<PlusOutlined />} onClick={submitCustom} loading={loading}>
          归类
        </Button>
      </div>

      <div className="cat-popover-list" role="listbox" aria-label="选择商品类目">
        {candidates.map((name) => {
          const itemTone = getCategoryTone(name);
          const active = name === displayCategory;
          return (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={active}
              className={`cat-popover-item${active ? ' active' : ''}`}
              onClick={() => pick(name)}
              disabled={loading}
            >
              <span className="cat-popover-item-left">
                <span className="cat-dot" style={{ background: itemTone.dot }} />
                <span className="ellipsis">{name}</span>
                {customSet.has(name) && <span className="cat-custom-mini">自定义</span>}
              </span>
              {active && <CheckOutlined className="cat-popover-check" />}
            </button>
          );
        })}
      </div>

      {isManual && (
        <div className="cat-popover-foot">
          <Button
            type="link"
            size="small"
            icon={<RollbackOutlined />}
            onClick={() => pick(null)}
            loading={loading}
            style={{ padding: 0, height: 'auto' }}
          >
            恢复自动识别{categoryAuto ? `（${categoryAuto}）` : ''}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <span onClick={(e) => e.stopPropagation()} style={{ display: 'inline-flex', maxWidth: '100%' }}>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setDraft('');
        }}
        trigger="click"
        placement="bottomLeft"
        content={content}
        overlayInnerStyle={{ padding: 0 }}
        destroyTooltipOnHide
      >
        <Tooltip
          title={`类目来源：${sourceLabel}${isManual && categoryAuto ? `（自动识别：${categoryAuto}）` : ''} · 点击修改`}
          mouseEnterDelay={0.35}
        >
          <button
            type="button"
            className={`cat-pill-btn${compact ? ' is-compact' : ''}${isManual ? ' is-manual' : ''}`}
            style={{
              backgroundColor: tone.bg,
              borderColor: tone.border,
              color: tone.text,
            }}
            onClick={(e) => e.stopPropagation()}
            aria-label={`修改商品分类，当前为 ${displayCategory}`}
          >
            {isManual && <span className="cat-manual-dot" style={{ background: tone.dot }} />}
            <span className="cat-pill-text">{displayCategory}</span>
            <DownOutlined className="cat-pill-caret" />
          </button>
        </Tooltip>
      </Popover>
    </span>
  );
}

export interface BatchCategoryPopoverProps {
  selectedCount: number;
  allCategories: string[];
  customCategories?: string[];
  loading?: boolean;
  onAssign: (category: string | null) => void | Promise<unknown>;
}

/** 批量操作栏中的「批量改分类」浮层按钮。 */
export function BatchCategoryPopover({
  selectedCount,
  allCategories,
  customCategories = [],
  loading = false,
  onAssign,
}: BatchCategoryPopoverProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');

  const customSet = new Set(customCategories);

  const pick = (next: string | null) => {
    setOpen(false);
    setDraft('');
    void onAssign(next);
  };

  const submitCustom = () => {
    const { value, error } = validateCategoryInput(draft);
    if (error) {
      notify.warning(error);
      return;
    }
    pick(value);
  };

  const content = (
    <div className="cat-popover-body" onClick={(e) => e.stopPropagation()}>
      <div className="cat-popover-head">
        <span className="cat-popover-current">
          批量归类 <b>{selectedCount}</b> 个商品
        </span>
      </div>

      <div className="cat-popover-create">
        <Input
          size="small"
          value={draft}
          maxLength={40}
          placeholder="输入自定义分类按回车应用…"
          onChange={(e) => setDraft(e.target.value)}
          onPressEnter={submitCustom}
          disabled={loading}
        />
        <Button size="small" type="primary" icon={<PlusOutlined />} onClick={submitCustom} loading={loading}>
          应用
        </Button>
      </div>

      <div className="cat-popover-list" role="listbox" aria-label="批量选择目标分类">
        {allCategories.map((name) => {
          const itemTone = getCategoryTone(name);
          return (
            <button
              key={name}
              type="button"
              role="option"
              aria-selected={false}
              className="cat-popover-item"
              onClick={() => pick(name)}
              disabled={loading}
            >
              <span className="cat-popover-item-left">
                <span className="cat-dot" style={{ background: itemTone.dot }} />
                <span className="ellipsis">{name}</span>
                {customSet.has(name) && <span className="cat-custom-mini">自定义</span>}
              </span>
            </button>
          );
        })}
      </div>

      <div className="cat-popover-foot">
        <Button
          type="link"
          size="small"
          icon={<RollbackOutlined />}
          onClick={() => pick(null)}
          loading={loading}
          style={{ padding: 0, height: 'auto' }}
        >
          批量恢复自动识别
        </Button>
      </div>
    </div>
  );

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setDraft('');
      }}
      trigger="click"
      placement="bottomLeft"
      content={content}
      overlayInnerStyle={{ padding: 0 }}
      destroyTooltipOnHide
    >
      <Button size="small" loading={loading}>
        批量改分类 <DownOutlined style={{ fontSize: 10 }} />
      </Button>
    </Popover>
  );
}
