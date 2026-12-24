import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import type { DB } from "../cf-proxy/src/db/types"
import { queryTable, TABLE_CONFIGS } from "../cf-proxy/src/handlers"
import { searchIndex } from "../cf-proxy/src/search"

test("SQLite package filter matches case/hyphen/underscore variants on fallback", async () => {
  const sqlite = new Database(":memory:")
  sqlite.exec(`
    CREATE TABLE bjt_transistor (
      lcsc INTEGER PRIMARY KEY,
      mfr TEXT,
      package TEXT,
      stock INTEGER
    );
    INSERT INTO bjt_transistor (lcsc, mfr, package, stock) VALUES
      (2149, 'S8050', 'SOT-23', 50000),
      (8592, '2N2222', 'SOT-23', 20000),
      (9999, 'BC847', 'SOD-123', 10000);

    CREATE TABLE search_index (
      lcsc INTEGER PRIMARY KEY,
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
    INSERT INTO search_index VALUES
      (2149, 'S8050', 'SOT-23', 'NPN BJT', 50000, NULL, 0.01, 1, 0, 'Transistors', 'BJT', 's8050 sot-23 npn bjt');
  `)

  const db = new Kysely<DB>({
    dialect: new BunSqliteDialect({ database: sqlite }),
  })
  const cfDb = db as unknown as Parameters<typeof queryTable>[0]

  try {
    for (const pkg of [
      "SOT-23",
      "sot-23",
      "sot23",
      "SOT23",
      "SOT_23",
      " sot-23 ",
    ]) {
      const rows = (await queryTable(
        cfDb,
        "bjt_transistor",
        { package: pkg },
        TABLE_CONFIGS.bjt_transistor,
      )) as Array<{ lcsc: number; package: string }>
      expect(rows.map((r) => r.lcsc)).toEqual([2149, 8592])
    }

    const sodRows = (await queryTable(
      cfDb,
      "bjt_transistor",
      { package: "sod123" },
      TABLE_CONFIGS.bjt_transistor,
    )) as Array<{ lcsc: number; package: string }>
    expect(sodRows.map((r) => r.lcsc)).toEqual([9999])

    const searchRows = await searchIndex(cfDb, { package: "sot23" })
    expect(searchRows.map((r) => r.lcsc)).toEqual([2149])
  } finally {
    await db.destroy()
  }
})
