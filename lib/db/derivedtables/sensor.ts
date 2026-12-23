import type { Selectable } from "kysely"
import { extractMinQPrice } from "lib/util/extract-min-quantity-price"
import type { Component } from "../generated/kysely"
import type { BaseComponent } from "./component-base"

export interface Sensor extends BaseComponent {
  package: string
}

export function sensorAttribute(
  attributes: Sensor["attributes"],
  ...keys: string[]
) {
  for (const key of keys) {
    if (typeof attributes[key] !== "string") continue
    const value = attributes[key].trim()
    if (value && value !== "-") return value
  }
  return null
}

export function archiveSensor(component: Selectable<Component>): Sensor {
  let attributes: Sensor["attributes"] = {}
  try {
    const raw = JSON.parse(component.extra ?? "{}")?.attributes
    if (raw && typeof raw === "object" && !Array.isArray(raw)) attributes = raw
  } catch {
    // A damaged metadata blob should not hide an otherwise valid part.
  }
  return {
    lcsc: component.lcsc,
    mfr: component.mfr ?? "",
    description: component.description ?? "",
    package: component.package === "-" ? "" : (component.package ?? ""),
    stock: component.stock,
    in_stock: component.stock > 0,
    price1: extractMinQPrice(component.price ?? ""),
    is_basic: Boolean(component.basic),
    is_preferred: Boolean(component.preferred),
    attributes,
  }
}
