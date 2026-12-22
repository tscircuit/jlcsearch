import { extractMinQPrice } from "../../lib/util/extract-min-quantity-price"

export const EXACT_STOCK_MAX_AGE = 6 * 3600
const EXACT_PRICE_MAX_AGE = 24 * 3600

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
  price_tiers?: string
}

export function formatWebsitePriceTiers(prices: unknown): string | undefined {
  if (!Array.isArray(prices) || prices.length === 0) return

  const tiers = new Map<number, string>()
  for (const tier of prices) {
    const start = tier?.startNumber
    const end = tier?.endNumber
    const price = tier?.productPrice
    if (
      !Number.isSafeInteger(start) ||
      start <= 0 ||
      (end != null &&
        end !== -1 &&
        (!Number.isSafeInteger(end) || end < start)) ||
      typeof price !== "number" ||
      !Number.isFinite(price) ||
      price < 0 ||
      tiers.has(start)
    )
      return
    tiers.set(
      start,
      `${start}-${end == null || end === -1 ? "" : end}:${price}`,
    )
  }
  return [...tiers]
    .sort(([a], [b]) => a - b)
    .map(([, tier]) => tier)
    .join(",")
}

export async function readCrawledPrice(db: StockDatabase, lcsc: number) {
  const row = await db
    .prepare(`SELECT price_tiers, price_checked_at FROM _jlcsearch_live_stock
      WHERE lcsc = ? AND price_tiers IS NOT NULL
        AND price_checked_at >= unixepoch() - ${EXACT_PRICE_MAX_AGE}`)
    .bind(lcsc)
    .first<{ price_tiers: string; price_checked_at: number }>()
  return (
    row && {
      price_tiers: row.price_tiers,
      price_checked_at: new Date(row.price_checked_at * 1000).toISOString(),
    }
  )
}

// Never accept a fuzzy substitute or infer zero from an empty supplier result.
export async function fetchExactStock(
  lcsc: number,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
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
  if (body.code !== 200 || !Array.isArray(list) || info.total === 0)
    throw new Error("Invalid JLCPCB inventory response")
  const matches = list.filter((row: any) => row.componentCode === `C${lcsc}`)
  if (matches.length === 0)
    throw new Error(`Inconclusive JLCPCB result for C${lcsc}`)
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
  const priceTiers = formatWebsitePriceTiers(row.componentPrices)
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
    ...(priceTiers ? { price_tiers: priceTiers } : {}),
    price:
      typeof row.initialPrice === "number" &&
      Number.isFinite(row.initialPrice) &&
      row.initialPrice >= 0
        ? row.initialPrice
        : priceTiers
          ? extractMinQPrice(priceTiers)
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

// Also used by the nightly smoke test so it expects the same stock as the API.
export function requestedStockQuery(lcscSql: string) {
  const freshExact = `r.verified_at >= unixepoch() - ${EXACT_STOCK_MAX_AGE}`
  // A confirmed absence supersedes even a recent exact result. Once the
  // stored stock is cleared, use the live row until the next exact success.
  return `SELECT r.lcsc, r.component_json, r.verified_at,
    CASE WHEN live.lcsc IS NULL THEN json_extract(r.component_json, '$.stock')
         ELSE live.observed_stock END AS stock,
    COALESCE(live.checked_at, r.verified_at) AS stock_checked_at,
    CASE WHEN live.lcsc IS NULL THEN NOT (${freshExact})
         ELSE live.expired = 1 OR live.checked_at < unixepoch() - policy.max_age_seconds
         END AS is_stock_stale
    FROM _jlcsearch_requested_parts AS r
    LEFT JOIN _jlcsearch_stock_policy AS policy ON policy.id = 1
    LEFT JOIN _jlcsearch_live_stock AS live ON live.lcsc = r.lcsc
      AND live.checked_at >= r.verified_at
      AND (live.observed_stock IS NULL OR json_extract(r.component_json, '$.stock') IS NULL
        OR (live.checked_at > r.verified_at AND NOT (${freshExact})))
    WHERE r.lcsc = ${lcscSql} AND r.verified_at IS NOT NULL AND r.component_json IS NOT NULL`
}

export async function readRequestedStock(
  db: StockDatabase,
  lcsc: number,
  { includePriceTiers = false } = {},
) {
  const row = await db.prepare(requestedStockQuery("?")).bind(lcsc).first<{
    component_json: string
    verified_at: number
    stock: number | null
    stock_checked_at: number
    is_stock_stale: number
  }>()
  if (!row) return null
  const { price_tiers, ...component }: VerifiedComponent = JSON.parse(
    row.component_json,
  )
  const age = Math.floor(Date.now() / 1000) - row.verified_at
  const priceIsFresh = age <= EXACT_PRICE_MAX_AGE
  return {
    ...component,
    stock: row.stock,
    stock_checked_at: new Date(row.stock_checked_at * 1000).toISOString(),
    is_stock_stale: row.stock !== null && Boolean(row.is_stock_stale),
    price: priceIsFresh ? component.price : null,
    ...(includePriceTiers && price_tiers && priceIsFresh
      ? {
          price_tiers,
          price_checked_at: new Date(row.verified_at * 1000).toISOString(),
        }
      : {}),
  }
}
