import { archiveSensor, sensorAttribute, type Sensor } from "./sensor"
import type { DerivedTableSpec } from "./types"

export interface PressureSensor extends Sensor {
  pressure_range: string | null
  absolute_accuracy: string | null
  operating_temperature: string | null
  interface: string | null
  supply_voltage: string | null
}

export const PRESSURE_CATEGORIES = [
  "Pressure Sensors",
  "Differential Pressure Sensor",
]

// Match only documented models. Range strings follow JLCPCB's filter values.
// See docs/pressure-sensors.md for data sheets and the two ILPS28QSW modes.
const specs = new Map([
  ["BMP280", { range: "30Kpa~1.1bar", bus: "I2C、SPI" }],
  ["BMP388", { range: "30Kpa~1.25bar", bus: "I2C、SPI" }],
  ["ILPS28QSWTR", { range: "26Kpa~4.06bar", bus: "I2C、I3C" }],
])

export function toPressureSensor(part: Sensor): PressureSensor | null {
  // These are signal conditioners for an external sensor.
  if (/^(?:NSC9260X|NSA9260X|NSA2860X)(?:-|$)/i.test(part.mfr)) return null
  const fallback = specs.get(part.mfr.toUpperCase())
  const attr = (...names: string[]) =>
    sensorAttribute(part.attributes, ...names)
  return {
    ...part,
    pressure_range:
      attr("Pressure range", "Pressure Range") ?? fallback?.range ?? null,
    absolute_accuracy: attr("Absolute Accuracy"),
    operating_temperature: attr("Operating Temperature"),
    interface:
      attr("Interface", "Interface Type", "The interface type") ??
      fallback?.bus ??
      null,
    supply_voltage: attr(
      "Voltage - Supply",
      "Supply Voltage",
      "The Power Supply Voltage",
    ),
  }
}

export const pressureSensorTableSpec: DerivedTableSpec<PressureSensor> = {
  tableName: "pressure_sensor",
  extraColumns: [
    { name: "package", type: "text" },
    { name: "pressure_range", type: "text" },
    { name: "absolute_accuracy", type: "text" },
    { name: "operating_temperature", type: "text" },
    { name: "interface", type: "text" },
    { name: "supply_voltage", type: "text" },
    { name: "is_basic", type: "boolean" },
    { name: "is_preferred", type: "boolean" },
  ],
  indexes: [
    { name: "idx_pressure_sensor_stock", columns: ["stock"] },
    {
      name: "idx_pressure_sensor_package_stock",
      columns: ["package", "stock"],
    },
    {
      name: "idx_pressure_sensor_pressure_range_stock",
      columns: ["pressure_range", "stock"],
    },
    {
      name: "idx_pressure_sensor_interface_stock",
      columns: ["interface", "stock"],
    },
    {
      name: "idx_pressure_sensor_absolute_accuracy_stock",
      columns: ["absolute_accuracy", "stock"],
    },
  ],
  listCandidateComponents: (db) =>
    db
      .selectFrom("components")
      .innerJoin("categories", "components.category_id", "categories.id")
      .selectAll("components")
      .where("categories.category", "=", "Sensors")
      .where((eb) =>
        eb.or([
          eb("categories.subcategory", "in", [
            ...PRESSURE_CATEGORIES,
            "Pressure Sensor",
            "Differential Pressure Sensors",
            "Pressure Sensors, Transducers",
          ]),
          // SPL06-001 and BMP280 appear under Force and Gas in older archives.
          eb("components.description", "like", "%Pressure Sensors ROHS"),
          eb("components.description", "like", "%Pressure Sensor ROHS"),
        ]),
      ),
  mapToTable: (components) =>
    components.map((component) => toPressureSensor(archiveSensor(component))),
}
