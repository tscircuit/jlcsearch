export const readManufacturer = (
  extra: Record<string, unknown>,
): string | null => {
  const manufacturer = extra.manufacturer
  if (typeof manufacturer === "string" && manufacturer.trim()) {
    return manufacturer.trim()
  }
  if (
    manufacturer &&
    typeof manufacturer === "object" &&
    "name" in manufacturer
  ) {
    const name = manufacturer.name
    if (typeof name === "string" && name.trim()) return name.trim()
  }

  for (const fallback of [extra.manufacturer_name, extra.brand]) {
    if (typeof fallback === "string" && fallback.trim()) {
      return fallback.trim()
    }
  }
  return null
}
