import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { createLiveStockTables } from "./test-env"

const workerTest = "Bun" in globalThis ? it.skip : it

async function createInventoryTables(db: D1Database) {
  await createLiveStockTables(db)
  await db
    .prepare(`CREATE TABLE _jlcsearch_requested_parts (
    lcsc INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL, attempted_at INTEGER DEFAULT 0,
    verified_at INTEGER, component_json TEXT, last_error TEXT)`)
    .run()
  await db
    .prepare(`CREATE TABLE search_index (
    lcsc INTEGER UNIQUE, mfr TEXT, package TEXT, description TEXT, stock INTEGER,
    price TEXT, price1 REAL, basic INTEGER, preferred INTEGER, category TEXT,
    subcategory TEXT, search_text TEXT)`)
    .run()
}

describe("exact BOM availability", () => {
  workerTest(
    "listings and search label the last verified stock until a refresh",
    async () => {
      const { env, SELF } = await import("cloudflare:test")
      await createInventoryTables(env.DB)
      const checked = Math.floor(Date.now() / 1000) - 73 * 3600
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE accelerometer (
        lcsc INTEGER PRIMARY KEY, mfr TEXT, package TEXT, axes INTEGER, stock INTEGER, in_stock INTEGER)`),
        env.DB.prepare(`INSERT INTO accelerometer VALUES
        (9667,'Sensor','SMD',3,10500,1), (2,'Sold out','SMD',3,0,0),
        (3,'Missing','SMD',3,NULL,0), (4,'Recent','SMD',3,50,1)`),
        env.DB.prepare(
          "INSERT INTO search_index (lcsc,mfr,stock) SELECT lcsc,mfr,stock FROM accelerometer",
        ),
        env.DB.prepare(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,expired) VALUES
        (9667,10500,?1,0),(2,0,?1,1),(3,NULL,?1,1),(4,50,unixepoch(),0)`).bind(
          checked,
        ),
      ])
      const url = "https://example.com"
      const get = async (path: string) => {
        const res = await SELF.fetch(url + path)
        expect(res.status).toBe(200)
        return res.json() as Promise<Record<string, Record<string, unknown>[]>>
      }
      const stale = {
        lcsc: 9667,
        stock: 10500,
        is_stock_stale: true,
        stock_checked_at: new Date(checked * 1000).toISOString(),
      }
      const { accelerometers } = await get("/accelerometers/list.json")
      expect(accelerometers).toMatchObject([
        { ...stale, in_stock: true },
        { lcsc: 4 },
        { lcsc: 2, stock: 0, is_stock_stale: true, in_stock: false },
        { lcsc: 3, stock: null },
      ])
      expect(accelerometers[1]).not.toHaveProperty("is_stock_stale")
      expect(accelerometers[3]).not.toHaveProperty("is_stock_stale")
      const html = await (await SELF.fetch(url + "/accelerometers/list")).text()
      expect(html).toContain("10,500")
      expect(html).toContain(
        `title="Last checked ${stale.stock_checked_at}">Stale</span>`,
      )
      expect(html).not.toContain("is_stock_stale")
      for (const path of [
        "/api/search",
        "/api/search?q=C9667",
        "/components/list.json?search=C9667",
      ])
        expect((await get(path)).components[0]).toMatchObject(stale)
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE _jlcsearch_live_stock SET observed_stock=0,checked_at=unixepoch(),expired=0 WHERE lcsc=9667",
        ),
        env.DB.prepare(
          "UPDATE accelerometer SET stock=0,in_stock=0 WHERE lcsc=9667",
        ),
      ])
      const refreshed = (
        await get("/accelerometers/list.json?cachebust=1")
      ).accelerometers.find((row) => row.lcsc === 9667)
      expect(refreshed).toMatchObject({ stock: 0, in_stock: false })
      expect(refreshed).not.toHaveProperty("is_stock_stale")
    },
  )

  workerTest(
    "only a verified staff session can refresh and persist exact JLCPCB tiers",
    async () => {
      const { env, fetchMock } = await import("cloudflare:test")
      await createInventoryTables(env.DB)
      const path = "/components/list.json?search=C2060769"
      const refresh = `${path}&refresh_price=true`
      const lookup = (url: string, method = "GET", bearer?: string) =>
        worker.fetch(
          new Request(`https://example.com${url}`, {
            method,
            headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
          }),
          { ...env, USE_D1: "true" },
          { waitUntil() {} } as any,
        )
      fetchMock.activate()
      fetchMock.disableNetConnect()
      const role = (status: number, body: object) =>
        fetchMock
          .get("https://api.tscircuit.com")
          .intercept({
            path: "/sessions/check_staff",
            headers: { authorization: "Bearer test-session" },
          })
          .reply(status, body)
      const supplier = (list: object[]) =>
        fetchMock
          .get("https://jlcpcb.com")
          .intercept({
            method: "POST",
            path: "/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2",
            headers: (headers) => !("authorization" in headers),
            body: (body) => JSON.parse(String(body)).keyword === "C2060769",
          })
          .reply(200, {
            code: 200,
            data: { componentPageInfo: { total: list.length, list } },
          })
      const perform = () => lookup(refresh, "POST", "test-session")
      try {
        expect((await lookup(refresh)).status).toBe(405)
        expect(
          (await lookup(refresh + "&is_tscircuit_staff=true", "POST")).status,
        ).toBe(401)
        expect(
          (
            await lookup(
              "/api/search?q=amplifier&refresh_price=true",
              "POST",
              "test-session",
            )
          ).status,
        ).toBe(400)
        role(401, {})
        expect((await perform()).status).toBe(401)
        role(200, { is_tscircuit_staff: false })
        expect((await perform()).status).toBe(403)
        role(200, { is_tscircuit_staff: "true" })
        expect((await perform()).status).toBe(503)
        expect(
          await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM _jlcsearch_requested_parts",
          ).first("n"),
        ).toBe(0)

        const part = {
          componentCode: "C2060769",
          componentModelEn: "INA240A1DR",
          stockCount: 14303,
        }
        role(200, { is_tscircuit_staff: true })
        supplier([
          {
            ...part,
            componentPrices: [
              { startNumber: 1, endNumber: 29, productPrice: 4.8621 },
              { startNumber: 30, endNumber: -1, productPrice: 4.2372 },
            ],
          },
        ])
        const result = await perform()
        expect(result.status).toBe(200)
        expect(result.headers.get("cache-control")).toBe("no-store")
        const data = await result.json<any>()
        expect(data.components[0]).toMatchObject({
          lcsc: 2060769,
          stock: 14303,
          price: "1-29:4.8621,30-:4.2372",
          price_source: "jlcpcb_website",
          price_checked_at: expect.any(String),
        })
        role(200, { is_tscircuit_staff: true })
        supplier([part])
        expect((await perform()).status).toBe(502)
        role(200, { is_tscircuit_staff: true })
        supplier([])
        expect((await perform()).status).toBe(404)
        expect(await (await lookup(path)).json()).toEqual(data)
        role(200, { is_tscircuit_staff: true })
        supplier([
          {
            ...part,
            componentPrices: [
              { startNumber: 1, endNumber: -1, productPrice: 4.99 },
            ],
          },
        ])
        const numeric = await lookup(
          "/api/search?q=C2060769&refresh_price=true",
          "POST",
          "test-session",
        )
        expect((await numeric.json<any>()).components[0].price).toBe(4.99)
        fetchMock.assertNoPendingInterceptors()
      } finally {
        fetchMock.deactivate()
      }
    },
  )

  workerTest(
    "enrolls misses, returns unknown/zero honestly, and ignores stale response caches",
    async () => {
      const { env } = await import("cloudflare:test")
      await createInventoryTables(env.DB)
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
        stock: 547,
        is_stock_stale: true,
        stock_checked_at: expect.any(String),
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
        stock: 547,
        is_stock_stale: true,
        stock_checked_at: expect.any(String),
        price: "",
      })
      expect((await list("&package=wrong")).components).toEqual([])
      await env.DB.prepare(
        "INSERT INTO search_index (lcsc,mfr,stock,package,price,price1) VALUES (5981428,'new part',487,'BGA','1-:0.8',0.8)",
      ).run()
      // An expired observation must not resurrect the catalog's older 487 units.
      expect((await list()).components[0].stock).toBe(547)
      expect(
        (await request("C5981428&package=BGA")).components[0],
      ).toMatchObject({ stock: 547, is_stock_stale: true })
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
        stock: 547,
        is_stock_stale: true,
        stock_checked_at: expect.any(String),
        price: "1-:0.8",
      })
      expect((await list()).components[0].price_source).toBeUndefined()
      expect((await request("C5981428")).components[0]).toMatchObject({
        stock: 547,
        is_stock_stale: true,
        stock_checked_at: expect.any(String),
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
