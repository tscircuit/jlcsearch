/// <reference types="vite/client" />
import { expect, it } from "vitest"
import { renderD1TablePage } from "../src/render"

const path = "/image_sensors/list"

for (const category of ["cameras", "image_sensors"]) {
  it(`offers a way to clear ${category} filters when no parts match`, () => {
    const path = `/${category}/list`
    const html = renderD1TablePage(
      path,
      { [category]: [] },
      { resolution: "1x1" },
    )
    expect(html).toContain('name="resolution" value="1x1"')
    expect(html).toContain(
      `No ${category.replace("_", " ")} match these filters.`,
    )
    expect(html).toContain(`href="${path}">Clear filters</a>`)
  })
}

// This test exercises the migration, D1 queries and Worker together.
const workerTest = "Bun" in globalThis ? it.skip : it

workerTest(
  "keeps camera and image sensor listings, filters and suggestions separate in HTML and JSON",
  async () => {
    const { env, SELF } = await import("cloudflare:test")
    const { default: migration } = await import(
      "../migrations/0030_cameras_and_image_sensors.sql?raw"
    )
    for (const sql of migration.split(";")) {
      if (sql.trim()) await env.DB.prepare(sql).run()
    }
    await env.DB.prepare(`INSERT INTO image_sensor
    (lcsc, mfr, package, sensor_type, array_type, resolution, shutter, stock, price1, in_stock, is_basic, is_preferred)
    VALUES
    (1, 'AR0144', 'ODCSP-69', 'CMOS', 'Area', '1280x800', 'Global', 85, 20.72, 1, 0, 1),
    (2, 'TCD1254', 'QFN-16', 'CCD', 'Linear', '2500x1', NULL, 990, 11.73, 1, 0, 0),
    (3, 'IMX', 'ODCSP-69', 'CMOS', 'Area', '1280x800', 'Global', 0, 2.95, 0, 0, 1),
    (4, 'S13131', 'SMD', 'CMOS', 'Linear', '1536x1', NULL, 1200, 5.80, 1, 0, 0),
    (6, 'Unknown', '', NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0)
  `).run()
    await env.DB.prepare(`INSERT INTO camera
    (lcsc, mfr, package, sensor_type, array_type, resolution, shutter, stock, price1, in_stock, is_basic, is_preferred)
    VALUES
    (5, 'LCKFB-GC2093', 'Module', 'CMOS', 'Area', '1920x1080', 'Rolling', 84, 7.15, 1, 0, 0),
    (7, 'OVM6211-RADA', 'BGA', 'CMOS', 'Area', NULL, 'Global', 0, 2.48, 0, 0, 0)
  `).run()
    const url = `https://example.com${path}`
    const query =
      "sensor_type=CMOS&array_type=Area&resolution=1280x800&shutter=Global&package=ODCSP-69&in_stock=true&is_basic=false&is_preferred=true"
    const response = await SELF.fetch(`${url}?${query}`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/html")
    const html = await response.text()
    expect(html).toContain("<h2>Image Sensors</h2>")
    expect(html).toContain('name="sensor_type" value="CMOS"')
    expect(html).toContain('name="array_type" value="Area"')
    expect(html).toContain('<option value="Linear">')
    expect(html).toContain('<option value="CCD">')
    expect(html).toContain('name="resolution" value="1280x800"')
    expect(html).toContain('name="shutter" value="Global"')
    expect(html).toContain("AR0144")
    expect(html).not.toContain("TCD1254")
    expect(html).not.toContain("IMX")
    expect(html).toContain(`${path}.json?${query.replaceAll("&", "&amp;")}`)

    const json = await SELF.fetch(`${url}.json?${query}`)
    expect(json.status).toBe(200)
    expect(json.headers.get("content-type")).toContain("application/json")
    expect(await json.json()).toMatchObject({
      image_sensors: [
        {
          mfr: "AR0144",
          sensor_type: "CMOS",
          array_type: "Area",
          resolution: "1280x800",
          shutter: "Global",
          in_stock: true,
          is_basic: false,
          is_preferred: true,
        },
      ],
    })
    const list = async (filters: string) =>
      (await SELF.fetch(`${url}.json?${filters}`)).json()
    const area = "sensor_type=CMOS&array_type=Area&in_stock=true"
    expect(html).toContain(`href="${path}?${area.replaceAll("&", "&amp;")}"`)
    expect(html).toContain('href="/cameras/list">Browse Cameras')
    expect(html).not.toContain('<option value="Module">')
    expect(await list(area)).toMatchObject({ image_sensors: [{ lcsc: 1 }] })
    expect(await list("package=Module")).toEqual({ image_sensors: [] })
    expect(await list(`${area}&stock_min=86`)).toEqual({ image_sensors: [] })
    expect(await list(`${area}&stock_min=85`)).toMatchObject({
      image_sensors: [{ lcsc: 1 }],
    })
    expect(await list("in_stock=false")).toMatchObject({
      image_sensors: [{ lcsc: 3 }],
    })
    const all = await SELF.fetch(`${url}?json=true`)
    expect(await all.json()).toMatchObject({
      image_sensors: [
        { lcsc: 4 },
        { lcsc: 2 },
        { lcsc: 1 },
        { lcsc: 3, stock: 0, in_stock: false },
        { lcsc: 6, stock: null, in_stock: null },
      ],
    })

    const cameras = "https://example.com/cameras/list"
    const page = await (await SELF.fetch(`${cameras}?in_stock=true`)).text()
    expect(page).toContain("<h2>Cameras</h2>")
    expect(page).toContain(
      'href="/cameras/list?in_stock=true">In-stock cameras',
    )
    expect(page).toContain('href="/image_sensors/list">Browse Image Sensors')
    expect(page).toContain("LCKFB-GC2093")
    expect(page).not.toContain("OVM6211-RADA")
    expect(page).not.toContain("AR0144")
    expect(page).toContain('<option value="Module">')
    expect(page).toContain('<option value="BGA">')
    expect(page).not.toContain('<option value="CCD">')
    expect(
      await (await SELF.fetch(`${cameras}?json=true`)).json(),
    ).toMatchObject({
      cameras: [
        { lcsc: 5, in_stock: true },
        { lcsc: 7, in_stock: false },
      ],
    })
    expect(
      await (await SELF.fetch(`${cameras}.json?${area}&stock_min=84`)).json(),
    ).toMatchObject({
      cameras: [{ lcsc: 5 }],
    })
    expect(
      await (await SELF.fetch(`${cameras}.json?package=BGA`)).json(),
    ).toMatchObject({
      cameras: [{ lcsc: 7 }],
    })
  },
)
