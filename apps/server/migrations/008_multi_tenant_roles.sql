-- 阶段 12：多租户权限分层（管理员 admin / 普通用户 user）与用户私有工作台数据隔离

-- 1. 用户表扩展：角色、显示名称、启用状态、最近登录时间
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  ADD COLUMN IF NOT EXISTS display_name TEXT,
  ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- 存量账号平滑升级为管理员
UPDATE users SET role = 'admin';

-- 2. 商品关注/备注/标签/毛利试算按租户用户隔离（每个账号拥有自己独立的选品工作台）
ALTER TABLE product_notes
  ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE CASCADE;

DELETE FROM product_notes WHERE user_id IS NULL AND NOT EXISTS (SELECT 1 FROM users);
UPDATE product_notes
   SET user_id = (SELECT id FROM users ORDER BY id ASC LIMIT 1)
 WHERE user_id IS NULL;

ALTER TABLE product_notes ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE product_notes DROP CONSTRAINT IF EXISTS product_notes_pkey;
ALTER TABLE product_notes ADD PRIMARY KEY (user_id, product_id);

DROP INDEX IF EXISTS product_notes_watch_idx;
CREATE INDEX IF NOT EXISTS product_notes_user_watch_idx
  ON product_notes (user_id, watch) WHERE watch IS NOT NULL;

-- 3. AI 选品顾问分析报告按租户用户归属隔离
ALTER TABLE ai_reports
  ADD COLUMN IF NOT EXISTS user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;

UPDATE ai_reports
   SET user_id = (SELECT id FROM users ORDER BY id ASC LIMIT 1)
 WHERE user_id IS NULL;

CREATE INDEX IF NOT EXISTS ai_reports_user_idx ON ai_reports (user_id, created_at DESC);
