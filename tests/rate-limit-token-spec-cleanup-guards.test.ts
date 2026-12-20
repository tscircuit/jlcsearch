import { expect, test } from "bun:test"
import { matchesProcessorSpec } from "../lib/db/derivedtables/linux-processor-specs"
import {
  PoliteRateLimitedFetch,
  type PoliteRateLimitedFetchMetrics,
} from "../lib/polite-rate-limited-fetch"
import { buildSearchTokenGroups } from "../lib/util/search-token-groups"
import { createStockCleanupQuery } from "../scripts/stock-cleanup-query"

const createMetrics = (): PoliteRateLimitedFetchMetrics => ({
  cooldownCount: 0,
  requestCount: 0,
  requestDurationMs: 0,
  throttleWaitMs: 0,
})

test("PoliteRateLimitedFetch rejects pre-aborted signals without calling fetch and validates positive finite rates", async () => {
  const controller = new AbortController()
  controller.abort(new Error("cancelled-early"))
  const metrics = createMetrics()
  let fetchCalled = false

  const limiter = new PoliteRateLimitedFetch({
    cooldownMs: 100,
    cooldownRequestsPerSecond: 10,
    deadline: Date.now() + 5_000,
    fetch: async () => {
      fetchCalled = true
      return new Response("{}")
    },
    metrics,
    requestsPerSecond: 20,
    signal: controller.signal,
  })

  await expect(limiter.fetch("https://example.com")).rejects.toThrow(
    "cancelled-early",
  )
  expect(fetchCalled).toBe(false)
  expect(metrics.requestCount).toBe(0)

  expect(
    () =>
      new PoliteRateLimitedFetch({
        cooldownMs: 100,
        cooldownRequestsPerSecond: 10,
        deadline: Date.now() + 5_000,
        fetch: async () => new Response("{}"),
        metrics: createMetrics(),
        requestsPerSecond: 0,
        signal: new AbortController().signal,
      }),
  ).toThrow(RangeError)
})

test("buildSearchTokenGroups strips decimal voltage tokens on barrel jack queries and deduplicates non-barrel tokens", () => {
  expect(buildSearchTokenGroups("3.3v barrel jack")).toEqual([
    ["dc"],
    ["power"],
    ["receptacle"],
  ])
  expect(buildSearchTokenGroups("12.5V barrel connector")).toEqual([
    ["dc"],
    ["power"],
    ["receptacle"],
  ])
  expect(buildSearchTokenGroups("2.1mm barrel jack")).toEqual([
    ["2"],
    ["1mm"],
    ["dc"],
    ["power"],
    ["receptacle"],
  ])
  expect(buildSearchTokenGroups("resistor 10k resistor")).toEqual([
    ["resistor"],
    ["10k"],
  ])
})

test("matchesProcessorSpec escapes regex metacharacters and matches patterns case-insensitively while preserving globs", () => {
  expect(
    matchesProcessorSpec(
      { family: "Test", parts: ["PART.A"] },
      "Test",
      "PARTXA",
    ),
  ).toBe(false)
  expect(
    matchesProcessorSpec(
      { family: "Test", parts: ["PART.A"] },
      "Test",
      "PART.A",
    ),
  ).toBe(true)
  expect(
    matchesProcessorSpec(
      { family: "Test", parts: ["PART(1)+"] },
      "Test",
      "PART(1)+",
    ),
  ).toBe(true)
  expect(
    matchesProcessorSpec(
      { family: "Test", parts: ["mimx8mm[56]*"] },
      "Test",
      "MIMX8MM6DVTLZAA",
    ),
  ).toBe(true)
})

test("createStockCleanupQuery handles non-JSON gateway errors and null JSON bodies gracefully", async () => {
  const htmlQuery = createStockCleanupQuery({
    accountId: "a".repeat(32),
    databaseId: "11111111-2222-3333-4444-555555555555",
    apiToken: "tok",
    pause: async () => {},
    fetcher: async () =>
      new Response("<html>502 Bad Gateway</html>", { status: 502 }),
  })
  await expect(htmlQuery("SELECT 1")).rejects.toThrow(
    "D1 cleanup query failed (HTTP 502): invalid response",
  )

  const nullBodyQuery = createStockCleanupQuery({
    accountId: "a".repeat(32),
    databaseId: "11111111-2222-3333-4444-555555555555",
    apiToken: "tok",
    pause: async () => {},
    fetcher: async () =>
      new Response("null", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  })
  await expect(nullBodyQuery("SELECT 1")).rejects.toThrow(
    "D1 cleanup query failed (HTTP 200): invalid response",
  )
})
