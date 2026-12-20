import { describe, expect, test } from "bun:test"
import { getDisplayDriverMaxResolution } from "../../cf-proxy/src/display-driver-resolution"
import {
  type EasyEdaComponentCacheMetrics,
  fetchEasyEdaComponentFromCache,
} from "../../lib/easyeda-component-cache-client"
import {
  buildFootprinterStringUpsert,
  createFootprinterStringRow,
} from "../../lib/footprinter-strings"
import { readManufacturer } from "../../lib/util/read-manufacturer"

describe("readManufacturer fallback handling", () => {
  test("falls back to brand when manufacturer_name is blank or non-string", () => {
    expect(
      readManufacturer({
        manufacturer: "   ",
        manufacturer_name: "",
        brand: "Texas Instruments",
      }),
    ).toBe("Texas Instruments")

    expect(
      readManufacturer({
        manufacturer_name: "   ",
        brand: "  STMicroelectronics  ",
      }),
    ).toBe("STMicroelectronics")

    expect(
      readManufacturer({
        manufacturer_name: 123,
        brand: "Microchip",
      }),
    ).toBe("Microchip")
  })
})

describe("getDisplayDriverMaxResolution description zero-dimension guard", () => {
  test("ignores zero-dimension bit resolutions in descriptions", () => {
    expect(
      getDisplayDriverMaxResolution({
        mfr: "UNKNOWN-DRV",
        description: "TFT driver 0x0 bit 0x128 bit",
      }),
    ).toBe("")

    expect(
      getDisplayDriverMaxResolution({
        mfr: "SSD1963QL9",
        description: "LCD controller 0x0 bit",
      }),
    ).toBe("864x480")
  })
})

describe("footprinter-strings non-finite IoU and LCSC guards", () => {
  test("normalizes non-finite copperIoU to null and validates SQL upsert inputs", () => {
    expect(
      createFootprinterStringRow(123, {
        footprinterString: "soic8",
        copperIntersectionOverUnion: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      lcsc: 123,
      footprinterString: null,
      copperIou: null,
    })

    expect(
      createFootprinterStringRow(124, {
        footprinterString: "soic8",
        copperIntersectionOverUnion: Number.NaN,
      }),
    ).toEqual({
      lcsc: 124,
      footprinterString: null,
      copperIou: null,
    })

    const sql = buildFootprinterStringUpsert([
      { lcsc: 123, footprinterString: null, copperIou: Number.NaN },
      {
        lcsc: 124,
        footprinterString: null,
        copperIou: Number.POSITIVE_INFINITY,
      },
    ])
    expect(sql).toContain("(123, NULL, NULL, CURRENT_TIMESTAMP)")
    expect(sql).toContain("(124, NULL, NULL, CURRENT_TIMESTAMP)")

    expect(() =>
      buildFootprinterStringUpsert([
        { lcsc: Number.NaN, footprinterString: null, copperIou: null },
      ]),
    ).toThrow(/Invalid LCSC/i)
  })
})

describe("fetchEasyEdaComponentFromCache malformed response guards", () => {
  const createMetrics = (): EasyEdaComponentCacheMetrics => ({
    cacheHits: 0,
    cacheMisses: 0,
    negativeCacheHits: 0,
  })

  test("handles JSON null bodies without TypeError, avoids inflating cacheHits on malformed 200, and strips trailing slashes", async () => {
    const metrics = createMetrics()
    const requestedUrls: string[] = []

    await expect(
      fetchEasyEdaComponentFromCache("C123", {
        cacheOrigin: "https://jlcsearch.tscircuit.com///",
        cacheProbeFetch: async (input) => {
          requestedUrls.push(input.toString())
          return new Response("null", {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        },
        cacheFillFetch: async () => new Response("null", { status: 500 }),
        metrics,
      }),
    ).rejects.toThrow("EasyEDA component cache returned HTTP 200")

    expect(requestedUrls).toEqual([
      "https://jlcsearch.tscircuit.com/api/easyeda_components/C123?cache_only=true",
    ])
    expect(metrics.cacheHits).toBe(0)

    await expect(
      fetchEasyEdaComponentFromCache("C124", {
        cacheOrigin: "https://jlcsearch.tscircuit.com",
        cacheProbeFetch: async () =>
          new Response("null", {
            status: 502,
            headers: { "content-type": "application/json" },
          }),
        cacheFillFetch: async () => new Response("null", { status: 500 }),
        metrics,
      }),
    ).rejects.toThrow("EasyEDA component cache returned HTTP 502")
  })
})
