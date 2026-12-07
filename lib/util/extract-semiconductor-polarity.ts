export type BjtTransistorType = "npn" | "pnp"
export type MosfetChannelType = "n" | "p"

const BJT_NPN_PATTERN = /(?:^|[^a-z])npn(?:$|[^a-z])/
const BJT_PNP_PATTERN = /(?:^|[^a-z])pnp(?:$|[^a-z])/
const MOSFET_N_CHANNEL_PATTERN =
  /(?:^|[^a-z])(?:n(?:-|\s)?channels?|n-ch)(?:$|[^a-z])/
const MOSFET_P_CHANNEL_PATTERN =
  /(?:^|[^a-z])(?:p(?:-|\s)?channels?|p-ch)(?:$|[^a-z])/

const readAttributeText = (
  attributes: Record<string, unknown>,
  attributeKey: string,
): string => {
  const candidate = attributes[attributeKey]
  return typeof candidate === "string" ? candidate : ""
}

const normalizeWhitespace = (rawText: string): string =>
  rawText.toLowerCase().replace(/[\t\r\n]+/g, " ")

export const extractBjtTransistorType = (
  attributes: Record<string, unknown>,
  description: string,
): BjtTransistorType | null => {
  const combinedText = normalizeWhitespace(
    [
      readAttributeText(attributes, "Transistor Type"),
      readAttributeText(attributes, "type"),
      readAttributeText(attributes, "Type"),
      readAttributeText(attributes, "Number"),
      description,
    ].join(" "),
  )
    .replaceAll("pcsnpn", "pcs npn")
    .replaceAll("pcspnp", "pcs pnp")

  const hasNpn = BJT_NPN_PATTERN.test(combinedText)
  const hasPnp = BJT_PNP_PATTERN.test(combinedText)
  if (hasNpn && !hasPnp) return "npn"
  if (hasPnp && !hasNpn) return "pnp"
  return null
}

export const extractMosfetChannelType = (
  attributes: Record<string, unknown>,
  description: string,
): MosfetChannelType | null => {
  const combinedText = normalizeWhitespace(
    [
      readAttributeText(attributes, "Type"),
      readAttributeText(attributes, "FET Type"),
      readAttributeText(attributes, "type"),
      readAttributeText(attributes, "Number"),
      description,
    ].join(" "),
  )
    .replaceAll("pcsn", "pcs n")
    .replaceAll("pcsp", "pcs p")

  const hasNChannel = MOSFET_N_CHANNEL_PATTERN.test(combinedText)
  const hasPChannel = MOSFET_P_CHANNEL_PATTERN.test(combinedText)
  if (hasNChannel && !hasPChannel) return "n"
  if (hasPChannel && !hasNChannel) return "p"
  return null
}
