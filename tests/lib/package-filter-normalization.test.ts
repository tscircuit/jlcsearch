import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import { getD1Handler } from "../../cf-proxy/src/d1-routes"
import { normalizePackageFilterValue } from "../../cf-proxy/src/handlers"

test("package filter matches normalized footprinter and JLC spellings across category endpoints", async () => {
  const sqlite = new Database(":memory:")
  sqlite.exec(`
    CREATE TABLE bjt_transistor (
      lcsc INTEGER PRIMARY KEY,
      mfr TEXT,
      package TEXT,
      description TEXT,
      stock INTEGER,
      price1 REAL
    );
    CREATE TABLE diode (
      lcsc INTEGER PRIMARY KEY,
      mfr TEXT,
      package TEXT,
      diode_type TEXT,
      description TEXT,
      stock INTEGER,
      price1 REAL
    );

    INSERT INTO bjt_transistor (lcsc, mfr, package, description, stock, price1)
    VALUES
      (1001, 'S8050', 'SOT-23', 'NPN BJT', 500, 0.01),
      (1002, 'MMBT3904', 'SOT-23', 'NPN BJT', 300, 0.02),
      (1003, '2N7002_LIT', 'SOT23', 'Literal SOT23 row', 10, 0.03),
      (1004, 'BAV99_5P', 'SOT-23-5', '5-pin package', 400, 0.04),
      (1005, 'S123_PART', 'SOD-123', 'Other package', 250, 0.05);

    INSERT INTO diode (lcsc, mfr, package, diode_type, description, stock, price1)
    VALUES
      (2001, 'BAT54S', 'SOT-23', 'Schottky', 'Schottky diode', 1000, 0.02),
      (2002, 'SS34', 'SMA', 'Schottky', 'SMA Schottky diode', 800, 0.03);
  `)

  const db = new Kysely<any>({
    dialect: new BunSqliteDialect({ database: sqlite }),
  })

  try {
    expect(normalizePackageFilterValue(" sot_23- ")).toBe("sot23")

    const bjtHandler = getD1Handler("/bjt_transistors/list", {
      includeFilterOptions: false,
    })
    expect(bjtHandler).not.toBeNull()

    for (const packageParam of [
      "SOT-23",
      "sot-23",
      "sot23",
      "SOT23",
      " sot_23 ",
    ]) {
      const result = await bjtHandler!(db as never, { package: packageParam })
      const rows = result.data.bjt_transistors as Array<{
        lcsc: number
        package: string
        stock: number
      }>
      expect(rows.map((row) => row.lcsc)).toEqual([1001, 1002, 1003])
      expect(rows.map((row) => row.stock)).toEqual([500, 300, 10])
    }

    const diodeHandler = getD1Handler("/diodes/list", {
      includeFilterOptions: false,
    })
    expect(diodeHandler).not.toBeNull()

    const diodeMatched = await diodeHandler!(db as never, {
      package: "sot23",
      diode_type: "Schottky",
    })
    expect(
      (diodeMatched.data.diodes as Array<{ lcsc: number }>).map((r) => r.lcsc),
    ).toEqual([2001])

    const diodeCaseMismatch = await diodeHandler!(db as never, {
      package: "sot23",
      diode_type: "schottky",
    })
    expect(diodeCaseMismatch.data.diodes).toEqual([])
  } finally {
    await db.destroy()
  }
})
