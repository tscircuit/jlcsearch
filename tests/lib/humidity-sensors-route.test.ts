import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Kysely } from "kysely"
import { BunSqliteDialect } from "kysely-bun-sqlite"
import { getD1Handler, getD1RouteParams } from "../../cf-proxy/src/d1-routes"
import { renderD1TablePage } from "../../cf-proxy/src/render"

const path = "/humidity_sensors/list"
const migration = new URL(
  "../../cf-proxy/migrations/0031_humidity_sensor.sql",
  import.meta.url,
)

test("Humidity Sensors uses catalog metadata and reflects stock changes without a rebuild", async () => {
  const database = new Database(":memory:")
  const db = new Kysely({ dialect: new BunSqliteDialect({ database }) })
  try {
    database.exec(`CREATE TABLE component_catalog (
      lcsc INTEGER PRIMARY KEY, category TEXT, subcategory TEXT, mfr TEXT, package TEXT,
      description TEXT, stock INTEGER, price TEXT, basic INTEGER, preferred INTEGER, extra TEXT
    )`)
    database.exec(await Bun.file(migration).text())
    database.exec(`INSERT INTO component_catalog VALUES
      (1,'Sensors','Temperature And Humidity Sensor','AHT20','SMD','',301,'1-9:1.25,10-:0.9',0,1,
        '{"attributes": {"Humidity": "0%RH~100%RH", "Humidity Tolerance": "±2%RH", "Temperature Range": "-40℃~+125℃", "Interface": "I2C", "Voltage - Supply": "1.65V~3.6V"}}'),
      (2,'Sensors','Humidity, Moisture Sensors','SHT41','LGA','Humidity, Temperature',300,'[{"price":2.5}]',1,0,
        '{"attributes":{"Humidity Range":"-","Interface Type":"SPI"}}'),
      (3,'Sensors','Humidity Sensors/Temperature and Humidity Sensors','no metadata','SMD',NULL,NULL,NULL,0,0,'invalid'),
      (4,'Sensors','Temperature and Humidity Sensor','unrelated','SMD','SO-8 Temperature Sensors ROHS',400,NULL,0,0,NULL),
      (5,'Other','Temperature And Humidity Sensor','unrelated','SMD','',500,NULL,0,0,NULL),
      (6,'Sensors','Temperature And Humidity Sensor','sold out','SMD','',0,NULL,0,0,NULL)`)

    const handler = getD1Handler(path)!
    const list = async (params: Record<string, string> = {}) =>
      (await handler(db as any, params)).data.humidity_sensors
    expect(await list()).toMatchObject([
      {
        lcsc: 1,
        mfr: "AHT20",
        stock: 301,
        in_stock: true,
        is_basic: false,
        is_preferred: true,
        price1: 1.25,
        humidity_range: "0%RH~100%RH",
        humidity_tolerance: "±2%RH",
        temperature_range: "-40℃~+125℃",
        interface: "I2C",
        supply_voltage: "1.65V~3.6V",
      },
      { lcsc: 2, price1: 2.5, interface: "SPI", humidity_range: null },
      { lcsc: 6, stock: 0, in_stock: false },
      { lcsc: 3, stock: null, in_stock: null, humidity_range: null },
    ])
    expect(await list({ in_stock: "false" })).toMatchObject([{ lcsc: 6 }])
    expect(await list({ stock_min: "301" })).toMatchObject([{ lcsc: 1 }])
    const params = {
      package: "SMD",
      humidity_range: "0%RH~100%RH",
      interface: "I2C",
      is_preferred: "true",
    }
    expect(getD1RouteParams(path)).toContain("stock_min")
    const result = await handler(db as any, params)
    expect(result.data.humidity_sensors).toMatchObject([{ lcsc: 1 }])
    expect(result.filterOptions?.humidity_range).toEqual(["0%RH~100%RH"])
    const html = renderD1TablePage(
      path,
      result.data,
      params,
      "https://example.com" + path + "?package=SMD",
      result.filterOptions,
    )
    expect(html).toContain("<h2>Humidity Sensors</h2>")
    expect(html).toContain('name="humidity_range"')
    expect(html).toContain("AHT20")
    expect(html).toContain("/humidity_sensors/list.json?package=SMD")
    database.exec("UPDATE component_catalog SET stock=1000 WHERE lcsc=3")
    expect(await list({ stock_min: "302" })).toMatchObject([
      { lcsc: 3, in_stock: true },
    ])
  } finally {
    await db.destroy()
  }
})
