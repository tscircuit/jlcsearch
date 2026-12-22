import type { Execute } from "./crawl-live-stock"
import type { StockSyncTarget } from "./live-stock-policy"
import { publishedStockUpdates } from "./published-stock"
import { writeStockCleanupBatches } from "./stock-cleanup-query"
import { indexedStockCleanupTargets } from "./stock-cleanup-targets"

const PAGE_SIZE = 1000

// The old expiry job cleared published counts but retained the observations.
// Scan the live table once in primary key order. Checkpoint only after all
// targets have succeeded so a failed page can be replayed safely.
export async function restoreClearedStock(
  execute: Execute,
  targets: StockSyncTarget[],
  maxPages: number,
  pause: () => Promise<unknown> = () => Bun.sleep(1000),
) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 0 || maxPages > 1000)
    throw new Error("Invalid stock cleanup page budget")
  if (!maxPages) return 0
  const [progress] = await execute(
    "SELECT after_lcsc, completed_at FROM _jlcsearch_stock_cleanup_progress WHERE target='_jlcsearch_live_stock'",
  )
  if (progress?.completed_at) return 0
  let after = progress?.after_lcsc ?? 0
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("Invalid live stock restoration cursor")
  let eligible: StockSyncTarget[] | undefined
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
      // Avoid inspecting schemas on completed runs or pages with no repairs.
      eligible ??= await indexedStockCleanupTargets(execute, targets)
      if (!eligible.length)
        throw new Error("No indexed stock restoration targets")
      const updates = publishedStockUpdates(eligible, ids, {
        restoreOnly: true,
      })
      await writeStockCleanupBatches(execute, updates, pause)
      candidates += ids.length
    }
    const done = rows.length < PAGE_SIZE
    await execute(`INSERT INTO _jlcsearch_stock_cleanup_progress(target,after_lcsc,completed_at)
      VALUES ('_jlcsearch_live_stock',${after},${done ? "unixepoch()" : "0"})
      ON CONFLICT(target) DO UPDATE SET after_lcsc=excluded.after_lcsc,
        completed_at=excluded.completed_at`)
    if (done) break
    if (i + 1 < maxPages) await pause()
  }
  return candidates
}
