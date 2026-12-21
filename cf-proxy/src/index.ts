import type { CacheEntry } from "./cache-entry"
import {
  type CacheResult,
  CacheService,
  addCorsHeaders,
  addVaryHeader,
} from "./cache-service"
import { queryComponentCatalog } from "./components"
import { getD1Handler, getD1RouteParams } from "./d1-routes"
import { getD1Client } from "./db/get-d1-client"
import { logD1OperationError } from "./d1-observability"
import { handleEasyEdaComponentCache } from "./easyeda-component-cache"
import { refreshPartPrice } from "./refresh-part-price"
import { renderD1TablePage, renderHomePage } from "./render"
import {
  searchIndex,
  SearchUnavailableError,
  InvalidSearchQueryError,
  validateSearchQuery,
} from "./search"
import {
  exactLcsc,
  readCrawledPrice,
  readRequestedStock,
  requestStock,
} from "./requested-stock"
import { normalizeSearchCacheUrl } from "./search-cache"

export interface Env {
  CACHE_KV: KVNamespace
  DB: D1Database
  EASYEDA_COMPONENT_CACHE: R2Bucket
  USE_D1: string
}

const CACHE_BUST_QUERY_PARAM = "cachebust"
const HOME_PAGE_CACHE_MAX_AGE_SECONDS = 60 * 60
const HOME_PAGE_CACHE_CONTROL = [
  "public",
  `max-age=${HOME_PAGE_CACHE_MAX_AGE_SECONDS}`,
  `s-maxage=${HOME_PAGE_CACHE_MAX_AGE_SECONDS}`,
  "must-revalidate",
].join(", ")
const FOOTPRINTER_STRINGS_API_PREFIX = "/api/footprinter_strings/"

const extractSmallQuantityPrice = (price: string | null): string | number => {
  if (!price) return ""
  try {
    const priceObj = JSON.parse(price)
    return priceObj[0]?.price || ""
  } catch {
    return ""
  }
}

const buildD1ErrorResponse = (
  origin: string | null,
  message: string,
  contentType:
    | "application/json"
    | "text/html; charset=utf-8" = "application/json",
): Response => {
  const headers = new Headers({
    "content-type": contentType,
    "x-data-source": "d1",
    "x-cache": "D1-ERROR",
  })
  addCorsHeaders(headers, origin)

  const body =
    contentType === "application/json"
      ? JSON.stringify({ error: "D1 query failed", message })
      : `<h1>D1 query failed</h1><p>${message}</p>`

  return new Response(body, {
    status: 500,
    headers,
  })
}

const buildD1NotFoundResponse = (
  origin: string | null,
  contentType:
    | "application/json"
    | "text/html; charset=utf-8" = "application/json",
): Response => {
  const headers = new Headers({
    "content-type": contentType,
    "x-data-source": "d1",
    "x-cache": "D1",
  })
  addCorsHeaders(headers, origin)

  const body =
    contentType === "application/json"
      ? JSON.stringify({
          ok: false,
          error: {
            error_code: "not_found",
            message: "Not Found",
          },
        })
      : "<h1>404 - Not Found</h1><p>The requested page could not be found.</p>"

  return new Response(body, {
    status: 404,
    headers,
  })
}

const buildSearchUnavailableResponse = (
  error: SearchUnavailableError,
  origin: string | null,
  contentType:
    | "application/json"
    | "text/html; charset=utf-8" = "application/json",
): Response => {
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "no-store",
    "retry-after": "60",
    "x-data-source": "d1",
    "x-cache": "SEARCH-UNAVAILABLE",
  })
  addVaryHeader(headers, "Accept")
  addCorsHeaders(headers, origin)

  const body =
    contentType === "application/json"
      ? JSON.stringify({
          error: "Search temporarily unavailable",
          error_code: "search_unavailable",
          message: error.message,
        })
      : `<h1>Search temporarily unavailable</h1><p>${error.message}</p>`

  return new Response(body, { status: 503, headers })
}

const buildInvalidSearchResponse = (
  error: InvalidSearchQueryError,
  origin: string | null,
  isJson: boolean,
): Response => {
  const headers = new Headers({
    "content-type": isJson ? "application/json" : "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-cache": "INVALID-SEARCH",
  })
  addVaryHeader(headers, "Accept")
  addCorsHeaders(headers, origin)
  return new Response(
    isJson
      ? JSON.stringify({
          error: "Invalid search",
          error_code: "invalid_search",
          message: error.message,
        })
      : `<h1>Invalid search</h1><p>${error.message}</p>`,
    { status: 400, headers },
  )
}

const buildD1InvalidLcscResponse = (origin: string | null): Response => {
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": "application/json",
    "x-data-source": "d1",
    "x-cache": "D1",
  })
  addCorsHeaders(headers, origin)

  return new Response(
    JSON.stringify({
      error: {
        error_code: "invalid_lcsc",
        message: "LCSC must be a positive integer with an optional C prefix",
      },
    }),
    { status: 400, headers },
  )
}

const getPreferredContentType = (
  request: Request,
  url: URL,
): "application/json" | "text/html; charset=utf-8" => {
  if (
    url.pathname.endsWith(".json") ||
    url.searchParams.get("json") === "true" ||
    request.headers.get("accept")?.includes("application/json")
  ) {
    return "application/json"
  }

  return "text/html; charset=utf-8"
}

const buildMethodNotAllowedResponse = (
  origin: string | null,
  contentType:
    | "application/json"
    | "text/html; charset=utf-8" = "application/json",
  allowedMethod = "GET",
): Response => {
  const headers = new Headers({
    "content-type": contentType,
    allow: `${allowedMethod}, OPTIONS`,
    "cache-control": "no-store",
  })
  addCorsHeaders(headers, origin)

  const body =
    contentType === "application/json"
      ? JSON.stringify({
          error: {
            error_code: "method_not_allowed",
            message: "Method Not Allowed",
          },
        })
      : "<h1>405 - Method Not Allowed</h1><p>The requested method is not supported.</p>"

  return new Response(body, {
    status: 405,
    headers,
  })
}

const buildHealthResponse = (origin: string | null): Response => {
  const headers = new Headers({
    "content-type": "application/json",
  })
  addCorsHeaders(headers, origin)
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers,
  })
}

// Recording demand is best effort: a failed write must not fail the lookup.
const recordStockRequest = (env: Env, lcsc: number): Promise<void> =>
  requestStock(env.DB, lcsc).catch((error) => {
    logD1OperationError("stock_demand", error)
  })

// Only parameters a route reads may vary its cache entry or reach its handler,
// so unrelated query strings cannot force a new D1 query.
const keepRouteParams = (url: URL, names: string[]): URL => {
  const routeUrl = new URL(url.pathname, url.origin)
  for (const [name, value] of url.searchParams) {
    if (names.includes(name)) routeUrl.searchParams.set(name, value)
  }
  return routeUrl
}

const isCacheBustRequest = (url: URL): boolean => {
  const value = url.searchParams.get(CACHE_BUST_QUERY_PARAM)?.toLowerCase()
  return value === "1" || value === "true"
}

const stripInternalQueryParams = (url: URL): URL => {
  const sanitizedUrl = new URL(url.toString())
  sanitizedUrl.searchParams.delete(CACHE_BUST_QUERY_PARAM)
  return sanitizedUrl
}

const withCacheBustHeaders = (
  response: Response,
  origin: string | null,
): Response => {
  const headers = new Headers(response.headers)
  headers.set("cache-control", "no-store")
  headers.set("x-cache-bust", "1")
  addCorsHeaders(headers, origin)

  return new Response(response.body, {
    status: response.status,
    headers,
  })
}

const worker = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const requestUrl = new URL(request.url)
    const pathname = requestUrl.pathname.replace(/\.json$/, "")
    if (pathname === "/api/search" || pathname === "/components/list") {
      // Handlers already use the last value via Object.fromEntries. Resolve
      // duplicates once so validation, cache keys, representation and exact-part
      // routing all use that same value, including cachebust and json controls.
      requestUrl.search = new URLSearchParams(
        Object.fromEntries(requestUrl.searchParams),
      ).toString()
    }
    const url = stripInternalQueryParams(requestUrl)
    const cacheBust = isCacheBustRequest(requestUrl)
    const origin = request.headers.get("origin")

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return handleOptions(origin)
    }

    // Health check endpoint for D1
    if (url.pathname === "/_d1/health") {
      return handleD1Health(env, origin)
    }

    if (url.pathname === "/health") {
      return buildHealthResponse(origin)
    }

    const refreshPrice =
      (pathname === "/api/search" || pathname === "/components/list") &&
      url.searchParams.get("refresh_price") === "true"
    const allowedMethod = refreshPrice ? "POST" : "GET"
    if (request.method !== allowedMethod) {
      return buildMethodNotAllowedResponse(
        origin,
        getPreferredContentType(request, url),
        allowedMethod,
      )
    }

    const easyEdaCacheResponse = await handleEasyEdaComponentCache(
      url,
      env.EASYEDA_COMPONENT_CACHE,
      origin,
    )
    if (easyEdaCacheResponse) return easyEdaCacheResponse

    const cache = new CacheService(env.CACHE_KV)

    // Check if this is a JSON API request that can be handled by D1
    if (env.USE_D1 === "true") {
      const d1Response = await tryD1Route(
        url,
        request,
        env,
        origin,
        ctx,
        cache,
        cacheBust,
      )
      if (d1Response) {
        return d1Response
      }
    }

    return buildD1NotFoundResponse(
      origin,
      getPreferredContentType(request, url),
    )
  },
}

const diagnosticRoute = (pathname: string): string => {
  const path = pathname.replace(/\.json$/, "")
  if (path.startsWith(FOOTPRINTER_STRINGS_API_PREFIX))
    return "/api/footprinter_strings/:lcsc"
  if (["/", "/health", "/_d1/health"].includes(path) || getD1RouteParams(path))
    return path
  return "other"
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const started = performance.now()
    let status = 500
    let cache: string | null = null
    try {
      const response = await worker.fetch(request, env, ctx)
      status = response.status
      cache = response.headers.get("x-cache")
      return response
    } finally {
      // Invocation logs are disabled; this summary omits URLs, search terms,
      // part numbers, headers and client identifiers. Cloudflare samples it.
      console.log({
        event: "request_completed",
        route: diagnosticRoute(new URL(request.url).pathname),
        status,
        cache,
        duration_ms: Math.round((performance.now() - started) * 10) / 10,
      })
    }
  },
}

async function refreshStaleD1Entry(
  cacheUrl: URL,
  producer: () => Promise<Response>,
  cache: CacheService,
): Promise<void> {
  try {
    await cache.refreshD1(cacheUrl, producer)
  } catch (error) {
    logD1OperationError(diagnosticRoute(cacheUrl.pathname), error)
  }
}

// A failed D1 query may fall back to a copy up to a day old, which beats an
// error page. A deliberate search-index outage keeps the normal one-hour limit.
const getFallbackEntry = (
  cacheResult: CacheResult,
  failure: Response,
): { entry: CacheEntry; status: "HIT" | "STALE" | "STALE-ERROR" } | null => {
  if (cacheResult.type === "miss") return null

  const failureType = failure.headers.get("x-cache")
  if (failureType === "D1-ERROR") {
    return { entry: cacheResult.entry, status: "STALE-ERROR" }
  }
  if (failureType === "SEARCH-UNAVAILABLE" && cacheResult.type !== "expired") {
    return {
      entry: cacheResult.entry,
      status: cacheResult.type === "fresh" ? "HIT" : "STALE",
    }
  }
  return null
}

async function handleCachedD1Response(
  cacheUrl: URL,
  origin: string | null,
  ctx: ExecutionContext,
  cache: CacheService,
  producer: () => Promise<Response>,
  options: {
    cacheBust?: boolean
    legacyCacheUrl?: URL
  } = {},
): Promise<Response> {
  let cacheResult = await cache.get(cacheUrl)
  // Reuse pre-normalization entries during rollout. Refreshes write the new key;
  // reading an old entry preserves its age and the existing freshness limits.
  if (
    cacheResult.type === "miss" &&
    options.legacyCacheUrl &&
    options.legacyCacheUrl.toString() !== cacheUrl.toString()
  ) {
    cacheResult = await cache.get(options.legacyCacheUrl)
  }

  if (!options.cacheBust) {
    if (cacheResult.type === "fresh") {
      return cache.buildResponse(cacheResult.entry, "HIT", origin)
    }

    if (cacheResult.type === "stale") {
      ctx.waitUntil(refreshStaleD1Entry(cacheUrl, producer, cache))
      return cache.buildResponse(cacheResult.entry, "STALE", origin)
    }
  }

  // The cached copy is only replaced by a successful response, so a forced
  // refresh during an outage cannot discard the last good result.
  const pending = cache.refreshD1(cacheUrl, producer)
  // Keep shared work alive if the request that started it disconnects.
  ctx.waitUntil(pending.catch(() => {}))
  const result = await pending
  if (result.type === "failure") {
    const headers = new Headers(result.headers)
    addCorsHeaders(headers, origin)
    const response = new Response(result.body, {
      status: result.status,
      headers,
    })
    const fallback = getFallbackEntry(cacheResult, response)
    if (fallback) {
      return cache.buildResponse(fallback.entry, fallback.status, origin, {
        noStore: true,
        cacheBust: options.cacheBust,
      })
    }
    return options.cacheBust ? withCacheBustHeaders(response, origin) : response
  }

  const entry = result.entry
  return options.cacheBust
    ? cache.buildResponse(entry, "BUST", origin, {
        noStore: true,
        cacheBust: true,
      })
    : cache.buildResponse(entry, "MISS", origin)
}

/**
 * Attempts to handle the request via D1 if it's a supported worker-owned route.
 * Returns null when the worker should fall through to the generic 404 handler.
 */
async function tryD1Route(
  url: URL,
  request: Request,
  env: Env,
  origin: string | null,
  ctx: ExecutionContext,
  cache: CacheService,
  cacheBust = false,
): Promise<Response | null> {
  if (url.pathname === "/") {
    const response = handleD1HomePage(origin)
    return cacheBust ? withCacheBustHeaders(response, origin) : response
  }

  const hasJsonSuffix = url.pathname.endsWith(".json")
  // Check if this is a JSON request
  const isJsonRequest = Boolean(
    hasJsonSuffix ||
      url.searchParams.get("json") === "true" ||
      request.headers.get("accept")?.includes("application/json"),
  )

  const pathname = url.pathname.replace(/\.json$/, "")
  const routeParams = getD1RouteParams(pathname)

  if (pathname === "/api/search" || pathname === "/components/list") {
    const isApi = pathname === "/api/search"
    const query = url.searchParams.get(isApi ? "q" : "search")
    try {
      // Validate before cache lookup and exact-part demand recording as well.
      validateSearchQuery({
        q: query ?? undefined,
        limit: isApi ? (url.searchParams.get("limit") ?? undefined) : undefined,
      })
    } catch (error) {
      if (error instanceof InvalidSearchQueryError)
        return buildInvalidSearchResponse(error, origin, isApi || isJsonRequest)
      throw error
    }
    const lcsc = exactLcsc(query)
    if (lcsc !== null) {
      if (request.method === "POST") {
        const failure = await refreshPartPrice(env.DB, lcsc, request)
        if (failure) return failure
      } else {
        // Record exact demand even when an older empty response was cached.
        await recordStockRequest(env, lcsc)
      }
      return isApi
        ? handleD1Search(url, env, origin)
        : handleD1ComponentsList(url, isJsonRequest, env, origin)
    }
    if (request.method === "POST") return buildD1InvalidLcscResponse(origin)
  }

  if (pathname.startsWith(FOOTPRINTER_STRINGS_API_PREFIX)) {
    return handleD1FootprinterString(pathname, env, origin)
  }

  if (pathname === "/api/search") {
    const routeUrl = keepRouteParams(url, routeParams ?? [])
    return handleCachedD1Response(
      normalizeSearchCacheUrl(routeUrl, "q"),
      origin,
      ctx,
      cache,
      async () => handleD1Search(routeUrl, env, origin),
      { cacheBust, legacyCacheUrl: routeUrl },
    )
  }

  if (pathname === "/components/list") {
    const routeUrl = keepRouteParams(url, routeParams ?? [])
    const cacheUrl = getD1RepresentationCacheUrl(routeUrl, isJsonRequest)
    return handleCachedD1Response(
      isJsonRequest ? normalizeSearchCacheUrl(cacheUrl, "search") : cacheUrl,
      origin,
      ctx,
      cache,
      async () => handleD1ComponentsList(routeUrl, isJsonRequest, env, origin),
      { cacheBust, legacyCacheUrl: cacheUrl },
    )
  }

  const handler = getD1Handler(pathname)
  if (!handler) {
    if (pathname.endsWith("/list")) {
      return buildD1NotFoundResponse(
        origin,
        isJsonRequest ? "application/json" : "text/html; charset=utf-8",
      )
    }
    return null
  }

  const routeUrl = keepRouteParams(url, routeParams ?? [])
  return handleCachedD1Response(
    getD1RepresentationCacheUrl(routeUrl, isJsonRequest),
    origin,
    ctx,
    cache,
    async () =>
      handleD1TableRoute(
        pathname,
        routeUrl,
        isJsonRequest,
        env,
        origin,
        cache,
        cacheBust,
      ),
    { cacheBust },
  )
}

const parseLcscPathParameter = (pathname: string): number | null => {
  const rawLcsc = pathname.slice(FOOTPRINTER_STRINGS_API_PREFIX.length)
  const normalizedLcsc = rawLcsc.replace(/^c/i, "")
  if (!/^\d+$/.test(normalizedLcsc)) return null

  const lcsc = Number(normalizedLcsc)
  return Number.isSafeInteger(lcsc) && lcsc > 0 ? lcsc : null
}

async function handleD1FootprinterString(
  pathname: string,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const lcsc = parseLcscPathParameter(pathname)
  if (lcsc === null) return buildD1InvalidLcscResponse(origin)

  try {
    const db = getD1Client(env.DB, "/api/footprinter_strings/:lcsc")
    const row = await db
      .selectFrom("footprinter_strings")
      .select(["lcsc", "footprinter_string", "copper_iou", "updated_at"])
      .where("lcsc", "=", lcsc)
      .executeTakeFirst()

    if (!row) {
      const response = buildD1NotFoundResponse(origin)
      response.headers.set("cache-control", "no-store")
      return response
    }

    const headers = new Headers({
      "cache-control": "no-store",
      "content-type": "application/json",
      "x-data-source": "d1",
      "x-cache": "D1",
    })
    addCorsHeaders(headers, origin)

    return new Response(
      JSON.stringify({ component_footprinter_details: row }),
      { status: 200, headers },
    )
  } catch (error) {
    logD1OperationError("/api/footprinter_strings/:lcsc", error)
    return buildD1ErrorResponse(
      origin,
      error instanceof Error
        ? error.message
        : "Unknown D1 footprinter string lookup error",
    )
  }
}

async function handleD1Search(
  url: URL,
  env: Env,
  origin: string | null,
): Promise<Response> {
  try {
    const db = getD1Client(env.DB, "/api/search")
    const params = Object.fromEntries(url.searchParams)
    const lcsc = exactLcsc(params.q)
    const verified =
      lcsc === null ? null : await readRequestedStock(env.DB, lcsc)
    const useVerified =
      verified &&
      !params.package &&
      !params.subcategory_name &&
      !params.is_basic &&
      !params.is_preferred
    const rows =
      useVerified && verified.price !== null
        ? []
        : await searchIndex(db, params)
    // A part number search returns parts with unknown stock. Refresh them like
    // an exact lookup so they become searchable once JLCPCB confirms stock.
    if (lcsc === null) {
      await Promise.all(
        rows.flatMap((row) =>
          row.stock === null && row.lcsc !== null
            ? [recordStockRequest(env, row.lcsc)]
            : [],
        ),
      )
    }
    const components = useVerified
      ? [
          {
            ...verified,
            price:
              verified.price ??
              rows[0]?.price1 ??
              (extractSmallQuantityPrice(rows[0]?.price ?? null) || null),
          },
        ]
      : rows.map((row) => ({
          lcsc: row.lcsc ?? 0,
          mfr: row.mfr ?? "",
          package: row.package ?? "",
          is_basic: Boolean(row.basic),
          is_preferred: Boolean(row.preferred),
          description: row.description ?? "",
          stock: verified ? verified.stock : row.stock,
          price:
            verified?.price ??
            row.price1 ??
            extractSmallQuantityPrice(row.price),
        }))

    const headers = new Headers({
      "content-type": "application/json",
      "x-data-source": "d1",
      "x-cache": "D1",
      ...(lcsc !== null ? { "cache-control": "no-store" } : {}),
    })
    addCorsHeaders(headers, origin)

    return new Response(JSON.stringify({ components }), {
      status: 200,
      headers,
    })
  } catch (error) {
    if (error instanceof InvalidSearchQueryError) {
      return buildInvalidSearchResponse(error, origin, true)
    }
    if (error instanceof SearchUnavailableError) {
      return buildSearchUnavailableResponse(error, origin)
    }
    logD1OperationError("/api/search", error)
    return buildD1ErrorResponse(
      origin,
      error instanceof Error ? error.message : "Unknown D1 search error",
    )
  }
}

const getD1RepresentationCacheUrl = (url: URL, isJsonRequest: boolean): URL => {
  const cacheUrl = new URL(url.toString())
  cacheUrl.searchParams.set("__format", isJsonRequest ? "json" : "html")
  return cacheUrl
}

function handleD1HomePage(origin: string | null): Response {
  const headers = new Headers({
    "cache-control": HOME_PAGE_CACHE_CONTROL,
    "content-type": "text/html; charset=utf-8",
    "x-data-source": "d1",
    "x-cache": "D1",
  })
  addCorsHeaders(headers, origin)

  return new Response(renderHomePage(), { status: 200, headers })
}

async function handleD1TableRoute(
  pathname: string,
  url: URL,
  isJsonRequest: boolean,
  env: Env,
  origin: string | null,
  cache: CacheService,
  cacheBust: boolean,
): Promise<Response> {
  try {
    const db = getD1Client(env.DB, pathname)
    const params = Object.fromEntries(url.searchParams)
    const handler = getD1Handler(pathname, {
      includeFilterOptions: !isJsonRequest,
      cache,
      cacheBust,
    })
    if (!handler) {
      return buildD1NotFoundResponse(
        origin,
        isJsonRequest ? "application/json" : "text/html; charset=utf-8",
      )
    }

    const result = await handler(db, params)

    const headers = new Headers({
      "x-data-source": "d1",
      "x-cache": "D1",
    })
    addVaryHeader(headers, "Accept")
    addCorsHeaders(headers, origin)

    if (isJsonRequest) {
      headers.set("content-type", "application/json")
      return new Response(JSON.stringify(result.data), {
        status: 200,
        headers,
      })
    }

    headers.set("content-type", "text/html; charset=utf-8")
    return new Response(
      renderD1TablePage(
        pathname,
        result.data,
        params,
        url.toString(),
        result.filterOptions,
      ),
      {
        status: 200,
        headers,
      },
    )
  } catch (error) {
    logD1OperationError(pathname, error)
    return buildD1ErrorResponse(
      origin,
      error instanceof Error ? error.message : "Unknown D1 route error",
      isJsonRequest ? "application/json" : "text/html; charset=utf-8",
    )
  }
}

async function handleD1ComponentsList(
  url: URL,
  isJsonRequest: boolean,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const params = Object.fromEntries(url.searchParams)

  try {
    const db = getD1Client(env.DB, "/components/list")
    const rows = await queryComponentCatalog(db, params)
    const lcsc = exactLcsc(params.search)
    const [verified, crawledPrice] =
      lcsc === null
        ? [null, null]
        : await Promise.all([
            readRequestedStock(env.DB, lcsc, { includePriceTiers: true }),
            readCrawledPrice(env.DB, lcsc),
          ])
    const websitePrice =
      crawledPrice &&
      (!verified?.price_checked_at ||
        crawledPrice.price_checked_at > verified.price_checked_at)
        ? crawledPrice
        : verified
    // Preserve catalog classification and prefer verified website price tiers.
    if (verified) {
      for (const row of rows) {
        row.stock = verified.stock
      }
      if (
        !rows.length &&
        !params.package &&
        !params.subcategory_name &&
        !params.is_basic &&
        !params.is_preferred
      ) {
        rows.push({
          ...verified,
          category: "",
          subcategory: "",
          extra: null,
          basic: Number(verified.is_basic),
          preferred: Number(verified.is_preferred),
          price: verified.price === null ? "" : `1-:${verified.price}`,
        })
      }
    }
    const data = {
      components: rows.map((row) => ({
        lcsc: row.lcsc ?? 0,
        mfr: row.mfr ?? "",
        package: row.package ?? "",
        description: row.description ?? "",
        stock: row.stock,
        price: websitePrice?.price_tiers ?? row.price ?? "",
        ...(websitePrice?.price_tiers
          ? {
              price_source: "jlcpcb_website",
              price_checked_at: websitePrice.price_checked_at,
            }
          : {}),
        category: row.category ?? "",
        subcategory: row.subcategory ?? "",
        is_basic: Boolean(row.basic),
        is_preferred: Boolean(row.preferred),
      })),
    }

    const headers = new Headers({
      "x-data-source": "d1",
      "x-cache": "D1",
      ...(lcsc !== null ? { "cache-control": "no-store" } : {}),
    })
    addVaryHeader(headers, "Accept")
    addCorsHeaders(headers, origin)

    if (isJsonRequest) {
      headers.set("content-type", "application/json")
      return new Response(JSON.stringify(data), {
        status: 200,
        headers,
      })
    }

    headers.set("content-type", "text/html; charset=utf-8")
    return new Response(
      renderD1TablePage("/components/list", data, params, url.toString()),
      {
        status: 200,
        headers,
      },
    )
  } catch (error) {
    if (error instanceof InvalidSearchQueryError) {
      return buildInvalidSearchResponse(error, origin, isJsonRequest)
    }
    if (error instanceof SearchUnavailableError) {
      return buildSearchUnavailableResponse(
        error,
        origin,
        isJsonRequest ? "application/json" : "text/html; charset=utf-8",
      )
    }
    logD1OperationError("/components/list", error)
    return buildD1ErrorResponse(
      origin,
      error instanceof Error ? error.message : "Unknown D1 components error",
      isJsonRequest ? "application/json" : "text/html; charset=utf-8",
    )
  }
}

/**
 * Handles the D1 health check endpoint.
 */
async function handleD1Health(
  env: Env,
  origin: string | null,
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
  })
  addCorsHeaders(headers, origin)

  try {
    const db = getD1Client(env.DB, "/_d1/health")
    const result = await db
      .selectFrom("resistor")
      .select("lcsc")
      .limit(1)
      .execute()

    return new Response(
      JSON.stringify({
        ok: true,
        d1: true,
        use_d1: env.USE_D1,
        rows: result.length,
      }),
      { status: 200, headers },
    )
  } catch (error) {
    logD1OperationError("/_d1/health", error)
    return new Response(
      JSON.stringify({
        ok: false,
        d1: false,
        use_d1: env.USE_D1,
        error: error instanceof Error ? error.message : "Unknown error",
      }),
      { status: 500, headers },
    )
  }
}

/**
 * Handles CORS preflight OPTIONS requests.
 */
function handleOptions(origin: string | null): Response {
  const headers = new Headers()
  addCorsHeaders(headers, origin)
  return new Response(null, { status: 204, headers })
}
