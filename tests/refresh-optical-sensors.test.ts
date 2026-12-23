import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  fetchOpticalSensors,
  normalizeOpticalSensor,
  mergeOpticalSensors,
} from "../scripts/refresh-optical-sensors"

const source = [{ category: "Sensors", subcategory: "Specialized Sensors" }]
const product = (lcsc = 20612443, overrides: Record<string, unknown> = {}) => ({
  componentTypeEn: "Specialized Sensors",
  componentCode: `C${lcsc}`,
  componentModelEn: "PMW3360DM-T2QU",
  componentSpecificationEn: "DIP-16",
  describe: "Low-power mode DIP-16 Specialized Sensors ROHS",
  stockCount: 0,
  componentLibraryType: "expand",
  preferredComponentFlag: false,
  attributes: [{ attribute_name_en: "Interface", attribute_value_name: "SPI" }],
  componentPrices: [
    { startNumber: 1000, productPrice: 1 },
    { startNumber: 1, productPrice: 2.4873 },
  ],
  ...overrides,
})
const pages = (responses: any[]) => {
  let calls = 0
  return (async (_url: any, init: any) => {
    const query = JSON.parse(init.body)
    expect(query.currentPage).toBe(++calls)
    expect(query.firstSortName).toBe("Sensors")
    expect(query.secondSortName).toBe("Specialized Sensors")
    return Response.json({
      code: 200,
      data: { componentPageInfo: responses[calls - 1] },
    })
  }) as typeof fetch
}

test("imports Mustafa's PMW3360 despite zero stock and a non-optical catalog label", async () => {
  const rows = await fetchOpticalSensors(
    pages([
      {
        total: 3,
        list: [
          product(),
          product(2, {
            componentModelEn: "LDC1612",
            describe: "Inductance-to-Digital Converter",
            stockCount: 10,
          }),
        ],
      },
      { total: 3, list: [product(3, { componentModelEn: "PAW3395DM-T6QU" })] },
    ]),
    source,
  )
  expect(rows.map((row) => row.lcsc)).toEqual([20612443, 3])
  expect(rows[0]).toMatchObject({
    mfr: "PMW3360DM-T2QU",
    stock: 0,
    in_stock: 0,
    price1: 2.4873,
    sensor_type: "Optical Motion",
    package: "DIP-16",
    attributes: '{"Interface":"SPI"}',
  })
})

test("refuses incomplete, duplicate, wrong-category, invalid-stock or empty snapshots", async () => {
  for (const second of [
    { total: 2, list: [] },
    { total: 2, list: [product()] },
    { total: 3, list: [product(2)] },
    { total: 2, list: [product(2, { componentTypeEn: "Resistors" })] },
    { total: 2, list: [product(2, { stockCount: null })] },
  ]) {
    await expect(
      fetchOpticalSensors(
        pages([{ total: 2, list: [product()] }, second]),
        source,
      ),
    ).rejects.toThrow()
  }
  await expect(
    fetchOpticalSensors(pages([{ total: 0, list: [] }]), source),
  ).rejects.toThrow()
  expect(() => normalizeOpticalSensor(product(1, { stockCount: -1 }))).toThrow()
})

test("refreshes stale stock while retaining other upstream types and rolls back invalid merges", () => {
  const db = new Database(":memory:")
  try {
    db.exec(
      "CREATE TABLE component_stock (lcsc INTEGER PRIMARY KEY, stock INTEGER); INSERT INTO component_stock VALUES (20612443, 100)",
    )
    mergeOpticalSensors(db, [
      normalizeOpticalSensor(product())!,
      normalizeOpticalSensor(
        product(2, {
          componentModelEn: "OTHER",
          componentTypeEn: "UV Sensors",
          stockCount: 10,
        }),
      )!,
    ])
    mergeOpticalSensors(db, [
      normalizeOpticalSensor(
        product(3, { componentModelEn: "PAW3395DM-T6QU" }),
      )!,
    ])
    expect(
      db.query("SELECT lcsc, stock FROM optical_sensor ORDER BY lcsc").all(),
    ).toEqual([
      { lcsc: 2, stock: 10 },
      { lcsc: 3, stock: 0 },
      { lcsc: 20612443, stock: 0 },
    ])
    expect(
      db.query("SELECT stock FROM component_stock WHERE lcsc=20612443").get(),
    ).toEqual({ stock: 0 })
    expect(() =>
      mergeOpticalSensors(db, [
        normalizeOpticalSensor(product(4))!,
        normalizeOpticalSensor(product(4))!,
      ]),
    ).toThrow()
    expect(
      db.query("SELECT lcsc FROM optical_sensor WHERE lcsc=4").get(),
    ).toBeNull()
    expect(
      db.query("SELECT lcsc FROM component_stock WHERE lcsc=4").get(),
    ).toBeNull()
    expect(
      db
        .query(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='optical_sensor'",
        )
        .all(),
    ).toHaveLength(5)
    expect(() => mergeOpticalSensors(db, [])).toThrow()
  } finally {
    db.close()
  }
})

test("distinguishes cameras and sensors in the mixed Sensor Modules catalog", () => {
  const module = (lcsc: number, mfr: string) =>
    normalizeOpticalSensor(
      product(lcsc, {
        componentTypeEn: "Sensor Modules",
        componentModelEn: mfr,
        describe: "Sensor Modules ROHS",
      }),
    )
  expect(module(359962, "OV2640 Camera Board")?.sensor_type).toBe(
    "Camera Modules",
  )
  expect(module(3294407, "IMX335LQN-C")?.sensor_type).toBe("Image Sensors")
  expect(module(123, "Environmental Sensor Board")).toBeNull()
})

test("merges live image sensor listings with the same stock and prices as the optical page", () => {
  const db = new Database(":memory:")
  const sensor = normalizeOpticalSensor(
    product(890206, {
      componentTypeEn: "Image Sensors",
      componentModelEn: "AR0144CSSC20SUKA0-CPBR",
      componentSpecificationEn: "ODCSP-69",
      describe: "1280Hx800V CMOS Image Sensor",
      attributes: [
        {
          attribute_name_en: "Features",
          attribute_value_name: "Global shutter",
        },
      ],
      stockCount: 85,
    }),
  )!
  try {
    mergeOpticalSensors(db, [sensor, normalizeOpticalSensor(product())!])
    expect(db.query("SELECT lcsc, stock FROM image_sensor").all()).toEqual([
      { lcsc: 890206, stock: 85 },
    ])
    mergeOpticalSensors(db, [
      {
        ...sensor,
        description: "",
        attributes: "{}",
        stock: 0,
        in_stock: 0,
        price1: 1.99,
      },
    ])
    expect(
      db
        .query(`SELECT lcsc, sensor_type, array_type, resolution, shutter,
      stock, in_stock, price1 FROM image_sensor`)
        .all(),
    ).toEqual([
      {
        lcsc: 890206,
        sensor_type: "CMOS",
        array_type: "Area",
        resolution: "1280x800",
        shutter: "Global",
        stock: 0,
        in_stock: 0,
        price1: 1.99,
      },
    ])
    expect(
      db
        .query(
          "SELECT sensor_type, stock, price1 FROM optical_sensor WHERE lcsc=890206",
        )
        .get(),
    ).toEqual({ sensor_type: "Image Sensors", stock: 0, price1: 1.99 })
    // A positive live reclassification should supersede the archive category.
    mergeOpticalSensors(db, [{ ...sensor, sensor_type: "Optical Motion" }])
    expect(db.query("SELECT lcsc FROM image_sensor").all()).toEqual([])
  } finally {
    db.close()
  }
})

test("moves a reclassified part between categories without keeping stale copies", () => {
  const db = new Database(":memory:")
  const imported = (model: string, pkg: string) =>
    normalizeOpticalSensor(
      product(123, {
        componentTypeEn: "Image Sensors",
        componentModelEn: model,
        componentSpecificationEn: pkg,
        describe: "Image Sensors ROHS",
        stockCount: 4,
      }),
    )!
  const sensor = imported("IMX335LQN-C", "BGA")
  const board = imported("OVM6211-RADA", "BGA")
  try {
    mergeOpticalSensors(db, [sensor])
    mergeOpticalSensors(db, [board])
    expect(db.query("SELECT lcsc FROM image_sensor").all()).toEqual([])
    expect(
      db.query("SELECT lcsc, package, stock, price1 FROM camera").all(),
    ).toEqual([{ lcsc: 123, package: "BGA", stock: 4, price1: 2.4873 }])
    mergeOpticalSensors(db, [sensor])
    expect(db.query("SELECT lcsc FROM camera").all()).toEqual([])
    expect(db.query("SELECT lcsc FROM image_sensor").all()).toEqual([
      { lcsc: 123 },
    ])
    mergeOpticalSensors(db, [imported("X1", "Module")])
    expect(db.query("SELECT lcsc FROM camera").all()).toEqual([{ lcsc: 123 }])
    expect(db.query("SELECT lcsc FROM image_sensor").all()).toEqual([])
  } finally {
    db.close()
  }
})

test("a camera board alone cannot replace the main image sensor catalog", async () => {
  const fetcher = (async (_url: any, init: any) => {
    const list =
      JSON.parse(init.body).secondSortName === "Image Sensors"
        ? []
        : [
            product(359962, {
              componentTypeEn: "Sensor Modules",
              componentModelEn: "OV2640 Camera Board",
            }),
          ]
    return Response.json({
      code: 200,
      data: { componentPageInfo: { total: list.length, list } },
    })
  }) as typeof fetch
  await expect(
    fetchOpticalSensors(
      fetcher,
      [
        { category: "Sensors", subcategory: "Image Sensors" },
        { category: "Sensors", subcategory: "Sensor Modules" },
      ],
      undefined,
      { requireImageSensors: true },
    ),
  ).rejects.toThrow("empty live image sensor")
})

test("accepts optical categories with no live products when other categories are complete", async () => {
  let calls = 0
  const fetcher = (async (_url: any, init: any) => {
    const query = JSON.parse(init.body)
    expect(query.currentPage).toBe(1)
    calls++
    return Response.json({
      code: 200,
      data: {
        componentPageInfo:
          calls === 1
            ? { total: 0, list: null }
            : { total: 1, list: [product()] },
      },
    })
  }) as typeof fetch
  expect(
    await fetchOpticalSensors(fetcher, [
      { category: "Sensors", subcategory: "Color Sensors" },
      ...source,
    ]),
  ).toHaveLength(1)
})
