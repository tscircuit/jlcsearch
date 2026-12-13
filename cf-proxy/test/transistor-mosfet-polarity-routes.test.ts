import { describe, expect, it } from "vitest"
import worker from "../src/index"
import { createSelf, createTestEnv } from "./test-env"

const workerTest = "Bun" in globalThis ? it.skip : it

describe("BJT transistor and MOSFET polarity route filters", () => {
  it("filters /bjt_transistors/list HTML and JSON by transistor_type and assembly flags", async () => {
    const env = createTestEnv()
    const self = createSelf(env)
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    env.USE_D1 = "true"
    env.DB = {
      prepare: (sql: string) => ({
        bind: (...parameters: unknown[]) => ({
          all: async () => {
            if (sql.includes('CAST("package" AS TEXT) AS value')) {
              return { results: [{ value: "SOT-23" }], meta: {} }
            }
            if (sql.includes('CAST("transistor_type" AS TEXT) AS value')) {
              return {
                results: [{ value: "npn" }, { value: "pnp" }],
                meta: {},
              }
            }
            if (sql.startsWith('SELECT * FROM "bjt_transistor"')) {
              queries.push({ sql, parameters })
              return {
                results: [
                  {
                    lcsc: 8542,
                    mfr: "SS8550",
                    package: "SOT-23",
                    transistor_type: "pnp",
                    is_basic: 1,
                    is_preferred: 0,
                    stock: 30000,
                  },
                ],
                meta: {},
              }
            }
            return { results: [], meta: {} }
          },
        }),
      }),
    } as unknown as D1Database

    try {
      const htmlResponse = await self.fetch(
        "https://example.com/bjt_transistors/list?package=SOT-23&transistor_type=PNP&is_basic=true",
      )
      expect(htmlResponse.status).toBe(200)
      const html = await htmlResponse.text()
      expect(html).toContain('name="transistor_type" value="pnp"')
      expect(html).toContain('<option value="npn"></option>')
      expect(html).toContain('<option value="pnp"></option>')
      expect(html).toContain(
        "/bjt_transistors/list.json?package=SOT-23&amp;transistor_type=PNP&amp;is_basic=true",
      )

      const jsonResponse = await self.fetch(
        "https://example.com/bjt_transistors/list.json?package=SOT-23&transistor_type=pnp&is_basic=true",
      )
      expect(jsonResponse.status).toBe(200)
      expect(await jsonResponse.json()).toMatchObject({
        bjt_transistors: [
          {
            lcsc: 8542,
            mfr: "SS8550",
            transistor_type: "pnp",
            is_basic: true,
            is_preferred: false,
          },
        ],
      })

      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query.sql).toContain('"package" = ?')
        expect(query.sql).toContain('"transistor_type" = ?')
        expect(query.sql).toContain('"is_basic" = ?')
        expect(query.parameters).toEqual(["SOT-23", "pnp", 1])
      }
    } finally {
      await self.flushWaitUntil()
    }
  })

  it("filters /mosfets/list HTML and JSON by channel_type while ignoring unknown mosfet_mode", async () => {
    const env = createTestEnv()
    const self = createSelf(env)
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    env.USE_D1 = "true"
    env.DB = {
      prepare: (sql: string) => ({
        bind: (...parameters: unknown[]) => ({
          all: async () => {
            if (sql.includes('CAST("package" AS TEXT) AS value')) {
              return { results: [{ value: "SOT-23" }], meta: {} }
            }
            if (sql.includes('CAST("channel_type" AS TEXT) AS value')) {
              return { results: [{ value: "n" }, { value: "p" }], meta: {} }
            }
            if (sql.startsWith('SELECT * FROM "mosfet"')) {
              queries.push({ sql, parameters })
              return {
                results: [
                  {
                    lcsc: 15127,
                    mfr: "AO3401A",
                    package: "SOT-23",
                    channel_type: "p",
                    drain_source_voltage: 30,
                    is_basic: 1,
                    is_preferred: 1,
                    stock: 45000,
                  },
                ],
                meta: {},
              }
            }
            return { results: [], meta: {} }
          },
        }),
      }),
    } as unknown as D1Database

    try {
      const htmlResponse = await self.fetch(
        "https://example.com/mosfets/list?package=SOT-23&channel_type=P-Channel&drain_source_voltage_min=20",
      )
      expect(htmlResponse.status).toBe(200)
      const html = await htmlResponse.text()
      expect(html).toContain('name="channel_type" value="p"')
      expect(html).toContain('<option value="n"></option>')
      expect(html).toContain('<option value="p"></option>')

      // Matches JlcPcbPartsEngine query shape (?json=true&package=...&mosfet_mode=enhancement&channel_type=p).
      const jsonResponse = await self.fetch(
        "https://example.com/mosfets/list?json=true&package=SOT-23&mosfet_mode=enhancement&channel_type=p&drain_source_voltage_min=20",
      )
      expect(jsonResponse.status).toBe(200)
      expect(await jsonResponse.json()).toMatchObject({
        mosfets: [
          {
            lcsc: 15127,
            mfr: "AO3401A",
            channel_type: "p",
            is_basic: true,
            is_preferred: true,
          },
        ],
      })

      expect(queries).toHaveLength(2)
      for (const query of queries) {
        expect(query.sql).toContain('"package" = ?')
        expect(query.sql).toContain('"channel_type" = ?')
        expect(query.sql).toContain('"drain_source_voltage" >= ?')
        expect(query.sql).not.toContain("mosfet_mode")
        expect(query.parameters).toEqual(["SOT-23", "p", 20])
      }
    } finally {
      await self.flushWaitUntil()
    }
  })

  workerTest(
    "returns minority-polarity parts buried past 100 higher-stock opposite-polarity rows in D1",
    async () => {
      const { env } = await import("cloudflare:test")

      await env.DB.prepare(`CREATE TABLE bjt_transistor (
        lcsc INTEGER PRIMARY KEY,
        mfr TEXT,
        description TEXT,
        stock INTEGER,
        price1 REAL,
        in_stock INTEGER,
        package TEXT,
        transistor_type TEXT,
        is_basic INTEGER,
        is_preferred INTEGER,
        attributes TEXT
      )`).run()
      await env.DB.prepare(`CREATE TABLE mosfet (
        lcsc INTEGER PRIMARY KEY,
        mfr TEXT,
        description TEXT,
        stock INTEGER,
        price1 REAL,
        in_stock INTEGER,
        package TEXT,
        channel_type TEXT,
        drain_source_voltage REAL,
        is_basic INTEGER,
        is_preferred INTEGER,
        attributes TEXT
      )`).run()

      const bjtStatements: D1PreparedStatement[] = []
      const mosfetStatements: D1PreparedStatement[] = []
      for (let index = 1; index <= 105; index += 1) {
        bjtStatements.push(
          env.DB.prepare(
            "INSERT INTO bjt_transistor (lcsc, mfr, package, transistor_type, stock, in_stock, is_basic, is_preferred, attributes) VALUES (?, ?, 'SOT-23', 'npn', ?, 1, 1, 0, '{}')",
          ).bind(1000 + index, `NPN-${index}`, 100_000 - index),
        )
        mosfetStatements.push(
          env.DB.prepare(
            "INSERT INTO mosfet (lcsc, mfr, package, channel_type, drain_source_voltage, stock, in_stock, is_basic, is_preferred, attributes) VALUES (?, ?, 'SOT-23', 'n', 30, ?, 1, 1, 0, '{}')",
          ).bind(2000 + index, `NMOS-${index}`, 100_000 - index),
        )
      }
      bjtStatements.push(
        env.DB.prepare(
          "INSERT INTO bjt_transistor (lcsc, mfr, package, transistor_type, stock, in_stock, is_basic, is_preferred, attributes) VALUES (8542, 'SS8550', 'SOT-23', 'pnp', 50, 1, 1, 0, '{}')",
        ),
        env.DB.prepare(
          "INSERT INTO bjt_transistor (lcsc, mfr, package, transistor_type, stock, in_stock, is_basic, is_preferred, attributes) VALUES (549475, 'BC847BPN', 'SOT-23', NULL, 999999, 1, 0, 0, '{}')",
        ),
      )
      mosfetStatements.push(
        env.DB.prepare(
          "INSERT INTO mosfet (lcsc, mfr, package, channel_type, drain_source_voltage, stock, in_stock, is_basic, is_preferred, attributes) VALUES (15127, 'AO3401A', 'SOT-23', 'p', 30, 50, 1, 1, 1, '{}')",
        ),
        env.DB.prepare(
          "INSERT INTO mosfet (lcsc, mfr, package, channel_type, drain_source_voltage, stock, in_stock, is_basic, is_preferred, attributes) VALUES (20606238, 'IRF7343', 'SOT-23', NULL, 30, 999999, 1, 0, 0, '{}')",
        ),
      )
      await env.DB.batch(bjtStatements)
      await env.DB.batch(mosfetStatements)

      const fetchRouteJson = async (urlPath: string) => {
        const pending: Promise<unknown>[] = []
        const executionCtx = {
          waitUntil: (promise: Promise<unknown>) => pending.push(promise),
          passThroughOnException: () => {},
        } as unknown as ExecutionContext
        const response = await worker.fetch(
          new Request(`https://example.com${urlPath}`),
          { ...env, USE_D1: "true" },
          executionCtx,
        )
        await Promise.all(pending)
        expect(response.status).toBe(200)
        return (await response.json()) as Record<
          string,
          Array<{ lcsc: number; mfr: string }>
        >
      }

      const pnpPayload = await fetchRouteJson(
        "/bjt_transistors/list?json=true&package=SOT-23&transistor_type=pnp",
      )
      expect(pnpPayload.bjt_transistors.map((row) => row.lcsc)).toEqual([8542])

      const npnPayload = await fetchRouteJson(
        "/bjt_transistors/list?json=true&package=SOT-23&transistor_type=npn",
      )
      expect(npnPayload.bjt_transistors).toHaveLength(100)
      expect(
        npnPayload.bjt_transistors.every((row) => row.mfr.startsWith("NPN-")),
      ).toBe(true)

      const pmosPayload = await fetchRouteJson(
        "/mosfets/list?json=true&package=SOT-23&mosfet_mode=enhancement&channel_type=p",
      )
      expect(pmosPayload.mosfets.map((row) => row.lcsc)).toEqual([15127])
    },
  )
})
