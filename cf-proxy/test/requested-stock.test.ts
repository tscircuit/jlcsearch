import { describe, expect, it } from "vitest"
import worker from "../src/index"

const workerTest = "Bun" in globalThis ? it.skip : it

describe("exact BOM availability", () => {
  workerTest(
    "enrolls misses, returns unknown/zero honestly, and ignores stale response caches",
    async () => {
      const { env } = await import("cloudflare:test")
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS _jlcsearch_requested_parts (
      lcsc INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL, attempted_at INTEGER DEFAULT 0,
      verified_at INTEGER, component_json TEXT, last_error TEXT)`).run()
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS search_index (
      lcsc INTEGER UNIQUE, mfr TEXT, package TEXT, description TEXT, stock INTEGER,
      price TEXT, price1 REAL, basic INTEGER, preferred INTEGER, category TEXT,
      subcategory TEXT, search_text TEXT)`).run()
      await env.DB.prepare(
        "INSERT INTO search_index (lcsc,mfr,stock) VALUES (7519,'USBLC6-2SC6',NULL), (970725,'CH224K',0)",
      ).run()
      const request = async (q: string) => {
        const response = await worker.fetch(
          new Request(`https://example.com/api/search?q=${q}&limit=1`),
          { ...env, USE_D1: "true" },
          { waitUntil() {} } as any,
        )
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        return (await response.json()) as any
      }
      expect((await request("C7519")).components[0].stock).toBeNull()
      expect((await request("970725")).components[0].stock).toBe(0)
      expect((await request("C5981428")).components).toEqual([])
      expect(
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM _jlcsearch_requested_parts",
        ).first("n"),
      ).toBe(3)
      const component = {
        lcsc: 5981428,
        mfr: "new part",
        stock: 547,
        package: "",
        description: "",
        is_basic: false,
        is_preferred: false,
        is_standard_only: true,
        price: 0.3,
      }
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch(),component_json=? WHERE lcsc=5981428",
      )
        .bind(JSON.stringify(component))
        .run()
      expect((await request("C5981428")).components[0]).toMatchObject(component)
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch()-86400 WHERE lcsc=5981428",
      ).run()
      expect((await request("C5981428")).components[0].stock).toBeNull()
      const list = async (suffix = "") => {
        const response = await worker.fetch(
          new Request(
            `https://example.com/components/list.json?search=C5981428${suffix}`,
          ),
          { ...env, USE_D1: "true" },
          { waitUntil() {} } as any,
        )
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        return (await response.json()) as any
      }
      // A part absent from the imported catalog is still available by exact ID.
      expect((await list()).components[0]).toMatchObject({
        lcsc: 5981428,
        stock: null,
      })
      expect((await list("&package=wrong")).components).toEqual([])
      await env.DB.prepare(
        "INSERT INTO search_index (lcsc,mfr,stock,package) VALUES (5981428,'new part',487,'BGA')",
      ).run()
      // An expired observation must not resurrect the catalog's older 487 units.
      expect((await list()).components[0].stock).toBeNull()
      expect(
        (await request("C5981428&package=BGA")).components[0].stock,
      ).toBeNull()
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch() WHERE lcsc=5981428",
      ).run()
      expect((await list()).components[0]).toMatchObject({
        stock: 547,
      })
      expect((await list("&package=BGA")).components[0].stock).toBe(547)
    },
  )

  workerTest(
    "reconciles stale exact verifications against live stock policy across search and list routes",
    async () => {
      const { env } = await import("cloudflare:test")
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS _jlcsearch_requested_parts (
        lcsc INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL, attempted_at INTEGER DEFAULT 0,
        verified_at INTEGER, component_json TEXT, last_error TEXT)`).run()
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS _jlcsearch_live_stock (
        lcsc INTEGER PRIMARY KEY, observed_stock INTEGER, checked_at INTEGER NOT NULL,
        category TEXT, subcategory TEXT, seen_cycle TEXT, expired INTEGER NOT NULL DEFAULT 0)`).run()
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS _jlcsearch_stock_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1), grace_until INTEGER NOT NULL, max_age_seconds INTEGER NOT NULL)`).run()
      await env.DB.prepare(
        "INSERT OR REPLACE INTO _jlcsearch_stock_policy VALUES (1, 0, 259200)",
      ).run()
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS search_index (
        lcsc INTEGER UNIQUE, mfr TEXT, package TEXT, description TEXT, stock INTEGER,
        price TEXT, price1 REAL, basic INTEGER, preferred INTEGER, category TEXT,
        subcategory TEXT, search_text TEXT)`).run()

      const now = Math.floor(Date.now() / 1000)
      const staleVerifiedAt = now - 20 * 86400
      const freshLiveAt = now - 3600

      await env.DB.prepare(
        `INSERT INTO search_index (lcsc, mfr, package, description, stock, price, price1, basic, preferred, category, subcategory)
         VALUES (7512, 'ULN2003ADR', 'SOIC-16', 'Darlington array', 306293, '1-49:0.1579', 0.1579, 1, 0, 'Transistors/Thyristors', 'Darlington Transistor Arrays')`,
      ).run()
      await env.DB.prepare(
        `INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json)
         VALUES (7512, ?, ?, ?, ?)`,
      )
        .bind(
          staleVerifiedAt,
          staleVerifiedAt,
          staleVerifiedAt,
          JSON.stringify({
            lcsc: 7512,
            mfr: "ULN2003ADR",
            package: "SOIC-16",
            description: "Darlington array",
            is_basic: true,
            is_preferred: false,
            is_standard_only: false,
            stock: 397786,
            price: 0.143,
          }),
        )
        .run()
      await env.DB.prepare(
        "INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at, expired) VALUES (7512, 306293, ?, 0)",
      )
        .bind(freshLiveAt)
        .run()

      const getJson = async (path: string) => {
        const res = await worker.fetch(
          new Request(`https://example.com${path}`),
          { ...env, USE_D1: "true" },
          { waitUntil() {} } as any,
        )
        expect(res.status).toBe(200)
        return (await res.json()) as any
      }

      expect(
        (await getJson("/api/search?q=C7512&limit=1")).components[0],
      ).toMatchObject({
        lcsc: 7512,
        stock: 306293,
        stock_checked_at: new Date(freshLiveAt * 1000).toISOString(),
      })
      expect(
        (await getJson("/api/search?q=C7512&package=SOIC-16")).components[0]
          .stock,
      ).toBe(306293)
      expect(
        (await getJson("/components/list.json?search=C7512")).components[0]
          .stock,
      ).toBe(306293)

      // A live observation older than verified_at is already superseded and must
      // never be resurrected once verified_at ages past EXACT_STOCK_MAX_AGE.
      const olderLiveAt = now - 24 * 3600
      const newerOutOfStockAt = now - 8 * 3600
      await env.DB.prepare(
        "UPDATE _jlcsearch_live_stock SET observed_stock=500, checked_at=?, expired=0 WHERE lcsc=7512",
      )
        .bind(olderLiveAt)
        .run()
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=?, component_json=? WHERE lcsc=7512",
      )
        .bind(
          newerOutOfStockAt,
          JSON.stringify({
            lcsc: 7512,
            mfr: "ULN2003ADR",
            package: "SOIC-16",
            description: "Darlington array",
            is_basic: true,
            is_preferred: false,
            is_standard_only: false,
            stock: 0,
            price: 0.143,
          }),
        )
        .run()
      expect(
        (await getJson("/api/search?q=C7512&limit=1")).components[0],
      ).toMatchObject({
        lcsc: 7512,
        stock: null,
        stock_checked_at: new Date(newerOutOfStockAt * 1000).toISOString(),
      })
      expect(
        (await getJson("/components/list.json?search=C7512")).components[0]
          .stock,
      ).toBeNull()
    },
  )
})
