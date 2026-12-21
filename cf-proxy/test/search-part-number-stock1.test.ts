import { expect, it } from "vitest"
import worker from "../src/index"
import { createLiveStockTables } from "./test-env"

// Bun runs the SQLite query regressions; this suite needs workerd's D1 binding.
const workerTest = "Bun" in globalThis ? it.skip : it

workerTest(
  "part number searches return unknown stock and request a stock refresh",
  async () => {
    const { env } = await import("cloudflare:test")
    await createLiveStockTables(env.DB)
    await env.DB.prepare(`CREATE TABLE search_index (
      lcsc INTEGER UNIQUE, mfr TEXT, package TEXT, description TEXT,
      stock INTEGER, price TEXT, price1 REAL, basic INTEGER, preferred INTEGER,
      category TEXT, subcategory TEXT, search_text TEXT
    )`).run()
    await env.DB.prepare(`INSERT INTO search_index
      (lcsc,mfr,package,description,stock,price1,basic,preferred,search_text)
      VALUES
        (2671361,'THVD1450DR','SOIC-8','RS-485 transceiver',NULL,1.2,0,0,'thvd1450dr soic-8 rs-485 transceiver'),
        (8963,'SP3485EN-L/TR','SOIC-8','RS-485 transceiver',347817,0.3,0,1,'sp3485en-l/tr soic-8 rs-485 transceiver')`).run()
    await env.DB.prepare(`CREATE TABLE _jlcsearch_requested_parts (
      lcsc INTEGER PRIMARY KEY, requested_at INTEGER NOT NULL,
      attempted_at INTEGER DEFAULT 0, verified_at INTEGER,
      component_json TEXT, last_error TEXT
    )`).run()
    await env.DB.prepare(
      "CREATE VIRTUAL TABLE search_index_fts USING fts5(search_text, tokenize='trigram')",
    ).run()
    await env.DB.prepare(`INSERT INTO search_index_fts(rowid,search_text)
      SELECT lcsc,search_text FROM search_index`).run()
    await env.DB.prepare(
      "CREATE TABLE search_index_fts_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    ).run()
    await env.DB.prepare(
      "INSERT INTO search_index_fts_meta VALUES ('ready_lcsc','1')",
    ).run()

    const response = await worker.fetch(
      new Request("https://example.com/api/search?q=THVD1450&cachebust=1"),
      { ...env, USE_D1: "true" },
      { waitUntil() {} } as any,
    )

    expect(await response.json()).toMatchObject({
      components: [{ lcsc: 2671361, mfr: "THVD1450DR", stock: null }],
    })
    expect(
      (
        await env.DB.prepare(
          "SELECT lcsc FROM _jlcsearch_requested_parts",
        ).all()
      ).results,
    ).toEqual([{ lcsc: 2671361 }])
  },
)
