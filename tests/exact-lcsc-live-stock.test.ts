import { expect, test } from "bun:test"
import { readRequestedStock } from "../cf-proxy/src/requested-stock"
import { stockDatabase } from "./fixtures/live-stock"

const adapter = (db: Awaited<ReturnType<typeof stockDatabase>>["db"]) =>
  ({
    prepare(sql: string) {
      const query = db.query(sql)
      return {
        bind(...args: any[]) {
          return {
            async run() {
              query.run(...args)
            },
            async first() {
              return query.get(...args)
            },
          }
        },
      }
    },
  }) as any

async function fixture() {
  const f = await stockDatabase()
  f.db.exec(
    await Bun.file(
      new URL(
        "../cf-proxy/migrations/0019_requested_stock.sql",
        import.meta.url,
      ),
    ).text(),
  )
  return { ...f, d1: adapter(f.db) }
}

const seedRequested = (
  db: Awaited<ReturnType<typeof stockDatabase>>["db"],
  lcsc: number,
  mfr: string,
  stock: number,
  verifiedAt: number,
) => {
  db.query(
    `INSERT INTO _jlcsearch_requested_parts
      (lcsc, requested_at, attempted_at, verified_at, component_json)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    lcsc,
    verifiedAt,
    verifiedAt,
    verifiedAt,
    JSON.stringify({
      lcsc,
      mfr,
      package: "SOIC-16",
      description: mfr,
      is_basic: true,
      is_preferred: false,
      is_standard_only: false,
      stock,
      price: 0.1444,
    }),
  )
}

test("stale exact verification falls back to fresher live stock observation", async () => {
  const { db, d1 } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const weeksAgo = now - 20 * 86400
    const recentCrawl = now - 3600

    seedRequested(db, 7512, "ULN2003ADR", 310000, weeksAgo)
    db.query(
      `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
       VALUES (7512, 306293, ?)`,
    ).run(recentCrawl)

    const result = await readRequestedStock(d1, 7512)
    expect(result).toMatchObject({
      lcsc: 7512,
      mfr: "ULN2003ADR",
      stock: 306293,
      stock_checked_at: new Date(recentCrawl * 1000).toISOString(),
    })
  } finally {
    db.close()
  }
})

test("matching timestamps between 6h and max_age_seconds remain valid via live stock policy", async () => {
  const { db, d1 } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const twelveHoursAgo = now - 12 * 3600

    seedRequested(db, 7512, "ULN2003ADR", 397786, twelveHoursAgo)
    db.query(
      `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
       VALUES (7512, 397786, ?)`,
    ).run(twelveHoursAgo)

    const result = await readRequestedStock(d1, 7512)
    expect(result).toMatchObject({
      lcsc: 7512,
      stock: 397786,
      stock_checked_at: new Date(twelveHoursAgo * 1000).toISOString(),
    })
  } finally {
    db.close()
  }
})

test("newer live observation with null stock supersedes older positive exact verification", async () => {
  const { db, d1 } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const twoHoursAgo = now - 2 * 3600
    const thirtyMinutesAgo = now - 1800

    seedRequested(db, 7512, "ULN2003ADR", 397786, twoHoursAgo)
    db.query(
      `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
       VALUES (7512, NULL, ?)`,
    ).run(thirtyMinutesAgo)

    const result = await readRequestedStock(d1, 7512)
    expect(result).toMatchObject({
      lcsc: 7512,
      stock: null,
      stock_checked_at: new Date(thirtyMinutesAgo * 1000).toISOString(),
    })
  } finally {
    db.close()
  }
})

test("expired requested and live observations stay null instead of resurrecting stale stock", async () => {
  const { db, d1 } = await fixture()
  try {
    const now = Math.floor(Date.now() / 1000)
    const twentyDaysAgo = now - 20 * 86400
    const fiveDaysAgo = now - 5 * 86400

    seedRequested(db, 165948, "TYPE-C-31-M-12", 123456, twentyDaysAgo)
    db.query(
      `INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
       VALUES (165948, 376023, ?)`,
    ).run(fiveDaysAgo)

    const result = await readRequestedStock(d1, 165948)
    expect(result).toMatchObject({
      lcsc: 165948,
      stock: null,
      stock_checked_at: new Date(fiveDaysAgo * 1000).toISOString(),
    })
  } finally {
    db.close()
  }
})

test("d1-migrations smoke test expects exact-LCSC rows for both unknown and zero stock", async () => {
  const workflowText = await Bun.file(
    new URL("../.github/workflows/d1-migrations.yml", import.meta.url),
  ).text()
  const workflow = Bun.YAML.parse(workflowText) as {
    jobs: { sync: { steps: { name?: string; run?: string }[] } }
  }
  const verifyStep = workflow.jobs.sync.steps.find(
    (step) => step.name === "Refresh and verify the production API cache",
  )
  expect(verifyStep?.run).toBeDefined()
  expect(verifyStep?.run).toContain(
    'if [[ "${expected_stock}" == "unknown" ]]; then',
  )
  expect(verifyStep?.run).toContain(
    "'[.components[] | select(.lcsc == $lcsc)] | length == 1 and .[0].stock == null'",
  )
  expect(verifyStep?.run).not.toContain("all(.components[]; .lcsc != $lcsc)")
})
