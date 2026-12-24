import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { extractMinQPrice } from "../lib/util/extract-min-quantity-price"
import { buildDerivedSyncDatabase } from "../scripts/build-derived-sync-db"

const tempDirectories: string[] = []

const createSourceDatabase = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "jlcsearch-source-v2-"))
  tempDirectories.push(directory)
  const sourcePath = path.join(directory, "source.sqlite3")
  const outputPath = path.join(directory, "derived.sqlite3")
  const source = new Database(sourcePath, { create: true })

  source.exec(`
    CREATE TABLE jlc_components (
      lcsc INTEGER PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      present INTEGER NOT NULL,
      sync_seen INTEGER NOT NULL,
      category TEXT NOT NULL,
      subcategory TEXT NOT NULL,
      mfr TEXT NOT NULL,
      package TEXT NOT NULL,
      joints INTEGER NOT NULL,
      manufacturer TEXT NOT NULL,
      library_type TEXT NOT NULL,
      preferred INTEGER NOT NULL,
      last_on_stock INTEGER NOT NULL,
      description TEXT NOT NULL,
      datasheet TEXT NOT NULL,
      stock INTEGER NOT NULL,
      price TEXT NOT NULL,
      attributes TEXT NOT NULL
    );

    CREATE TABLE lcsc_components (
      lcsc INTEGER PRIMARY KEY,
      fetched_at INTEGER NOT NULL,
      manufacturer TEXT NOT NULL,
      attributes TEXT NOT NULL,
      image TEXT,
      url_slug TEXT
    );
  `)

  source
    .query(
      `INSERT INTO jlc_components (
        lcsc, fetched_at, present, sync_seen, category, subcategory, mfr,
        package, joints, manufacturer, library_type, preferred, last_on_stock,
        description, datasheet, stock, price, attributes
      ) VALUES (
        12345, unixepoch(), 1, 1, 'Connectors',
        'HDMI Connectors', 'HDMI-19P', 'SMD', 19, 'Example', 'base', 1,
        unixepoch(), 'HDMI Female 19 Pins horizontal attachment', '', 250,
        '1-9:1.25,10-:0.75',
        '{"Connector Type":"HDMI","Number of Pins":"19"}'
      )`,
    )
    .run()

  source
    .query(
      `INSERT INTO lcsc_components (
        lcsc, fetched_at, manufacturer, attributes, image, url_slug
      ) VALUES (
        12345, unixepoch(), 'Example Inc.',
        '{"Gender":"Female","Mounting Style":"Surface Mount"}',
        'example.jpg', 'hdmi-19p'
      )`,
    )
    .run()
  source.close()

  return { sourcePath, outputPath }
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("buildDerivedSyncDatabase", () => {
  test("imports current and legacy MCU categories before filtering for USB", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec("DELETE FROM lcsc_components; DELETE FROM jlc_components;")
    const insert = source.prepare(`INSERT INTO jlc_components VALUES (
      ?, unixepoch(), 1, 1, 'Embedded Processors & Controllers', ?, ?,
      'LQFP-48', 48, 'Example', 'base', 0, unixepoch(), '', '', 100,
      '1-:1.00', '{}'
    )`)
    const categories = [
      "Microcontrollers (MCU/MPU/SOC)",
      "Microcontroller Units (MCUs/MPUs/SOCs)",
      "MICROCHIP",
      "ST Microelectronics",
      "NXP MCU",
      "CYPRESS",
    ]
    for (const [index, category] of categories.entries()) {
      insert.run(index + 1, category, "STM32F103C8T6")
    }
    insert.run(100, categories[0], "STM32G071CBT6")
    insert.run(101, "USB ICs", "STM32F103C8T6")
    source.exec(`
      INSERT INTO lcsc_components VALUES (1, unixepoch(), ' STMicroelectronics ', '{}', NULL, '');
      UPDATE jlc_components SET manufacturer = '' WHERE lcsc = 100;
    `)
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["microcontroller"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    try {
      expect(
        output
          .query(
            "SELECT lcsc FROM microcontroller WHERE has_usb = 1 ORDER BY lcsc",
          )
          .all(),
      ).toEqual(categories.map((_, index) => ({ lcsc: index + 1 })))
      expect(
        output
          .query("SELECT lcsc FROM microcontroller WHERE has_usb = 0")
          .all(),
      ).toEqual([{ lcsc: 100 }])
      expect(
        output.query("SELECT COUNT(*) AS count FROM microcontroller").get(),
      ).toEqual({ count: 7 })
      expect(
        output
          .query(
            "SELECT manufacturer FROM microcontroller WHERE lcsc IN (1, 2, 100) ORDER BY lcsc",
          )
          .values(),
      ).toEqual([["STMicroelectronics"], ["Example"], [null]])
    } finally {
      output.close()
    }
  })

  test("builds pressure sensors with the same columns and indexes as D1", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      UPDATE jlc_components SET category='Sensors', subcategory='Pressure Sensors',
        mfr='ILPS28QSWTR', description='', attributes='{"Voltage - Supply":"3.3V"}';
      UPDATE lcsc_components SET attributes='{"Interface":"-"}';
      INSERT INTO jlc_components VALUES (2, unixepoch(), 1, 1, 'Sensors',
        'Pressure Sensors', 'NSC9260X-QSSR', 'SMD', 6, '', 'expand', 0, unixepoch(),
        '', '', 1200, '1-:0.5', '{}');
    `)
    source.close()
    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["pressure_sensor"],
      logger: () => {},
    })
    const output = new Database(outputPath, { readonly: true })
    const migrated = new Database(":memory:")
    try {
      expect(output.query("SELECT * FROM pressure_sensor").all()).toMatchObject(
        [
          {
            mfr: "ILPS28QSWTR",
            stock: 250,
            price1: 1.25,
            is_preferred: 1,
            pressure_range: "26Kpa~4.06bar",
            interface: "I2C、I3C",
            supply_voltage: "3.3V",
          },
        ],
      )
      migrated.exec(
        await Bun.file("cf-proxy/migrations/0032_pressure_sensor.sql").text(),
      )
      for (const query of [
        "SELECT name, upper(type), pk FROM pragma_table_info('pressure_sensor') ORDER BY cid",
        "SELECT name FROM pragma_index_list('pressure_sensor') ORDER BY name",
      ])
        expect(migrated.query(query).all()).toEqual(output.query(query).all())
    } finally {
      migrated.close()
      output.close()
    }
  })

  test("builds the buzzer table with stock, assembly flags, attributes, and indexes", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      UPDATE jlc_components SET category = 'Audio Products/Micromotors',
        subcategory = 'Buzzers', mfr = 'MLT-8530', package = 'SMD',
        description = '', attributes = '{"Type":"Passive"}';
      UPDATE lcsc_components SET attributes = '{"Rated Voltage":"3V"}';
    `)
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["buzzer"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    try {
      const row = output.query("SELECT * FROM buzzer").get() as Record<
        string,
        unknown
      >
      expect(row).toMatchObject({
        lcsc: 12345,
        mfr: "MLT-8530",
        package: "SMD",
        description: "",
        stock: 250,
        price1: 1.25,
        in_stock: 1,
        is_basic: 1,
        is_preferred: 1,
      })
      expect(JSON.parse(row.attributes as string)).toEqual({
        Type: "Passive",
        "Rated Voltage": "3V",
      })
      const expectedIndexes = output
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'buzzer' ORDER BY name",
        )
        .all()
      expect(expectedIndexes).toEqual([
        { name: "idx_buzzer_package_stock" },
        { name: "idx_buzzer_stock" },
      ])

      // The D1 migration must create the same columns and indexes as the importer.
      const migrated = new Database(":memory:")
      try {
        migrated.exec(
          await Bun.file("cf-proxy/migrations/0023_buzzer.sql").text(),
        )
        const schemaQuery =
          "SELECT name, upper(type) AS type, pk FROM pragma_table_info('buzzer') ORDER BY cid"
        expect(migrated.query(schemaQuery).all()).toEqual(
          output.query(schemaQuery).all(),
        )
        expect(
          migrated
            .query(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'buzzer' ORDER BY name",
            )
            .all(),
        ).toEqual(expectedIndexes)
      } finally {
        migrated.close()
      }
    } finally {
      output.close()
    }
  })

  test("converts source-db-v2 rows into a populated HDMI derived table", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["hdmi_port"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    const row = output
      .query(
        `SELECT
          lcsc, price1, number_of_pins, gender, mounting_style,
          is_basic, is_preferred
        FROM hdmi_port`,
      )
      .get() as Record<string, unknown>

    expect(row).toEqual({
      lcsc: 12345,
      price1: 1.25,
      number_of_pins: 19,
      gender: "Female",
      mounting_style: "Surface Mount",
      is_basic: 1,
      is_preferred: 1,
    })
    output.close()
  })

  test("builds separate cameras and image sensors with matching D1 schemas", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      UPDATE jlc_components SET category = 'Sensors', subcategory = 'Image Sensors',
        mfr = 'AR0144CSSC20SUKA0-CPBR', package = 'ODCSP-69', description = '',
        attributes = '{"Sensor Type":"CMOS Image Sensor","Active Pixel Array":"1280Hx800V"}';
      UPDATE lcsc_components SET attributes = '{"Features":"Global shutter"}';
      INSERT INTO jlc_components VALUES (2, unixepoch(), 1, 1, 'Sensors',
        'Ambient Light Sensors', 'BH1750FVI', 'SMD', 6, '', 'expand', 0,
        unixepoch(), 'Ambient light sensor for cameras', '', 1200, '1-:0.5', '{}');
      INSERT INTO jlc_components VALUES (359962, unixepoch(), 1, 1, 'Sensors',
        'Sensor Modules', 'OV2640 Camera Board', '-', 0, '', 'expand', 0,
        unixepoch(), 'Sensor Modules ROHS', '', 0, '', '{}');
    `)
    source.close()
    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["camera", "image_sensor"],
      logger: () => {},
    })
    const output = new Database(outputPath, { readonly: true })
    const migrated = new Database(":memory:")
    try {
      const read = (table: "camera" | "image_sensor") =>
        output
          .query(`SELECT mfr, package, sensor_type, array_type, resolution, shutter,
        stock, price1, is_preferred FROM ${table} ORDER BY lcsc`)
          .all()
      expect(read("image_sensor")).toEqual([
        {
          mfr: "AR0144CSSC20SUKA0-CPBR",
          package: "ODCSP-69",
          sensor_type: "CMOS",
          array_type: "Area",
          resolution: "1280x800",
          shutter: "Global",
          stock: 250,
          price1: 1.25,
          is_preferred: 1,
        },
      ])
      expect(read("camera")).toEqual([
        {
          mfr: "OV2640 Camera Board",
          package: "Module",
          sensor_type: "CMOS",
          array_type: "Area",
          resolution: "1632x1220",
          shutter: null,
          stock: 0,
          price1: null,
          is_preferred: 0,
        },
      ])
      migrated.exec(
        await Bun.file(
          "cf-proxy/migrations/0030_cameras_and_image_sensors.sql",
        ).text(),
      )
      for (const table of ["camera", "image_sensor"]) {
        for (const query of [
          `SELECT name, upper(type), pk FROM pragma_table_info('${table}') ORDER BY cid`,
          `SELECT name FROM pragma_index_list('${table}') ORDER BY name`,
        ]) {
          expect(migrated.query(query).all()).toEqual(output.query(query).all())
        }
      }
    } finally {
      migrated.close()
      output.close()
    }
  })

  test("builds optical navigation sensors from mixed source-db-v2 categories", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      DELETE FROM lcsc_components;
      UPDATE jlc_components SET
        category = 'Sensors', subcategory = 'Specialized Sensors',
        mfr = 'PAW3220LU-TJDU', manufacturer = 'PixArt',
        package = 'DIP-8', description = '', attributes = '{}';
    `)
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["optical_sensor"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    try {
      expect(
        output
          .query(`SELECT mfr, package, sensor_type, stock,
        price1, is_basic, is_preferred FROM optical_sensor`)
          .get(),
      ).toEqual({
        mfr: "PAW3220LU-TJDU",
        package: "DIP-8",
        sensor_type: "Optical Motion",
        stock: 250,
        price1: 1.25,
        is_basic: 1,
        is_preferred: 1,
      })
    } finally {
      output.close()
    }
  })

  test("builds humidity sensors with the same columns and indexes as D1", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      UPDATE jlc_components SET category='Sensors', subcategory='Temperature and Humidity Sensor',
        mfr='SHT21-TR-1.5KS', description='', attributes='{"Voltage - Supply":"3.3V"}';
      UPDATE lcsc_components SET attributes='{"Interface":"-"}';
      INSERT INTO jlc_components VALUES (2, unixepoch(), 1, 1, 'Sensors',
        'Temperature and Humidity Sensor', 'FT18B20', 'SMD', 6, '', 'expand', 0, unixepoch(),
        '', '', 1200, '1-:0.5', '{}');
    `)
    source.close()
    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["humidity_sensor"],
      logger: () => {},
    })
    const output = new Database(outputPath, { readonly: true })
    const migrated = new Database(":memory:")
    try {
      expect(output.query("SELECT * FROM humidity_sensor").all()).toMatchObject(
        [
          {
            mfr: "SHT21-TR-1.5KS",
            stock: 250,
            price1: 1.25,
            is_preferred: 1,
            humidity_range: "0%RH~100%RH",
            interface: "I2C",
            supply_voltage: "3.3V",
          },
        ],
      )
      migrated.exec(
        await Bun.file("cf-proxy/migrations/0031_humidity_sensor.sql").text(),
      )
      for (const query of [
        "SELECT name, upper(type), pk FROM pragma_table_info('humidity_sensor') ORDER BY cid",
        "SELECT name FROM pragma_index_list('humidity_sensor') ORDER BY name",
      ])
        expect(migrated.query(query).all()).toEqual(output.query(query).all())
    } finally {
      migrated.close()
      output.close()
    }
  })

  test("uses JLC manufacturer metadata for NPU chips missing from LCSC", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source
      .query(
        `INSERT INTO jlc_components (
          lcsc, fetched_at, present, sync_seen, category, subcategory, mfr,
          package, joints, manufacturer, library_type, preferred, last_on_stock,
          description, datasheet, stock, price, attributes
        ) VALUES (
          67890, unixepoch(), 1, 1, 'Embedded Processors & Controllers',
          'Microcontrollers (MCU/MPU/SOC)', 'MIMX9352CVVXMAC', 'VFBGA-396',
          396, 'NXP', 'expand', 0, unixepoch(),
          '64 Bit Microcontrollers (MCU/MPU/SOC)', '', 0, '1-:35.00', '{}'
        )`,
      )
      .run()
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["npu_chip"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    expect(
      output
        .query(
          "SELECT manufacturer, chip_family, npu_name FROM npu_chip WHERE lcsc = 67890",
        )
        .get(),
    ).toEqual({
      manufacturer: "NXP",
      chip_family: "NXP i.MX 93",
      npu_name: "Arm Ethos-U65",
    })
    output.close()
  })

  test("builds Linux-capable processors from source-db-v2 manufacturer metadata", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source.exec(`
      DELETE FROM lcsc_components;
      UPDATE jlc_components SET
        category = 'Embedded Processors & Controllers',
        subcategory = 'Microcontrollers (MCU/MPU/SOC)',
        mfr = 'STM32MP157AAC3', manufacturer = 'STMicroelectronics',
        package = 'LFBGA-361', description = 'Arm Cortex-A7 microprocessor',
        attributes = '{}';
    `)
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["linux_capable_processor"],
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    try {
      expect(
        output
          .query(
            `SELECT mfr, manufacturer, architecture, package, stock,
              price1, is_basic, is_preferred FROM linux_capable_processor`,
          )
          .get(),
      ).toEqual({
        mfr: "STM32MP157AAC3",
        manufacturer: "STMicroelectronics",
        architecture: "ARM32",
        package: "LFBGA-361",
        stock: 250,
        price1: 1.25,
        is_basic: 1,
        is_preferred: 1,
      })
    } finally {
      output.close()
    }
  })

  test("rejects unknown derived tables", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()

    expect(
      buildDerivedSyncDatabase({
        sourcePath,
        outputPath,
        tableNames: ["not_a_table"],
        logger: () => {},
      }),
    ).rejects.toThrow("Unknown derived table: not_a_table")
  })

  test("materializes a component catalog from source-db-v2", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: ["hdmi_port"],
      includeComponentCatalog: true,
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    const row = output
      .query(
        `SELECT
          lcsc, mfr, category, subcategory, basic, preferred, stock,
          json_extract(extra, '$.manufacturer.name') AS manufacturer,
          json_extract(extra, '$.mpn') AS mpn,
          json_extract(extra, '$.attributes.Gender') AS gender
        FROM component_catalog`,
      )
      .get() as Record<string, unknown>

    expect(row).toEqual({
      lcsc: 12345,
      mfr: "HDMI-19P",
      category: "Connectors",
      subcategory: "HDMI Connectors",
      basic: 1,
      preferred: 1,
      stock: 250,
      manufacturer: "Example Inc.",
      mpn: "HDMI-19P",
      gender: "Female",
    })
    output.close()
  })

  test("prepares stock and prices without carrying old prices for removed parts", async () => {
    const { sourcePath, outputPath } = await createSourceDatabase()
    const source = new Database(sourcePath)
    source
      .query(
        `INSERT INTO jlc_components (
          lcsc, fetched_at, present, sync_seen, category, subcategory, mfr,
          package, joints, manufacturer, library_type, preferred, last_on_stock,
          description, datasheet, stock, price, attributes
        ) VALUES (
          54321, unixepoch(), 0, 1, 'Connectors',
          'HDMI Connectors', 'REMOVED', 'SMD', 19, 'Example', 'base', 0,
          unixepoch(), 'No longer listed', '', 125, '1-:1.00', '{}'
        )`,
      )
      .run()
    source.close()

    await buildDerivedSyncDatabase({
      sourcePath,
      outputPath,
      tableNames: [],
      includeStockSnapshot: true,
      logger: () => {},
    })

    const output = new Database(outputPath, { readonly: true })
    expect(
      output
        .query("SELECT lcsc, stock, price FROM component_stock ORDER BY lcsc")
        .all(),
    ).toEqual([
      { lcsc: 12345, stock: 250, price: "1-9:1.25,10-:0.75" },
      { lcsc: 54321, stock: 0, price: null },
    ])
    expect(
      output
        .query(
          "SELECT name FROM sqlite_master WHERE name IN ('hdmi_port', 'component_catalog', 'search_index')",
        )
        .all(),
    ).toEqual([])
    output.close()
  })
})

test("recovery restores metadata with unknown stock while preserving current stock and explicit removals", async () => {
  const current = await createSourceDatabase()
  const backup = await createSourceDatabase()
  const source = new Database(current.sourcePath)
  source.exec(
    "UPDATE jlc_components SET stock=7; INSERT INTO jlc_components SELECT 54321, fetched_at, 0, sync_seen, category, subcategory, mfr, package, joints, manufacturer, library_type, preferred, last_on_stock, description, datasheet, 99, price, attributes FROM jlc_components WHERE lcsc=12345",
  )
  source.close()
  const recovery = new Database(backup.sourcePath)
  recovery.exec(
    "INSERT INTO jlc_components SELECT 99999, fetched_at, present, sync_seen, category, subcategory, mfr, package, joints, manufacturer, library_type, preferred, last_on_stock, description, datasheet, stock, price, attributes FROM jlc_components WHERE lcsc=12345; INSERT INTO jlc_components SELECT 54321, fetched_at, present, sync_seen, category, subcategory, mfr, package, joints, manufacturer, library_type, preferred, last_on_stock, description, datasheet, stock, price, attributes FROM jlc_components WHERE lcsc=12345",
  )
  recovery.exec(
    "UPDATE lcsc_components SET manufacturer='Older Manufacturer', attributes='{\"Gender\":\"Older\"}'; INSERT INTO lcsc_components SELECT 99999,fetched_at,'Recovered Manufacturer','{\"Gender\":\"Female\"}',image,url_slug FROM lcsc_components WHERE lcsc=12345",
  )
  recovery.close()
  await buildDerivedSyncDatabase({
    sourcePath: current.sourcePath,
    outputPath: current.outputPath,
    recoveryPath: backup.sourcePath,
    tableNames: ["hdmi_port"],
    includeComponentCatalog: true,
    includeStockSnapshot: true,
    logger: () => {},
  })
  const output = new Database(current.outputPath)
  try {
    expect(
      output
        .query(
          "SELECT stock_source, stock_checked_at FROM component_stock WHERE lcsc=99999",
        )
        .get(),
    ).toEqual({ stock_source: "recovery_metadata", stock_checked_at: null })
    expect(
      output.query("SELECT in_stock FROM hdmi_port WHERE lcsc=99999").get(),
    ).toEqual({ in_stock: 0 })
    const catalogExtras = output
      .query<{ lcsc: number; extra: string }, []>(
        "SELECT lcsc, extra FROM component_catalog ORDER BY lcsc",
      )
      .all()
    expect(JSON.parse(catalogExtras[0].extra).manufacturer.name).toBe(
      "Example Inc.",
    )
    expect(JSON.parse(catalogExtras[1].extra).manufacturer.name).toBe(
      "Recovered Manufacturer",
    )
    expect(JSON.parse(catalogExtras[1].extra).attributes.Gender).toBe("Female")
    expect(
      output
        .query("SELECT lcsc, stock FROM component_catalog ORDER BY lcsc")
        .all(),
    ).toEqual([
      { lcsc: 12345, stock: 7 },
      { lcsc: 99999, stock: null },
    ])
    expect(
      output
        .query("SELECT lcsc, stock FROM component_stock ORDER BY lcsc")
        .all(),
    ).toEqual([
      { lcsc: 12345, stock: 7 },
      { lcsc: 54321, stock: 0 },
      { lcsc: 99999, stock: null },
    ])
    expect(
      output.query("SELECT lcsc, stock FROM hdmi_port ORDER BY lcsc").all(),
    ).toEqual([
      { lcsc: 12345, stock: 7 },
      { lcsc: 99999, stock: null },
    ])
  } finally {
    output.close()
  }
})

describe("extractMinQPrice", () => {
  test("reads source-db-v2 price CSV", () => {
    expect(extractMinQPrice("10-:0.75,1-9:1.25")).toBe(1.25)
  })

  test("sorts unsorted JSON price tiers by qFrom", () => {
    expect(
      extractMinQPrice(
        JSON.stringify([
          { qFrom: 10, qTo: null, price: 0.75 },
          { qFrom: 1, qTo: 9, price: 1.25 },
        ]),
      ),
    ).toBe(1.25)
  })

  test("skips null or malformed JSON tiers and returns null when none are valid", () => {
    expect(
      extractMinQPrice(
        JSON.stringify([
          { qFrom: 1, qTo: 9, price: null },
          { qFrom: 10, qTo: null, price: 0.75 },
        ]),
      ),
    ).toBe(0.75)
    expect(extractMinQPrice("[]")).toBeNull()
    expect(extractMinQPrice(JSON.stringify([{ qFrom: 1 }]))).toBeNull()
    expect(extractMinQPrice("0.75")).toBe(0.75)
  })
})

test("refuses to overwrite the recovery source before touching either database", async () => {
  const current = await createSourceDatabase()
  const backup = await createSourceDatabase()
  await expect(
    buildDerivedSyncDatabase({
      sourcePath: current.sourcePath,
      outputPath: backup.sourcePath,
      recoveryPath: backup.sourcePath,
      tableNames: ["hdmi_port"],
    }),
  ).rejects.toThrow("differ from the output")
  const source = new Database(backup.sourcePath, { readonly: true })
  try {
    expect(
      source.query("SELECT stock FROM jlc_components WHERE lcsc=12345").get(),
    ).toEqual({ stock: 250 })
  } finally {
    source.close()
  }
})

test("repairs RK3576 source identity for catalog, MCU, Linux and NPU tables without changing stock", async () => {
  const { sourcePath, outputPath } = await createSourceDatabase()
  const source = new Database(sourcePath)
  source.exec(`DELETE FROM lcsc_components;
    UPDATE jlc_components SET lcsc=42388007, mfr='RK3576',
      category='Others', subcategory='Others', manufacturer='',
      package='FCCSP-698L(16.1x17.2)',
      description='FCCSP-698L(16.1x17.2) Microcontrollers (MCU/MPU/SOC) ROHS',
      attributes='{"CPU Maximum Speed":"2.2GHz"}', stock=0;`)
  source.close()
  await buildDerivedSyncDatabase({
    sourcePath,
    outputPath,
    tableNames: ["microcontroller", "linux_capable_processor", "npu_chip"],
    includeComponentCatalog: true,
    includeStockSnapshot: true,
    logger: () => {},
  })
  const output = new Database(outputPath)
  try {
    for (const table of [
      "component_catalog",
      "microcontroller",
      "linux_capable_processor",
      "npu_chip",
    ]) {
      expect(output.query(`SELECT lcsc, stock FROM ${table}`).all()).toEqual([
        { lcsc: 42388007, stock: 0 },
      ])
    }
    expect(
      output
        .query(
          `SELECT category, subcategory, json_extract(extra,'$.manufacturer.name') AS manufacturer FROM component_catalog`,
        )
        .get(),
    ).toEqual({
      category: "Embedded Processors & Controllers",
      subcategory: "Microcontrollers (MCU/MPU/SOC)",
      manufacturer: "Rockchip",
    })
    expect(
      output
        .query("SELECT manufacturer, chip_family FROM linux_capable_processor")
        .get(),
    ).toEqual({ manufacturer: "Rockchip", chip_family: "Rockchip RK3576" })
  } finally {
    output.close()
  }
  const original = new Database(sourcePath, { readonly: true })
  expect(
    original.query("SELECT category, manufacturer FROM jlc_components").get(),
  ).toEqual({ category: "Others", manufacturer: "" })
  original.close()
})
