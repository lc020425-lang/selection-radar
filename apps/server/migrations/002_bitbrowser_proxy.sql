ALTER TABLE tracks
  ADD COLUMN IF NOT EXISTS assigned_node_id INTEGER REFERENCES nodes(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS bit_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS bit_profile_name TEXT,
  ADD COLUMN IF NOT EXISTS proxy_url TEXT,
  ADD COLUMN IF NOT EXISTS proxy_label TEXT;

ALTER TABLE nodes
  ADD COLUMN IF NOT EXISTS bit_profile_id TEXT;

ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS bit_profile_id TEXT,
  ADD COLUMN IF NOT EXISTS exit_ip TEXT;

CREATE INDEX IF NOT EXISTS idx_tracks_bit_profile ON tracks (bit_profile_id) WHERE archived_at IS NULL;
