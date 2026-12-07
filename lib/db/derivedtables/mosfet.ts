import type { Generated } from "kysely"
import { extractMinQPrice } from "lib/util/extract-min-quantity-price"
import {
  type MosfetChannelType,
  extractMosfetChannelType,
} from "lib/util/extract-semiconductor-polarity"
import { parseAndConvertSiUnit } from "lib/util/parse-and-convert-si-unit"
import type { Component } from "../generated/kysely"
import type { KyselyDatabaseInstance } from "../kysely-types"
import { BaseComponent } from "./component-base"
import type { DerivedTableSpec } from "./types"

type UnwrapGenerated<T> = {
  [K in keyof T]: T[K] extends Generated<infer U> ? U : T[K]
}

const parseSiNumericAttribute = (
  rawAttribute: string | undefined,
): number | undefined => {
  if (!rawAttribute) return undefined
  const parsed = parseAndConvertSiUnit(rawAttribute)
  return parsed?.value || undefined
}

export interface Mosfet extends BaseComponent {
  package?: string
  channel_type?: MosfetChannelType | null
  drain_source_voltage?: number
  continuous_drain_current?: number
  gate_threshold_voltage?: number
  power_dissipation?: number
  operating_temp_min?: number
  operating_temp_max?: number
  mounting_style?: string
}

export const mosfetTableSpec: DerivedTableSpec<Mosfet> = {
  tableName: "mosfet",
  extraColumns: [
    { name: "package", type: "text" },
    { name: "channel_type", type: "text" },
    { name: "drain_source_voltage", type: "real" },
    { name: "continuous_drain_current", type: "real" },
    { name: "gate_threshold_voltage", type: "real" },
    { name: "power_dissipation", type: "real" },
    { name: "operating_temp_min", type: "real" },
    { name: "operating_temp_max", type: "real" },
    { name: "mounting_style", type: "text" },
    { name: "is_basic", type: "boolean" },
    { name: "is_preferred", type: "boolean" },
  ],
  indexes: [
    {
      name: "idx_mosfet_channel_type_stock",
      columns: ["channel_type", "stock"],
    },
    {
      name: "idx_mosfet_package_channel_type_stock",
      columns: ["package", "channel_type", "stock"],
    },
  ],
  listCandidateComponents(db: KyselyDatabaseInstance) {
    return db
      .selectFrom("components")
      .innerJoin("categories", "components.category_id", "categories.id")
      .selectAll()
      .where((eb) =>
        eb.or([
          eb("categories.subcategory", "=", "MOSFETs"),
          eb("description", "like", "%MOSFET%"),
        ]),
      )
  },
  mapToTable(components: UnwrapGenerated<Component>[]): (Mosfet | null)[] {
    return components.map((c) => {
      try {
        const attrs = c.extra ? JSON.parse(c.extra)?.attributes || {} : {}
        const description = String(c.description || "")

        return {
          lcsc: Number(c.lcsc),
          mfr: String(c.mfr || ""),
          description,
          stock: Number(c.stock || 0),
          price1: extractMinQPrice(c.price),
          in_stock: Boolean((c.stock || 0) > 0),
          is_basic: Boolean(c.basic),
          is_preferred: Boolean(c.preferred),
          package: String(c.package || ""),
          channel_type: extractMosfetChannelType(attrs, description),
          drain_source_voltage: parseSiNumericAttribute(
            attrs["Drain Source Voltage (Vdss)"],
          ),
          continuous_drain_current: parseSiNumericAttribute(
            attrs["Continuous Drain Current (Id)"],
          ),
          gate_threshold_voltage: parseSiNumericAttribute(
            attrs["Gate Threshold Voltage (Vgs(th)@Id)"],
          ),
          power_dissipation: parseSiNumericAttribute(
            attrs["Power Dissipation (Pd)"],
          ),
          operating_temp_min: parseSiNumericAttribute(
            attrs["Operating temperature"]?.split("~")[0],
          ),
          operating_temp_max: parseSiNumericAttribute(
            attrs["Operating temperature"]?.split("~")[1],
          ),
          mounting_style: attrs["Mounting Style"],
          attributes: attrs,
        }
      } catch (e) {
        return null
      }
    })
  },
}
