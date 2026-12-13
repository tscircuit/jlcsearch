export function getPackageAliases(value: string): string[] | undefined {
  // Only the separator after the family name is optional: SOT-23-5 and
  // SOT-235 must remain distinct.
  const match = /^(SOT|SOD)[-_]?(\d[A-Z0-9_-]*)$/i.exec(value.trim())
  if (!match) return
  const family = match[1].toUpperCase()
  const variant = match[2].toUpperCase()
  return [family + variant, `${family}-${variant}`, `${family}_${variant}`]
}
