import { sql, type Expression, type Kysely } from "kysely"
import type { DB } from "./db/types"

export interface StockFreshness {
  is_stock_stale: boolean
  stock_checked_at: string | null
}

// Join once per returned part. A timestamp belongs to the quantity it
// verified, including an explicit absence. A snapshot alone has no timestamp.
export async function queryWithStockFreshness<T>(
  db: Kysely<DB>,
  query: Expression<T>,
): Promise<(T & StockFreshness)[]> {
  const { rows } = await sql<
    T & {
      stock_checked_at: number | null
      is_stock_stale: number
    }
  >`
    SELECT page.*,
      CASE WHEN live.observed_stock IS page.stock THEN live.checked_at END AS stock_checked_at,
      CASE WHEN page.stock IS NOT NULL AND live.lcsc IS NOT NULL AND
        (live.observed_stock IS NOT page.stock OR live.expired = 1 OR live.checked_at < unixepoch() -
          (SELECT max_age_seconds FROM _jlcsearch_stock_policy WHERE id = 1))
      THEN 1 ELSE 0 END AS is_stock_stale
    FROM (${query}) AS page
    LEFT JOIN _jlcsearch_live_stock AS live ON live.lcsc = page.lcsc`.execute(
    db,
  )
  return rows.map((row) => ({
    ...row,
    is_stock_stale: Boolean(row.is_stock_stale),
    stock_checked_at:
      row.stock_checked_at == null
        ? null
        : new Date(row.stock_checked_at * 1000).toISOString(),
  }))
}

export const stockFields = (
  row: StockFreshness & { stock: number | null },
) => ({
  stock: row.stock,
  is_stock_stale: row.is_stock_stale,
  stock_checked_at: row.stock_checked_at,
})
