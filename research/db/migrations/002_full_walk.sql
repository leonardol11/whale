-- When the whole history of a stream was last re-read (backfill completion or a
-- full re-walk). NULL on streams synced before this column existed; the sync
-- falls back to backfill_done_at for those.
ALTER TABLE sync_state ADD COLUMN last_full_walk_at INTEGER;
