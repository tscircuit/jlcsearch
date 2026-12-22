import { expect, test } from "bun:test"
import {
  CATEGORY_CRAWL_QUERY,
  STOCK_COVERAGE_QUERY,
  markStaleStock,
} from "../scripts/crawl-live-stock"
import { createStockSyncBatchSql } from "../scripts/generate-stock-sync-sql"
import { restoreClearedStock } from "../scripts/restore-cleared-stock"
import { insertPart, stockDatabase } from "./fixtures/live-stock"

test("stale counts stay published until a new verification replaces them", async () => {
  const { db, execute, targets } = await stockDatabase()
  try {
    insertPart(db, 1, 100)
    insertPart(db, 2)
    db.exec(`UPDATE component_catalog SET subcategory='Other Switches' WHERE lcsc=2;
      INSERT INTO _jlcsearch_stock_categories(category,subcategory,attempted_at,consistent) VALUES ('Switches','Slide Switches',unixepoch(),0);
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at) VALUES (1,100,unixepoch()-73*3600),(2,10,unixepoch());`)
    expect(
      (await execute(CATEGORY_CRAWL_QUERY)).map((row) => row.subcategory),
    ).toEqual(["Other Switches"])
    db.exec(
      "UPDATE _jlcsearch_stock_categories SET attempted_at=unixepoch()-3600",
    )
    expect((await execute(CATEGORY_CRAWL_QUERY))[0].subcategory).toBe(
      "Slide Switches",
    )
    expect(await markStaleStock(execute)).toBe(1)
    expect(await markStaleStock(execute)).toBe(0)
    for (const target of targets)
      expect(
        db
          .query(`SELECT stock,in_stock FROM "${target.name}" WHERE lcsc=1`)
          .get(),
      ).toEqual({ stock: 100, in_stock: 1 })
    expect(
      db
        .query(
          "SELECT observed_stock, expired FROM _jlcsearch_live_stock WHERE lcsc=1",
        )
        .get(),
    ).toEqual({ observed_stock: 100, expired: 1 })
    expect((await execute(STOCK_COVERAGE_QUERY))[0]).toMatchObject({
      catalog_parts: 2,
      ever_checked: 2,
      checked_within_24h: 1,
      within_freshness_limit: 1,
    })
    const now = Math.floor(Date.now() / 1000)
    db.exec(
      createStockSyncBatchSql(
        [{ lcsc: 1, stock: 0, stock_checked_at: now }],
        targets,
        true,
      ),
    )
    expect(
      db
        .query(
          "SELECT observed_stock, expired, checked_at FROM _jlcsearch_live_stock WHERE lcsc=1",
        )
        .get(),
    ).toEqual({ observed_stock: 0, expired: 0, checked_at: now })
    db.exec(
      "UPDATE _jlcsearch_live_stock SET checked_at=unixepoch()-73*3600 WHERE lcsc=1",
    )
    expect(await markStaleStock(execute)).toBe(1)
    for (const target of targets)
      expect(
        db
          .query(`SELECT stock,in_stock FROM "${target.name}" WHERE lcsc=1`)
          .get(),
      ).toEqual({ stock: 0, in_stock: 0 })
  } finally {
    db.close()
  }
})

test("an exact check racing the expiry job remains fresh", async () => {
  const { db, execute } = await stockDatabase()
  try {
    db.exec(
      "INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at) VALUES (1,100,unixepoch()-73*3600)",
    )
    await markStaleStock(async (sql) => {
      if (sql.startsWith("UPDATE"))
        db.exec(
          "UPDATE _jlcsearch_live_stock SET observed_stock=54,checked_at=unixepoch() WHERE lcsc=1",
        )
      return execute(sql)
    })
    expect(
      db
        .query(
          "SELECT observed_stock,expired FROM _jlcsearch_live_stock WHERE lcsc=1",
        )
        .get(),
    ).toEqual({ observed_stock: 54, expired: 0 })
  } finally {
    db.close()
  }
})

test("repairs legacy nulls once, preserving sold-out, absent and newer stock", async () => {
  const { db, execute, targets } = await stockDatabase()
  try {
    const checked = Math.floor(Date.now() / 1000) - 80 * 3600
    for (const id of [1, 2, 3, 4, 5, 1001]) insertPart(db, id)
    for (const { name } of targets) {
      db.exec(`UPDATE "${name}" SET stock=NULL,in_stock=0 WHERE lcsc<>5`)
    }
    db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<1001)
      INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,expired)
      SELECT i, CASE i WHEN 1 THEN 10500 WHEN 2 THEN 0 WHEN 4 THEN 50
        WHEN 5 THEN 15 WHEN 1001 THEN 90 END, ${checked}, 1 FROM ids`)
    const repair = async (sql: string) => {
      if (sql.startsWith("UPDATE")) {
        db.exec(`UPDATE _jlcsearch_live_stock
          SET observed_stock=NULL,checked_at=unixepoch(),expired=0 WHERE lcsc=4`)
      }
      return execute(sql)
    }
    expect(await restoreClearedStock(repair, targets, 1)).toBe(4)
    expect(
      db.query("SELECT stock FROM search_index WHERE lcsc=1001").get(),
    ).toEqual({
      stock: null,
    })
    const interrupted = async (sql: string) => {
      if (sql.startsWith("UPDATE")) throw new Error("interrupted")
      return execute(sql)
    }
    await expect(restoreClearedStock(interrupted, targets, 1)).rejects.toThrow(
      "interrupted",
    )
    expect(await restoreClearedStock(execute, targets, 1)).toBe(1)
    expect(await restoreClearedStock(execute, targets, 1)).toBe(0)
    for (const { name } of targets) {
      expect(
        db
          .query(`SELECT lcsc,stock,in_stock FROM "${name}" ORDER BY lcsc`)
          .all(),
      ).toEqual([
        { lcsc: 1, stock: 10500, in_stock: 1 },
        { lcsc: 2, stock: 0, in_stock: 0 },
        { lcsc: 3, stock: null, in_stock: 0 },
        { lcsc: 4, stock: null, in_stock: 0 },
        { lcsc: 5, stock: 2184, in_stock: 1 },
        { lcsc: 1001, stock: 90, in_stock: 1 },
      ])
    }
    expect(
      db
        .query(
          "SELECT checked_at,expired FROM _jlcsearch_live_stock WHERE lcsc=1",
        )
        .get(),
    ).toEqual({ checked_at: checked, expired: 1 })
  } finally {
    db.close()
  }
})

test("restoration bounds writes and skips tables without an LCSC index", async () => {
  const { db, execute, targets } = await stockDatabase()
  try {
    db.exec(`INSERT INTO _jlcsearch_live_stock(lcsc,observed_stock,checked_at,expired)
      VALUES (1,100,1,1)`)
    for (const name of ["led", "diode", "resistor"]) {
      const index = name === "resistor" ? "" : "PRIMARY KEY"
      db.exec(`CREATE TABLE "${name}" (lcsc INTEGER ${index}, stock INTEGER);
        INSERT INTO "${name}" VALUES(1,NULL)`)
      targets.push({ name, has_in_stock: 0 })
    }
    const steps: string[] = []
    const query = async (sql: string) => {
      if (sql.startsWith("UPDATE")) {
        steps.push("write")
        expect(sql.match(/UPDATE "/g)?.length).toBeLessThanOrEqual(4)
        expect(sql).not.toContain('UPDATE "resistor"')
      }
      return execute(sql)
    }
    const pause = async () => steps.push("pause")
    expect(await restoreClearedStock(query, targets, 1, pause)).toBe(1)
    expect(steps).toEqual(["write", "pause", "write"])
    expect(db.query("SELECT stock FROM diode").get()).toEqual({ stock: 100 })
    expect(db.query("SELECT stock FROM resistor").get()).toEqual({
      stock: null,
    })
  } finally {
    db.close()
  }
})
