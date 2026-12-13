import { Database } from "bun:sqlite"
import { expect, spyOn, test } from "bun:test"
import { refreshPartPrice } from "../cf-proxy/src/refresh-part-price"
import {
  exactLcsc,
  fetchExactStock,
  readRequestedStock,
  requestStock,
} from "../cf-proxy/src/requested-stock"
import {
  NEW_REQUEST_QUOTA,
  REQUESTED_STOCK_LIMIT,
  REQUESTED_STOCK_QUERY,
  STALE_VERIFIED_QUOTA,
  buildRequestedStockQuery,
  refreshRequestedStock,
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
    async batch(statements: { run(): void }[]) {
      db.transaction(() => {
        for (const statement of statements) statement.run()
      })()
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
    expect(await refreshPartPrice(d1, lcsc, request)).toBeNull()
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

test.each([
  ["fresh exact zero", 2, 1, 500, 0, 0, 2],
  ["a newer live quantity", 8, 1, 500, 0, 500, 1],
  ["a newer confirmed zero", 8, 1, 0, 0, 0, 1],
  ["a newer unknown observation", 8, 1, null, 0, null, 1],
  ["the same verification copied to both tables", 8, 8, 0, 0, null, 8],
  ["an older observation", 8, 9, 500, 0, null, 8],
  ["an expired observation", 96, 75, 500, 0, null, 96],
  ["an observation marked expired", 8, 1, 500, 1, null, 8],
] as const)(
  "exact lookup handles %s",
  async (_, exactAge, liveAge, liveStock, expired, stock, resultAge) => {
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
      expect(await readRequestedStock(d1, 7512)).toMatchObject({
        stock,
        stock_checked_at: new Date(hoursAgo(resultAge) * 1000).toISOString(),
      })
    } finally {
      db.close()
    }
  },
)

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

test("refresh queue reserves capacity for both stale BOM parts and new IDs without starving either", async () => {
  const { db } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const makeJson = (lcsc: number) =>
      JSON.stringify({
        lcsc,
        mfr: `MFR-${lcsc}`,
        package: "0402",
        description: "",
        is_basic: true,
        is_preferred: false,
        is_standard_only: false,
        stock: 100,
        price: 0.01,
      })

    const insertVerified = db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json) VALUES (?, ?, ?, ?, ?)",
    )
    const insertNew = db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at) VALUES (?, ?, 0)",
    )
    const insertFailed = db.query(
      "INSERT INTO _jlcsearch_requested_parts (lcsc, requested_at, attempted_at, verified_at, component_json, last_error) VALUES (?, ?, ?, ?, ?, 'timeout')",
    )

    // Case 1: 5 stale BOM parts behind 350 new probes and 20 un-re-requested
    // failed refreshes -> all 5 BOM parts run first, plus 295 newest probes.
    for (let i = 0; i < 5; i++) {
      const verifiedAt = now - (29 - i) * 86400
      insertVerified.run(
        1000 + i,
        now - 3600,
        verifiedAt,
        verifiedAt,
        makeJson(1000 + i),
      )
    }
    for (let i = 0; i < 350; i++) {
      insertNew.run(50000 + i, now - 1000 + i)
    }
    for (let i = 0; i < 20; i++) {
      insertFailed.run(
        90000 + i,
        now - 8000,
        now - 7200,
        now - 20 * 86400,
        makeJson(90000 + i),
      )
    }

    const case1 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case1).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case1.slice(0, 5)).toEqual([1000, 1001, 1002, 1003, 1004])
    expect(case1.slice(5).every((id) => id >= 50000 && id < 50350)).toBe(true)

    // Case 2: 500 stale verified BOM parts + 100 newly requested IDs
    // -> 200 oldest-verified BOM parts + all 100 new IDs (no new-ID starvation).
    db.exec("DELETE FROM _jlcsearch_requested_parts;")
    for (let i = 0; i < 500; i++) {
      const verifiedAt = now - 7 * 3600 - (500 - i) * 60
      insertVerified.run(
        20000 + i,
        now - 3600,
        verifiedAt,
        verifiedAt,
        makeJson(20000 + i),
      )
    }
    for (let i = 0; i < 100; i++) {
      insertNew.run(70000 + i, now - 1200 + i)
    }

    const case2 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case2).toHaveLength(REQUESTED_STOCK_LIMIT)
    const stalePicked2 = case2.filter((id) => id >= 20000 && id < 20500)
    const newPicked2 = case2.filter((id) => id >= 70000 && id < 70100)
    expect(stalePicked2).toHaveLength(STALE_VERIFIED_QUOTA)
    expect(stalePicked2[0]).toBe(20000)
    expect(stalePicked2[STALE_VERIFIED_QUOTA - 1]).toBe(
      20000 + STALE_VERIFIED_QUOTA - 1,
    )
    expect(newPicked2).toHaveLength(NEW_REQUEST_QUOTA)

    // Case 3: 500 stale verified BOM parts + only 20 new IDs
    // -> unused 80 new-ID slots spill over to stale BOM parts (280 + 20 = 300).
    db.exec("DELETE FROM _jlcsearch_requested_parts WHERE lcsc >= 70020;")
    const case3 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case3).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case3.filter((id) => id >= 20000 && id < 20500)).toHaveLength(280)
    expect(case3.filter((id) => id >= 70000 && id < 70020)).toHaveLength(20)

    // Case 4: explicitly requeued verified parts run at the very front even if
    // verified <6h ago, and requeued never-seen IDs follow immediately behind
    // ahead of older new IDs and idle verified rows.
    db.exec("DELETE FROM _jlcsearch_requested_parts;")
    for (let i = 0; i < 500; i++) {
      const vt = now - 7 * 3600 - i * 60
      insertVerified.run(31000 + i, vt - 60, vt, vt, makeJson(31000 + i))
    }
    for (let i = 0; i < 150; i++) {
      insertNew.run(32000 + i, now - 600 + i)
    }
    insertVerified.run(
      30001,
      now - 3 * 3600 - 60,
      now - 3 * 3600,
      now - 3 * 3600,
      makeJson(30001),
    )
    insertVerified.run(
      30002,
      now - 20 * 3600 - 60,
      now - 20 * 3600,
      now - 20 * 3600,
      makeJson(30002),
    )
    insertVerified.run(
      30003,
      now - 20 * 86400 - 60,
      now - 20 * 86400,
      now - 20 * 86400,
      makeJson(30003),
    )
    insertVerified.run(30004, now - 60, now - 7200, now - 1800, makeJson(30004))
    const requeueIds = [30001, 30002, 30003, 30005, 30006]
    db.exec(`INSERT INTO _jlcsearch_requested_parts (lcsc,requested_at)
      VALUES ${requeueIds.map((id) => `(${id},${now})`).join(",")}
      ON CONFLICT(lcsc) DO UPDATE SET requested_at=excluded.requested_at, attempted_at=0;`)
    const case4 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case4).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case4.slice(0, 3)).toEqual([30003, 30002, 30001])
    expect(case4.slice(3, 5)).toEqual([30005, 30006])
    expect(case4).not.toContain(30004)

    // Case 5: idle one-off verified probes (requested_at <= verified_at) neither
    // starve actively re-requested BOM parts nor cap new-ID throughput.
    db.exec("DELETE FROM _jlcsearch_requested_parts;")
    for (let i = 0; i < 500; i++) {
      const vt = now - 20 * 86400 - i * 60
      insertVerified.run(40000 + i, vt - 60, vt, vt, makeJson(40000 + i))
    }
    for (let i = 0; i < 5; i++) {
      const vt = now - 7 * 3600 - i * 60
      insertVerified.run(41000 + i, now - 60, vt, vt, makeJson(41000 + i))
    }
    for (let i = 0; i < 300; i++) {
      insertNew.run(42000 + i, now - 1000 + i)
    }
    const case5 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case5).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case5.slice(0, 5)).toEqual([41004, 41003, 41002, 41001, 41000])
    expect(case5.slice(5).every((id) => id >= 42000 && id < 42300)).toBe(true)

    // When fewer new IDs are waiting, spare capacity refreshes idle verified rows.
    db.exec("DELETE FROM _jlcsearch_requested_parts WHERE lcsc >= 42010;")
    const case5Idle = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case5Idle).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case5Idle.filter((id) => id >= 41000 && id < 41005)).toHaveLength(5)
    expect(case5Idle.filter((id) => id >= 42000 && id < 42010)).toHaveLength(10)
    expect(case5Idle.filter((id) => id >= 40000 && id < 40500)).toHaveLength(
      285,
    )

    // Case 6: an explicit 300-ID REQUESTED_PARTS_FILE audit of never-seen IDs
    // runs in full via priorityIds even when 500 active stale BOM parts wait.
    db.exec("DELETE FROM _jlcsearch_requested_parts;")
    for (let i = 0; i < 500; i++) {
      const vt = now - 20 * 3600 - i * 60
      insertVerified.run(60000 + i, now - 60, vt, vt, makeJson(60000 + i))
    }
    const auditFileIds = Array.from({ length: 300 }, (_, i) => 61000 + i)
    for (const id of auditFileIds) {
      insertNew.run(id, now)
    }
    const case6 = (
      db.query(buildRequestedStockQuery(auditFileIds)).all() as {
        lcsc: number
      }[]
    ).map((r) => r.lcsc)
    expect(case6).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case6.every((id) => id >= 61000 && id < 61300)).toBe(true)

    // Case 7: a previously failed BOM part that gets re-requested retries after
    // healthy active BOMs and the new-ID quota, ahead of new-ID spillover and
    // idle verified probes, ordered round-robin by attempted_at; an un-re-requested
    // failed probe stays behind idle rows.
    db.exec("DELETE FROM _jlcsearch_requested_parts;")
    for (let i = 0; i < 500; i++) {
      const vt = now - 20 * 86400 - i * 60
      insertVerified.run(71000 + i, vt - 60, vt, vt, makeJson(71000 + i))
    }
    for (let i = 0; i < 3; i++) {
      const vt = now - 7 * 3600 - i * 60
      insertVerified.run(72000 + i, now - 60, vt, vt, makeJson(72000 + i))
    }
    for (let i = 0; i < 300; i++) {
      insertNew.run(73000 + i, now - 1000 + i)
    }
    // Re-requested failed BOMs: 74001 has older attempted_at than 74002 despite
    // newer verified_at, so 74001 must retry before 74002.
    insertFailed.run(
      74001,
      now - 100,
      now - 9000,
      now - 8 * 3600,
      makeJson(74001),
    )
    insertFailed.run(
      74002,
      now - 100,
      now - 7200,
      now - 25 * 86400,
      makeJson(74002),
    )
    // Failed probe that was NOT re-requested since its failed attempt.
    insertFailed.run(
      74003,
      now - 9000,
      now - 7200,
      now - 25 * 86400,
      makeJson(74003),
    )
    const case7 = (
      db.query(REQUESTED_STOCK_QUERY).all() as { lcsc: number }[]
    ).map((r) => r.lcsc)
    expect(case7).toHaveLength(REQUESTED_STOCK_LIMIT)
    expect(case7.slice(0, 3)).toEqual([72002, 72001, 72000])
    expect(
      case7.slice(3, 3 + NEW_REQUEST_QUOTA).every((id) => id >= 73000),
    ).toBe(true)
    expect(case7.slice(3 + NEW_REQUEST_QUOTA, 5 + NEW_REQUEST_QUOTA)).toEqual([
      74001, 74002,
    ])
    expect(case7).not.toContain(74003)
    expect(case7.filter((id) => id >= 71000 && id < 71500)).toHaveLength(0)
  } finally {
    db.close()
  }
})
