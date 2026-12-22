import { sql, type RawBuilder } from "kysely"

// One indexed lookup per result in the same SQL statement. Check the clock
// too, since a scheduled job may be late setting the expired flag.
export const staleStockCheckedAt = (table: string) =>
  sql<number | null>`(SELECT live.checked_at FROM _jlcsearch_live_stock AS live
    WHERE live.lcsc = ${sql.id(table, "lcsc")}
      AND live.observed_stock = ${sql.id(table, "stock")}
      AND (live.expired = 1 OR live.checked_at < unixepoch() -
        (SELECT max_age_seconds FROM _jlcsearch_stock_policy WHERE id = 1)))`

// Sort and limit the matches before looking up timestamps.
export const withStockFreshness = <T>(query: RawBuilder<T>) =>
  sql<T & { stale_checked_at: number | null }>`
    SELECT page.*, ${staleStockCheckedAt("page")} AS stale_checked_at
    FROM (${query}) AS page`

export const staleStockFields = (checkedAt: number | null | undefined) =>
  checkedAt == null
    ? {}
    : {
        is_stock_stale: true,
        stock_checked_at: new Date(checkedAt * 1000).toISOString(),
      }
