import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { createInventoryTestEnv } from "./test-env"

const workerTest = "Bun" in globalThis ? it.skip : it

async function createSearchIndex(db: D1Database) {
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
      const { env, SELF } = await createInventoryTestEnv()
      await createSearchIndex(env.DB)
      const checked = Math.floor(Date.now() / 1000) - 73 * 3600
      const recent = checked + 72 * 3600
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE accelerometer (
        lcsc INTEGER PRIMARY KEY, mfr TEXT, package TEXT, axes INTEGER, stock INTEGER, in_stock INTEGER)`),
        env.DB.prepare(`INSERT INTO accelerometer VALUES
        (9667,'Sensor','SMD',3,10500,1), (2,'Sold out','SMD',3,0,0),
        (3,'Missing','SMD',3,NULL,0), (4,'Recent','SMD',3,50,1),
        (5,'Unverified','SMD',3,22,1), (6,'Mismatch','SMD',3,12,1)`),
        env.DB.prepare(
          "INSERT INTO search_index (lcsc,mfr,stock) SELECT lcsc,mfr,stock FROM accelerometer",
        ),
        env.DB.prepare(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,expired) VALUES
        (9667,10500,?1,0),(2,0,?1,1),(3,NULL,?1,1),(4,50,?2,0),(6,0,?2,0)`).bind(
          checked,
          recent,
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
        {
          lcsc: 4,
          is_stock_stale: false,
          stock_checked_at: new Date(recent * 1000).toISOString(),
        },
        { lcsc: 5, is_stock_stale: false, stock_checked_at: null },
        { lcsc: 6, is_stock_stale: true, stock_checked_at: null },
        {
          lcsc: 2,
          stock: 0,
          is_stock_stale: true,
          stock_checked_at: stale.stock_checked_at,
          in_stock: false,
        },
        {
          lcsc: 3,
          stock: null,
          is_stock_stale: false,
          stock_checked_at: stale.stock_checked_at,
        },
      ])
      expect((await get("/accelerometers/list.json")).accelerometers).toEqual(
        accelerometers,
      )
      for (const path of [
        "/api/search?q=C4",
        "/components/list.json?search=C4",
      ]) {
        expect((await get(path)).components[0]).toMatchObject({
          is_stock_stale: false,
          stock_checked_at: new Date(recent * 1000).toISOString(),
        })
      }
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
      expect(refreshed).toMatchObject({
        stock: 0,
        in_stock: false,
        is_stock_stale: false,
        stock_checked_at: expect.any(String),
      })
    },
  )

  workerTest(
    "only a verified staff session can refresh and persist exact JLCPCB tiers",
    async () => {
      const { env, fetchMock } = await createInventoryTestEnv()
      await createSearchIndex(env.DB)
      await env.DB.batch([
        env.DB.prepare(
          "CREATE TABLE component_catalog(lcsc INTEGER PRIMARY KEY,stock INTEGER)",
        ),
        env.DB.prepare(
          "CREATE TABLE accelerometer(lcsc INTEGER PRIMARY KEY,stock INTEGER,in_stock INTEGER)",
        ),
        env.DB.prepare("INSERT INTO component_catalog VALUES (2060769,10500)"),
        env.DB.prepare("INSERT INTO accelerometer VALUES (2060769,10500,1)"),
        env.DB.prepare(
          "INSERT INTO search_index (lcsc,mfr,stock) VALUES (2060769,'INA240A1DR',10500)",
        ),
        env.DB.prepare(
          "INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,expired) VALUES (2060769,10500,unixepoch()-73*3600,1)",
        ),
      ])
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
      const checkPublished = async (stock: number | null) => {
        const broad = await (await lookup("/api/search")).json<any>()
        expect(
          broad.components.map((row: { stock: number }) => row.stock),
        ).toEqual(stock ? [stock] : [])
        const category = await (
          await lookup("/accelerometers/list.json")
        ).json<any>()
        expect(category.accelerometers).toMatchObject([
          {
            stock,
            in_stock: Boolean(stock),
            is_stock_stale: false,
            stock_checked_at: expect.any(String),
          },
        ])
        for (const table of ["component_catalog", "search_index"]) {
          expect(
            await env.DB.prepare(
              `SELECT stock FROM ${table} WHERE lcsc=2060769`,
            ).first(),
          ).toEqual({ stock })
        }
        const exact = await (await lookup("/api/search?q=C2060769")).json<any>()
        expect(exact.components[0]).toMatchObject({
          stock,
          is_stock_stale: false,
          stock_checked_at: expect.any(String),
        })
      }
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
        // Prime both normal cache keys before the staff correction.
        for (const route of ["/api/search", "/accelerometers/list.json"]) {
          const first = await lookup(route)
          expect(first.headers.get("cache-control")).toBe("no-cache")
          const body = await first.json<any>()
          expect((body.components ?? body.accelerometers)[0]).toMatchObject({
            stock: 10500,
            is_stock_stale: true,
          })
          const hit = await lookup(route)
          expect(hit.headers.get("x-cache")).toBe("HIT")
          await hit.text()
        }
        role(200, { is_tscircuit_staff: true })
        supplier([
          {
            ...part,
            stockCount: 0,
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
          stock: 0,
          is_stock_stale: false,
          stock_checked_at: expect.any(String),
          price: "1-29:4.8621,30-:4.2372",
          price_source: "jlcpcb_website",
          price_checked_at: expect.any(String),
        })
        await checkPublished(0)
        role(200, { is_tscircuit_staff: true })
        supplier([{ ...part, componentCode: "C20607690" }])
        expect((await perform()).status).toBe(502)
        await checkPublished(0)
        role(200, { is_tscircuit_staff: true })
        supplier([part])
        expect((await perform()).status).toBe(502)
        await checkPublished(14303)
        role(200, { is_tscircuit_staff: true })
        supplier([])
        expect((await perform()).status).toBe(404)
        await checkPublished(null)
        expect(
          (await (await lookup(path)).json<any>()).components[0],
        ).toMatchObject({
          stock: null,
          price: data.components[0].price,
          price_checked_at: data.components[0].price_checked_at,
        })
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
        await checkPublished(14303)
        fetchMock.assertNoPendingInterceptors()
      } finally {
        fetchMock.deactivate()
      }
    },
  )

  workerTest(
    "enrolls misses, returns unknown/zero honestly, and ignores stale response caches",
    async () => {
      const { env } = await createInventoryTestEnv()
      await createSearchIndex(env.DB)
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
      expect((await request("C5981428")).components[0]).toMatchObject({
        ...component,
        is_stock_stale: false,
        stock_checked_at: expect.any(String),
      })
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
