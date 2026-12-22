import { invalidateStockCache } from "./invalidate-stock-cache"
import { remoteExecute, type Execute } from "./crawl-live-stock"
import {
  STOCK_SYNC_TARGETS_QUERY,
  stockSyncTargetsFromSchema,
  type StockSyncTarget,
} from "./generate-stock-sync-sql"
import {
  sqlString,
  liveObservationUpsertSql,
  type LiveStockRow,
} from "./live-stock-policy"
import { publishedStockUpdates } from "./published-stock"
import {
  ExactPartNotFoundError,
  exactLcsc,
  fetchExactStock,
} from "../cf-proxy/src/requested-stock"

// Metadata has its own price lifetime. A newer stock-only check can leave
// verified_at unchanged, so use the live row to decide which batch won.
const winningObservation = (
  lcsc: number,
  checkedAt: number,
  stock: number | null,
) => `EXISTS (SELECT 1 FROM _jlcsearch_live_stock WHERE lcsc=${lcsc}
  AND checked_at=${checkedAt} AND observed_stock IS ${stock ?? "NULL"})`

type StockRequest = { lcsc: number; previous_check: number | null }
type RequestedObservation = LiveStockRow & { previous_check?: number | null }

// Refresh demanded parts independently of the broad category crawl.
// Old requests age out; failed requests move to the back of the retry queue.
export const REQUESTED_STOCK_QUERY = `SELECT r.lcsc, live.checked_at AS previous_check
  FROM _jlcsearch_requested_parts AS r
  LEFT JOIN _jlcsearch_live_stock AS live ON live.lcsc = r.lcsc
  WHERE requested_at >= unixepoch() - 30 * 86400
    AND attempted_at < unixepoch() - 3600
  ORDER BY attempted_at, requested_at DESC LIMIT 300;`

// No shared staging table: a manual BOM backfill cannot clobber the broad
// crawler's in-flight batch. Each UPDATE reads the newest live observation.
export function requestedStockUpdates(
  rows: RequestedObservation[],
  targets: StockSyncTarget[],
) {
  if (!rows.length) return ""
  const ids = rows.map((row) => {
    if (
      row.stock !== null &&
      (!Number.isSafeInteger(row.stock) || row.stock < 0)
    )
      throw new Error("Invalid requested stock observation")
    return row.lcsc
  })
  const updates = publishedStockUpdates(targets, ids)
  return [
    // With second-resolution timestamps, replace a tied reading only when
    // it was already present before this run selected the part.
    liveObservationUpsertSql(
      rows.filter((row) => row.previous_check !== row.stock_checked_at),
      { replaceOnTie: false },
    ),
    liveObservationUpsertSql(
      rows.filter((row) => row.previous_check === row.stock_checked_at),
    ),
    ...updates.map((sql) => sql + ";"),
  ].join("\n")
}

export async function refreshRequestedStock({
  execute,
  targets,
  fetcher = fetch,
  now = () => Math.floor(Date.now() / 1000),
  pause = () => Bun.sleep(500),
  onPublish,
}: {
  execute: Execute
  targets: StockSyncTarget[]
  fetcher?: Parameters<typeof fetchExactStock>[1]
  now?: () => number
  pause?: () => Promise<unknown>
  onPublish?: () => void
}) {
  const requests: StockRequest[] = await execute(REQUESTED_STOCK_QUERY)
  const report: {
    lcsc: number
    stock?: number
    error?: string
    unknown?: boolean
  }[] = []
  const deadline = Date.now() + 10 * 60_000
  for (
    let offset = 0;
    offset < requests.length && Date.now() < deadline;
    offset += 10
  ) {
    const batch = requests.slice(offset, offset + 10)
    await execute(`UPDATE _jlcsearch_requested_parts SET attempted_at=${now()}
      WHERE lcsc IN (${batch.map((r) => r.lcsc).join(",")});`)
    const observations: RequestedObservation[] = []
    const updates: string[] = []
    for (const { lcsc, previous_check } of batch) {
      try {
        const component = await fetchExactStock(lcsc, fetcher)
        const checkedAt = now()
        observations.push({
          lcsc,
          previous_check,
          stock: component.stock,
          stock_checked_at: checkedAt,
        })
        // Separate metadata survives nightly catalog replacement and works
        // even for parts absent from the upstream catalog.
        updates.push(`UPDATE _jlcsearch_requested_parts SET verified_at=${checkedAt},
          component_json=${sqlString(JSON.stringify(component))}, last_error=NULL WHERE lcsc=${lcsc}
          AND (verified_at IS NULL OR verified_at <= ${checkedAt})
          AND ${winningObservation(lcsc, checkedAt, component.stock)};`)
        report.push({ lcsc, stock: component.stock })
      } catch (error) {
        const message = String(error).slice(0, 500)
        if (error instanceof ExactPartNotFoundError) {
          const checkedAt = now()
          observations.push({
            lcsc,
            previous_check,
            stock: null,
            stock_checked_at: checkedAt,
          })
          updates.push(`UPDATE _jlcsearch_requested_parts
            SET component_json=json_remove(component_json,'$.stock'), last_error=${sqlString(message)}
            WHERE lcsc=${lcsc} AND (verified_at IS NULL OR verified_at <= ${checkedAt})
            AND ${winningObservation(lcsc, checkedAt, null)};`)
          report.push({ lcsc, error: message, unknown: true })
        } else {
          updates.push(
            `UPDATE _jlcsearch_requested_parts SET last_error=${sqlString(message)} WHERE lcsc=${lcsc};`,
          )
          report.push({ lcsc, error: message })
        }
      }
      await pause()
    }
    // Database write errors must fail the run, not masquerade as an upstream
    // lookup failure. Stock updates use the existing all-category sync policy.
    await execute(`${observations.length ? requestedStockUpdates(observations, targets) : ""}
      ${updates.join("\n")}`)
    if (observations.length) onPublish?.()
  }
  return report
}

if (import.meta.main) {
  // Optional JSON array of C-prefixed IDs for a BOM audit/backfill. All later
  // API requests register automatically; no project-specific list is required.
  if (process.env.REQUESTED_PARTS_FILE) {
    const input: unknown = await Bun.file(
      process.env.REQUESTED_PARTS_FILE,
    ).json()
    if (
      !Array.isArray(input) ||
      !input.length ||
      input.length > 300 ||
      input.some((id) => typeof id !== "string" || exactLcsc(id) === null)
    )
      throw new Error("Expected 1–300 valid LCSC part numbers")
    const ids = [...new Set(input.map((id) => exactLcsc(id)!))]
    await remoteExecute(`INSERT INTO _jlcsearch_requested_parts (lcsc,requested_at)
      VALUES ${ids.map((id) => `(${id},unixepoch())`).join(",")}
      ON CONFLICT(lcsc) DO UPDATE SET requested_at=excluded.requested_at, attempted_at=0;`)
  }
  const targets = stockSyncTargetsFromSchema(
    await remoteExecute(STOCK_SYNC_TARGETS_QUERY),
  )
  let published = false
  const report = await refreshRequestedStock({
    execute: remoteExecute,
    targets,
    onPublish: () => {
      published = true
    },
  }).finally(async () => {
    if (published) await invalidateStockCache()
  })
  await Bun.write(
    process.env.REQUESTED_STOCK_REPORT_PATH || "requested-stock-report.json",
    JSON.stringify(report, null, 2),
  )
  console.log(JSON.stringify(report, null, 2))
  if (report.some((row) => row.error && !row.unknown))
    throw new Error(
      "Requested inventory refresh incomplete; see coverage report",
    )
}
