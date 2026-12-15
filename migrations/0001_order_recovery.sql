-- One-time migration AFTER the PR #3 schema checks in docs/order-recovery.md.
-- The client keeps encrypted photos. No images, cookies or photo keys in D1.
ALTER TABLE orders ADD COLUMN photo_count INTEGER CHECK (photo_count IN (1, 2));
ALTER TABLE orders ADD COLUMN photo_key_until INTEGER;
ALTER TABLE orders ADD COLUMN generation_phase TEXT CHECK (generation_phase IN ('preparing','submitting','linked','reconciled'));
ALTER TABLE orders ADD COLUMN generation_attempt_id TEXT;
ALTER TABLE orders ADD COLUMN generation_started_at TEXT;
ALTER TABLE orders ADD COLUMN submission_started_at TEXT;
ALTER TABLE orders ADD COLUMN reconciled_at TEXT;
ALTER TABLE orders ADD COLUMN reconciliation_ref TEXT;
ALTER TABLE orders ADD COLUMN video_url TEXT;
ALTER TABLE orders ADD COLUMN video_url_until INTEGER;
CREATE UNIQUE INDEX orders_distinct_task ON orders(generation_task_id) WHERE generation_task_id IS NOT NULL AND generation_task_id <> '';
CREATE INDEX orders_pending_start ON orders(generation_started_at) WHERE status = 'generating' AND generation_task_id IS NULL;
CREATE INDEX orders_video_expiry ON orders(video_url_until) WHERE video_url_until IS NOT NULL;
