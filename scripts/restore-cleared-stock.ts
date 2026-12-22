import type { Execute } from "./crawl-live-stock"
import type { StockSyncTarget } from "./live-stock-policy"
import { publishedStockUpdates } from "./published-stock"

const PAGE_SIZE = 1000

// The old expiry job cleared published counts but retained the observations.
// Scan the live table once in primary key order. Checkpoint only after all
// targets have succeeded so a failed page can be replayed safely.
export async function restoreClearedStock(
  execute: Execute,
  targets: StockSyncTarget[],
  maxPages: number,
) {
  const [progress] = await execute(
    "SELECT after_lcsc, completed_at FROM _jlcsearch_stock_cleanup_progress WHERE target='_jlcsearch_live_stock'",
  )
  if (progress?.completed_at) return 0
  let after = progress?.after_lcsc ?? 0
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("Invalid live stock restoration cursor")
  let candidates = 0
  for (let i = 0; i < maxPages; i++) {
    const rows: { lcsc: number; restorable: number }[] = await execute(
      `SELECT lcsc, expired=1 AND observed_stock IS NOT NULL AS restorable
       FROM _jlcsearch_live_stock WHERE lcsc > ${after}
       ORDER BY lcsc LIMIT ${PAGE_SIZE}`,
    )
    for (const row of rows) {
      if (!Number.isSafeInteger(row.lcsc) || row.lcsc <= after)
        throw new Error("Invalid or unordered live stock restoration page")
      after = row.lcsc
    }
    const ids = rows.filter((row) => row.restorable).map((row) => row.lcsc)
    if (ids.length) {
      const updates = publishedStockUpdates(targets, ids, { restoreOnly: true })
      // Four lists of 1,000 safe integers fit the D1 request size budget.
      for (let j = 0; j < updates.length; j += 4) {
        await execute(updates.slice(j, j + 4).join(";\n"))
      }
      candidates += ids.length
    }
    const done = rows.length < PAGE_SIZE
    await execute(`INSERT INTO _jlcsearch_stock_cleanup_progress(target,after_lcsc,completed_at)
      VALUES ('_jlcsearch_live_stock',${after},${done ? "unixepoch()" : "0"})
      ON CONFLICT(target) DO UPDATE SET after_lcsc=excluded.after_lcsc,
        completed_at=excluded.completed_at`)
    if (done) break
  }
  return candidates
}
