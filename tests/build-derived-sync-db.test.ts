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

test("extracts single-polarity BJT and MOSFET columns in parity with 0029 migration and indexes", async () => {
  const { sourcePath, outputPath } = await createSourceDatabase()
  const source = new Database(sourcePath)
  source.exec("DELETE FROM lcsc_components; DELETE FROM jlc_components;")

  const insertJlc = source.prepare(`INSERT INTO jlc_components VALUES (
    ?, unixepoch(), 1, 1, 'Transistors', ?, ?,
    ?, 3, 'Example', ?, ?, unixepoch(), ?, '', ?,
    '1-:0.05', ?
  )`)
  const insertLcsc = source.prepare(`INSERT INTO lcsc_components VALUES (
    ?, unixepoch(), 'Example', ?, NULL, ''
  )`)

  // BJT fixtures
  insertJlc.run(
    20526,
    "Bipolar (BJT)",
    "MMBT3904",
    "SOT-23",
    "base",
    1,
    "-55℃~+150℃ 1 NPN 200mA 40V NPN SOT-23 Bipolar (BJT) ROHS",
    50000,
    '{"Transistor Type":"NPN","Number":"1 NPN","Current Gain (hFE)":"100","Collector Current (Ic)":"200mA","Collector-Emitter Breakdown Voltage (Vceo)":"40V"}',
  )
  insertJlc.run(
    8542,
    "Bipolar (BJT)",
    "SS8550",
    "SOT-23",
    "base",
    0,
    "-55℃~+150℃ 1 PNP 1.5A 25V PNP SOT-23 Bipolar (BJT) ROHS",
    30000,
    '{"Transistor Type":"-","Number":"1 PNP"}',
  )
  insertLcsc.run(8542, '{"type":"PNP"}')
  insertJlc.run(
    510066,
    "Bipolar (BJT)",
    "UMX18NTN",
    "SOT-363",
    "expand",
    0,
    "2 NPN SOT-363 Bipolar (BJT) ROHS",
    1200,
    '{"Transistor Type":"2PCSNPN(Dual)","Number":"2 NPN"}',
  )
  insertJlc.run(
    549475,
    "Bipolar (BJT)",
    "BC847BPN,125",
    "TSSOP-6",
    "expand",
    0,
    "1 NPN + 1 PNP NPN+PNP TSSOP-6 Bipolar (BJT) ROHS",
    4000,
    '{"Transistor Type":"NPN+PNP","Number":"1 NPN + 1 PNP"}',
  )
  insertJlc.run(
    382283,
    "Bipolar (BJT)",
    "KST8050D",
    "SOT-23",
    "expand",
    0,
    "1 NPN 1.5A 25V NPN SOT-23 Bipolar (BJT)",
    900,
    '{"Transistor Type":"PNP","Number":"1 NPN"}',
  )
  insertLcsc.run(382283, '{"type":"NPN"}')
  insertJlc.run(
    7508657,
    "Bipolar (BJT)",
    "PDZ13B-QX",
    "SOT-23",
    "expand",
    0,
    "SOT-23 Bipolar (BJT) ROHS",
    200,
    "{}",
  )

  // MOSFET fixtures
  insertJlc.run(
    8545,
    "MOSFETs",
    "2N7002",
    "SOT-23",
    "base",
    1,
    "-55℃~+150℃ 1 N-channel 60V 115mA N-Channel SOT-23 MOSFETs ROHS",
    90000,
    '{"Type":"1 N-channel","Number":"1 N-channel","Drain Source Voltage (Vdss)":"60V"}',
  )
  insertJlc.run(
    15127,
    "MOSFETs",
    "AO3401A",
    "SOT-23",
    "base",
    1,
    "-55℃~+150℃ 1 P-Channel 30V 4A P-Channel SOT-23 MOSFETs ROHS",
    45000,
    '{"Type":"1 Piece P-Channel","Number":"1 P-Channel","Drain Source Voltage (Vdss)":"30V"}',
  )
  insertJlc.run(
    19190259,
    "MOSFETs",
    "BSP372N",
    "SOT-223",
    "expand",
    0,
    "SOT-223 MOSFETs ROHS",
    1500,
    '{"Type":"1PCSNChannel"}',
  )
  insertJlc.run(
    990001,
    "MOSFETs",
    "DMP2035U",
    "SOT-23",
    "expand",
    0,
    "P-Ch 20V 4A SOT-23 MOSFET ROHS",
    800,
    "{}",
  )
  insertJlc.run(
    20606238,
    "MOSFETs",
    "IRF7343TRPBF",
    "SOP-8",
    "expand",
    0,
    "1 N-Channel + 1 P-Channel SOP-8 MOSFETs ROHS",
    3200,
    '{"Type":"1PCSN-Channel&1PCSP-Channel","Number":"1 N-Channel + 1 P-Channel"}',
  )
  insertJlc.run(
    238706,
    "MOSFETs",
    "SE30P50B",
    "TO-252-2(DPAK)",
    "expand",
    0,
    "1 P-Channel 30V 50A P-Channel TO-252-2(DPAK) MOSFETs ROHS",
    600,
    '{"Type":"1 N-channel","Number":"1 P-Channel"}',
  )
  insertJlc.run(
    18195049,
    "Gate Drivers",
    "UCC27524DR",
    "SOP-8",
    "expand",
    0,
    "Dual Low-Side MOSFET Gate Driver main channel open channel top channel",
    1100,
    '{"Load Type":"IGBT, MOSFET"}',
  )
  source.close()

  await buildDerivedSyncDatabase({
    sourcePath,
    outputPath,
    tableNames: ["bjt_transistor", "mosfet"],
    logger: () => {},
  })

  const output = new Database(outputPath, { readonly: true })
  try {
    const expectedBjts = [
      { lcsc: 8542, transistor_type: "pnp" },
      { lcsc: 20526, transistor_type: "npn" },
      { lcsc: 382283, transistor_type: null },
      { lcsc: 510066, transistor_type: "npn" },
      { lcsc: 549475, transistor_type: null },
      { lcsc: 7508657, transistor_type: null },
    ]
    const expectedMosfets = [
      { lcsc: 8545, channel_type: "n" },
      { lcsc: 15127, channel_type: "p" },
      { lcsc: 238706, channel_type: null },
      { lcsc: 990001, channel_type: "p" },
      { lcsc: 18195049, channel_type: null },
      { lcsc: 19190259, channel_type: "n" },
      { lcsc: 20606238, channel_type: null },
    ]

    expect(
      output
        .query(
          "SELECT lcsc, transistor_type FROM bjt_transistor ORDER BY lcsc ASC",
        )
        .all(),
    ).toEqual(expectedBjts)
    expect(
      output
        .query("SELECT lcsc, channel_type FROM mosfet ORDER BY lcsc ASC")
        .all(),
    ).toEqual(expectedMosfets)

    // Verify 0029_transistor_mosfet_polarity.sql produces identical values and indexes.
    const preMigrationDb = new Database(":memory:")
    try {
      preMigrationDb.exec(`
        CREATE TABLE bjt_transistor (
          lcsc INTEGER PRIMARY KEY,
          mfr TEXT,
          description TEXT,
          stock INTEGER,
          price1 REAL,
          in_stock INTEGER,
          package TEXT,
          current_gain INTEGER,
          collector_current INTEGER,
          collector_emitter_voltage INTEGER,
          transition_frequency INTEGER,
          power_dissipation INTEGER,
          temperature_range TEXT,
          is_basic INTEGER,
          is_preferred INTEGER,
          attributes TEXT
        );
        CREATE TABLE mosfet (
          lcsc INTEGER PRIMARY KEY,
          mfr TEXT,
          description TEXT,
          stock INTEGER,
          price1 REAL,
          in_stock INTEGER,
          package TEXT,
          drain_source_voltage REAL,
          continuous_drain_current REAL,
          gate_threshold_voltage REAL,
          power_dissipation REAL,
          operating_temp_min REAL,
          operating_temp_max REAL,
          mounting_style TEXT,
          is_basic INTEGER,
          is_preferred INTEGER,
          attributes TEXT
        );
      `)
      preMigrationDb.run("ATTACH DATABASE ? AS built", [outputPath])
      preMigrationDb.exec(`
        INSERT INTO bjt_transistor
        SELECT lcsc, mfr, description, stock, price1, in_stock, package,
               current_gain, collector_current, collector_emitter_voltage,
               transition_frequency, power_dissipation, temperature_range,
               is_basic, is_preferred, attributes
        FROM built.bjt_transistor;

        INSERT INTO mosfet
        SELECT lcsc, mfr, description, stock, price1, in_stock, package,
               drain_source_voltage, continuous_drain_current,
               gate_threshold_voltage, power_dissipation, operating_temp_min,
               operating_temp_max, mounting_style, is_basic, is_preferred,
               attributes
        FROM built.mosfet;
      `)
      preMigrationDb.run("DETACH DATABASE built")

      preMigrationDb.exec(
        await Bun.file(
          "cf-proxy/migrations/0029_transistor_mosfet_polarity.sql",
        ).text(),
      )

      expect(
        preMigrationDb
          .query(
            "SELECT lcsc, transistor_type FROM bjt_transistor ORDER BY lcsc ASC",
          )
          .all(),
      ).toEqual(expectedBjts)
      expect(
        preMigrationDb
          .query("SELECT lcsc, channel_type FROM mosfet ORDER BY lcsc ASC")
          .all(),
      ).toEqual(expectedMosfets)

      for (const tableName of ["bjt_transistor", "mosfet"]) {
        const indexSql = `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${tableName}' ORDER BY name`
        expect(preMigrationDb.query(indexSql).all()).toEqual(
          output.query(indexSql).all(),
        )
      }

      const bjtPlan = preMigrationDb
        .query(
          "EXPLAIN QUERY PLAN SELECT * FROM bjt_transistor WHERE package = 'SOT-23' AND transistor_type = 'pnp' ORDER BY stock DESC LIMIT 100",
        )
        .all()
      expect(JSON.stringify(bjtPlan)).toContain(
        "idx_bjt_transistor_package_type_stock",
      )
      expect(JSON.stringify(bjtPlan)).not.toContain("USE TEMP B-TREE")

      const mosfetPlan = preMigrationDb
        .query(
          "EXPLAIN QUERY PLAN SELECT * FROM mosfet WHERE package = 'SOT-23' AND channel_type = 'p' ORDER BY stock DESC LIMIT 100",
        )
        .all()
      expect(JSON.stringify(mosfetPlan)).toContain(
        "idx_mosfet_package_channel_type_stock",
      )
      expect(JSON.stringify(mosfetPlan)).not.toContain("USE TEMP B-TREE")
    } finally {
      preMigrationDb.close()
    }
  } finally {
    output.close()
  }
})
