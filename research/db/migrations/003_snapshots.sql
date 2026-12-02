-- Phase 2b: what Polymarket itself reports for a wallet (reconciliation inputs
-- only, never the base of a calculation), settlements, and the completeness record.
-- Conventions as in 001: micro units, unix seconds, NULL = unknown as received.

-- One row per finished snapshot. A snapshot is written whole in one transaction,
-- so a row here means its data rows are all present.
CREATE TABLE snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet       TEXT NOT NULL REFERENCES wallets(address),
  kind         TEXT NOT NULL CHECK (kind IN ('positions', 'user_stats')),
  sync_run_id  INTEGER NOT NULL REFERENCES sync_runs(id),
  started_at   INTEGER NOT NULL,          -- when the first request of the walk was sent
  completed_at INTEGER NOT NULL,
  rows         INTEGER NOT NULL,
  detail_json  TEXT                       -- rows per list, pages, duplicate keys seen
);
CREATE INDEX snapshots_wallet_kind ON snapshots(wallet, kind, id);

-- /v2/positions rows exactly as received. `list` is the request that produced the row.
CREATE TABLE raw_positions (
  snapshot_id        INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  list               TEXT NOT NULL CHECK (list IN ('current', 'closed', 'redeemable_lost')),
  seq                INTEGER NOT NULL,    -- API order within the list
  proxy_wallet       TEXT,
  token_id           TEXT,
  condition_id       TEXT,
  status             TEXT,                -- as received: OPEN, REDEEMABLE, CLOSED, ...
  redeemable         INTEGER,
  current_size_micro INTEGER,
  total_size_micro   INTEGER,
  realized_pnl_micro INTEGER,             -- Polymarket's figure; a reconciliation input
  payload_json       TEXT NOT NULL,       -- the row verbatim
  PRIMARY KEY (snapshot_id, list, seq)
);
CREATE INDEX raw_positions_token ON raw_positions(snapshot_id, token_id);
CREATE INDEX raw_positions_condition ON raw_positions(snapshot_id, condition_id);

-- /v2/user-stats `data` object exactly as received.
CREATE TABLE raw_user_stats (
  snapshot_id  INTEGER PRIMARY KEY REFERENCES snapshots(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL
);

-- One row per market that Gamma reports as settled (markets.final = 1), with the
-- result of checking that payout against /v2/tokens.final_price.
--   agree        both sources give the same payout vector: usable
--   unconfirmed  /v2/tokens has no resolved price for it yet: Gamma only
--   conflict     the sources disagree: the payout must be treated as unknown
CREATE TABLE settlements (
  condition_id        TEXT PRIMARY KEY REFERENCES markets(condition_id),
  status              TEXT NOT NULL CHECK (status IN ('agree', 'unconfirmed', 'conflict')),
  kind                TEXT NOT NULL CHECK (kind IN ('binary', 'split')),  -- one outcome pays 1 | even split. From the Gamma vector.
  payouts_json        TEXT NOT NULL,      -- Gamma payout per outcome, strings as received
  tokens_payouts_json TEXT,               -- /v2/tokens final_price per outcome index; NULL when not resolved there
  tokens_detail       TEXT,               -- why the check is not 'agree', in words
  closed_at           INTEGER,            -- Gamma closedTime; NULL when Gamma gave none
  tokens_checked_at   INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

-- The completeness record of a wallet as of one sync run (QUANT_METHODOLOGY §7).
-- grade is NULL when no letter can be given yet; `ceiling` is the best letter
-- the checks that were evaluated still allow.
CREATE TABLE completeness (
  wallet       TEXT NOT NULL REFERENCES wallets(address),
  sync_run_id  INTEGER NOT NULL REFERENCES sync_runs(id),
  grade        TEXT CHECK (grade IN ('A', 'B', 'C', 'D')),
  ceiling      TEXT CHECK (ceiling IN ('A', 'B', 'C', 'D')),
  checks_json  TEXT NOT NULL,
  computed_at  INTEGER NOT NULL,
  PRIMARY KEY (wallet, sync_run_id)
);
