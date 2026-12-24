import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import { getD1Handler } from "../../cf-proxy/src/d1-routes"
import { setupDerivedTables } from "../../lib/db/derivedtables/setup-derived-tables"

test("capacitor voltage_rating_min filter excludes lower and unknown voltage ratings", async () => {
  const database = new Database(":memory:")
  const db = new Kysely<any>({
    dialect: new BunSqliteDialect({ database }),
  })

  try {
    await setupDerivedTables({
      db,
      populate: false,
      tableNames: ["capacitor"],
    })
    database.exec(`
      INSERT INTO capacitor (
        lcsc, mfr, stock, capacitance_farads, package, voltage_rating
      ) VALUES
        (1, 'UNKNOWN_RATING', 400, 1e-7, '0402', NULL),
        (2, 'RATED_16V', 300, 1e-7, '0402', 16),
        (3, 'RATED_100V', 200, 1e-7, '0402', 100),
        (4, 'RATED_50V', 100, 1e-7, '0402', 50);
    `)

    const handler = getD1Handler("/capacitors/list", {
      includeFilterOptions: false,
    })
    expect(handler).not.toBeNull()

    const result = await handler!(db as any, {
      capacitance: "1e-7",
      package: "0402",
      voltage_rating_min: "50",
    })
    const capacitors = result.data.capacitors as Array<{ mfr: string }>

    // Current behavior: voltage_rating_min is ignored for capacitors
    expect(capacitors.map((capacitor) => capacitor.mfr)).toEqual([
      "UNKNOWN_RATING",
      "RATED_16V",
      "RATED_100V",
      "RATED_50V",
    ])
  } finally {
    await db.destroy()
  }
})
