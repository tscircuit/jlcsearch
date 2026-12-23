import { Database, type SQLQueryBindings } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { formatWebsitePriceTiers } from "../cf-proxy/src/requested-stock"
import type { Sensor } from "../lib/db/derivedtables/sensor"
import type { DerivedTableSpec } from "../lib/db/derivedtables/types"
import { extractMinQPrice } from "../lib/util/extract-min-quantity-price"
import { fetchCatalogPage } from "./crawl-live-stock"
import { createLiveStockWriter } from "./live-stock-observation"

interface SensorCategory<T extends Sensor> {
  spec: DerivedTableSpec<T>
  migration: URL
  subcategories: string[]
  classify: (part: Sensor) => T | null
}

function liveSensor(product: any, subcategory: string): Sensor {
  const code = product?.componentCode
  const lcsc =
    typeof code === "string" && /^C[1-9]\d*$/.test(code)
      ? Number(code.slice(1))
      : NaN
  if (
    !Number.isSafeInteger(lcsc) ||
    product.componentTypeEn !== subcategory ||
    typeof product.componentModelEn !== "string" ||
    !product.componentModelEn.trim() ||
    !Number.isSafeInteger(product.stockCount) ||
    product.stockCount < 0
  )
    throw new Error(`Invalid product in JLCPCB ${subcategory} response`)

  const attributes: Record<string, string> = {}
  for (const attr of product.attributes ?? []) {
    if (attr.attribute_name_en && attr.attribute_value_name != null) {
      attributes[attr.attribute_name_en] = String(attr.attribute_value_name)
    }
  }
  return {
    lcsc,
    mfr: product.componentModelEn,
    description: product.describe ?? "",
    package:
      product.componentSpecificationEn === "-"
        ? ""
        : (product.componentSpecificationEn ?? ""),
    stock: product.stockCount,
    in_stock: product.stockCount > 0,
    price1: extractMinQPrice(
      formatWebsitePriceTiers(product.componentPrices) ?? "",
    ),
    is_basic: product.componentLibraryType === "base",
    is_preferred: product.preferredComponentFlag === true,
    attributes,
  }
}

export async function refreshSensorCategory<T extends Sensor>(
  db: Database,
  { spec, migration, subcategories, classify }: SensorCategory<T>,
  fetcher: typeof fetch = fetch,
) {
  const seen = new Set<number>()
  const rows: T[] = []
  const excluded: number[] = []
  for (const subcategory of subcategories) {
    let total: number | undefined
    let received = 0
    // Use the verified total, since a single category can span over 100 pages.
    for (let page = 1; ; page++) {
      const info = await fetchCatalogPage("Sensors", subcategory, page, fetcher)
      total ??= info.total
      if (total !== info.total)
        throw new Error(`JLCPCB total changed for ${subcategory}`)
      for (const product of info.list) {
        const part = liveSensor(product, subcategory)
        if (seen.has(part.lcsc))
          throw new Error(`Duplicate sensor C${part.lcsc}`)
        seen.add(part.lcsc)
        const row = classify(part)
        if (row) rows.push(row)
        else excluded.push(part.lcsc)
      }
      received += info.list.length
      if (received === total) break
      await Bun.sleep(250)
    }
  }
  if (!rows.length) throw new Error(`Refusing empty ${spec.tableName} refresh`)

  db.transaction(() => {
    db.exec(readFileSync(migration, "utf8"))
    // A positive reclassification supersedes an older archive listing.
    const remove = db.prepare(`DELETE FROM ${spec.tableName} WHERE lcsc = ?`)
    for (const lcsc of excluded) remove.run(lcsc)
    const columns = [
      "lcsc",
      "mfr",
      "description",
      "stock",
      "price1",
      "in_stock",
      ...spec.extraColumns.map((c) => String(c.name)),
      "attributes",
    ]
    // Preserve archive-only rows and fill gaps in sparse live specifications.
    const update = columns.slice(1).map((column) => {
      const value =
        column === "package" || column === "description"
          ? `nullif(excluded.${column}, '')`
          : `excluded.${column}`
      return `${column}=coalesce(${value}, ${spec.tableName}.${column})`
    })
    const upsert =
      db.prepare(`INSERT INTO ${spec.tableName} (${columns.join(",")})
      VALUES (${columns.map(() => "?").join(",")})
      ON CONFLICT(lcsc) DO UPDATE SET ${update.join(",")}`)
    const writeStock = createLiveStockWriter(db)
    for (const row of rows) {
      const values = columns.map((column) =>
        column === "attributes"
          ? JSON.stringify(row.attributes)
          : (row[column as keyof T] as SQLQueryBindings),
      )
      upsert.run(...values)
      writeStock(row.lcsc, row.stock)
    }
  })()
  return rows.length
}
