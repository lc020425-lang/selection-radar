-- Per-platform proxy cooldown isolation:
-- Captures marketplace-specific rate-limits/captchas (e.g. eBay) without locking out other
-- marketplaces (e.g. Temu, Amazon, Walmart, Mercado Libre) from healthy regional proxies.
ALTER TABLE proxies
  ADD COLUMN IF NOT EXISTS platform_cooldowns JSONB NOT NULL DEFAULT '{}'::jsonb;
