import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  exactLcsc,
  fetchExactStock,
  readRequestedStock,
  requestStock,
} from "../cf-proxy/src/requested-stock"
import { refreshRequestedStock } from "../scripts/refresh-requested-stock"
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
        bind(...args: any[]) {
          return {
            async run() {
              query.run(...args)
            },
            async first() {
              return query.get(...args)
            },
          }
        },
      }
    },
  }) as any

async function fixture() {
  const f = await stockDatabase()
  f.db.exec(
    await Bun.file(
      new URL(
        "../cf-proxy/migrations/0019_requested_stock.sql",
        import.meta.url,
      ),
    ).text(),
  )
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

test("expired observations stay unknown after a failed refresh; failed IDs cannot starve later requests", async () => {
  const { db, execute, targets, d1 } = await fixture()
  try {
    for (const id of [7519, 11702]) await requestStock(d1, id)
    const component = await fetchExactStock(7519, (async () => reply()) as any)
    db.query(
      "UPDATE _jlcsearch_requested_parts SET component_json=?,verified_at=unixepoch()-86400 WHERE lcsc=7519",
    ).run(JSON.stringify(component))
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
    expect(await readRequestedStock(d1, 7519)).toMatchObject({ stock: null })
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

test("stale exact verification uses current live stock without resurrecting superseded or expired rows", async () => {
  const { db, d1 } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const seed = (verifiedAt: number, stock: number) => {
      db.query(
        `INSERT OR REPLACE INTO _jlcsearch_requested_parts
          (lcsc, requested_at, attempted_at, verified_at, component_json)
         VALUES (7512, ?, ?, ?, ?)`,
      ).run(
        verifiedAt,
        verifiedAt,
        verifiedAt,
        JSON.stringify({
          lcsc: 7512,
          mfr: "ULN2003ADR",
          package: "SOIC-16",
          description: "ULN2003ADR",
          is_basic: true,
          is_preferred: false,
          is_standard_only: false,
          stock,
          price: 0.143,
        }),
      )
    }

    seed(now - 20 * 86400, 397786)
    db.query(
      "INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at, expired) VALUES (7512, 306293, ?, 0)",
    ).run(now - 3600)
    expect(await readRequestedStock(d1, 7512)).toMatchObject({
      lcsc: 7512,
      stock: 306293,
      stock_checked_at: new Date((now - 3600) * 1000).toISOString(),
    })

    const twelveHoursAgo = now - 12 * 3600
    seed(twelveHoursAgo, 397786)
    db.query(
      "UPDATE _jlcsearch_live_stock SET observed_stock=397786, checked_at=?, expired=0 WHERE lcsc=7512",
    ).run(twelveHoursAgo)
    expect(await readRequestedStock(d1, 7512)).toMatchObject({
      stock: 397786,
      stock_checked_at: new Date(twelveHoursAgo * 1000).toISOString(),
    })

    db.query("UPDATE _jlcsearch_live_stock SET expired=1 WHERE lcsc=7512").run()
    expect(await readRequestedStock(d1, 7512)).toMatchObject({ stock: null })

    seed(now - 1800, 397786)
    db.query(
      "UPDATE _jlcsearch_live_stock SET observed_stock=NULL, checked_at=?, expired=0 WHERE lcsc=7512",
    ).run(now - 600)
    expect(await readRequestedStock(d1, 7512)).toMatchObject({
      stock: null,
      stock_checked_at: new Date((now - 600) * 1000).toISOString(),
    })

    db.query(
      "UPDATE _jlcsearch_live_stock SET observed_stock=500, checked_at=?, expired=0 WHERE lcsc=7512",
    ).run(now - 24 * 3600)
    seed(now - 8 * 3600, 0)
    expect(await readRequestedStock(d1, 7512)).toMatchObject({
      stock: null,
      stock_checked_at: new Date((now - 8 * 3600) * 1000).toISOString(),
    })
  } finally {
    db.close()
  }
})

test("refresh queue skips <6h fresh rows, prioritizes stale verified parts over probe churn, and demotes failures", async () => {
  const { db, execute, targets } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const makeJson = (lcsc: number, stock: number) =>
      JSON.stringify({
        lcsc,
        mfr: `MFR-${lcsc}`,
        package: "0402",
        description: "",
        is_basic: true,
        is_preferred: false,
        is_standard_only: false,
        stock,
        price: 0.01,
      })

    db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json) VALUES (1525, ?, ?, ?, ?)",
    ).run(now - 7200, now - 7200, now - 7200, makeJson(1525, 1000))

    db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json) VALUES (7512, ?, ?, ?, ?)",
    ).run(now - 300, now - 20 * 86400, now - 20 * 86400, makeJson(7512, 300000))

    db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json, last_error) VALUES (25744, ?, ?, ?, ?, 'timeout')",
    ).run(now - 100, now - 7200, now - 20 * 86400, makeJson(25744, 500000))

    db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at) VALUES (999001, ?, 0)",
    ).run(now - 60)

    const seenOrder: number[] = []
    const report = await refreshRequestedStock({
      execute,
      targets,
      batchSize: 2,
      now: () => now,
      pause: async () => {},
      fetcher: (async (_url: any, init: any) => {
        const keyword: string = JSON.parse(init.body).keyword
        const id = Number(keyword.slice(1))
        seenOrder.push(id)
        return reply(12345, keyword)
      }) as any,
    })

    expect(seenOrder).toEqual([7512, 999001, 25744])
    expect(report.map((r) => r.lcsc)).toEqual([7512, 999001, 25744])
  } finally {
    db.close()
  }
})

test("d1-migrations smoke check validates exact-LCSC responses for positive, zero, and unknown stock", async () => {
  const workflowText = await Bun.file(
    new URL("../.github/workflows/d1-migrations.yml", import.meta.url),
  ).text()
  const workflow = Bun.YAML.parse(workflowText) as {
    jobs: { sync: { steps: { name?: string; run?: string }[] } }
  }
  const verifyStep = workflow.jobs.sync.steps.find(
    (step) => step.name === "Refresh and verify the production API cache",
  )
  expect(verifyStep?.run).toContain(
    'if [[ "${expected_stock}" == "unknown" ]]; then',
  )
  expect(verifyStep?.run).toContain(
    "'[.components[] | select(.lcsc == $lcsc)] | length == 1 and .[0].stock == null'",
  )
  expect(verifyStep?.run).not.toContain("all(.components[]; .lcsc != $lcsc)")
})
