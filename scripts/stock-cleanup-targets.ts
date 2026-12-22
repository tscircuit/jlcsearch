import type { StockSyncTarget } from "./live-stock-policy"
import { PUBLISHED_STOCK_TABLES } from "./published-stock"

export const stockCleanupCandidatesSql = (table: string, after: number) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table))
    throw new Error("Invalid stock cleanup table")
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("Invalid stock cleanup cursor")
  return `SELECT lcsc, stock FROM "${table}" WHERE lcsc > ${after}
    ORDER BY lcsc LIMIT 1000`
}

export async function indexedStockCleanupTargets(
  execute: (sql: string) => Promise<any[]>,
  targets: StockSyncTarget[],
) {
  const eligible: StockSyncTarget[] = []
  for (const target of targets) {
    if (!PUBLISHED_STOCK_TABLES.has(target.name)) continue
    // EXPLAIN prepares the real candidate query without reading catalog rows.
    // Checking the plan covers rowid primary keys, explicit indexes, partial
    // indexes and collation/order mismatches without table-valued PRAGMAs.
    const plan = await execute(
      `EXPLAIN QUERY PLAN ${stockCleanupCandidatesSql(target.name, 0)};`,
    )
    if (!plan.length || plan.some((row) => typeof row.detail !== "string"))
      throw new Error(`Invalid cleanup query plan for ${target.name}`)
    if (
      plan.some((row) =>
        /\bSEARCH\b.*\bUSING\b.*\((?:lcsc|rowid)>\?\)/i.test(row.detail),
      ) &&
      !plan.some((row) => /\bSCAN\b|USE TEMP B-TREE/i.test(row.detail))
    ) {
      eligible.push(target)
    } else {
      console.warn(
        `Skipping stock cleanup for ${target.name}: no indexed LCSC pagination`,
      )
    }
  }
  return eligible
}
