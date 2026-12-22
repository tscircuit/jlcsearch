import { Database } from "bun:sqlite"
import {
  pressureSensorTableSpec,
  PRESSURE_CATEGORIES,
  toPressureSensor,
} from "../lib/db/derivedtables/pressure-sensor"
import { refreshSensorCategory } from "./refresh-sensor-category"

export const refreshPressureSensors = (
  db: Database,
  fetcher: typeof fetch = fetch,
) =>
  refreshSensorCategory(
    db,
    {
      spec: pressureSensorTableSpec,
      migration: new URL(
        "../cf-proxy/migrations/0032_pressure_sensor.sql",
        import.meta.url,
      ),
      subcategories: PRESSURE_CATEGORIES,
      classify: toPressureSensor,
    },
    fetcher,
  )

if (import.meta.main) {
  const db = new Database(process.env.SOURCE_DB_PATH || "db.sqlite3")
  try {
    const count = await refreshPressureSensors(db)
    console.log(`Refreshed ${count} pressure sensors`)
  } finally {
    db.close()
  }
}
