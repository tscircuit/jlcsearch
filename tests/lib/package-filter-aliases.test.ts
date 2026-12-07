import { expect, test } from "bun:test"
import { getD1Handler } from "../../cf-proxy/src/d1-routes"
import { openDatabase } from "../fixtures/value-lookup-indexes"

test("package aliases preserve the pin-count suffix and the stock order", async () => {
  const { sqlite, db } = openDatabase()
  try {
    sqlite.exec(`
      CREATE TABLE bjt_transistor (package TEXT, stock INTEGER);
      INSERT INTO bjt_transistor VALUES
        ('SOT-23', 10), ('SOT23', 4), ('sOt_23', 7),
        ('SOT-23-5', 8), ('SOT23-5', 6), ('SOT-235', 9), (NULL, 2);
    `)
    const search = getD1Handler("/bjt_transistors/list", {
      includeFilterOptions: false,
    })!.bind(null, db as never)
    for (const value of ["SOT-23", "sot23", "SOT23", "sot-23", " sot_23 "]) {
      const { data } = await search({ package: value })
      expect(data.bjt_transistors).toEqual([
        { package: "SOT-23", stock: 10 },
        { package: "sOt_23", stock: 7 },
        { package: "SOT23", stock: 4 },
      ])
    }
    const { data } = await search({ package: "sot23-5" })
    expect(data.bjt_transistors).toEqual([
      { package: "SOT-23-5", stock: 8 },
      { package: "SOT23-5", stock: 6 },
    ])
  } finally {
    await db.destroy()
  }
})

test("SOD aliases combine with an exact diode type and leave other packages alone", async () => {
  const { sqlite, db } = openDatabase()
  try {
    sqlite.exec(`
      CREATE TABLE diode (package TEXT, diode_type TEXT, stock INTEGER);
      INSERT INTO diode VALUES
        ('SOD-123FL', 'Schottky', 2), ('SOD123FL', 'Zener', 3),
        ('SOD-123', 'Schottky', 4), ('SMA(DO-214AC)', 'Schottky', 5);
    `)
    const search = getD1Handler("/diodes/list", {
      includeFilterOptions: false,
    })!.bind(null, db as never)
    const { data } = await search({
      package: "sod_123fl",
      diode_type: "Schottky",
    })
    expect(data.diodes).toEqual([
      { package: "SOD-123FL", diode_type: "Schottky", stock: 2 },
    ])
    expect(
      (await search({ package: "sod123fl", diode_type: "schottky" })).data
        .diodes,
    ).toEqual([])
    expect((await search({ package: "SMA" })).data.diodes).toEqual([])
    expect(
      (await search({ package: "SMA(DO-214AC)" })).data.diodes,
    ).toHaveLength(1)
  } finally {
    await db.destroy()
  }
})
