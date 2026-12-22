import type { Execute, fetchStockPage } from "./crawl-live-stock"
import {
  createStockSyncBatchSql,
  type StockSyncTarget,
} from "./generate-stock-sync-sql"
import {
  type LiveStockRow,
  livePriceUpdateSql,
  sqlString,
} from "./live-stock-policy"

interface RefreshCursor {
  web_category: string
  web_subcategory: string
  next_page: number
  in_stock_only: number
  started_at: number
}

// A complete small category fits in a single stock write, including real zeros.
const SMALL_CATEGORY_LIMIT = 1000

// One deadline per website category, including all its catalog aliases.
// Schedule from the first page, so a long scan does not buy extra freshness.
export const DUE_STOCK_QUERY = `SELECT w.web_category, w.web_subcategory,
  COALESCE(r.next_page, 0) AS next_page, COALESCE(r.started_at, 0) AS started_at,
  COALESCE(r.in_stock_only, w.expected_total > ${SMALL_CATEGORY_LIMIT}, 0) AS in_stock_only
FROM (
  SELECT web_category, web_subcategory, MAX(completed_at) AS completed_at,
    MAX(expected_total) AS expected_total
  FROM _jlcsearch_stock_categories AS c
  WHERE web_category IS NOT NULL AND web_subcategory IS NOT NULL AND EXISTS (
    SELECT 1 FROM component_catalog AS part
    WHERE part.category = c.category AND part.subcategory = c.subcategory
  )
  GROUP BY web_category, web_subcategory
) AS w
LEFT JOIN _jlcsearch_stock_refresh AS r USING (web_category, web_subcategory)
CROSS JOIN _jlcsearch_stock_policy AS p
WHERE p.id=1 AND COALESCE(r.retry_after, 0) <= unixepoch()
  AND (r.next_page > 0 OR
    MAX(w.completed_at, COALESCE(r.started_at, 0)) <= unixepoch() - p.max_age_seconds / 3)
ORDER BY CASE WHEN r.next_page > 0 AND r.retry_after = 0 THEN 0 ELSE 1 END,
  MAX(w.completed_at, COALESCE(r.started_at, 0), COALESCE(r.retry_after, 0)),
  w.web_category, w.web_subcategory;`

export function observationBatchSql(
  rows: LiveStockRow[],
  targets: StockSyncTarget[],
) {
  // Pages can overlap. Keep the latest quantity and the latest valid tiers.
  const distinct = [...new Map(rows.map((row) => [row.lcsc, row])).values()]
  return `${createStockSyncBatchSql(distinct, targets, true)}
    ${livePriceUpdateSql(rows)}`
}

export async function refreshDueStock({
  execute,
  targets,
  maxPages,
  pagesPerCategory,
  fetchPage,
  pause = () => Bun.sleep(250),
}: {
  execute: Execute
  targets: StockSyncTarget[]
  maxPages: number
  pagesPerCategory: number
  fetchPage: (
    category: string,
    subcategory: string,
    page: number,
    inStockOnly: boolean,
  ) => ReturnType<typeof fetchStockPage>
  pause?: () => Promise<unknown>
}) {
  const due: RefreshCursor[] = maxPages ? await execute(DUE_STOCK_QUERY) : []
  const stats = {
    pages: 0,
    checked: 0,
    failures: 0,
    duplicateRows: 0,
    rejectedRows: 0,
  }
  let consecutiveFailures = 0
  let batch: LiveStockRow[] = []
  const checkpoints: string[] = []
  // Batch small categories together. Commit cursors only after their observations.
  const flush = async () => {
    if (!checkpoints.length) return
    await execute(`${batch.length ? observationBatchSql(batch, targets) : ""}
      ${checkpoints.join("\n")}`)
    batch = []
    checkpoints.length = 0
  }
  for (const c of due) {
    if (stats.pages >= maxPages || consecutiveFailures >= 3) break
    let page = c.next_page || 1
    let started = c.next_page ? c.started_at : 0
    let inStockOnly = Boolean(c.in_stock_only)
    const key = `${sqlString(c.web_category)},${sqlString(c.web_subcategory)}`
    // Bound a single visit even when the full crawl allows thousands of pages.
    const allowance = Math.min(50, pagesPerCategory, maxPages - stats.pages)
    for (let i = 0; i < allowance; i++) {
      if (stats.pages) await pause()
      stats.pages++
      let result
      try {
        result = await fetchPage(
          c.web_category,
          c.web_subcategory,
          page,
          inStockOnly,
        )
      } catch (error) {
        console.error(
          `Priority refresh ${c.web_category}/${c.web_subcategory} page ${page}: ${String(error)}`,
        )
        stats.failures++
        consecutiveFailures++
        checkpoints.push(`INSERT INTO _jlcsearch_stock_refresh
          (web_category,web_subcategory,retry_after) VALUES (${key},unixepoch()+3600)
          ON CONFLICT(web_category,web_subcategory) DO UPDATE SET retry_after=excluded.retry_after;`)
        break
      }
      consecutiveFailures = 0
      const checkedAt = Math.floor(Date.now() / 1000)
      if (!started) started = checkedAt
      // Leave category and seen_cycle untouched. Absence from a priority
      // response says nothing about a part's quantity or a full scan's coverage.
      batch.push(
        ...result.rows.map((row) => ({ ...row, stock_checked_at: checkedAt })),
      )
      stats.checked += result.rows.length
      stats.duplicateRows += result.duplicateRows
      stats.rejectedRows += result.rejectedRows
      // Learn the size once. The filtered result has its own page numbering.
      if (!inStockOnly && result.total > SMALL_CATEGORY_LIMIT) {
        inStockOnly = true
        page = 1
      } else {
        page = page * 100 >= result.total ? 0 : page + 1
      }
      checkpoints.push(`INSERT INTO _jlcsearch_stock_refresh
        (web_category,web_subcategory,next_page,started_at,in_stock_only)
        VALUES (${key},${page},${started},${Number(inStockOnly)})
        ON CONFLICT(web_category,web_subcategory) DO UPDATE SET
          next_page=excluded.next_page, started_at=excluded.started_at,
          in_stock_only=excluded.in_stock_only, retry_after=0;`)
      if (batch.length >= 1000 || checkpoints.length >= 50) await flush()
      if (!page) break
    }
  }
  await flush()
  return { ...stats, due: due.length }
}
