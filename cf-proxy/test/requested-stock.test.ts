import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { createLiveStockTables } from "./test-env"

const workerTest = "Bun" in globalThis ? it.skip : it

describe("exact BOM availability", () => {
  workerTest(
    "enrolls misses, returns unknown/zero honestly, and ignores stale response caches",
    async () => {
      const { env } = await import("cloudflare:test")
      await createLiveStockTables(env.DB)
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
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch()-86401 WHERE lcsc=5981428",
      ).run()
      expect((await request("C5981428")).components[0]).toMatchObject({
        stock: null,
        price: null,
      })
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
        price: "",
      })
      expect((await list("&package=wrong")).components).toEqual([])
      await env.DB.prepare(
        "INSERT INTO search_index (lcsc,mfr,stock,package,price,price1) VALUES (5981428,'new part',487,'BGA','1-:0.8',0.8)",
      ).run()
      // An expired observation must not resurrect the catalog's older 487 units.
      expect((await list()).components[0].stock).toBeNull()
      expect(
        (await request("C5981428&package=BGA")).components[0].stock,
      ).toBeNull()
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch(), component_json=? WHERE lcsc=5981428",
      )
        .bind(
          JSON.stringify({
            ...component,
            price_tiers: "1-29:5.5338,30-:4.5132",
          }),
        )
        .run()
      expect((await list()).components[0]).toMatchObject({
        stock: 547,
        price: "1-29:5.5338,30-:4.5132",
        price_source: "jlcpcb_website",
        price_checked_at: expect.any(String),
      })
      expect((await list("&package=BGA")).components[0].stock).toBe(547)
      const searchResult = (await request("C5981428")).components[0]
      expect(searchResult.price).toBe(0.3)
      expect(searchResult.price_tiers).toBeUndefined()
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch()-86401 WHERE lcsc=5981428",
      ).run()
      expect((await list()).components[0]).toMatchObject({
        stock: null,
        price: "1-:0.8",
      })
      expect((await list()).components[0].price_source).toBeUndefined()
      expect((await request("C5981428")).components[0]).toMatchObject({
        stock: null,
        price: 0.8,
      })
      expect((await request("C5981428&package=BGA")).components[0].price).toBe(
        0.8,
      )

      const liveCheckedAt = Math.floor(Date.now() / 1000) - 60
      await env.DB.prepare(
        "INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at) VALUES (?, ?, ?)",
      )
        .bind(5981428, 395771, liveCheckedAt)
        .run()
      expect((await list()).components[0]).toMatchObject({
        stock: 395771,
        price: "1-:0.8",
      })
      expect((await request("C5981428")).components[0]).toMatchObject({
        stock: 395771,
        stock_checked_at: new Date(liveCheckedAt * 1000).toISOString(),
        price: 0.8,
      })

      await env.DB.prepare(
        "UPDATE _jlcsearch_live_stock SET price_tiers=?, price_checked_at=? WHERE lcsc=?",
      )
        .bind("1-29:5.5313,30-:4.5112", liveCheckedAt, 5981428)
        .run()
      expect((await list()).components[0]).toMatchObject({
        stock: 395771,
        price: "1-29:5.5313,30-:4.5112",
        price_source: "jlcpcb_website",
        price_checked_at: new Date(liveCheckedAt * 1000).toISOString(),
      })
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch() WHERE lcsc=5981428",
      ).run()
      expect((await list()).components[0].price).toBe("1-29:5.5338,30-:4.5132")
      await env.DB.prepare(
        "UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch()-86401 WHERE lcsc=5981428",
      ).run()
      await env.DB.prepare(
        "UPDATE _jlcsearch_live_stock SET price_checked_at=unixepoch()-86401 WHERE lcsc=5981428",
      ).run()
      expect((await list()).components[0].price).toBe("1-:0.8")
    },
  )
})
