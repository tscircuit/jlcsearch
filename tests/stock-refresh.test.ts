import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CATEGORY_CRAWL_QUERY,
  crawlCategory,
  expireLiveStock,
  fetchStockPage,
  runLiveStockCrawl,
} from "../scripts/crawl-live-stock"
import { DUE_STOCK_QUERY, refreshDueStock } from "../scripts/refresh-due-stock"
import { insertPart, response, stockDatabase } from "./fixtures/live-stock"

async function fixture() {
  const { db, execute, targets } = await stockDatabase()
  const directory = await mkdtemp(join(tmpdir(), "stock-refresh-"))
  const report = Bun.file(join(directory, "report.json"))
  const source = (id: number, name: string, hours: number, website = name) => {
    insertPart(db, id)
    db.query("UPDATE component_catalog SET subcategory=? WHERE lcsc=?").run(
      name,
      id,
    )
    db.query(`INSERT INTO _jlcsearch_stock_categories
      (category,subcategory,web_category,web_subcategory,completed_at,attempted_at)
      VALUES ('Switches',?,'Switches',?,unixepoch()-?*3600,unixepoch()-?*3600)`).run(
      name,
      website,
      hours,
      hours,
    )
  }
  const run = (budget: number, fetchPage: (request: any) => Response) =>
    runLiveStockCrawl({
      execute,
      env: {
        LIVE_STOCK_MAX_PAGES: String(budget),
        LIVE_STOCK_CLEANUP_MAX_PAGES: "0",
        LIVE_STOCK_REPORT_PATH: report.name,
      },
      fetcher: (async (_url, init) =>
        fetchPage(JSON.parse(String(init?.body)))) as typeof fetch,
    })
  return {
    db,
    execute,
    targets,
    run,
    source,
    report,
    close: async () => {
      db.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test("renews a 71-hour-old part before a long full scan consumes the run, without changing the 72-hour limit", async () => {
  const f = await fixture()
  try {
    f.source(9667, "Accelerometers", 71)
    f.source(9668, "Gyroscope", 71, "Accelerometers")
    insertPart(f.db, 9669)
    f.source(1, "Slide Switches", 1)
    f.db.exec(`UPDATE _jlcsearch_stock_categories SET cycle='large',next_page=2,expected_total=5000
      WHERE subcategory='Slide Switches';
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,seen_cycle)
      VALUES (9667,10000,unixepoch()-71*3600,'previous'),(9668,25,unixepoch()-71*3600,'previous');`)
    const requests: any[] = []
    await f.run(2, (request) => {
      requests.push(request)
      if (request.secondSortName === "Accelerometers")
        return Response.json({
          code: 200,
          data: {
            componentPageInfo: {
              total: 2,
              list: [
                {
                  componentCode: "C9667",
                  componentTypeEn: "Accelerometers",
                  stockCount: 10500,
                },
                {
                  componentCode: "C9669",
                  componentTypeEn: "Accelerometers",
                  stockCount: 0,
                },
              ],
            },
          },
        })
      return response(
        5000,
        Array.from({ length: 100 }, (_, i) => i + 101),
      )
    })
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({
      secondSortName: "Accelerometers",
      currentPage: 1,
    })
    expect(requests[0]).not.toHaveProperty("startStockNumber")
    expect(requests[1]).toMatchObject({
      secondSortName: "Slide Switches",
      currentPage: 2,
    })
    expect(requests[1]).not.toHaveProperty("startStockNumber")
    expect(await f.report.json()).toMatchObject({
      pages: 2,
      priorityRefresh: { pages: 1, checked: 2, due: 1 },
      coverage: [{ max_age_seconds: 259200 }],
    })
    expect(
      f.db
        .query(
          "SELECT lcsc,observed_stock,seen_cycle FROM _jlcsearch_live_stock WHERE lcsc IN (9667,9668) ORDER BY lcsc",
        )
        .all(),
    ).toEqual([
      { lcsc: 9667, observed_stock: 10500, seen_cycle: "previous" },
      { lcsc: 9668, observed_stock: 25, seen_cycle: "previous" },
    ])
    // Two hours later only the omitted observation should expire.
    f.db.exec("UPDATE _jlcsearch_live_stock SET checked_at=checked_at-7200")
    expect(await expireLiveStock(f.execute, f.targets)).toBe(1)
    for (const target of f.targets)
      expect(
        f.db
          .query(
            `SELECT stock,in_stock FROM "${target.name}" WHERE lcsc IN (9667,9668,9669) ORDER BY lcsc`,
          )
          .all(),
      ).toEqual([
        { stock: 10500, in_stock: 1 },
        { stock: null, in_stock: 0 },
        { stock: 0, in_stock: 0 },
      ])
  } finally {
    await f.close()
  }
})

test("uses the configured lifetime and the last successful check across aliases, not the last failed attempt", async () => {
  const f = await fixture()
  try {
    f.source(1, "Accelerometers", 30)
    f.source(2, "Gyroscope", 3, "Accelerometers")
    f.source(3, "Pressure", 13)
    f.source(4, "Humidity", 6)
    f.db.exec(`UPDATE _jlcsearch_stock_policy SET max_age_seconds=18*3600;
      UPDATE _jlcsearch_stock_categories SET attempted_at=unixepoch() WHERE subcategory='Pressure';`)
    expect(
      (await f.execute(DUE_STOCK_QUERY)).map((c) => c.web_subcategory),
    ).toEqual(["Pressure", "Humidity"])
    expect(
      (await f.execute(CATEGORY_CRAWL_QUERY)).map((c) => c.web_subcategory),
    ).toEqual(["Humidity", "Accelerometers", "Pressure"])
    f.db.exec(
      "UPDATE _jlcsearch_stock_categories SET cycle='mid-scan',next_page=3 WHERE subcategory='Accelerometers'",
    )
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0]).toMatchObject({
      subcategory: "Accelerometers",
      next_page: 3,
    })
  } finally {
    await f.close()
  }
})

test("a full scan does not erase fresh stock from another website category or a priority-only observation", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 12)
    for (const id of [2, 3, 4]) insertPart(f.db, id, 50)
    f.db.exec(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory)
      VALUES (2,50,unixepoch(),'Sensors','3D Magnetic Sensors'),
        (3,50,unixepoch(),NULL,NULL),
        (4,50,unixepoch(),'Switches','Slide Switches')`)
    const [category] = await f.execute(CATEGORY_CRAWL_QUERY)
    await crawlCategory({
      category,
      execute: f.execute,
      targets: f.targets,
      maxPages: 1,
      fetcher: (async () => response(1, [1], 5)) as unknown as typeof fetch,
    })
    expect(
      f.db.query("SELECT stock FROM search_index ORDER BY lcsc").all(),
    ).toEqual([{ stock: 5 }, { stock: 50 }, { stock: 50 }, { stock: null }])
  } finally {
    await f.close()
  }
})

test("a failed filtered page resumes independently, retaining the full scan cursor and successful stock", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 40)
    f.db.exec(
      "UPDATE _jlcsearch_stock_categories SET next_page=91,cycle='full',expected_total=12000",
    )
    const requests: number[] = []
    const run = () =>
      refreshDueStock({
        execute: f.execute,
        targets: f.targets,
        maxPages: 3,
        pagesPerCategory: 2,
        pause: async () => {},
        fetchPage: (category, subcategory, page, inStockOnly) =>
          fetchStockPage(
            category,
            subcategory,
            page,
            (async () => {
              requests.push(page)
              if (requests.length === 2) throw new Error("request timeout")
              return response(
                101,
                page === 1
                  ? Array.from({ length: 100 }, (_, i) => i + 1)
                  : [101],
                7,
              )
            }) as unknown as typeof fetch,
            inStockOnly,
          ),
      })
    expect(await run()).toMatchObject({ pages: 2, failures: 1, checked: 100 })
    expect(
      f.db.query("SELECT stock FROM search_index WHERE lcsc=1").get(),
    ).toEqual({ stock: 7 })
    expect(
      f.db.query("SELECT next_page FROM _jlcsearch_stock_refresh").get(),
    ).toEqual({ next_page: 2 })
    expect((await run()).pages).toBe(0)
    f.db.exec("UPDATE _jlcsearch_stock_refresh SET retry_after=0")
    expect(await run()).toMatchObject({ pages: 1, failures: 0, checked: 1 })
    expect(requests).toEqual([1, 2, 2])
    expect((await run()).pages).toBe(0)
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0]).toMatchObject({
      next_page: 91,
      cycle: "full",
      expected_total: 12000,
    })
  } finally {
    await f.close()
  }
})

test("switches a large source to filtered page one across a budget boundary and checks it again after 24 hours", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 30)
    const calls: Array<[number, number | undefined]> = []
    const run = () =>
      refreshDueStock({
        execute: f.execute,
        targets: f.targets,
        maxPages: 1,
        pagesPerCategory: 1,
        fetchPage: (c, s, p, filtered) =>
          fetchStockPage(
            c,
            s,
            p,
            (async (_url, init) => {
              const body = JSON.parse(String(init?.body))
              calls.push([body.currentPage, body.startStockNumber])
              return body.startStockNumber === 1
                ? response(1, [1], 50)
                : response(
                    1001,
                    Array.from({ length: 100 }, (_, i) => i + 1),
                    0,
                  )
            }) as typeof fetch,
            filtered,
          ),
      })
    expect((await run()).checked).toBe(100)
    expect((await f.execute(DUE_STOCK_QUERY))[0]).toMatchObject({
      next_page: 1,
      in_stock_only: 1,
    })
    expect((await run()).checked).toBe(1)
    expect((await run()).pages).toBe(0)
    f.db.exec(
      "UPDATE _jlcsearch_stock_refresh SET started_at=unixepoch()-86400",
    )
    expect((await run()).checked).toBe(1)
    expect(calls).toEqual([
      [1, undefined],
      [1, 1],
      [1, 1],
    ])
    expect(
      f.db.query("SELECT stock FROM search_index WHERE lcsc=1").get(),
    ).toEqual({ stock: 50 })
  } finally {
    await f.close()
  }
})

test("an empty filtered category cannot infer absence or satisfy a full crawl", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 50)
    f.db.exec(
      "UPDATE _jlcsearch_stock_categories SET expected_total=13000, next_page=11, cycle='full'",
    )
    const empty = (async () => response(0, [])) as unknown as typeof fetch
    await refreshDueStock({
      execute: f.execute,
      targets: f.targets,
      maxPages: 1,
      pagesPerCategory: 1,
      fetchPage: (a, b, p, filtered) =>
        fetchStockPage(a, b, p, empty, filtered),
    })
    expect(await f.execute(DUE_STOCK_QUERY)).toHaveLength(0)
    expect(f.db.query("SELECT stock FROM component_catalog").get()).toEqual({
      stock: 2184,
    })
    expect(
      f.db.query("SELECT * FROM _jlcsearch_live_stock").all(),
    ).toHaveLength(0)
    await expect(
      fetchStockPage("Switches", "Slide Switches", 1, empty),
    ).rejects.toThrow("Incomplete")
    await expect(
      fetchStockPage(
        "Switches",
        "Slide Switches",
        1,
        (async () => response(1, [1], 0)) as unknown as typeof fetch,
        true,
      ),
    ).rejects.toThrow("No valid")
  } finally {
    await f.close()
  }
})

test("a full scan timeout charges only attempted pages and leaves room for the next category", async () => {
  const f = await fixture()
  try {
    f.source(1, "Broken", 3)
    f.source(2, "Slide Switches", 2)
    f.source(3, "Switch alias", 2, "Slide Switches")
    insertPart(f.db, 4)
    f.db.exec(
      "UPDATE component_catalog SET subcategory='Switch alias' WHERE lcsc=4",
    )
    const visited: string[] = []
    await expect(
      f.run(3, (request) => {
        visited.push(request.secondSortName)
        if (request.secondSortName === "Broken") throw new Error("timeout")
        return response(2, [2, 3], 33)
      }),
    ).rejects.toThrow("1 stock categories")
    expect(visited).toEqual(["Broken", "Slide Switches"])
    expect(
      (await f.execute(CATEGORY_CRAWL_QUERY)).find(
        (c) => c.subcategory === "Broken",
      )?.web_subcategory,
    ).toBe("Broken")
    expect(await f.report.json()).toMatchObject({
      pages: 2,
      failures: 1,
      checked: 2,
    })
    expect(
      f.db.query("SELECT stock FROM search_index WHERE lcsc=3").get(),
    ).toEqual({ stock: 33 })
    expect(
      f.db.query("SELECT stock FROM search_index WHERE lcsc=4").get(),
    ).toEqual({ stock: null })
  } finally {
    await f.close()
  }
})
