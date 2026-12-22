// SQLite and the Worker test pool share the production inventory schema.
export const inventoryMigrations = [
  "0017_live_stock.sql",
  "0019_requested_stock.sql",
  "0027_stock_cleanup_progress.sql",
  "0029_live_price_tiers.sql",
]
