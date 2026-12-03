export const EXACT_STOCK_MAX_AGE = 6 * 3600

// JLCPCB's componentProductType: 0 for parts either PCBA service can place,
// 2 for "Standard only" parts.
const STANDARD_ONLY_PRODUCT_TYPE = 2

// Structural subset shared by Worker D1 and local SQLite regression tests.
interface StockDatabase {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>
      first<T>(): Promise<T | null>
    }
  }
}

export function exactLcsc(query: string | null | undefined): number | null {
  const text = query?.trim() ?? ""
  if (!/^C?[1-9]\d*$/i.test(text)) return null
  const lcsc = Number(text.replace(/^c/i, ""))
  return Number.isSafeInteger(lcsc) ? lcsc : null
}

export class ExactPartNotFoundError extends Error {}

export interface VerifiedComponent {
  lcsc: number
  mfr: string
  package: string
  description: string
  is_basic: boolean
  is_preferred: boolean
  // JLCPCB marks parts its Economic PCBA line cannot place as "Standard only";
  // one such part makes the whole board Standard PCBA. Null when JLCPCB's
  // record does not say.
  is_standard_only: boolean | null
  stock: number
  price: number | null
}

// Never accept a fuzzy substitute or infer zero from an empty supplier result.
export async function fetchExactStock(
  lcsc: number,
  fetcher: typeof fetch = fetch,
): Promise<VerifiedComponent> {
  if (exactLcsc(String(lcsc)) === null) throw new Error("Invalid LCSC number")
  const response = await fetcher(
    "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        currentPage: 1,
        pageSize: 25,
        keyword: `C${lcsc}`,
        searchSource: "search",
        searchType: 2,
        componentBrandList: [],
        componentSpecificationList: [],
        componentAttributeList: [],
        paramList: [],
      }),
    },
  )
  if (!response.ok) throw new Error(`JLCPCB HTTP ${response.status}`)
  const body: any = await response.json()
  const info = body.data?.componentPageInfo
  if (
    body.code === 200 &&
    info?.total === 0 &&
    (info.list === null || (Array.isArray(info.list) && info.list.length === 0))
  )
    throw new ExactPartNotFoundError(
      `Exact part C${lcsc} not returned by JLCPCB`,
    )
  const list = info?.list
  if (body.code !== 200 || !Array.isArray(list))
    throw new Error("Invalid JLCPCB inventory response")
  const matches = list.filter((row: any) => row.componentCode === `C${lcsc}`)
  if (matches.length === 0)
    throw new ExactPartNotFoundError(
      `Exact part C${lcsc} not returned by JLCPCB`,
    )
  if (matches.length !== 1)
    throw new Error(`Duplicate JLCPCB matches for C${lcsc}`)
  const row = matches[0]
  if (
    !Number.isSafeInteger(row.stockCount) ||
    row.stockCount < 0 ||
    typeof row.componentModelEn !== "string" ||
    !row.componentModelEn.trim()
  )
    throw new Error(`Invalid inventory for C${lcsc}`)
  return {
    lcsc,
    mfr: row.componentModelEn,
    package:
      typeof row.componentSpecificationEn === "string"
        ? row.componentSpecificationEn
        : "",
    description: typeof row.describe === "string" ? row.describe : "",
    is_basic: row.componentLibraryType === "base",
    is_preferred: row.preferredComponentFlag === true,
    is_standard_only:
      typeof row.componentProductType === "number"
        ? row.componentProductType === STANDARD_ONLY_PRODUCT_TYPE
        : null,
    stock: row.stockCount,
    price:
      typeof row.initialPrice === "number" &&
      Number.isFinite(row.initialPrice) &&
      row.initialPrice >= 0
        ? row.initialPrice
        : null,
  }
}

export async function requestStock(db: StockDatabase, lcsc: number) {
  await db
    .prepare(`INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at)
    VALUES (?, unixepoch()) ON CONFLICT(lcsc) DO UPDATE SET requested_at=excluded.requested_at
    WHERE requested_at < unixepoch() - 3600`)
    .bind(lcsc)
    .run()
}

const isMissingLiveStockTable = (error: unknown): boolean =>
  error instanceof Error &&
  /no such table: _jlcsearch_(?:live_stock|stock_policy)/i.test(error.message)

interface LiveStockObservation {
  observed_stock: number | null
  checked_at: number
  expired: number
  max_age_seconds: number
}

async function readLiveStockObservation(
  db: StockDatabase,
  lcsc: number,
): Promise<LiveStockObservation | null> {
  try {
    return await db
      .prepare(`SELECT o.observed_stock, o.checked_at, o.expired, p.max_age_seconds
      FROM _jlcsearch_live_stock AS o
      JOIN _jlcsearch_stock_policy AS p ON p.id = 1
      WHERE o.lcsc = ?`)
      .bind(lcsc)
      .first<LiveStockObservation>()
  } catch (error) {
    if (isMissingLiveStockTable(error)) return null
    throw error
  }
}

export async function readRequestedStock(db: StockDatabase, lcsc: number) {
  const row = await db
    .prepare(`SELECT component_json, verified_at FROM _jlcsearch_requested_parts
    WHERE lcsc=? AND component_json IS NOT NULL`)
    .bind(lcsc)
    .first<{ component_json: string; verified_at: number }>()
  if (!row) return null
  const component: VerifiedComponent = JSON.parse(row.component_json)
  const now = Math.floor(Date.now() / 1000)
  const verifiedFresh = row.verified_at >= now - EXACT_STOCK_MAX_AGE
  const live = await readLiveStockObservation(db, lcsc)
  const liveFresh =
    live !== null &&
    live.expired === 0 &&
    live.checked_at >= now - live.max_age_seconds

  // Never fall back to a live observation older than verified_at, or a stale
  // category crawl could overwrite a newer out-of-stock exact check.
  if (live !== null && live.checked_at >= row.verified_at) {
    if (live.checked_at === row.verified_at && verifiedFresh) {
      return {
        ...component,
        stock_checked_at: new Date(row.verified_at * 1000).toISOString(),
      }
    }
    return {
      ...component,
      stock: liveFresh ? live.observed_stock : null,
      stock_checked_at: new Date(live.checked_at * 1000).toISOString(),
    }
  }

  return {
    ...component,
    stock: verifiedFresh ? component.stock : null,
    stock_checked_at: new Date(row.verified_at * 1000).toISOString(),
  }
}
