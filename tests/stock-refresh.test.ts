import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CATEGORY_CRAWL_QUERY,
  STOCK_COVERAGE_QUERY,
  crawlCategory,
  expireLiveStock,
  runLiveStockCrawl,
} from "../scripts/crawl-live-stock"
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

test("urgent sources share the run, even when the first scan could consume every page", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 1)
    f.source(9667, "Accelerometers", 2)
    f.source(9668, "Gyroscope", 1, "Accelerometers")
    f.source(3, "Unfinished", 3)
    f.db.exec(`UPDATE _jlcsearch_stock_categories SET cycle='large',next_page=2,expected_total=5000
      WHERE subcategory IN ('Slide Switches','Unfinished');
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory)
      VALUES (1,5,unixepoch()-71*3600-1200,'Switches','Slide Switches'),
        (9667,10000,unixepoch()-71*3600,'Switches','Accelerometers');`)
    const requests: string[] = []
    await f.run(2, (request) => {
      requests.push(request.secondSortName + "/" + request.currentPage)
      if (request.secondSortName === "Slide Switches")
        return response(
          5000,
          Array.from({ length: 100 }, (_, i) => i + 1),
          7,
        )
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
                componentCode: "C9668",
                componentTypeEn: "Accelerometers",
                stockCount: 0,
              },
            ],
          },
        },
      })
    })
    expect(requests).toEqual(["Slide Switches/2", "Accelerometers/1"])
    expect(await f.report.json()).toMatchObject({
      pages: 2,
      dueCategories: 2,
      coverage: [{ max_age_seconds: 259200, expiring_before_next_run: 0 }],
    })
    f.db.exec("UPDATE _jlcsearch_live_stock SET checked_at=checked_at-3*3600")
    expect(await expireLiveStock(f.execute, f.targets)).toBe(0)
    for (const target of f.targets)
      expect(
        f.db
          .query(
            `SELECT stock,in_stock FROM "${target.name}" WHERE lcsc IN (9667,9668) ORDER BY lcsc`,
          )
          .all(),
      ).toEqual([
        { stock: 10500, in_stock: 1 },
        { stock: 0, in_stock: 0 },
      ])
  } finally {
    await f.close()
  }
})

test("the configured lifetime and real observations drive urgency across catalog aliases", async () => {
  const f = await fixture()
  try {
    f.source(1, "Accelerometers", 1)
    f.source(2, "Gyroscope", 2, "Accelerometers")
    f.source(3, "Pressure", 20)
    f.source(4, "Humidity", 3)
    f.db.exec(`UPDATE _jlcsearch_stock_policy SET max_age_seconds=18*3600;
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory)
      VALUES (2,10,unixepoch()-17*3600,'Switches','Gyroscope'),
        (3,0,unixepoch()-19*3600,'Switches','Pressure'),
        (4,4,unixepoch()-14*3600,'Switches','Humidity');
      UPDATE _jlcsearch_stock_categories SET cycle='in progress',next_page=5 WHERE subcategory='Humidity';`)
    const plan = await f.execute(CATEGORY_CRAWL_QUERY)
    expect(plan.map((c) => c.subcategory)).toEqual([
      "Accelerometers",
      "Pressure",
      "Humidity",
    ])
    expect(plan.filter((c) => c.oldest_check != null)).toHaveLength(1)
    expect(plan[1].oldest_expired).toBeNumber()
    expect(plan[2].next_page).toBe(5)
    expect(
      (await f.execute(STOCK_COVERAGE_QUERY))[0].expiring_before_next_run,
    ).toBe(1)
  } finally {
    await f.close()
  }
})

test("a limited crawl checks expiring, oldest expired and never-verified parts before routine scans", async () => {
  const f = await fixture()
  try {
    f.source(1, "Routine", 120)
    f.source(2, "New part", 1)
    f.source(3, "Expired", 75)
    f.source(4, "Oldest", 1)
    f.source(5, "Due", 2)
    f.db.exec(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory,expired)
      VALUES (1,20,unixepoch()-10*3600,'Switches','Routine',0),
        (3,3,unixepoch()-73*3600,'Switches','Expired',1),
        (4,0,unixepoch()-110*3600,'Switches','Oldest',1),
        (5,10,unixepoch()-71*3600-600,'Switches','Due',0);`)
    const requests: string[] = []
    const ids = ["Routine", "New part", "Expired", "Oldest", "Due"]
    await f.run(4, ({ secondSortName }) => {
      requests.push(secondSortName)
      const lcsc = ids.indexOf(secondSortName) + 1
      return Response.json({
        code: 200,
        data: {
          componentPageInfo: {
            total: 1,
            list: [
              {
                componentCode: `C${lcsc}`,
                componentTypeEn: secondSortName,
                stockCount: 42,
              },
            ],
          },
        },
      })
    })
    expect(requests).toEqual(["Due", "Oldest", "Expired", "New part"])
    expect(await f.report.json()).toMatchObject({ pages: 4, dueCategories: 1 })
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0].subcategory).toBe(
      "Routine",
    )
  } finally {
    await f.close()
  }
})

test("an alias contributes its priority without replacing the saved cursor", async () => {
  const f = await fixture()
  try {
    f.source(1, "Saved", 1)
    f.source(2, "Alias", 8, "Saved")
    f.source(3, "Confirmed missing", 90)
    f.source(4, "Expired", 80)
    f.db.exec(`UPDATE _jlcsearch_stock_categories SET cycle='scan',next_page=4 WHERE subcategory='Saved';
      UPDATE _jlcsearch_stock_categories SET cycle='older',next_page=2 WHERE subcategory='Confirmed missing';
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory,expired)
      VALUES (1,10,unixepoch(),'Switches','Saved',0),
        (3,NULL,unixepoch()-120*3600,'Switches','Confirmed missing',1),
        (4,2,unixepoch()-75*3600,'Switches','Expired',1);`)
    const plan = await f.execute(CATEGORY_CRAWL_QUERY)
    expect(plan).toMatchObject([
      { subcategory: "Expired" },
      { subcategory: "Saved", next_page: 4, has_unverified: 1 },
      {
        subcategory: "Confirmed missing",
        oldest_expired: null,
        has_unverified: 0,
      },
    ])
    f.db.exec(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory)
      VALUES (2,0,unixepoch()-100*3600,'Switches','Alias')`)
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0]).toMatchObject({
      subcategory: "Saved",
      next_page: 4,
      has_unverified: 0,
    })
  } finally {
    await f.close()
  }
})

test("stock that can wait another run does not starve untouched sources", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 65)
    insertPart(f.db, 2)
    f.db.exec(`UPDATE component_catalog SET subcategory='New' WHERE lcsc=2;
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,category,subcategory)
      VALUES (1,0,unixepoch()-65*3600,'Switches','Slide Switches');`)
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0].subcategory).toBe("New")
    // A verified zero is also due when it would expire by the next run.
    f.db.exec("UPDATE _jlcsearch_live_stock SET checked_at=checked_at-6*3600")
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0].subcategory).toBe(
      "Slide Switches",
    )
  } finally {
    await f.close()
  }
})

test("new aliases share a website request and cannot revive an older cursor", async () => {
  const f = await fixture()
  try {
    insertPart(f.db, 1)
    insertPart(f.db, 2)
    f.db.exec("UPDATE component_catalog SET subcategory='Alias' WHERE lcsc=2")
    let scans = 0
    await f.run(3, (request) => {
      if (request.keyword)
        return Response.json({
          code: 200,
          data: {
            componentPageInfo: {
              list: [
                {
                  componentCode: request.keyword,
                  firstSortName: "Slide Switches",
                  secondSortName: "Switches",
                  componentTypeEn: "Slide Switches",
                },
              ],
            },
          },
        })
      scans++
      return response(2, [1, 2], 10)
    })
    expect(scans).toBe(1)
    f.db.exec(`UPDATE _jlcsearch_stock_categories SET cycle='old',next_page=8
      WHERE completed_at=0`)
    const queue = await f.execute(CATEGORY_CRAWL_QUERY)
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({
      next_page: 1,
      cycle: "",
      web_subcategory: "Slide Switches",
    })
  } finally {
    await f.close()
  }
})

test("a full scan does not erase fresh stock from another website category or an exact lookup", async () => {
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

test("the website page limit never traps a cursor or proves absence", async () => {
  const f = await fixture()
  try {
    f.source(1, "Slide Switches", 120)
    insertPart(f.db, 999)
    f.db.exec(
      `UPDATE _jlcsearch_stock_categories SET cycle='part',next_page=1000,expected_total=101068`,
    )
    const requests: number[] = []
    await f.run(2, (request) => {
      requests.push(request.currentPage)
      return response(
        101068,
        Array.from({ length: 100 }, (_, i) => i + 1),
        6,
      )
    })
    expect(requests).toEqual([1000])
    expect(await f.report.json()).toMatchObject({
      pages: 1,
      truncatedCategories: 1,
    })
    expect(
      f.db
        .query(
          "SELECT next_page,cycle,completed_at < unixepoch()-72*3600 AS old FROM _jlcsearch_stock_categories",
        )
        .get(),
    ).toEqual({ next_page: 1, cycle: "", old: 1 })
    expect(
      f.db.query("SELECT stock FROM search_index WHERE lcsc=999").get(),
    ).toEqual({ stock: 2184 })
    // Recover a cursor previously stranded on the first unavailable page.
    f.db.exec(
      "UPDATE _jlcsearch_stock_categories SET cycle='old',next_page=1001,expected_total=101068",
    )
    await f.run(1, (request) => {
      requests.push(request.currentPage)
      return response(
        101068,
        Array.from({ length: 100 }, (_, i) => i + 1),
        8,
      )
    })
    expect(requests).toEqual([1000, 1])
    expect((await f.execute(CATEGORY_CRAWL_QUERY))[0].next_page).toBe(2)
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
      (await f.execute(CATEGORY_CRAWL_QUERY)).map((c) => c.web_subcategory),
    ).toEqual(["Slide Switches"])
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
