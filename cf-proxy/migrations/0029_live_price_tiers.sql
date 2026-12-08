-- Website prices survive nightly imports of the upstream catalog snapshot.
CREATE TABLE IF NOT EXISTS _jlcsearch_live_prices (
  lcsc INTEGER PRIMARY KEY,
  price_tiers TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
