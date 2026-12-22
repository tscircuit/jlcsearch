/// <reference types="vite/client" />
import { expect, it } from "vitest"
import { createLiveStockTables } from "./test-env"
import { renderD1TablePage } from "../src/render"

const path = "/pressure_sensors/list"

it("offers a way to clear pressure filters when no parts match", () => {
  const html = renderD1TablePage(
    path,
    { pressure_sensors: [] },
    { interface: "unknown" },
  )
  expect(html).toContain('name="interface" value="unknown"')
  expect(html).toContain("No pressure sensors match these filters.")
  expect(html).toContain(`href="${path}">Clear filters</a>`)
})

const workerTest = "Bun" in globalThis ? it.skip : it

workerTest(
  "serves matching pressure sensor results in HTML and JSON from D1",
  async () => {
    const { env, SELF } = await import("cloudflare:test")
    await createLiveStockTables(env.DB)
    const { default: migration } = await import(
      "../migrations/0032_pressure_sensor.sql?raw"
    )
    for (const sql of migration.split(";")) {
      if (sql.trim()) await env.DB.prepare(sql).run()
    }
    await env.DB.prepare(`INSERT INTO pressure_sensor
    (lcsc, mfr, package, pressure_range, absolute_accuracy, interface, stock, price1, in_stock, is_basic, is_preferred)
    VALUES
    (1, 'BMP388', 'SMD', '30Kpa~125Kpa', '0.6hpa', 'I2C', 301, 1.25, 1, 0, 1),
    (2, 'Below threshold', 'SMD', '30Kpa~125Kpa', '0.6hpa', 'I2C', 300, 1.20, 1, 0, 1),
    (3, 'Other part', 'LGA', NULL, NULL, 'SPI', 900, 2.5, 1, 1, 0),
    (4, 'Sold out', 'SMD', '30Kpa~125Kpa', NULL, NULL, 0, NULL, 0, 0, 0),
    (5, 'Unknown', 'SMD', NULL, NULL, NULL, NULL, NULL, 0, 0, 0)
  `).run()
    const url = `https://example.com${path}`
    const query = new URLSearchParams({
      package: "SMD",
      pressure_range: "30Kpa~125Kpa",
      absolute_accuracy: "0.6hpa",
      interface: "I2C",
      stock_min: "301",
      in_stock: "true",
      is_basic: "false",
      is_preferred: "true",
    }).toString()
    const response = await SELF.fetch(`${url}?${query}`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/html")
    const html = await response.text()
    expect(html).toContain("<h2>Pressure Sensors</h2>")
    expect(html).toContain('name="pressure_range" value="30Kpa~125Kpa"')
    expect(html).toContain('name="absolute_accuracy" value="0.6hpa"')
    expect(html).toContain('<option value="SPI">')
    expect(html).toContain("BMP388")
    expect(html).not.toContain("Below threshold")
    expect(html).not.toContain("Other part")
    expect(html).toContain(`${path}.json?${query.replaceAll("&", "&amp;")}`)

    const json = await SELF.fetch(`${url}.json?${query}`)
    expect(json.status).toBe(200)
    expect(json.headers.get("content-type")).toContain("application/json")
    expect(await json.json()).toMatchObject({
      pressure_sensors: [
        {
          mfr: "BMP388",
          pressure_range: "30Kpa~125Kpa",
          absolute_accuracy: "0.6hpa",
          interface: "I2C",
          in_stock: true,
          is_basic: false,
          is_preferred: true,
        },
      ],
    })
    const all = await SELF.fetch(`${url}?json=true`)
    expect(await all.json()).toMatchObject({
      pressure_sensors: [
        { lcsc: 3 },
        { lcsc: 1 },
        { lcsc: 2 },
        { lcsc: 4, stock: 0, in_stock: false },
        { lcsc: 5, stock: null, in_stock: null },
      ],
    })
    const soldOut = await SELF.fetch(`${url}.json?in_stock=false`)
    expect(await soldOut.json()).toMatchObject({
      pressure_sensors: [{ lcsc: 4 }],
    })
  },
)
