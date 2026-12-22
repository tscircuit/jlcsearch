import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { refreshHumiditySensors } from "../scripts/refresh-humidity-sensors"

const product = {
  componentTypeEn: "Temperature and Humidity Sensor",
  componentCode: "C12345",
  componentModelEn: "SHT21-TR-1.5KS",
  componentSpecificationEn: "SMD",
  componentLibraryType: "expand",
  preferredComponentFlag: true,
  stockCount: 301,
  attributes: [
    { attribute_name_en: "Humidity", attribute_value_name: "10%RH~90%RH" },
    { attribute_name_en: "Interface", attribute_value_name: "SPI" },
  ],
  componentPrices: [
    { startNumber: 10, productPrice: 1.15 },
    { startNumber: 1, productPrice: 2.5 },
  ],
}

const catalog = (list: unknown[], total = list.length) =>
  (async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    expect(request.firstSortName).toBe("Sensors")
    expect(request.currentPage).toBe(1)
    expect(request.secondSortName).toBe("Temperature and Humidity Sensor")
    const page = { total, list }
    return Response.json({ code: 200, data: { componentPageInfo: page } })
  }) as typeof fetch

test("refreshes humidity sensor prices and zero stock without dropping archive-only parts", async () => {
  const db = new Database(":memory:")
  try {
    await refreshHumiditySensors(
      db,
      catalog([
        product,
        { ...product, componentCode: "C9", componentModelEn: "STTS22HTR" },
      ]),
    )
    expect(
      db.query("SELECT * FROM humidity_sensor WHERE lcsc=12345").get(),
    ).toMatchObject({
      humidity_range: "10%RH~90%RH",
      interface: "SPI",
      stock: 301,
      in_stock: 1,
      is_preferred: 1,
      is_basic: 0,
      price1: 2.5,
    })
    expect(
      db.query("SELECT * FROM humidity_sensor WHERE lcsc=9").get(),
    ).toBeNull()
    db.exec("INSERT INTO humidity_sensor(lcsc,stock) VALUES(42,17),(9,100)")
    await refreshHumiditySensors(
      db,
      catalog([
        {
          ...product,
          stockCount: 0,
          componentSpecificationEn: "-",
          componentPrices: [{ startNumber: 1, productPrice: 1.35 }],
        },
        { ...product, componentCode: "C9", componentModelEn: "STTS22HTR" },
      ]),
    )
    expect(
      db.query("SELECT lcsc FROM humidity_sensor WHERE lcsc=9").get(),
    ).toBeNull()
    expect(
      db
        .query(
          "SELECT stock, in_stock, price1, package FROM humidity_sensor WHERE lcsc=12345",
        )
        .get(),
    ).toEqual({ stock: 0, in_stock: 0, price1: 1.35, package: "SMD" })
    expect(
      db
        .query(
          "SELECT stock, stock_source FROM component_stock WHERE lcsc=12345",
        )
        .get(),
    ).toEqual({ stock: 0, stock_source: "jlcpcb_live" })
    expect(
      db.query("SELECT stock FROM humidity_sensor WHERE lcsc=42").get(),
    ).toEqual({ stock: 17 })
  } finally {
    db.close()
  }
})

test("rejects incomplete, duplicated, wrong-category and invalid humidity inventory before writing", async () => {
  const db = new Database(":memory:")
  try {
    for (const fetcher of [
      catalog([]),
      catalog([product], 2),
      catalog([product, product]),
      catalog([{ ...product, componentTypeEn: "Resistors" }]),
      catalog([{ ...product, stockCount: null }]),
    ])
      await expect(refreshHumiditySensors(db, fetcher)).rejects.toThrow()
    expect(
      db.query("SELECT name FROM sqlite_master WHERE type='table'").all(),
    ).toEqual([])
  } finally {
    db.close()
  }
})
