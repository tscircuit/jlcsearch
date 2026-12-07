import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type Job = {
  if: string
  "timeout-minutes"?: number
  env?: Record<string, string>
  defaults?: { run: { "working-directory": string } }
  steps: {
    name?: string
    run?: string
    uses?: string
    env?: Record<string, string>
  }[]
}
const workflow = Bun.YAML.parse(
  await Bun.file(
    new URL("../.github/workflows/d1-migrations.yml", import.meta.url),
  ).text(),
) as {
  on: {
    workflow_dispatch: {
      inputs: { sync_scope: { default: string; options: string[] } }
    }
  }
  concurrency: { group: string; "cancel-in-progress": boolean; queue: string }
  jobs: Record<string, Job>
}

// These job guards use string comparisons and boolean operators shared by
// GitHub expressions and JavaScript. Evaluate the actual YAML guards so a
// changed condition cannot accidentally route index repair into a full sync.
const selectedJobs = (event: string, scope: string) =>
  Object.entries(workflow.jobs)
    .filter(([, job]) =>
      new Function("github", "inputs", `return (${job.if})`)(
        { event_name: event },
        { sync_scope: scope },
      ),
    )
    .map(([name]) => name)

test.each([
  ["workflow_dispatch", "search_index_only", ["search_index"]],
  ["workflow_dispatch", "stock_only", ["sync"]],
  ["workflow_dispatch", "stock_and_price", ["sync"]],
  ["workflow_dispatch", "full_catalog", ["sync"]],
  ["workflow_dispatch", "derived", ["sync"]],
  ["workflow_dispatch", "migrations_only", ["migrations"]],
  ["workflow_dispatch", "audit_microcontrollers", ["migrations"]],
  ["schedule", "", ["sync"]],
  ["push", "", ["sync"]],
])("routes %s / %s to the intended job", (event, scope, jobs) => {
  expect(selectedJobs(event, scope)).toEqual(jobs)
})

test("index repair is an explicit choice and shares the production sync lock", () => {
  const scope = workflow.on.workflow_dispatch.inputs.sync_scope
  expect(scope.options).toContain("search_index_only")
  expect(scope.default).toBe("stock_only")
  expect(workflow.concurrency).toEqual({
    group: "production-d1-sync",
    "cancel-in-progress": false,
    queue: "max",
  })
  expect(selectedJobs("push", "search_index_only")).not.toContain(
    "search_index",
  )
  expect(selectedJobs("schedule", "search_index_only")).not.toContain(
    "search_index",
  )
})

test("nightly sync prepares a stock and price snapshot without uploading catalog tables", () => {
  const job = workflow.jobs.sync
  const scope = job.env?.SYNC_SCOPE
  expect(scope).toContain(
    "github.event_name == 'schedule' && 'stock_and_price'",
  )
  const prepare = job.steps.find(
    (step) => step.name === "Build prepared SQLite database",
  )
  expect(prepare?.run).toContain(
    "INCLUDE_STOCK_SNAPSHOT=1 SKIP_DERIVED_TABLES=1",
  )
  const upload = job.steps.find(
    (step) => step.name === "Upload selected data to D1",
  )
  expect(upload).toHaveProperty(
    "if",
    "env.SYNC_SCOPE == 'derived' || env.SYNC_SCOPE == 'full_catalog'",
  )
  const update = job.steps.find(
    (step) =>
      step.name ===
      "Sync stock quantities and live observations to every D1 stock table",
  )
  expect(update?.env?.STOCK_SYNC_INCLUDE_PRICES).toBe(
    "${{ env.SYNC_SCOPE == 'stock_and_price' && '1' || '0' }}",
  )
})

const catalogPrice = "1-:0.1579"
const smokePart = { lcsc: 7512, stock: null, price: catalogPrice }

test.each([
  {
    name: "unknown exact stock",
    first: smokePart,
    second: smokePart,
    pass: true,
  },
  {
    name: "exact stock changing between requests",
    first: { ...smokePart, stock: 385756 },
    second: { ...smokePart, stock: 0 },
    pass: true,
  },
  {
    name: "website price override",
    first: { ...smokePart, price: "1-:0.163", price_source: "jlcpcb_website" },
    second: smokePart,
    pass: true,
  },
  { name: "missing part", first: { ...smokePart, lcsc: 7519 }, pass: false },
  {
    name: "missing stock field",
    first: { lcsc: 7512, price: catalogPrice },
    pass: false,
  },
  { name: "invalid stock", first: { ...smokePart, stock: -1 }, pass: false },
  {
    name: "price mismatch on the normal request",
    first: smokePart,
    second: { ...smokePart, price: "1-:0.1" },
    pass: false,
  },
])(
  "stock sync verifies the API contract with $name",
  ({ first, second, pass }) => {
    const script = workflow.jobs.sync.steps.find(
      (step) => step.name === "Refresh and verify the production API cache",
    )?.run
    expect(script).toBeDefined()
    const directory = mkdtempSync(join(tmpdir(), "jlcsearch-sync-smoke-"))
    try {
      const result = Bun.spawnSync(
        [
          "bash",
          "-euo",
          "pipefail",
          "-c",
          `curl() {
          local body="$NORMAL_RESPONSE"
          for arg in "$@"; do
            if [[ "$arg" == *cachebust=1 ]]; then body="$REFRESHED_RESPONSE"; fi
          done
          while [[ "$1" != --output ]]; do shift; done
          printf '%s' "$body" > "$2"
        }
        ${script}`,
        ],
        {
          env: {
            ...process.env,
            CACHE_BUST_URL: "",
            RUNNER_TEMP: directory,
            SYNC_SCOPE: "stock_and_price",
            SMOKE_TEST_LCSC: "7512",
            SMOKE_TEST_D1_STOCK: "395771",
            SMOKE_TEST_SNAPSHOT_PRICE: catalogPrice,
            REFRESHED_RESPONSE: JSON.stringify({ components: [first] }),
            NORMAL_RESPONSE: JSON.stringify({
              components: [second ?? smokePart],
            }),
          },
        },
      )
      expect(result.exitCode).toBe(pass ? 0 : 1)
      expect(result.stdout.toString()).toContain(
        pass
          ? "Cached production API verified C7512"
          : "::error::Production API response",
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
)

test("index repair uses only the standalone rebuild, with explicit target and bounded batches", () => {
  const job = workflow.jobs.search_index
  expect(job.defaults?.run["working-directory"]).toBe("cf-proxy")
  expect(job.env?.DB_NAME).toBe("jlcsearch")
  expect(job.env?.FTS_BATCH_ROWS).toBe("1000")
  expect(job.env?.FTS_PAUSE_SECONDS).toBe("1")
  expect(job["timeout-minutes"]).toBe(360)
  expect(Number(job.env?.RETRY_MAX_ATTEMPTS)).toBeGreaterThan(1)
  const commands = job.steps.flatMap((step) => (step.run ? [step.run] : []))
  expect(
    commands.filter((command) => /wrangler|scripts\/.*\.sh/.test(command)),
  ).toEqual(["bash scripts/rebuild-search-index-fts-batched.sh --remote"])
  expect(commands.join("\n")).not.toMatch(
    /sync-db|sync-stock|migrations apply|kv bulk delete|setup:derived/,
  )
})

test("catalog sync uses the same paced rebuild settings", () => {
  const upload = workflow.jobs.sync.steps.find(
    (step) => step.name === "Upload selected data to D1",
  )
  expect(upload?.env?.FTS_BATCH_ROWS).toBe("1000")
  expect(upload?.env?.FTS_PAUSE_SECONDS).toBe("1")
})

test("catalog sync forwards its database and pacing to the shared rebuild", async () => {
  const source = await Bun.file(
    new URL("../cf-proxy/scripts/sync-db.sh", import.meta.url),
  ).text()
  const rebuildFunction = source.match(
    /rebuild_remote_search_fts_index\(\) \{[\s\S]*?\n\}/,
  )?.[0]
  expect(rebuildFunction).toBeDefined()
  const directory = mkdtempSync(join(tmpdir(), "jlcsearch-fts-delegation-"))
  try {
    // Execute only the wrapper with a local stub, never the production sync.
    writeFileSync(
      join(directory, "rebuild-search-index-fts-batched.sh"),
      '#!/bin/bash\nprintf "%s\\n" "$DB_NAME" "$FTS_BATCH_ROWS" "$FTS_PAUSE_SECONDS" "$@"\n',
    )
    const result = Bun.spawnSync(
      [
        "bash",
        "-c",
        `SCRIPT_DIR="$1"\nDB_NAME=fixture-db\nFTS_BATCH_ROWS=123\nFTS_PAUSE_SECONDS=2\n${rebuildFunction}\nrebuild_remote_search_fts_index`,
        "bash",
        directory,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString().trim().split("\n")).toEqual([
      "fixture-db",
      "123",
      "2",
      "--remote",
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
