import { describe, expect, it } from "vitest"
import worker from "../src/index"

const workerTest = "Bun" in globalThis ? it.skip : it

describe("exact LCSC lookup fallback to live stock observations", () => {
  workerTest(
    "returns fresh live stock when exact verification is weeks old and expires when both are stale",
    async () => {
      const { env } = await import("cloudflare:test")
      const schema = `
        CREATE TABLE IF NOT EXISTS _jlcsearch_requested_parts (
          lcsc INTEGER PRIMARY KEY,
          requested_at INTEGER NOT NULL,
          attempted_at INTEGER DEFAULT 0,
          verified_at INTEGER,
          component_json TEXT,
          last_error TEXT
        );
        CREATE TABLE IF NOT EXISTS _jlcsearch_live_stock (
          lcsc INTEGER PRIMARY KEY,
          observed_stock INTEGER,
          checked_at INTEGER NOT NULL,
          category TEXT,
          subcategory TEXT,
          seen_cycle TEXT,
          expired INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS _jlcsearch_stock_policy (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          grace_until INTEGER NOT NULL,
          max_age_seconds INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS search_index (
          lcsc INTEGER UNIQUE,
          mfr TEXT,
          package TEXT,
          description TEXT,
          stock INTEGER,
          price TEXT,
          price1 REAL,
          basic INTEGER,
          preferred INTEGER,
          category TEXT,
          subcategory TEXT,
          search_text TEXT
        );
      `
      for (const sql of schema.split(";").filter((s) => s.trim())) {
        await env.DB.prepare(sql).run()
      }

      await env.DB.prepare(
        "INSERT OR REPLACE INTO _jlcsearch_stock_policy VALUES (1, unixepoch() + 86400, 72 * 3600)",
      ).run()

      await env.DB.prepare(
        `INSERT INTO search_index
          (lcsc, mfr, package, description, stock, price, price1, basic, preferred, category, subcategory, search_text)
         VALUES
          (165948, 'TYPE-C-31-M-12', 'SMD', 'USB Type-C Receptacle', 12345, '1-9:0.25,10-:0.18', 0.1873, 0, 0, 'Connectors', 'USB Connectors', 'type-c-31-m-12 usb'),
          (7512, 'ULN2003ADR', 'SOIC-16', 'Darlington Transistor Array', 99999, '1-49:0.1579,50-149:0.1247', 0.1579, 1, 0, 'Transistors/Thyristors', 'Darlington Transistor Arrays', 'uln2003adr')`,
      ).run()

      await env.DB.prepare(
        `INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json)
         VALUES (?, unixepoch() - 20 * 86400, unixepoch() - 20 * 86400, unixepoch() - 20 * 86400, ?)`,
      )
        .bind(
          165948,
          JSON.stringify({
            lcsc: 165948,
            mfr: "TYPE-C-31-M-12",
            package: "SMD",
            description: "USB Type-C Receptacle",
            is_basic: false,
            is_preferred: false,
            is_standard_only: false,
            stock: 100,
            price: 0.1873,
          }),
        )
        .run()

      await env.DB.prepare(
        `INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json)
         VALUES (?, unixepoch() - 20 * 86400, unixepoch() - 20 * 86400, unixepoch() - 20 * 86400, ?)`,
      )
        .bind(
          7512,
          JSON.stringify({
            lcsc: 7512,
            mfr: "ULN2003ADR",
            package: "SOIC-16",
            description: "Darlington Transistor Array",
            is_basic: true,
            is_preferred: false,
            is_standard_only: false,
            stock: 200,
            price: 0.143,
          }),
        )
        .run()

      await env.DB.prepare(
        `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
         VALUES (165948, 376023, unixepoch() - 3600), (7512, 397786, unixepoch() - 3600)`,
      ).run()

      const fetchJson = async (path: string) => {
        const res = await worker.fetch(
          new Request(`https://example.com${path}`),
          { ...env, USE_D1: "true" },
          { waitUntil() {} } as any,
        )
        expect(res.status).toBe(200)
        expect(res.headers.get("cache-control")).toBe("no-store")
        return (await res.json()) as { components: Record<string, any>[] }
      }

      const apiSearch = await fetchJson("/api/search?q=C165948&limit=1")
      expect(apiSearch.components).toHaveLength(1)
      expect(apiSearch.components[0]).toMatchObject({
        lcsc: 165948,
        mfr: "TYPE-C-31-M-12",
        is_standard_only: false,
        stock: 376023,
      })

      const componentsList = await fetchJson(
        "/components/list?search=C7512&json=true&cachebust=1",
      )
      expect(componentsList.components).toHaveLength(1)
      expect(componentsList.components[0]).toMatchObject({
        lcsc: 7512,
        mfr: "ULN2003ADR",
        category: "Transistors/Thyristors",
        subcategory: "Darlington Transistor Arrays",
        price: "1-49:0.1579,50-149:0.1247",
        stock: 397786,
      })

      // Once live observations also age past max_age_seconds, both endpoints must report stock: null
      // rather than falling back to search_index snapshot quantities.
      await env.DB.prepare(
        "UPDATE _jlcsearch_live_stock SET checked_at = unixepoch() - 5 * 86400",
      ).run()

      const expiredApi = await fetchJson("/api/search?q=C165948&limit=1")
      expect(expiredApi.components[0].stock).toBeNull()

      const expiredList = await fetchJson(
        "/components/list?search=C7512&json=true&cachebust=1",
      )
      expect(expiredList.components[0].stock).toBeNull()
    },
  )
})
