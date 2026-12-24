-- Selection Radar v3 · 阶段 16：可扩展 MCP 服务总线 + 本地 Codex Agent 桥接与工具调用轨迹

ALTER TABLE ai_reports
  ADD COLUMN IF NOT EXISTS agent_engine TEXT NOT NULL DEFAULT 'builtin_api',
  ADD COLUMN IF NOT EXISTS session_id   TEXT,
  ADD COLUMN IF NOT EXISTS tool_calls   JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS mcp_tokens (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label        TEXT NOT NULL DEFAULT '默认选品工作台密钥',
  token_prefix TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  token_plain  TEXT NOT NULL,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_tokens_user_idx ON mcp_tokens (user_id);
