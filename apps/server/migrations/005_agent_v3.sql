-- Selection Radar v3 · Agent Protocol v1：本地采集桥（Bridge）、服务器统一环境池、异步指令队列与幂等入库批次

-- 1. 采集桥节点表（每台运行 Bridge 的采集电脑一条记录，支持多机并发连云端）
CREATE TABLE IF NOT EXISTS agents (
  id              BIGSERIAL PRIMARY KEY,
  label           TEXT NOT NULL,
  hostname        TEXT,
  token_prefix    TEXT NOT NULL,
  token_hash      TEXT NOT NULL UNIQUE,
  version         TEXT,
  max_concurrency SMALLINT NOT NULL DEFAULT 2 CHECK (max_concurrency BETWEEN 1 AND 20),
  active_windows  SMALLINT NOT NULL DEFAULT 0,
  bit_available   BOOLEAN NOT NULL DEFAULT FALSE,
  bit_error       TEXT,
  last_seen_at    TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agents_active_idx ON agents (last_seen_at DESC) WHERE revoked_at IS NULL;

-- 2. 指纹浏览器环境池（由各台采集电脑 Bridge 实时上报，服务器统一加锁分配、冷却与健康评分）
CREATE TABLE IF NOT EXISTS environments (
  id              BIGSERIAL PRIMARY KEY,
  agent_id        BIGINT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  bit_profile_id  TEXT NOT NULL,
  seq             INT,
  name            TEXT NOT NULL,
  proxy_type      TEXT,
  proxy_host      TEXT,
  proxy_port      INT,
  exit_ip         TEXT,
  country         CHAR(2),
  country_label   TEXT,
  window_open     BOOLEAN NOT NULL DEFAULT FALSE,
  status          TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'busy', 'cooldown', 'offline')),
  cooldown_until  TIMESTAMPTZ,
  health_score    SMALLINT NOT NULL DEFAULT 100 CHECK (health_score BETWEEN 0 AND 100),
  daily_runs      INT NOT NULL DEFAULT 0,
  daily_runs_date DATE NOT NULL DEFAULT CURRENT_DATE,
  last_run_at     TIMESTAMPTZ,
  last_error      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, bit_profile_id)
);

CREATE INDEX IF NOT EXISTS environments_pool_idx
  ON environments (status, country, health_score DESC);
CREATE INDEX IF NOT EXISTS environments_profile_idx
  ON environments (bit_profile_id);

-- 3. 云端下发给 Bridge 的异步控制指令队列（如上云后点看板「同步代理」「立即刷新环境列表」）
CREATE TABLE IF NOT EXISTS agent_commands (
  id           BIGSERIAL PRIMARY KEY,
  agent_id     BIGINT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('sync_proxy', 'refresh_inventory')),
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'done', 'failed')),
  error        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS agent_commands_pending_idx
  ON agent_commands (agent_id, created_at ASC) WHERE status = 'pending';

-- 4. 发件箱批次幂等去重表（网络抖动 Bridge 重传同一 batch_id 时，服务器直接返回上次确认结果，不重复计数）
CREATE TABLE IF NOT EXISTS ingest_batches (
  batch_id       TEXT PRIMARY KEY,
  run_id         UUID REFERENCES runs(id) ON DELETE SET NULL,
  accepted_count INT NOT NULL DEFAULT 0,
  run_accepted   INT,
  target_reached BOOLEAN NOT NULL DEFAULT FALSE,
  run_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ingest_batches_created_idx ON ingest_batches (created_at);

-- 5. 运行记录关联采集桥与具体环境池行
ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS agent_id BIGINT REFERENCES agents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS environment_id BIGINT REFERENCES environments(id) ON DELETE SET NULL;
