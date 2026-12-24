import { CheckOutlined, CloseOutlined, DeleteOutlined, EditOutlined, FilterOutlined, PlusOutlined, SyncOutlined } from '@ant-design/icons';
import type { CategoryCount } from '@radar/contracts';
import { Button, Input, Modal, Popconfirm, Space, Tooltip } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { fmtInt } from '../lib/format';
import { getCategoryTone, STANDARD_CATEGORY_FALLBACK, validateCategoryInput } from '../lib/labels';
import { notify } from '../lib/notify';

export interface CategoryManagerModalProps {
  open: boolean;
  onClose: () => void;
  customCategories: string[];
  standardCategories?: string[];
  categoryCounts?: CategoryCount[];
  busy?: boolean;
  canReclassify?: boolean;
  reclassifying?: boolean;
  onAdd: (name: string) => Promise<unknown>;
  onRename: (oldName: string, newName: string) => Promise<unknown>;
  onDelete: (name: string) => Promise<unknown>;
  onReclassify?: () => Promise<unknown>;
  onJumpCategory?: (name: string) => void;
}

/** 自定义选品分类管理弹窗（新增、内联重命名、删除 + 全量规则重分类 + 数量统计与快速跳转）。 */
export function CategoryManagerModal({
  open,
  onClose,
  customCategories,
  standardCategories,
  categoryCounts = [],
  busy = false,
  canReclassify = false,
  reclassifying = false,
  onAdd,
  onRename,
  onDelete,
  onReclassify,
  onJumpCategory,
}: CategoryManagerModalProps) {
  const [newName, setNewName] = useState('');
  const [editingName, setEditingName] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  useEffect(() => {
    if (!open) {
      setNewName('');
      setEditingName(null);
      setRenameDraft('');
    }
  }, [open]);

  const standards = standardCategories && standardCategories.length > 0
    ? standardCategories
    : [...STANDARD_CATEGORY_FALLBACK];

  const countByName = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of categoryCounts) map.set(c.name, c.count);
    return map;
  }, [categoryCounts]);

  const handleAdd = async () => {
    const { value, error } = validateCategoryInput(newName);
    if (error) {
      notify.warning(error);
      return;
    }
    if (standards.includes(value) || customCategories.includes(value)) {
      notify.warning(`分类「${value}」已存在`);
      return;
    }
    try {
      await onAdd(value);
      setNewName('');
    } catch {
      // 错误提示交由全局 mutation / 调用方处理
    }
  };

  const handleCommitRename = async () => {
    if (!editingName) return;
    const { value, error } = validateCategoryInput(renameDraft);
    if (error) {
      notify.warning(error);
      return;
    }
    if (value === editingName) {
      setEditingName(null);
      return;
    }
    if (standards.includes(value) || customCategories.includes(value)) {
      notify.warning(`目标分类「${value}」已存在`);
      return;
    }
    try {
      await onRename(editingName, value);
      setEditingName(null);
      setRenameDraft('');
    } catch {
      // 错误由 mutation 提示
    }
  };

  return (
    <Modal
      open={open}
      title="管理选品分类"
      onCancel={onClose}
      footer={
        <div className="cat-mgr-footer">
          {canReclassify && onReclassify ? (
            <Tooltip title="按最新中英文类目词典重新归类所有榜单与非手动指定商品，手动分类将完整保留">
              <Button
                icon={<SyncOutlined spin={reclassifying} />}
                loading={reclassifying}
                disabled={busy}
                onClick={() => void onReclassify()}
              >
                重新按规则归类
              </Button>
            </Tooltip>
          ) : (
            <span />
          )}
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </div>
      }
      width={560}
      destroyOnClose
    >
      <div className="cat-mgr-block">
        <div className="cat-mgr-label">新增自定义分类</div>
        <div className="cat-mgr-add-row">
          <Input
            value={newName}
            maxLength={40}
            placeholder="例如：跨境黑马、季节礼品、宠物智能…"
            onChange={(e) => setNewName(e.target.value)}
            onPressEnter={() => void handleAdd()}
            disabled={busy}
          />
          <Button type="primary" icon={<PlusOutlined />} onClick={() => void handleAdd()} loading={busy}>
            添加
          </Button>
        </div>
      </div>

      <div className="cat-mgr-block">
        <div className="cat-mgr-label">
          自定义分类 <span className="muted">（共 {customCategories.length} 项）</span>
        </div>
        {customCategories.length === 0 ? (
          <div className="cat-mgr-empty">暂无自定义分类，可在上方输入名称创建。</div>
        ) : (
          <div className="cat-mgr-list">
            {customCategories.map((name) => {
              const tone = getCategoryTone(name);
              const isEditing = editingName === name;
              return (
                <div key={name} className="cat-mgr-row">
                  {isEditing ? (
                    <div className="cat-mgr-edit-row">
                      <Input
                        size="small"
                        value={renameDraft}
                        maxLength={40}
                        autoFocus
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onPressEnter={() => void handleCommitRename()}
                        disabled={busy}
                      />
                      <Space size={4}>
                        <Button
                          size="small"
                          type="primary"
                          icon={<CheckOutlined />}
                          onClick={() => void handleCommitRename()}
                          loading={busy}
                        >
                          保存
                        </Button>
                        <Button
                          size="small"
                          icon={<CloseOutlined />}
                          onClick={() => {
                            setEditingName(null);
                            setRenameDraft('');
                          }}
                          disabled={busy}
                        />
                      </Space>
                    </div>
                  ) : (
                    <>
                      <span className="cat-mgr-name">
                        <span className="cat-dot" style={{ background: tone.dot }} />
                        <span>{name}</span>
                        <span className="category-pill-count">{fmtInt(countByName.get(name) ?? 0)}</span>
                      </span>
                      <Space size={4}>
                        {onJumpCategory && (
                          <Button
                            size="small"
                            type="link"
                            icon={<FilterOutlined />}
                            style={{ padding: '0 4px' }}
                            onClick={() => {
                              onJumpCategory(name);
                              onClose();
                            }}
                          >
                            查看商品
                          </Button>
                        )}
                        <Button
                          size="small"
                          icon={<EditOutlined />}
                          onClick={() => {
                            setEditingName(name);
                            setRenameDraft(name);
                          }}
                          disabled={busy}
                        >
                          重命名
                        </Button>
                        <Popconfirm
                          title={`确定删除「${name}」？`}
                          description="已归属该分类的商品将自动恢复为系统识别类目"
                          okText="删除"
                          cancelText="取消"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => void onDelete(name)}
                        >
                          <Button size="small" danger icon={<DeleteOutlined />} disabled={busy}>
                            删除
                          </Button>
                        </Popconfirm>
                      </Space>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="cat-mgr-block" style={{ marginBottom: 0 }}>
        <div className="cat-mgr-label">
          系统标准分类 <span className="muted">（点击任意分类可直接筛选查看商品）</span>
        </div>
        <div className="cat-mgr-std-wrap">
          {standards.map((name) => {
            const tone = getCategoryTone(name);
            const cnt = countByName.get(name) ?? 0;
            return (
              <button
                key={name}
                type="button"
                className="cat-mgr-std-chip"
                style={{
                  background: tone.bg,
                  borderColor: tone.border,
                  color: tone.text,
                }}
                title={`点击筛选「${name}」商品（${fmtInt(cnt)} 款）`}
                onClick={() => {
                  if (onJumpCategory) {
                    onJumpCategory(name);
                    onClose();
                  }
                }}
              >
                <span className="cat-dot" style={{ background: tone.dot }} />
                <span>{name}</span>
                <span className="cat-mgr-std-count">{fmtInt(cnt)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
