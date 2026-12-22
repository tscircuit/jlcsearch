import { archiveSensor, sensorAttribute, type Sensor } from "./sensor"
import type { DerivedTableSpec } from "./types"

export interface HumiditySensor extends Sensor {
  humidity_range: string | null
  humidity_tolerance: string | null
  temperature_range: string | null
  interface: string | null
  supply_voltage: string | null
}

export const HUMIDITY_CATEGORIES = ["Temperature and Humidity Sensor"]

export function toHumiditySensor(part: Sensor): HumiditySensor | null {
  // The combined category also contains temperature-only devices.
  if (
    /\bTemperature Sensors? ROHS\s*$/i.test(part.description) ||
    /^(?:FT18B20|STTS75M2F|STTS22HTR|STTS751-1DP3F)$/i.test(part.mfr)
  )
    return null

  // Only the digital variants listed in docs/humidity-sensors.md use these defaults.
  const digital =
    /^(?:SHT21(?:-TR-[\d.]+KS)?|SHT3[15]-DIS-[BFP][\d.]+KS)$/i.test(part.mfr)
  const attr = (...names: string[]) =>
    sensorAttribute(part.attributes, ...names)
  return {
    ...part,
    humidity_range:
      attr("Humidity", "Humidity Range") ?? (digital ? "0%RH~100%RH" : null),
    humidity_tolerance:
      attr("Humidity Tolerance", "Humidity Accuracy") ??
      (digital ? (/^SHT35/i.test(part.mfr) ? "±1.5%RH" : "±2%RH") : null),
    temperature_range: attr("Temperature Range", "Temperature"),
    interface:
      attr("Interface", "Interface Type", "The interface type") ??
      (digital ? "I2C" : null),
    supply_voltage: attr(
      "Voltage - Supply",
      "Supply Voltage",
      "The Power Supply Voltage",
    ),
  }
}

export const humiditySensorTableSpec: DerivedTableSpec<HumiditySensor> = {
  tableName: "humidity_sensor",
  extraColumns: [
    { name: "package", type: "text" },
    { name: "humidity_range", type: "text" },
    { name: "humidity_tolerance", type: "text" },
    { name: "temperature_range", type: "text" },
    { name: "interface", type: "text" },
    { name: "supply_voltage", type: "text" },
    { name: "is_basic", type: "boolean" },
    { name: "is_preferred", type: "boolean" },
  ],
  indexes: [
    { name: "idx_humidity_sensor_stock", columns: ["stock"] },
    {
      name: "idx_humidity_sensor_package_stock",
      columns: ["package", "stock"],
    },
    {
      name: "idx_humidity_sensor_humidity_range_stock",
      columns: ["humidity_range", "stock"],
    },
    {
      name: "idx_humidity_sensor_interface_stock",
      columns: ["interface", "stock"],
    },
    {
      name: "idx_humidity_sensor_humidity_tolerance_stock",
      columns: ["humidity_tolerance", "stock"],
    },
  ],
  listCandidateComponents: (db) =>
    db
      .selectFrom("components")
      .innerJoin("categories", "components.category_id", "categories.id")
      .selectAll("components")
      .where("categories.category", "=", "Sensors")
      .where("categories.subcategory", "in", [
        ...HUMIDITY_CATEGORIES,
        "Humidity, Moisture Sensors",
        "Humidity Sensors",
        "Humidity Sensors/Temperature and Humidity Sensors",
        "Temperature And Humidity Sensor",
        "Temperature and Humidity Sensors",
        "Temperature And Humidity Sensors",
      ]),
  mapToTable: (components) =>
    components.map((component) => toHumiditySensor(archiveSensor(component))),
}
