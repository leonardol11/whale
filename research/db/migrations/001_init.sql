-- Phase 2a schema: identity, market reference data, raw activity, sync state.
-- Conventions: addresses lowercase text; money integer micro-USDC (*_micro);
-- shares integer micro-shares; times unix seconds. NULL always means unknown or
-- not applicable as received; nothing missing is ever stored as 0.

CREATE TABLE wallets (
  address            TEXT PRIMARY KEY CHECK (length(address) = 42 AND address = lower(address)),
  name               TEXT,              -- Gamma profile `name` (the handle); untrusted text
  pseudonym          TEXT,              -- Gamma generated pseudonym; untrusted text
  profile_json       TEXT,              -- public-profile payload verbatim, NULL if none
  profile_created_at INTEGER,
  resolved_via       TEXT NOT NULL,     -- address | public_profile | search_exact | search_address_prefix | address_unconfirmed
  created_at         INTEGER NOT NULL,
  fetched_at         INTEGER NOT NULL
);

CREATE TABLE wallet_aliases (
  query        TEXT PRIMARY KEY,        -- normalised query: lowercased handle, '@'-stripped
  address      TEXT NOT NULL REFERENCES wallets(address),
  resolved_via TEXT NOT NULL,
  fetched_at   INTEGER NOT NULL
);

CREATE TABLE markets (
  condition_id             TEXT PRIMARY KEY,
  metadata_status          TEXT NOT NULL CHECK (metadata_status IN ('ok', 'missing')),
  gamma_id                 TEXT,
  question_id              TEXT,
  question                 TEXT,          -- untrusted text
  slug                     TEXT,
  event_id                 TEXT,
  event_slug               TEXT,
  neg_risk                 INTEGER,
  neg_risk_market_id       TEXT,
  market_type              TEXT,          -- Gamma sportsMarketType
  version                  TEXT,          -- Gamma version: v1 CTF, v2 PositionManager
  game_start_at            INTEGER,
  end_at                   INTEGER,
  closed                   INTEGER,       -- NULL when metadata is missing
  closed_at                INTEGER,
  resolution_status        TEXT,          -- Gamma umaResolutionStatus
  automatically_resolved   INTEGER,
  resolved_by              TEXT,
  outcomes_json            TEXT,
  outcome_prices_json      TEXT,          -- Gamma outcomePrices verbatim
  payouts_json             TEXT,          -- payout per outcome (strings as received), only when closed and resolved
  rules_text               TEXT,          -- Gamma description; untrusted text
  resolution_source        TEXT,
  fallback_resolution_type TEXT,
  fees_enabled             INTEGER,
  fee_type                 TEXT,
  fee_schedule_json        TEXT,
  tags_json                TEXT,
  final                    INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),  -- closed + resolved + valid payouts: never refetched
  raw_json                 TEXT,          -- Gamma market payload verbatim
  first_requested_at       INTEGER NOT NULL,
  fetched_at               INTEGER NOT NULL
);

CREATE TABLE outcome_tokens (
  token_id      TEXT PRIMARY KEY,
  condition_id  TEXT NOT NULL REFERENCES markets(condition_id),
  outcome_index INTEGER NOT NULL,
  outcome_label TEXT,                    -- untrusted text
  payout_raw    TEXT,                    -- outcomePrices entry as received; NULL until final
  payout_micro  INTEGER,                 -- micro-USDC per share; NULL until final
  fetched_at    INTEGER NOT NULL
);
CREATE INDEX outcome_tokens_condition ON outcome_tokens(condition_id);

CREATE TABLE sync_runs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet       TEXT,                     -- NULL for a market-only run
  kind         TEXT NOT NULL,            -- sync | markets
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  status       TEXT NOT NULL CHECK (status IN ('running', 'ok', 'error', 'interrupted')),
  requests     INTEGER NOT NULL DEFAULT 0,
  rows         INTEGER NOT NULL DEFAULT 0,
  retries      INTEGER NOT NULL DEFAULT 0,
  rate_limited INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  detail_json  TEXT
);

-- Raw activity exactly as received. One row per API row, multiplicity preserved.
CREATE TABLE raw_activity (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  query_wallet    TEXT NOT NULL REFERENCES wallets(address),  -- the wallet whose feed produced the row
  stream          TEXT NOT NULL,          -- activity | activity_tip
  seq             INTEGER NOT NULL,       -- position in API (ts, sequence) order within (query_wallet, stream)
  proxy_wallet    TEXT,                   -- the wallet the row belongs to (feeds can merge several)
  ts              INTEGER NOT NULL,
  type            TEXT NOT NULL,
  condition_id    TEXT,                   -- NULL when the API sends '' (wallet-level rows)
  token_id        TEXT,
  side            TEXT,
  outcome_index   INTEGER,                -- as received; 999 means "could not be labeled"
  size_micro      INTEGER,
  usdc_size_micro INTEGER,
  price           REAL,                   -- as received; the API sends 0 where no price applies
  tx_hash         TEXT,
  row_hash        TEXT NOT NULL,          -- sha256 of the ledger-relevant fields as received
  dup_ordinal     INTEGER NOT NULL,       -- 0,1,2... among identical rows in the same stream
  payload_json    TEXT NOT NULL,          -- the row verbatim
  sync_run_id     INTEGER NOT NULL REFERENCES sync_runs(id),
  fetched_at      INTEGER NOT NULL,
  UNIQUE (query_wallet, stream, seq),
  UNIQUE (query_wallet, stream, row_hash, dup_ordinal)
);
CREATE INDEX raw_activity_stream_ts ON raw_activity(query_wallet, stream, ts);
CREATE INDEX raw_activity_proxy_ts ON raw_activity(proxy_wallet, ts);
CREATE INDEX raw_activity_condition ON raw_activity(condition_id);

CREATE TABLE sync_state (
  wallet            TEXT NOT NULL REFERENCES wallets(address),
  stream            TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('backfilling', 'complete')),
  filters_json      TEXT NOT NULL,        -- the exact filters this stream's rows were fetched with
  walk_start        INTEGER NOT NULL,     -- `start` of the walk the cursor belongs to
  cursor            TEXT,                 -- NULL: start the walk from walk_start
  last_ts           INTEGER,              -- max ts committed; NULL when no rows
  oldest_ts         INTEGER,
  rows              INTEGER NOT NULL DEFAULT 0,
  pages             INTEGER NOT NULL DEFAULT 0,
  cursor_fallbacks  INTEGER NOT NULL DEFAULT 0,
  backfill_done_at  INTEGER,
  last_incremental_at INTEGER,
  last_run_id       INTEGER REFERENCES sync_runs(id),
  error             TEXT,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (wallet, stream)
);
