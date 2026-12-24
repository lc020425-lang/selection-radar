ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS allocation_mode TEXT,
  ADD COLUMN IF NOT EXISTS bit_profile_name TEXT;
