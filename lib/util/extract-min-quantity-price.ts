const parseFiniteNumber = (value: unknown): number | null => {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * Extracts the minimum quantity price from a price string.
 *
 * Example string: '[{"qFrom": 1, "qTo": 9, "price": 14.320289855}, {"qFrom": 10, "qTo": 11, "price": 14.320289855}, {"qFrom": 12, "qTo": 199, "price": 14.320289855}, {"qFrom": 200, "qTo": 499, "price": 5.542028986}, {"qFrom": 500, "qTo": 999, "price": 5.347826087}, {"qFrom": 1000, "qTo": null, "price": 5.250724638}]'
 */
export const extractMinQPrice = (price: string): number | null => {
  const trimmed = price.trim()
  if (!trimmed) return null

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === "number") {
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
    }
    if (Array.isArray(parsed)) {
      const tiers = parsed
        .map((entry) => {
          if (!entry || typeof entry !== "object") return null
          const record = entry as Record<string, unknown>
          const tierPrice = parseFiniteNumber(record.price)
          if (tierPrice === null || tierPrice < 0) return null
          const qFrom =
            parseFiniteNumber(record.qFrom) ?? Number.POSITIVE_INFINITY
          return { qFrom, price: tierPrice }
        })
        .filter(
          (tier): tier is { qFrom: number; price: number } => tier !== null,
        )
        .sort((a, b) => a.qFrom - b.qFrom)

      return tiers[0]?.price ?? null
    }
    return null
  } catch {
    const prices = trimmed
      .split(",")
      .map((range) => {
        const [quantityRange, priceText] = range.split(":")
        const [qFromText] = quantityRange?.split("-") ?? []
        const qFrom = Number.parseInt(qFromText, 10)
        const parsedPrice = Number.parseFloat(priceText)
        return { qFrom, price: parsedPrice }
      })
      .filter(
        (range) =>
          Number.isFinite(range.qFrom) &&
          Number.isFinite(range.price) &&
          range.price >= 0,
      )
      .sort((a, b) => a.qFrom - b.qFrom)

    return prices[0]?.price ?? null
  }
}
