import { Database } from "bun:sqlite"
import {
  humiditySensorTableSpec,
  HUMIDITY_CATEGORIES,
  toHumiditySensor,
} from "../lib/db/derivedtables/humidity-sensor"
import { refreshSensorCategory } from "./refresh-sensor-category"

export const refreshHumiditySensors = (
  db: Database,
  fetcher: typeof fetch = fetch,
) =>
  refreshSensorCategory(
    db,
    {
      spec: humiditySensorTableSpec,
      migration: new URL(
        "../cf-proxy/migrations/0031_humidity_sensor.sql",
        import.meta.url,
      ),
      subcategories: HUMIDITY_CATEGORIES,
      classify: toHumiditySensor,
    },
    fetcher,
  )

if (import.meta.main) {
  const db = new Database(process.env.SOURCE_DB_PATH || "db.sqlite3")
  try {
    const count = await refreshHumiditySensors(db)
    console.log(`Refreshed ${count} humidity sensors`)
  } finally {
    db.close()
  }
}
