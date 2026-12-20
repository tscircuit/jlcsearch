export type SearchTokenGroup = string[]

export const tokenizeSearchTerm = (term: string): string[] =>
  term.toLowerCase().match(/[a-z0-9]+/g) ?? []

const barrelJackWords = new Set([
  "jack",
  "jacks",
  "connector",
  "connectors",
  "socket",
  "sockets",
  "receptacle",
  "receptacles",
  "plug",
  "plugs",
])

const isVoltageToken = (token: string): boolean =>
  /^\d+(?:\.\d+)?v(?:olts?)?$/.test(token)

const uniqueGroups = (groups: SearchTokenGroup[]): SearchTokenGroup[] => {
  const seen = new Set<string>()
  const result: SearchTokenGroup[] = []

  for (const group of groups) {
    const uniqueTokens = Array.from(new Set(group)).filter(Boolean)
    if (uniqueTokens.length === 0) continue

    const key = uniqueTokens.join("\0")
    if (seen.has(key)) continue

    seen.add(key)
    result.push(uniqueTokens)
  }

  return result
}

export const buildSearchTokenGroups = (term: string): SearchTokenGroup[] => {
  const tokens = tokenizeSearchTerm(term)
  const hasBarrelJack =
    tokens.includes("barrel") &&
    tokens.some((token) => barrelJackWords.has(token))

  if (!hasBarrelJack) {
    return uniqueGroups(tokens.map((token) => [token]))
  }

  // Strip decimal/integer voltage qualifiers before tokenizing so decimals like
  // "3.3v" don't leave behind an orphaned "3" token after "." splitting.
  const withoutVoltages = term.replace(/\b\d+(?:\.\d+)?\s*v(?:olts?)?\b/gi, " ")
  const remainingTokens = tokenizeSearchTerm(withoutVoltages).filter(
    (token) =>
      token !== "barrel" &&
      !barrelJackWords.has(token) &&
      !isVoltageToken(token),
  )

  return uniqueGroups([
    ...remainingTokens.map((token) => [token]),
    ["dc"],
    ["power"],
    ["receptacle"],
  ])
}
