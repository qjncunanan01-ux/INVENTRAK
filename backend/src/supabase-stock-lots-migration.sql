-- Stock lots (run once in the Supabase SQL Editor).
--
-- The FEFO ledger keeps one row per received lot (expiry date + remaining
-- quantity) for the npm-free backend. Without this table the durable store
-- logs a warning and falls back to the container filesystem, which a redeploy
-- wipes — the same failure that hides the owner's payment details.
--
-- Row-level security is enabled with no policies: the backend uses the
-- service-role key, which bypasses RLS, and anon/authenticated clients get
-- nothing. This mirrors backend/src/supabase-schema.sql, which is idempotent.

create table if not exists stock_lots (
  id integer primary key,
  idx integer not null default 0,
  data jsonb not null default '{}'
);

create index if not exists stock_lots_idx on stock_lots (idx);

alter table stock_lots enable row level security;
