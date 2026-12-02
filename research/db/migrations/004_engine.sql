-- Phase 3b: the engine's output for a wallet.
--
-- Derived and disposable: it is a pure function of the stored rows, the engine
-- version and `as_of`, so only the latest run per wallet is kept (about 1 MB for
-- a wallet of 10,000 rows). `sync_run_id` names the sync it was computed after;
-- a different engine version or a newer sync makes it stale and it is recomputed.
CREATE TABLE engine_runs (
  wallet         TEXT PRIMARY KEY REFERENCES wallets(address),
  sync_run_id    INTEGER REFERENCES sync_runs(id),
  engine_version INTEGER NOT NULL,
  as_of          INTEGER NOT NULL,   -- unix seconds; used only for price staleness
  rows           INTEGER NOT NULL,   -- activity rows read
  ms             INTEGER NOT NULL,   -- load + compute time
  result_json    TEXT NOT NULL,      -- the full engine output
  computed_at    INTEGER NOT NULL
);
