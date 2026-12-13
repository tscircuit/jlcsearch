import {
  EXACT_STOCK_MAX_AGE,
  ExactPartNotFoundError,
  exactLcsc,
  fetchExactStock,
} from "../cf-proxy/src/requested-stock"
import { type Execute, remoteExecute } from "./crawl-live-stock"
import {
  STOCK_SYNC_TARGETS_QUERY,
  type StockSyncTarget,
  stockSyncTargetsFromSchema,
} from "./generate-stock-sync-sql"
import {
  type LiveStockRow,
  effectiveStockSql,
  liveObservationUpsertSql,
  sqlString,
} from "./live-stock-policy"

export const REQUESTED_STOCK_LIMIT = 300
export const STALE_VERIFIED_QUOTA = 200
export const NEW_REQUEST_QUOTA = 100

// Refresh demanded parts independently of the broad category crawl.
// 0: explicit requeues (REQUESTED_PARTS_FILE / attempted_at = 0 on verified rows)
// 1: actively re-requested stale verified parts (requested_at > MAX(attempted_at, verified_at));
//    healthy parts sort before failed-then-re-requested retries (round-robin by attempted_at)
// 2: never-attempted IDs (newest first)
// 3: idle stale verified parts (not re-requested since last verification)
// 4: previously failed lookups not re-requested since their last attempt
// Buckets 1 and 2 have reserved quotas with mutual spillover before buckets 3–4,
// and failed-then-re-requested BOMs retry after the new-ID quota but before
// new-ID spillover and idle probes so transient failures cannot strand a BOM part.
export function buildRequestedStockQuery(priorityIds: number[] = []) {
  const priorityList = [...new Set(priorityIds)]
  for (const id of priorityList) {
    if (exactLcsc(String(id)) === null)
      throw new Error("Invalid priority LCSC number")
  }
  const priorityCase = priorityList.length
    ? `WHEN lcsc IN (${priorityList.join(",")}) THEN 0\n        `
    : ""
  return `SELECT lcsc FROM (
  SELECT
    lcsc,
    bucket,
    is_retry,
    ROW_NUMBER() OVER (
      PARTITION BY bucket
      ORDER BY
        CASE
          WHEN bucket = 1 THEN is_retry
          ELSE 0
        END ASC,
        CASE
          WHEN bucket = 1 AND is_retry = 1 THEN attempted_at
          WHEN bucket IN (1, 3) THEN COALESCE(verified_at, 0)
          WHEN bucket = 4 THEN attempted_at
          ELSE -requested_at
        END ASC,
        CASE
          WHEN bucket = 0 THEN COALESCE(verified_at, 0)
          ELSE -requested_at
        END ASC,
        lcsc ASC
    ) AS rn
  FROM (
    SELECT
      lcsc,
      requested_at,
      attempted_at,
      verified_at,
      CASE
        WHEN verified_at IS NOT NULL AND attempted_at > verified_at THEN 1
        ELSE 0
      END AS is_retry,
      CASE
        ${priorityCase}WHEN attempted_at = 0 AND component_json IS NOT NULL THEN 0
        WHEN component_json IS NOT NULL
          AND requested_at > MAX(attempted_at, COALESCE(verified_at, 0)) THEN 1
        WHEN attempted_at = 0 THEN 2
        WHEN component_json IS NOT NULL
          AND (verified_at IS NULL OR attempted_at <= verified_at) THEN 3
        ELSE 4
      END AS bucket
    FROM _jlcsearch_requested_parts
    WHERE requested_at >= unixepoch() - 30 * 86400
      AND attempted_at < unixepoch() - 3600
      AND (
        attempted_at = 0
        OR verified_at IS NULL
        OR verified_at < unixepoch() - ${EXACT_STOCK_MAX_AGE}
      )
  )
)
ORDER BY
  CASE
    WHEN bucket = 0 THEN 0
    WHEN bucket = 1 AND is_retry = 0 AND rn <= ${STALE_VERIFIED_QUOTA} THEN 1
    WHEN bucket = 2 AND rn <= ${NEW_REQUEST_QUOTA} THEN 2
    WHEN bucket = 1 AND rn <= ${STALE_VERIFIED_QUOTA} THEN 3
    WHEN bucket = 1 THEN 4
    WHEN bucket = 2 THEN 5
    WHEN bucket = 3 THEN 6
    ELSE 7
  END,
  rn ASC
LIMIT ${REQUESTED_STOCK_LIMIT};`
}

export const REQUESTED_STOCK_QUERY = buildRequestedStockQuery()

// No shared staging table: a manual BOM backfill cannot clobber the broad
// crawler's in-flight batch. Each UPDATE reads the newest live observation.
export function requestedStockUpdates(
  rows: LiveStockRow[],
  targets: StockSyncTarget[],
) {
  if (!rows.length) return ""
  const ids = rows
    .map((row) => {
      if (
        exactLcsc(String(row.lcsc)) === null ||
        !Number.isSafeInteger(row.stock) ||
        row.stock! < 0
      )
        throw new Error("Invalid requested stock observation")
      return row.lcsc
    })
    .join(",")
  const stock = effectiveStockSql("target.lcsc", "NULL")
  return [
    liveObservationUpsertSql(rows),
    ...targets.map((target) => {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(target.name))
        throw new Error("Invalid stock table")
      return `UPDATE "${target.name}" AS target SET stock=${stock}
      ${target.has_in_stock ? `, in_stock=CASE WHEN (${stock}) > 0 THEN 1 ELSE 0 END` : ""}
      WHERE lcsc IN (${ids});`
    }),
  ].join("\n")
}

export async function refreshRequestedStock({
  execute,
  targets,
  fetcher = fetch,
  now = () => Math.floor(Date.now() / 1000),
  pause = () => Bun.sleep(500),
  priorityIds = [],
}: {
  execute: Execute
  targets: StockSyncTarget[]
  fetcher?: typeof fetch
  now?: () => number
  pause?: () => Promise<unknown>
  priorityIds?: number[]
}) {
  const query = priorityIds.length
    ? buildRequestedStockQuery(priorityIds)
    : REQUESTED_STOCK_QUERY
  const requests: { lcsc: number }[] = await execute(query)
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
    const observations: {
      lcsc: number
      stock: number
      stock_checked_at: number
    }[] = []
    const updates: string[] = []
    for (const { lcsc } of batch) {
      try {
        const component = await fetchExactStock(lcsc, fetcher)
        const checkedAt = now()
        observations.push({
          lcsc,
          stock: component.stock,
          stock_checked_at: checkedAt,
        })
        // Separate metadata survives nightly catalog replacement and works
        // even for parts absent from the upstream catalog.
        updates.push(`UPDATE _jlcsearch_requested_parts SET verified_at=${checkedAt},
          component_json=${sqlString(JSON.stringify(component))}, last_error=NULL WHERE lcsc=${lcsc}
          AND (verified_at IS NULL OR verified_at < ${checkedAt});`)
        report.push({ lcsc, stock: component.stock })
      } catch (error) {
        const message = String(error).slice(0, 500)
        updates.push(
          `UPDATE _jlcsearch_requested_parts SET last_error=${sqlString(message)} WHERE lcsc=${lcsc};`,
        )
        report.push({
          lcsc,
          error: message,
          ...(error instanceof ExactPartNotFoundError ? { unknown: true } : {}),
        })
      }
      await pause()
    }
    // Database write errors must fail the run, not masquerade as an upstream
    // lookup failure. Stock updates use the existing all-category sync policy.
    await execute(`${observations.length ? requestedStockUpdates(observations, targets) : ""}
      ${updates.join("\n")}`)
  }
  return report
}

if (import.meta.main) {
  // Optional JSON array of C-prefixed IDs for a BOM audit/backfill. All later
  // API requests register automatically; no project-specific list is required.
  let priorityIds: number[] = []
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
    priorityIds = [...new Set(input.map((id) => exactLcsc(id)!))]
    await remoteExecute(`INSERT INTO _jlcsearch_requested_parts (lcsc,requested_at)
      VALUES ${priorityIds.map((id) => `(${id},unixepoch())`).join(",")}
      ON CONFLICT(lcsc) DO UPDATE SET requested_at=excluded.requested_at, attempted_at=0;`)
  }
  const targets = stockSyncTargetsFromSchema(
    await remoteExecute(STOCK_SYNC_TARGETS_QUERY),
  )
  const report = await refreshRequestedStock({
    execute: remoteExecute,
    targets,
    priorityIds,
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
