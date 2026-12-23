import { expect, test } from "bun:test"
import {
  CATEGORY_CRAWL_QUERY,
  STOCK_COVERAGE_QUERY,
  markStaleStock,
} from "../scripts/crawl-live-stock"
import { createStockSyncBatchSql } from "../scripts/generate-stock-sync-sql"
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
