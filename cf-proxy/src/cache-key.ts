const CACHE_CONTROL_QUERY_PARAMS = new Set(["cachebust"])

export const STOCK_CACHE_GENERATION_KEY = "stock-cache-generation"

export function isStockResponse(url: URL) {
  const path = url.pathname.replace(/\/$/, "").replace(/\.json$/, "")
  if (path === "/api/search") return true
  return (
    url.searchParams.has("__format") &&
    path !== "/categories/list" &&
    path !== "/footprint_index/list"
  )
}

export async function generateCacheKey(url: URL, generation = "") {
  const normalized = normalizeUrl(url)
  const version = isStockResponse(url) ? `stock-v3:${generation}:` : ""
  const data = new TextEncoder().encode(version + normalized)
  const hashBuffer = await crypto.subtle.digest("SHA-256", data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("")
}

/**
 * Normalizes a URL for consistent cache key generation.
 * - Uses only pathname and search params (ignores origin, hash, etc.)
 * - Sorts query parameters alphabetically
 * - Removes trailing slashes from pathname (except root)
 */
export function normalizeUrl(url: URL): string {
  // Normalize pathname - remove trailing slash except for root
  let pathname = url.pathname
  if (pathname.length > 1 && pathname.endsWith("/")) {
    pathname = pathname.slice(0, -1)
  }

  // Sort query parameters alphabetically
  const params = new URLSearchParams(url.searchParams)
  const sortedParams = new URLSearchParams()
  // Use Set to deduplicate keys since keys() returns duplicates for multi-value params
  const keys = Array.from(new Set(params.keys())).sort()
  for (const key of keys) {
    if (CACHE_CONTROL_QUERY_PARAMS.has(key)) continue
    const values = params.getAll(key).sort()
    for (const value of values) {
      sortedParams.append(key, value)
    }
  }

  const search = sortedParams.toString()
  return search ? `${pathname}?${search}` : pathname
}
