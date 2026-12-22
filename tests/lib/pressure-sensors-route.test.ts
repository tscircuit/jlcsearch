import { setupLiveStock } from "../fixtures/live-stock"
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import { getD1Handler, getD1RouteParams } from "../../cf-proxy/src/d1-routes"
import { setupDerivedTables } from "lib/db/derivedtables/setup-derived-tables"
import type { DB } from "lib/db/generated/kysely"
import { createStockSyncBatchSql } from "../../scripts/generate-stock-sync-sql"

const path = "/pressure_sensors/list"

test("Pressure Sensors filters derived rows and distinguishes missing stock from zero", async () => {
  const database = new Database(":memory:")
  setupLiveStock(database)
  const db = new Kysely<DB>({ dialect: new BunSqliteDialect({ database }) })
  try {
    database.exec(`CREATE TABLE parts (
      lcsc INTEGER PRIMARY KEY, category TEXT, subcategory TEXT, mfr TEXT, package TEXT,
      description TEXT, stock INTEGER, price TEXT, basic INTEGER, preferred INTEGER, extra TEXT
    )`)
    database.exec(`INSERT INTO parts VALUES
      (1,'Sensors','Pressure Sensors','BMP388','SMD','',301,'1-9:1.25,10-:0.9',0,1,
        '{"attributes": {"Pressure range": "30Kpa~125Kpa", "Absolute Accuracy": "0.6hpa", "The interface type": "I2C", "The Power Supply Voltage": "1.65V~3.6V"}}'),
      (2,'Sensors','Force Sensors','SPL06-001','LGA','LGA-8 Pressure Sensors ROHS',300,'[{"price":2.5}]',1,0,
        '{"attributes":{"Pressure Range":"-","Interface Type":"SPI"}}'),
      (3,'Sensors','Differential Pressure Sensor','no metadata','SMD',NULL,NULL,NULL,0,0,'invalid'),
      (4,'Sensors','Force Sensors','unrelated','SMD','Load cell',400,NULL,0,0,NULL),
      (5,'Other','Pressure Sensors','unrelated','SMD','',500,NULL,0,0,NULL),
      (6,'Sensors','Pressure Sensors','sold out','SMD','',0,NULL,0,0,NULL);
      CREATE TABLE categories AS SELECT lcsc AS id, category, subcategory FROM parts;
      CREATE VIEW components AS SELECT *, lcsc AS category_id FROM parts;
    `)
    await setupDerivedTables({ db, tableNames: ["pressure_sensor"] })

    const handler = getD1Handler(path)!
    // The Worker and the archive builder install separate copies of Kysely.
    const workerDb = db as unknown as Parameters<typeof handler>[0]
    const list = async (params: Record<string, string> = {}) =>
      (await handler(workerDb, params)).data.pressure_sensors
    expect(await list()).toMatchObject([
      {
        lcsc: 1,
        mfr: "BMP388",
        stock: 301,
        in_stock: true,
        is_basic: false,
        is_preferred: true,
        price1: 1.25,
        pressure_range: "30Kpa~125Kpa",
        absolute_accuracy: "0.6hpa",
        interface: "I2C",
        supply_voltage: "1.65V~3.6V",
      },
      { lcsc: 2, price1: 2.5, interface: "SPI", pressure_range: null },
      { lcsc: 6, stock: 0, in_stock: false },
      { lcsc: 3, stock: null, in_stock: null, pressure_range: null },
    ])
    expect(await list({ in_stock: "false" })).toMatchObject([{ lcsc: 6 }])
    expect(await list({ stock_min: "301" })).toMatchObject([{ lcsc: 1 }])
    const params = {
      package: "SMD",
      pressure_range: "30Kpa~125Kpa",
      interface: "I2C",
      is_preferred: "true",
    }
    expect(getD1RouteParams(path)).toContain("stock_min")
    const result = await handler(workerDb, params)
    expect(result.data.pressure_sensors).toMatchObject([{ lcsc: 1 }])
    expect(result.filterOptions?.pressure_range).toEqual(["30Kpa~125Kpa"])
    database.exec(
      createStockSyncBatchSql(
        [
          { lcsc: 3, stock: 1000 },
          { lcsc: 1, stock: null },
        ],
        [{ name: "pressure_sensor", has_in_stock: 1 }],
      ),
    )
    expect(await list({ in_stock: "false" })).toMatchObject([{ lcsc: 6 }])
    expect(await list({ stock_min: "302" })).toMatchObject([
      { lcsc: 3, in_stock: true },
    ])
  } finally {
    await db.destroy()
  }
})
