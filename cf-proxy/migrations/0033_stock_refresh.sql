-- Priority scans never share cursors or completeness with full catalog scans.
-- Multiple catalog aliases can refer to the same JLCPCB category.
CREATE TABLE IF NOT EXISTS _jlcsearch_stock_refresh (
  web_category TEXT NOT NULL,
  web_subcategory TEXT NOT NULL,
  -- Zero means the previous scan finished. Page one can be a pending filter change.
  next_page INTEGER NOT NULL DEFAULT 0,
  in_stock_only INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL DEFAULT 0,
  retry_after INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (web_category, web_subcategory)
);
