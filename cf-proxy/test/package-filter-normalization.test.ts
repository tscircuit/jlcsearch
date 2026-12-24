import { describe, expect, it } from "vitest"
import { createSelf, createTestEnv } from "./test-env"

const createPackageFallbackDb = (
  rowsByTable: Record<string, Array<Record<string, unknown>>>,
  queries: Array<{ sql: string; parameters: unknown[] }>,
) =>
  ({
    prepare: (sql: string) => ({
      bind: (...parameters: unknown[]) => ({
        all: async () => {
          if (
            sql.includes("AS value") ||
            sql.toLowerCase().includes("select distinct")
          ) {
            return { results: [], meta: {} }
          }
          queries.push({ sql, parameters })
          const tableMatch = sql.match(/FROM\s+"?(\w+)"?/i)
          const table = tableMatch?.[1] ?? ""
          const rows = rowsByTable[table] ?? []

          if (sql.includes("REPLACE(REPLACE(LOWER(")) {
            const target = String(
              parameters.find((p) => typeof p === "string" && p !== "ARM%") ??
                "",
            )
            const matched = rows.filter(
              (row) =>
                String(row.package ?? "")
                  .trim()
                  .toLowerCase()
                  .replace(/[-_]/g, "") === target,
            )
            return { results: matched, meta: {} }
          }

          const pkgParam = parameters.find(
            (p) => typeof p === "string" && p !== "ARM%",
          )
          const matched = rows.filter((row) => row.package === pkgParam)
          return { results: matched, meta: {} }
        },
      }),
    }),
  }) as unknown as D1Database

describe("package filter normalization fallback", () => {
  it("uses exact match first and falls back to normalized package comparison when exact returns 0 rows", async () => {
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    const env = createTestEnv()
    const self = createSelf(env)
    env.USE_D1 = "true"
    env.DB = createPackageFallbackDb(
      {
        bjt_transistor: [
          { lcsc: 2149, mfr: "S8050", package: "SOT-23", stock: 50000 },
        ],
      },
      queries,
    )

    try {
      const exactRes = await self.fetch(
        "https://example.com/bjt_transistors/list.json?package=SOT-23",
      )
      expect(exactRes.status).toBe(200)
      expect(await exactRes.json()).toMatchObject({
        bjt_transistors: [{ lcsc: 2149, package: "SOT-23" }],
      })
      expect(queries).toHaveLength(1)
      expect(queries[0].sql).toContain('"package" = ?')

      queries.length = 0
      for (const variant of ["sot23", "sot-23", "SOT_23", "sot23 "]) {
        const res = await self.fetch(
          `https://example.com/bjt_transistors/list.json?package=${encodeURIComponent(variant)}`,
        )
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({
          bjt_transistors: [{ lcsc: 2149, package: "SOT-23" }],
        })
      }
      expect(
        queries.some(
          (q) =>
            q.sql.includes(
              `REPLACE(REPLACE(LOWER("package"), '-', ''), '_', '') = ?`,
            ) && q.parameters.includes("sot23"),
        ),
      ).toBe(true)
    } finally {
      await self.flushWaitUntil()
    }
  })

  it("falls back to normalized package comparison on special D1 routes", async () => {
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    const env = createTestEnv()
    const self = createSelf(env)
    env.USE_D1 = "true"
    env.DB = createPackageFallbackDb(
      {
        microcontroller: [
          {
            lcsc: 8734,
            mfr: "STM32F103C8T6",
            package: "LQFP-48",
            cpu_core: "ARM Cortex-M3",
            stock: 10000,
          },
        ],
      },
      queries,
    )

    try {
      const res = await self.fetch(
        "https://example.com/arm_processors/list.json?package=lqfp48",
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        arm_processors: [{ lcsc: 8734, package: "LQFP-48" }],
      })
      expect(queries).toHaveLength(2)
      expect(queries[1].sql).toContain(
        `REPLACE(REPLACE(LOWER("package"), '-', ''), '_', '') = ?`,
      )
      expect(queries[1].parameters).toContain("lqfp48")
    } finally {
      await self.flushWaitUntil()
    }
  })

  it("falls back to normalized package comparison on /api/search", async () => {
    const queries: Array<{ sql: string; parameters: unknown[] }> = []
    const env = createTestEnv()
    const self = createSelf(env)
    env.USE_D1 = "true"
    env.DB = createPackageFallbackDb(
      {
        search_index: [
          {
            lcsc: 2149,
            mfr: "S8050",
            package: "SOT-23",
            description: "NPN transistor",
            stock: 50000,
            price: null,
            price1: 0.01,
            basic: 1,
            preferred: 0,
            category: "Transistors",
            subcategory: "BJT",
          },
        ],
      },
      queries,
    )

    try {
      const res = await self.fetch(
        "https://example.com/api/search?package=sot23",
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({
        components: [{ lcsc: 2149, package: "SOT-23" }],
      })
      expect(queries).toHaveLength(2)
      expect(queries[1].sql).toContain(
        `REPLACE(REPLACE(LOWER("search_index"."package"), '-', ''), '_', '') = ?`,
      )
      expect(queries[1].parameters).toContain("sot23")
    } finally {
      await self.flushWaitUntil()
    }
  })
})
