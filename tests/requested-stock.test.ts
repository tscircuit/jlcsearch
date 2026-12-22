import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { createStockSyncBatchSql } from "../scripts/generate-stock-sync-sql"
import { refreshPartPrice } from "../cf-proxy/src/refresh-part-price"
import {
  exactLcsc,
  fetchExactStock,
  readRequestedStock,
  requestStock,
} from "../cf-proxy/src/requested-stock"
import {
  refreshRequestedStock,
  requestedStockUpdates,
} from "../scripts/refresh-requested-stock"
import { insertPart, stockDatabase } from "./fixtures/live-stock"

const reply = (stock = 35904, code = "C7519") =>
  Response.json({
    code: 200,
    data: {
      componentPageInfo: {
        list: [
          {
            componentCode: code,
            stockCount: stock,
            componentModelEn: "USBLC6-2SC6",
            componentSpecificationEn: "SOT-23-6L",
            initialPrice: 0.18,
          },
        ],
      },
    },
  })

const adapter = (db: Database) =>
  ({
    prepare(sql: string) {
      const query = db.query(sql)
      return {
        run() {
          return { results: query.all() }
        },
        bind(...args: any[]) {
          return {
            run() {
              query.run(...args)
            },
            async first() {
              return query.get(...args)
            },
          }
        },
      }
    },
    async batch(statements: { run(): unknown }[]) {
      return db.transaction(() => statements.map((s) => s.run()))()
    },
  }) as any

async function fixture() {
  const f = await stockDatabase()
  return { ...f, d1: adapter(f.db) }
}

test("only exact numeric IDs are enrolled; supplier substitutes and malformed quantities are rejected", async () => {
  expect(exactLcsc(" c7519 ")).toBe(7519)
  for (const input of ["USBLC6", "C0", "C7519 OR 1=1", "9007199254740992", ""])
    expect(exactLcsc(input)).toBeNull()
  for (const response of [
    reply(3, "C75190"),
    reply(-1),
    reply(NaN),
    Response.json({ code: 200, data: { componentPageInfo: { list: [] } } }),
    new Response("blocked", { status: 429 }),
  ]) {
    await expect(
      fetchExactStock(7519, (async () => response) as any),
    ).rejects.toThrow()
  }
  expect(
    (await fetchExactStock(7519, (async () => reply(0)) as any)).stock,
  ).toBe(0)
})

test("the Standard-only mark is read from JLCPCB's componentProductType", async () => {
  const replyWithProductType = (componentProductType?: number) =>
    Response.json({
      code: 200,
      data: {
        componentPageInfo: {
          list: [
            {
              componentCode: "C7519",
              stockCount: 10,
              componentModelEn: "USBLC6-2SC6",
              componentProductType,
            },
          ],
        },
      },
    })
  const readMark = async (componentProductType?: number) =>
    (
      await fetchExactStock(7519, (async () =>
        replyWithProductType(componentProductType)) as any)
    ).is_standard_only
  expect(await readMark(2)).toBe(true)
  expect(await readMark(0)).toBe(false)
  // An absent field is unknown, not "economic-capable".
  expect(await readMark()).toBeNull()
})

test("records exact website price breaks and rejects invalid or duplicate tiers", async () => {
  const prices = [
    { startNumber: 30, endNumber: -1, productPrice: 4.5132 },
    { startNumber: 1, endNumber: 29, productPrice: 5.5338 },
  ]
  const fetchPart = (componentPrices: unknown) =>
    fetchExactStock(2060769, async () =>
      Response.json({
        code: 200,
        data: {
          componentPageInfo: {
            list: [
              {
                componentCode: "C2060769",
                componentModelEn: "INA240A1DR",
                stockCount: 1200,
                initialPrice: 5.5338,
                componentPrices,
              },
            ],
          },
        },
      }),
    )
  expect((await fetchPart(prices)).price_tiers).toBe("1-29:5.5338,30-:4.5132")
  expect((await fetchPart([...prices, prices[0]])).price_tiers).toBeUndefined()
  expect(
    (await fetchPart([{ ...prices[0], productPrice: -1 }])).price_tiers,
  ).toBeUndefined()
})

test("a background refresh keeps the exact unit price when JLCPCB returns only tiers", async () => {
  const { db, execute, targets, d1 } = await fixture()
  const lcsc = 2060769
  const supplierReply = (stockCount: number, unitPrice: number) =>
    Response.json({
      code: 200,
      data: {
        componentPageInfo: {
          list: [
            {
              componentCode: "C2060769",
              componentModelEn: "INA240A1DR",
              stockCount,
              componentPrices: [
                { startNumber: 30, endNumber: -1, productPrice: 4.2372 },
                { startNumber: 1, endNumber: 29, productPrice: unitPrice },
              ],
            },
          ],
        },
      },
    })
  const fetchMock = spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected network request"))
    .mockResolvedValueOnce(Response.json({ is_tscircuit_staff: true }))
    .mockResolvedValueOnce(supplierReply(14303, 4.8621))
    .mockResolvedValueOnce(supplierReply(14442, 4.9063))
  try {
    const request = new Request("https://jlcsearch.tscircuit.com", {
      method: "POST",
      headers: { authorization: "Bearer test-session" },
    })
    expect(await refreshPartPrice(d1, lcsc, request, async () => {})).toBeNull()
    expect((await readRequestedStock(d1, lcsc))?.price).toBe(4.8621)

    // Age the observation enough for the scheduled job to select it again.
    db.query(
      `UPDATE _jlcsearch_requested_parts SET verified_at=unixepoch()-3601,
        attempted_at=unixepoch()-3601 WHERE lcsc=?`,
    ).run(lcsc)
    await refreshRequestedStock({
      execute,
      targets,
      pause: async () => {},
    })
    expect(
      await readRequestedStock(d1, lcsc, { includePriceTiers: true }),
    ).toMatchObject({
      stock: 14442,
      price: 4.9063,
      price_tiers: "1-29:4.9063,30-:4.2372",
    })
  } finally {
    fetchMock.mockRestore()
    db.close()
  }
})

test("BOM demand restores stock in all tables, preserves true zero, and survives catalog replacement", async () => {
  const { db, execute, targets, d1 } = await fixture()
  try {
    insertPart(db, 7519)
    await requestStock(d1, 7519)
    await requestStock(d1, 970725)
    const fetcher = (async (_url: any, init: any) => {
      const id = JSON.parse(init.body).keyword
      return reply(id === "C7519" ? 35904 : 0, id)
    }) as any
    const report = await refreshRequestedStock({
      execute,
      targets,
      fetcher,
      pause: async () => {},
    })
    expect(report).toHaveLength(2)
    for (const { name } of targets)
      expect(
        db.query(`SELECT stock FROM "${name}" WHERE lcsc=7519`).get(),
      ).toEqual({ stock: 35904 })
    expect(await readRequestedStock(d1, 970725)).toMatchObject({
      lcsc: 970725,
      stock: 0,
    })
    db.exec("DELETE FROM search_index; DELETE FROM component_catalog;")
    expect(await readRequestedStock(d1, 7519)).toMatchObject({
      lcsc: 7519,
      stock: 35904,
    })
    expect(
      await refreshRequestedStock({
        execute,
        targets,
        fetcher,
        pause: async () => {},
      }),
    ).toEqual([])
  } finally {
    db.close()
  }
})

test("a recent exact count cannot reappear after a category miss and a verified zero", async () => {
  const { db, d1, targets } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    insertPart(db, 7519, 100)
    db.query(
      "INSERT INTO _jlcsearch_requested_parts(lcsc,requested_at,verified_at,component_json) VALUES(7519,?1,?1,?2)",
    ).run(now - 120, JSON.stringify({ stock: 100 }))
    expect((await readRequestedStock(d1, 7519))?.stock).toBe(100)
    for (const [stock, checked] of [
      [null, now - 60],
      [0, now],
    ] as const) {
      db.exec(
        createStockSyncBatchSql(
          [{ lcsc: 7519, stock, stock_checked_at: checked }],
          targets,
          true,
        ),
      )
      expect(
        db.query("SELECT stock FROM component_catalog WHERE lcsc=7519").get(),
      ).toEqual({ stock })
      expect(await readRequestedStock(d1, 7519)).toMatchObject({
        stock,
        stock_checked_at: new Date(checked * 1000).toISOString(),
      })
    }
  } finally {
    db.close()
  }
})

test.each([{ list: [] }, { list: null }])(
  "only confirmed absence clears four-day-old stock (%j)",
  async ({ list }) => {
    const { db, d1, targets, execute } = await fixture()
    try {
      const now = Math.floor(Date.now() / 1000)
      insertPart(db, 7519, 100)
      await requestStock(d1, 7519)
      const refresh = (fetcher: () => Promise<Response>, at = now) =>
        refreshRequestedStock({
          execute,
          targets,
          fetcher,
          now: () => at,
          pause: async () => {},
        })
      await refresh(async () => reply(100), now - 4 * 86400)
      await refresh(async () => reply(0, "C75190"), now - 7200)
      expect(await readRequestedStock(d1, 7519)).toMatchObject({
        stock: 100,
        stock_checked_at: new Date((now - 4 * 86400) * 1000).toISOString(),
      })
      const report = await refresh(async () =>
        Response.json({
          code: 200,
          data: { componentPageInfo: { total: 0, list } },
        }),
      )
      expect(report[0].unknown).toBe(true)
      expect(await readRequestedStock(d1, 7519)).toMatchObject({
        stock: null,
        stock_checked_at: new Date(now * 1000).toISOString(),
      })
      for (const { name } of targets)
        expect(
          db
            .query('SELECT stock,in_stock FROM "' + name + '" WHERE lcsc=7519')
            .get(),
        ).toEqual({ stock: null, in_stock: 0 })
    } finally {
      db.close()
    }
  },
)

test.each([
  ["a restock after a recent exact zero", 2, 1, 500, 0, 500, 1, false],
  ["a newer live quantity", 8, 1, 500, 0, 500, 1, false],
  ["a newer confirmed zero", 8, 1, 0, 0, 0, 1, false],
  ["a newer unknown observation", 8, 1, null, 0, null, 1, false],
  ["the same verification copied to both tables", 8, 8, 0, 0, 0, 8, true],
  ["an older observation", 8, 9, 500, 0, 0, 8, true],
  ["an expired observation", 96, 75, 500, 0, 500, 75, true],
  ["an observation marked expired", 8, 1, 500, 1, 500, 1, true],
  ["a confirmed absence after expiry", 96, 75, null, 1, null, 75, false],
] as const)(
  "exact lookup handles %s",
  async (_, exactAge, liveAge, liveStock, expired, stock, resultAge, stale) => {
    const { db, d1 } = await fixture()
    try {
      const now = Math.floor(Date.now() / 1000)
      const hoursAgo = (hours: number) => now - hours * 3600
      db.query(
        `INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, verified_at, component_json)
         VALUES (7512, ?, ?, '{"stock":0}')`,
      ).run(now, hoursAgo(exactAge))
      db.query(
        `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at, expired)
         VALUES (7512, ?, ?, ?)`,
      ).run(liveStock, hoursAgo(liveAge), expired)
      const result = await readRequestedStock(d1, 7512)
      expect(result?.is_stock_stale).toBe(stale)
      expect(result).toMatchObject({
        stock,
        stock_checked_at: new Date(hoursAgo(resultAge) * 1000).toISOString(),
      })
    } finally {
      db.close()
    }
  },
)

test("a delayed miss cannot overwrite a newer check or touch staging tables", async () => {
  const { db, targets, execute } = await fixture()
  try {
    insertPart(db, 7519, 10500)
    db.exec(`CREATE TABLE search_index_backup AS SELECT * FROM search_index;
      INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at) VALUES (7519, 0, 200);`)
    await execute(
      requestedStockUpdates(
        [{ lcsc: 7519, stock: null, stock_checked_at: 100 }],
        [...targets, { name: "search_index_backup", has_in_stock: 1 }],
      ),
    )
    expect(db.query("SELECT stock,in_stock FROM search_index").get()).toEqual({
      stock: 0,
      in_stock: 0,
    })
    expect(db.query("SELECT stock FROM search_index_backup").get()).toEqual({
      stock: 10500,
    })
  } finally {
    db.close()
  }
})

test("a failed refresh keeps the last verified count and allows later requests", async () => {
  const { db, execute, targets, d1 } = await fixture()
  try {
    for (const id of [7519, 11702]) await requestStock(d1, id)
    insertPart(db, 7519, 35904)
    const checkedAt = Math.floor(Date.now() / 1000) - 86400
    db.query(
      "INSERT INTO _jlcsearch_live_stock (lcsc,observed_stock,checked_at) VALUES (7519,35904,?)",
    ).run(checkedAt)
    const component = await fetchExactStock(7519, (async () => reply()) as any)
    db.query(
      "UPDATE _jlcsearch_requested_parts SET component_json=?,verified_at=? WHERE lcsc=7519",
    ).run(JSON.stringify(component), checkedAt)
    const report = await refreshRequestedStock({
      execute,
      targets,
      pause: async () => {},
      fetcher: (async (_url: any, init: any) => {
        if (JSON.parse(init.body).keyword === "C7519")
          throw new Error("timeout")
        return reply(21744064, "C11702")
      }) as any,
    })
    expect(report.find((r) => r.lcsc === 7519)?.error).toContain("timeout")
    expect(report.find((r) => r.lcsc === 11702)?.stock).toBe(21744064)
    expect(await readRequestedStock(d1, 7519)).toMatchObject({
      stock: 35904,
      is_stock_stale: true,
      stock_checked_at: new Date(checkedAt * 1000).toISOString(),
    })
    expect(
      db.query("SELECT stock FROM search_index WHERE lcsc=7519").get(),
    ).toEqual({ stock: 35904 })
    expect(
      db
        .query(
          "SELECT observed_stock,checked_at FROM _jlcsearch_live_stock WHERE lcsc=7519",
        )
        .get(),
    ).toEqual({ observed_stock: 35904, checked_at: checkedAt })
    expect(
      db
        .query(
          "SELECT verified_at < unixepoch()-3600 AS old FROM _jlcsearch_requested_parts WHERE lcsc=7519",
        )
        .get(),
    ).toEqual({ old: 1 })
  } finally {
    db.close()
  }
})

test.each([{ list: null }, { list: [] }])(
  "a confirmed empty list (%j) clears saved stock and allows recovery",
  async ({ list }) => {
    const { db, execute, targets, d1 } = await fixture()
    try {
      const lcsc = 7519
      insertPart(db, lcsc, 10500)
      await requestStock(d1, lcsc)
      const refresh = (supplier: Response) =>
        refreshRequestedStock({
          execute,
          targets,
          pause: async () => {},
          fetcher: async () => supplier,
        })
      await refresh(reply(10500))
      db.exec("UPDATE _jlcsearch_requested_parts SET attempted_at=0")
      const report = await refresh(
        Response.json({
          code: 200,
          data: { componentPageInfo: { total: 0, list } },
        }),
      )
      expect(report).toMatchObject([{ lcsc, unknown: true }])
      expect(await readRequestedStock(d1, lcsc)).toMatchObject({
        stock: null,
        is_stock_stale: false,
        stock_checked_at: expect.any(String),
      })
      for (const { name } of targets)
        expect(
          db
            .query(`SELECT stock,in_stock FROM "${name}" WHERE lcsc=?`)
            .get(lcsc),
        ).toEqual({ stock: null, in_stock: 0 })
      expect(
        db
          .query(
            "SELECT observed_stock,expired FROM _jlcsearch_live_stock WHERE lcsc=?",
          )
          .get(lcsc),
      ).toEqual({ observed_stock: null, expired: 0 })
      db.exec("UPDATE _jlcsearch_requested_parts SET attempted_at=0")
      await refresh(reply(23))
      expect(await readRequestedStock(d1, lcsc)).toMatchObject({
        stock: 23,
        is_stock_stale: false,
      })
      expect(
        db
          .query("SELECT stock,in_stock FROM search_index WHERE lcsc=?")
          .get(lcsc),
      ).toEqual({ stock: 23, in_stock: 1 })
    } finally {
      db.close()
    }
  },
)

test("a substitute or malformed empty page cannot clear existing stock", async () => {
  const { db, execute, targets, d1 } = await fixture()
  try {
    insertPart(db, 7519, 10500)
    await requestStock(d1, 7519)
    let publications = 0
    for (const result of [
      reply(10500),
      reply(0, "C75190"),
      Response.json({
        code: 200,
        data: { componentPageInfo: { total: 3, list: [] } },
      }),
      new Response("", { status: 503 }),
    ]) {
      db.exec("UPDATE _jlcsearch_requested_parts SET attempted_at=0")
      const report = await refreshRequestedStock({
        execute,
        targets,
        pause: async () => {},
        fetcher: async () => result,
        onPublish: () => {
          publications++
        },
      })
      // Only the initial valid response should invalidate the cache.
      expect(publications).toBe(1)
      expect(report[0].unknown).toBeUndefined()
      expect(await readRequestedStock(d1, 7519)).toMatchObject({
        stock: 10500,
        is_stock_stale: false,
      })
      expect(
        db.query("SELECT stock FROM search_index WHERE lcsc=7519").get(),
      ).toEqual({ stock: 10500 })
    }
  } finally {
    db.close()
  }
})

test("JLCPCB's null-list empty result is unknown, not a pipeline failure or zero stock", async () => {
  const { db, execute, targets, d1 } = await fixture()
  try {
    await requestStock(d1, 6998930)
    const report = await refreshRequestedStock({
      execute,
      targets,
      pause: async () => {},
      fetcher: (async () =>
        Response.json({
          code: 200,
          data: { componentPageInfo: { total: 0, list: null } },
        })) as any,
    })
    expect(report).toMatchObject([{ lcsc: 6998930, unknown: true }])
    expect(report[0].stock).toBeUndefined()
    expect(await readRequestedStock(d1, 6998930)).toBeNull()
    expect(
      db
        .query(
          "SELECT verified_at FROM _jlcsearch_requested_parts WHERE lcsc=6998930",
        )
        .get(),
    ).toEqual({ verified_at: null })
  } finally {
    db.close()
  }
})

test.each([
  ["count", 5],
  ["miss", 5],
  ["count", 0],
  ["miss", 0],
] as const)(
  "a delayed scheduled %s cannot undo a staff correction %i seconds later",
  async (result, delay) => {
    const { db, d1, execute, targets } = await fixture()
    const now = Math.floor(Date.now() / 1000)
    const clock = spyOn(Date, "now").mockReturnValue(now * 1000)
    const fetchMock = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ is_tscircuit_staff: true }))
      .mockResolvedValueOnce(reply(0))
    try {
      insertPart(db, 7519, 10500)
      // A reference to in_stock in a default value is not a column.
      db.exec(`CREATE TABLE resistor(lcsc INTEGER PRIMARY KEY, stock INTEGER,
        description TEXT DEFAULT 'in_stock')`)
      await requestStock(d1, 7519)
      await refreshRequestedStock({
        execute,
        targets,
        now: () => now - 7200,
        fetcher: async () => reply(10500),
        pause: async () => {},
      })
      const original = await readRequestedStock(d1, 7519)
      await refreshRequestedStock({
        execute,
        targets,
        now: () => now - delay,
        fetcher: async () =>
          result === "count"
            ? reply(10500)
            : Response.json({
                code: 200,
                data: { componentPageInfo: { total: 0, list: [] } },
              }),
        // The supplier has replied but the batch has not been saved yet.
        pause: async () => {
          const request = new Request("https://example.com", {
            method: "POST",
            headers: { authorization: "Bearer test-session" },
          })
          const response = await refreshPartPrice(
            d1,
            7519,
            request,
            async () => {},
          )
          expect(response?.status).toBe(502)
        },
      })
      expect(await readRequestedStock(d1, 7519)).toMatchObject({
        stock: 0,
        is_stock_stale: false,
        price: original?.price,
      })
      expect(
        db
          .query(
            "SELECT verified_at,last_error FROM _jlcsearch_requested_parts WHERE lcsc=7519",
          )
          .get(),
      ).toEqual({
        verified_at: now - 7200,
        last_error: "jlcpcb_price_unavailable",
      })
      for (const { name } of targets)
        expect(
          db.query(`SELECT stock FROM "${name}" WHERE lcsc=7519`).get(),
        ).toEqual({ stock: 0 })
    } finally {
      fetchMock.mockRestore()
      clock.mockRestore()
      db.close()
    }
  },
)
