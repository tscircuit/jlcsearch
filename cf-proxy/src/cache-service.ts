import type { KVNamespace } from "@cloudflare/workers-types"
import {
  CACHE_CONTROL_HEADER_VALUE,
  type CacheEntry,
  type CacheMetadata,
  KV_TTL_SECONDS,
  createMetadata,
  isFresh,
  isUsableOnError,
  isUsableStale,
} from "./cache-entry"
import {
  generateCacheKey,
  isStockResponse,
  STOCK_CACHE_GENERATION_KEY,
} from "./cache-key"
import { getD1RefreshCoordinator, type D1RefreshResult } from "./d1-refresh"

export type CacheResult =
  | { type: "fresh"; entry: CacheEntry }
  | { type: "stale"; entry: CacheEntry }
  // Too old to serve normally; kept so a failed D1 query has something to return.
  | { type: "expired"; entry: CacheEntry }
  | { type: "miss" }

/**
 * Service for caching responses in KV store.
 */
export class CacheService {
  constructor(
    private kv: KVNamespace,
    private generation?: string,
  ) {}

  // Pin the generation before the first lookup. An older in-flight producer
  // can then only write to its own generation, even across a refresh.
  async forResponse(url: URL) {
    if (!isStockResponse(url)) return this
    const generation = await this.kv.get(STOCK_CACHE_GENERATION_KEY)
    return new CacheService(this.kv, generation ?? "")
  }

  async invalidateStock() {
    // Two staff checks may finish inside KV's one-write-per-second window.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.kv.put(STOCK_CACHE_GENERATION_KEY, crypto.randomUUID())
        return
      } catch (error) {
        if (attempt >= 2) throw error
        await new Promise((resolve) =>
          setTimeout(resolve, 1000 * (attempt + 1)),
        )
      }
    }
  }

  async refreshD1(
    url: URL,
    producer: () => Promise<Response>,
  ): Promise<D1RefreshResult> {
    const key = await generateCacheKey(url, this.generation)
    return getD1RefreshCoordinator(this.kv).run(key, async () => {
      const response = await producer()
      if (response.ok)
        return { type: "success", entry: await this.put(url, response) }
      // Share buffered data, never a Response stream belonging to another request.
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key] = value
      })
      return {
        type: "failure",
        status: response.status,
        body: await response.text(),
        headers,
      }
    })
  }

  /**
   * Gets a cached response, indicating whether it's fresh, stale, expired, or a miss.
   */
  async get(url: URL): Promise<CacheResult> {
    const key = await generateCacheKey(url, this.generation)
    const result = await this.kv.getWithMetadata<CacheMetadata>(key, "text")

    if (!result.value || !result.metadata) {
      return { type: "miss" }
    }

    const entry: CacheEntry = {
      body: result.value,
      metadata: result.metadata,
    }

    if (isFresh(entry.metadata)) {
      return { type: "fresh", entry }
    }

    if (isUsableStale(entry.metadata)) {
      return { type: "stale", entry }
    }

    if (isUsableOnError(entry.metadata)) {
      return { type: "expired", entry }
    }

    return { type: "miss" }
  }

  /**
   * Stores a response in the cache.
   */
  async put(url: URL, response: Response): Promise<CacheEntry> {
    const key = await generateCacheKey(url, this.generation)
    const body = await response.text()
    const metadata = createMetadata(response)

    await this.kv.put(key, body, {
      expirationTtl: KV_TTL_SECONDS,
      metadata,
    })

    return { body, metadata }
  }

  /**
   * Deletes a cached response if it exists.
   */
  async delete(url: URL): Promise<void> {
    const key = await generateCacheKey(url, this.generation)
    await this.kv.delete(key)
  }

  /**
   * Builds a Response from a cache entry with appropriate headers.
   */
  buildResponse(
    entry: CacheEntry,
    cacheStatus: "HIT" | "MISS" | "STALE" | "STALE-ERROR" | "BUST",
    origin: string | null,
    options: {
      noStore?: boolean
      cacheBust?: boolean
    } = {},
  ): Response {
    const headers = new Headers(entry.metadata.headers)
    headers.set(
      "cache-control",
      options.noStore
        ? "no-store"
        : this.generation !== undefined
          ? "no-cache"
          : CACHE_CONTROL_HEADER_VALUE,
    )
    headers.set("x-cache", cacheStatus)
    headers.set("x-cached-at", entry.metadata.cachedAt)
    if (options.cacheBust) {
      headers.set("x-cache-bust", "1")
    }
    addCorsHeaders(headers, origin)

    return new Response(entry.body, {
      status: entry.metadata.status,
      headers,
    })
  }
}

const ALLOWED_HEADERS = [
  "x-csrf-token",
  "x-requested-with",
  "accept",
  "accept-version",
  "content-length",
  "content-md5",
  "content-type",
  "date",
  "authorization",
  "user-agent",
]

export function addVaryHeader(headers: Headers, value: string): void {
  const existing = headers.get("vary")
  const varyValues = new Set(
    existing
      ?.split(",")
      .map((part) => part.trim())
      .filter(Boolean) ?? [],
  )
  varyValues.add(value)
  headers.set("vary", Array.from(varyValues).join(", "))
}

/**
 * Adds CORS headers to worker responses.
 */
export function addCorsHeaders(headers: Headers, origin: string | null): void {
  headers.set("access-control-allow-origin", origin ?? "*")
  headers.set("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS")
  headers.set("access-control-allow-credentials", "true")
  headers.set("access-control-allow-headers", ALLOWED_HEADERS.join(", "))
  headers.set("access-control-max-age", "86400")
  addVaryHeader(headers, "Origin")
}
