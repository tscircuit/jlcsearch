import { restoreClearedStock } from "./restore-cleared-stock"
import { invalidateStockCache } from "./invalidate-stock-cache"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { formatWebsitePriceTiers } from "../cf-proxy/src/requested-stock"
import {
  STOCK_SYNC_TARGETS_QUERY,
  type StockSyncTarget,
  createStockSyncBatchSql,
  stockSyncTargetsFromSchema,
} from "./generate-stock-sync-sql"
import {
  type LiveStockRow,
  livePriceUpdateSql,
  sqlString,
} from "./live-stock-policy"
import {
  DEFAULT_STOCK_CLEANUP_MAX_PAGES,
  expireUnverifiedStock,
} from "./expire-unverified-stock"
import { stockCleanupQueryFromEnv } from "./stock-cleanup-query"
export { expireUnverifiedStock } from "./expire-unverified-stock"

const ENDPOINT =
  "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList/v2"
// JLCPCB returns a null page beyond its first 100,000 results.
const MAX_WEBSITE_PAGE = 1000
const CRAWL_INTERVAL_SECONDS = 3600

export interface StockCategory {
  category: string
  subcategory: string
  next_page: number
  cycle: string
  expected_total: number | null
  consistent?: number
  web_category?: string | null
  web_subcategory?: string | null
}
export type Execute = (sql: string) => Promise<any[]>

export async function resolveStockCategory(
  c: StockCategory,
  execute: Execute,
  fetcher: typeof fetch = fetch,
): Promise<StockCategory> {
  // Retain the website key for alias grouping while a failed scan backs off.
  // Recheck its mapping when it is scheduled again.
  if (c.web_category && c.web_subcategory && (c.cycle || c.consistent !== 0))
    return c
  const samples: Array<{ lcsc: number }> =
    await execute(`SELECT lcsc FROM component_catalog
    WHERE category=${sqlString(c.category)} AND subcategory=${sqlString(c.subcategory)} ORDER BY stock DESC LIMIT 5;`)
  for (const sample of samples) {
    const response = await fetcher(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        currentPage: 1,
        pageSize: 25,
        keyword: `C${sample.lcsc}`,
        searchSource: "search",
        searchType: 2,
        componentBrandList: [],
        componentSpecificationList: [],
        componentAttributeList: [],
        paramList: [],
      }),
    })
    if (!response.ok) throw new Error(`JLCPCB taxonomy HTTP ${response.status}`)
    const body: any = await response.json()
    if (body.code !== 200 || !Array.isArray(body.data?.componentPageInfo?.list))
      throw new Error("Invalid JLCPCB taxonomy response")
    const row = body.data.componentPageInfo.list.find(
      (row: any) => row.componentCode === `C${sample.lcsc}`,
    )
    if (!row) continue
    // Website response fields reverse the order of the request fields.
    if (
      typeof row.secondSortName !== "string" ||
      !row.secondSortName.trim() ||
      typeof row.firstSortName !== "string" ||
      !row.firstSortName.trim() ||
      row.firstSortName !== row.componentTypeEn
    )
      throw new Error("Invalid JLCPCB category mapping")
    return {
      ...c,
      web_category: row.secondSortName,
      web_subcategory: row.firstSortName,
    }
  }
  throw new Error(
    `Could not resolve website category for ${c.category}/${c.subcategory}`,
  )
}

export async function fetchCatalogPage(
  category: string,
  subcategory: string,
  page: number,
  fetcher: typeof fetch = fetch,
) {
  if (
    !category.trim() ||
    !subcategory.trim() ||
    !Number.isSafeInteger(page) ||
    page < 1
  )
    throw new Error("Invalid stock category or page")
  const response = await fetcher(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({
      currentPage: page,
      pageSize: 100,
      keyword: "",
      firstSortName: category,
      secondSortName: subcategory,
      searchSource: "search",
      searchType: 2,
      componentBrandList: [],
      componentSpecificationList: [],
      componentAttributeList: [],
      paramList: [],
    }),
  })
  if (!response.ok) throw new Error(`JLCPCB HTTP ${response.status}`)
  const body: any = await response.json()
  const info = body.data?.componentPageInfo
  if (
    body.code !== 200 ||
    !Number.isSafeInteger(info?.total) ||
    info.total <= 0 ||
    !Array.isArray(info.list) ||
    info.list.length > 100
  )
    throw new Error(
      `Incomplete JLCPCB stock page for ${category}/${subcategory}: code=${body.code}, total=${info?.total}, rows=${info?.list?.length}`,
    )
  // Check the raw page size before removing duplicate or malformed rows.
  const expectedLength = Math.max(
    0,
    Math.min(100, info.total - (page - 1) * 100),
  )
  if (info.list.length !== expectedLength)
    throw new Error("Incomplete JLCPCB pagination")
  return { total: info.total as number, list: info.list as any[] }
}

export async function fetchStockPage(
  category: string,
  subcategory: string,
  page: number,
  fetcher: typeof fetch = fetch,
) {
  const info = await fetchCatalogPage(category, subcategory, page, fetcher)
  const distinct = new Map<number, LiveStockRow>()
  let duplicateRows = 0
  let rejectedRows = 0
  for (const product of info.list) {
    const code = product?.componentCode
    const lcsc =
      typeof code === "string" && /^C[1-9]\d*$/.test(code)
        ? Number(code.slice(1))
        : NaN
    if (
      product?.componentTypeEn !== subcategory ||
      !Number.isSafeInteger(lcsc) ||
      !Number.isSafeInteger(product.stockCount) ||
      product.stockCount < 0
    ) {
      rejectedRows++
      continue
    }
    if (distinct.has(lcsc)) duplicateRows++
    // Keep the last validated quantity, as with duplicates across pages.
    const priceTiers =
      formatWebsitePriceTiers(product.componentPrices) ??
      distinct.get(lcsc)?.price_tiers
    distinct.set(lcsc, {
      lcsc,
      stock: product.stockCount,
      ...(priceTiers && { price_tiers: priceTiers }),
    })
  }
  if (info.list.length && !distinct.size)
    throw new Error(
      `No valid live stock rows for ${category}/${subcategory} page ${page}: rejected=${rejectedRows}`,
    )
  return {
    total: info.total,
    rows: [...distinct.values()],
    duplicateRows,
    rejectedRows,
  }
}

const predicate = (c: StockCategory) =>
  `category=${sqlString(c.category)} AND subcategory=${sqlString(c.subcategory)}`

const expiryCutoff = "unixepoch() - policy.max_age_seconds"
const expiringBeforeNextRun = `live.expired = 0 AND live.observed_stock IS NOT NULL
  AND live.checked_at BETWEEN ${expiryCutoff} AND ${expiryCutoff} + ${CRAWL_INTERVAL_SECONDS}`

// Use the source that verified the quantity. Exact checks may only have a
// catalog category. Include overdue checks even if expiry cleanup fell behind.
const stockDeadlines = `SELECT
  COALESCE(live.category, part.category) AS category,
  COALESCE(live.subcategory, part.subcategory) AS subcategory,
  MIN(live.checked_at) FILTER (WHERE ${expiringBeforeNextRun}) AS oldest_check,
  MIN(live.checked_at) FILTER (WHERE live.expired=1 OR live.checked_at < ${expiryCutoff}) AS oldest_expired
FROM _jlcsearch_stock_policy AS policy
CROSS JOIN _jlcsearch_live_stock AS live
LEFT JOIN component_catalog AS part ON live.category IS NULL AND part.lcsc=live.lcsc
WHERE policy.id=1 AND live.observed_stock IS NOT NULL
  AND (live.expired=1 OR (live.expired=0 AND live.checked_at <= ${expiryCutoff} + ${CRAWL_INTERVAL_SECONDS}))
GROUP BY 1, 2`

// One website scan serves all its catalog aliases. Use their highest
// priority and the most recently saved cursor, even on different aliases.
export const CATEGORY_CRAWL_QUERY = `SELECT * FROM (
SELECT c.category, c.subcategory,
  COALESCE(p.next_page, 1) AS next_page, COALESCE(p.cycle, '') AS cycle,
  p.expected_total, COALESCE(p.consistent, 1) AS consistent, p.web_category, p.web_subcategory,
  MAX(COALESCE(p.completed_at, 0), COALESCE(p.attempted_at, 0)) AS last_visit,
  MIN(d.oldest_check) OVER website AS oldest_check,
  MIN(d.oldest_expired) OVER website AS oldest_expired,
  MAX(EXISTS(SELECT 1 FROM component_catalog AS part
    WHERE part.category=c.category AND part.subcategory=c.subcategory
      AND NOT EXISTS (SELECT 1 FROM _jlcsearch_live_stock AS o WHERE o.lcsc=part.lcsc)
  )) OVER website AS has_unverified,
  ROW_NUMBER() OVER (website
    ORDER BY MAX(p.completed_at, p.attempted_at) DESC, (p.cycle != '') DESC,
      c.category, c.subcategory) AS alias_rank
FROM (SELECT DISTINCT category, subcategory FROM component_catalog
  WHERE category IS NOT NULL AND category != '' AND subcategory IS NOT NULL AND subcategory != '') AS c
LEFT JOIN _jlcsearch_stock_categories AS p
  ON p.category=c.category AND p.subcategory=c.subcategory
LEFT JOIN (${stockDeadlines}) AS d ON d.category=c.category AND d.subcategory=c.subcategory
WINDOW website AS (PARTITION BY p.web_category IS NULL, p.web_subcategory IS NULL,
  COALESCE(p.web_category, c.category), COALESCE(p.web_subcategory, c.subcategory))
) AS queue
WHERE alias_rank=1
  AND (cycle != '' OR consistent != 0 OR last_visit <= unixepoch() - ${CRAWL_INTERVAL_SECONDS})
ORDER BY oldest_check IS NULL, oldest_check,
  oldest_expired IS NULL, oldest_expired, has_unverified DESC,
  (cycle != '') DESC, last_visit, category, subcategory;`

export async function crawlCategory({
  category: c,
  execute,
  targets,
  maxPages,
  fetcher = fetch,
  onPageAttempt,
  now = () => Math.floor(Date.now() / 1000),
}: {
  category: StockCategory
  execute: Execute
  targets: StockSyncTarget[]
  maxPages: number
  fetcher?: typeof fetch
  onPageAttempt?: () => void
  now?: () => number
}) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1)
    throw new Error("Invalid page budget")
  // Older runs could leave a cursor on a permanently unreachable page.
  const resume = c.next_page <= MAX_WEBSITE_PAGE
  let page = resume ? c.next_page : 1
  const cycle = (resume && c.cycle) || randomUUID()
  let total = resume ? c.expected_total : null
  let consistent = page === 1 ? 1 : (c.consistent ?? 1)
  let pages = 0
  let checked = 0
  let duplicateRows = 0
  let rejectedRows = 0
  let complete = false
  let batch: LiveStockRow[] = []
  const flush = async () => {
    if (!batch.length) return
    // Page order can change while the total stays constant. Apply the last
    // valid quantity once, then let the distinct-count check reject coverage.
    const distinct = [...new Map(batch.map((row) => [row.lcsc, row])).values()]
    await execute(`${createStockSyncBatchSql(distinct, targets, true)}
      ${livePriceUpdateSql(batch)}
      INSERT INTO _jlcsearch_stock_categories
        (category, subcategory, next_page, cycle, expected_total, attempted_at, consistent, web_category, web_subcategory)
      VALUES (${sqlString(c.category)},${sqlString(c.subcategory)},${page},${sqlString(cycle)},${total},${now()},${consistent},${sqlString(c.web_category)},${sqlString(c.web_subcategory)})
      ON CONFLICT(category, subcategory) DO UPDATE SET
        next_page=excluded.next_page, cycle=excluded.cycle,
        expected_total=excluded.expected_total, attempted_at=excluded.attempted_at, consistent=excluded.consistent,
        web_category=excluded.web_category, web_subcategory=excluded.web_subcategory;`)
    batch = []
  }
  while (pages < maxPages && page <= MAX_WEBSITE_PAGE) {
    onPageAttempt?.()
    const result = await fetchStockPage(
      c.web_category || c.category,
      c.web_subcategory || c.subcategory,
      page,
      fetcher,
    )
    pages++
    duplicateRows += result.duplicateRows
    rejectedRows += result.rejectedRows
    // Valid observations still refresh stock, but a damaged page cannot
    // prove that parts absent from this pass have disappeared upstream.
    if (result.duplicateRows || result.rejectedRows) {
      consistent = 0
      console.warn(
        `${c.category}/${c.subcategory} page ${page}: duplicates=${result.duplicateRows}, rejected=${result.rejectedRows}`,
      )
    }
    // Keep making progress through a changing category. Restarting on each
    // change would permanently strand the later pages of large categories.
    // Such a pass can update observations but cannot infer missing parts.
    if (total !== null && total !== result.total) consistent = 0
    total = result.total
    const checkedAt = now()
    batch.push(
      ...result.rows.map((row) => ({
        ...row,
        stock_checked_at: checkedAt,
        category: c.category,
        subcategory: c.subcategory,
        seen_cycle: cycle,
      })),
    )
    checked += result.rows.length
    page++
    complete = (page - 1) * 100 >= total
    if (batch.length >= 1000 || complete) await flush()
    if (complete || page > MAX_WEBSITE_PAGE) break
    await Bun.sleep(250)
  }
  await flush()
  const truncated = !complete && page > MAX_WEBSITE_PAGE
  if (truncated)
    console.warn(
      `${c.category}/${c.subcategory}: reached the JLCPCB page limit (${total} advertised parts)`,
    )
  if (complete) {
    const [{ count }] = await execute(
      `SELECT COUNT(*) AS count FROM _jlcsearch_live_stock WHERE ${predicate(c)} AND seen_cycle=${sqlString(cycle)};`,
    )
    if (count !== total) consistent = 0
  }
  // Partial coverage can update observations but never prove absence.
  const restarted = truncated || (complete && !consistent)
  if (restarted) {
    await execute(
      `UPDATE _jlcsearch_stock_categories SET next_page=1, cycle='', expected_total=NULL, consistent=1 WHERE ${predicate(c)};`,
    )
    complete = false
  }
  if (complete) {
    // Only a complete, duplicate-free scan can establish missing parts. Keep
    // their metadata and publish unknown rather than inventing zero stock.
    const source =
      c.web_category && c.web_subcategory
        ? `(category, subcategory) IN (SELECT category, subcategory
          FROM _jlcsearch_stock_categories WHERE web_category=${sqlString(c.web_category)}
          AND web_subcategory=${sqlString(c.web_subcategory)})`
        : predicate(c)
    // Catalog labels can disagree with JLCPCB. Only reconcile observations
    // from this source. Exact lookups without a source expire normally.
    while (true) {
      const missing: { lcsc: number }[] = await execute(`SELECT lcsc FROM (
        SELECT lcsc FROM component_catalog AS part WHERE ${source}
          AND NOT EXISTS (SELECT 1 FROM _jlcsearch_live_stock AS live WHERE live.lcsc=part.lcsc)
        UNION ALL SELECT lcsc FROM _jlcsearch_live_stock WHERE ${source}
      ) AS known WHERE NOT EXISTS (SELECT 1 FROM _jlcsearch_live_stock AS o
        WHERE o.lcsc=known.lcsc AND o.seen_cycle=${sqlString(cycle)}) LIMIT 1000;`)
      if (!missing.length) break
      await execute(
        createStockSyncBatchSql(
          missing.map((row) => ({
            ...row,
            stock: null,
            stock_checked_at: now(),
            category: c.category,
            subcategory: c.subcategory,
            seen_cycle: cycle,
          })),
          targets,
          true,
        ),
      )
    }
    await execute(`UPDATE _jlcsearch_stock_categories SET next_page=1, cycle='', expected_total=NULL,
      consistent=1, completed_at=${now()} WHERE ${predicate(c)};`)
  }
  return {
    pages,
    checked,
    duplicateRows,
    rejectedRows,
    complete,
    truncated,
    restarted,
  }
}

export async function markStaleStock(execute: Execute, maxBatches = 100) {
  const stale = `expired=0 AND checked_at < unixepoch() -
    (SELECT max_age_seconds FROM _jlcsearch_stock_policy WHERE id=1)`
  let expired = 0
  for (let i = 0; i < maxBatches; i++) {
    const rows: { lcsc: number }[] =
      await execute(`SELECT lcsc FROM _jlcsearch_live_stock
      WHERE ${stale}
      ORDER BY checked_at, lcsc LIMIT 1000;`)
    if (!rows.length) break
    // Leave the published quantity in place. An exact refresh may have
    // verified the part between the read and this write.
    await execute(`UPDATE _jlcsearch_live_stock SET expired=1
      WHERE lcsc IN (${rows.map((row) => row.lcsc).join(",")}) AND ${stale};`)
    expired += rows.length
  }
  return expired
}

export const STOCK_COVERAGE_QUERY = `SELECT
  COUNT(*) AS catalog_parts,
  COUNT(live.lcsc) AS ever_checked,
  COUNT(CASE WHEN live.checked_at >= unixepoch() - 86400 THEN 1 END) AS checked_within_24h,
  COUNT(CASE WHEN live.checked_at >= unixepoch() - 172800 THEN 1 END) AS checked_within_48h,
  COUNT(CASE WHEN live.checked_at >= unixepoch() - policy.max_age_seconds THEN 1 END) AS within_freshness_limit,
  COUNT(CASE WHEN ${expiringBeforeNextRun} THEN 1 END) AS expiring_before_next_run,
  policy.grace_until, policy.max_age_seconds
FROM component_catalog AS c LEFT JOIN _jlcsearch_live_stock AS live ON live.lcsc=c.lcsc
CROSS JOIN _jlcsearch_stock_policy AS policy WHERE policy.id=1;`

export async function remoteExecute(sql: string): Promise<any[]> {
  const cfDirectory = path.resolve(import.meta.dir, "../cf-proxy")
  if (/^\s*SELECT\b/i.test(sql)) {
    const child = Bun.spawn(
      [
        "bash",
        "scripts/retry-command.sh",
        "bunx",
        "wrangler",
        "d1",
        "execute",
        process.env.DB_NAME || "jlcsearch",
        "--remote",
        "--json",
        "--command",
        sql,
      ],
      { cwd: cfDirectory, stdout: "pipe", stderr: "inherit" },
    )
    const output = await new Response(child.stdout).text()
    if ((await child.exited) !== 0) throw new Error("D1 stock query failed")
    const results = JSON.parse(output)
    if (
      !Array.isArray(results) ||
      results.length !== 1 ||
      results[0].success !== true ||
      !Array.isArray(results[0].results)
    )
      throw new Error("Invalid D1 stock response")
    return results[0].results
  }
  const directory = await mkdtemp(path.join(tmpdir(), "jlcsearch-live-stock-"))
  const filename = path.join(directory, "command.sql")
  try {
    await Bun.write(filename, sql)
    const child = Bun.spawn(
      [
        "bash",
        "scripts/retry-command.sh",
        "bunx",
        "wrangler",
        "d1",
        "execute",
        process.env.DB_NAME || "jlcsearch",
        "--remote",
        "--json",
        "--file",
        filename,
      ],
      { cwd: cfDirectory, stdout: "pipe", stderr: "inherit" },
    )
    const output = await new Response(child.stdout).text()
    if ((await child.exited) !== 0) throw new Error("D1 stock command failed")
    return []
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function main() {
  if (process.argv.includes("--preview")) {
    // Production reads only: use its actual taxonomy to validate broad API
    // coverage before enabling the rotating writer or its rollout clock.
    const categories: Array<{
      category: string
      subcategory: string
      parts: number
    }> = await remoteExecute(`SELECT category, subcategory, COUNT(*) AS parts
      FROM component_catalog WHERE category IS NOT NULL AND category != ''
      AND subcategory IS NOT NULL AND subcategory != ''
      GROUP BY category, subcategory ORDER BY COUNT(*) DESC LIMIT 5;`)
    const report = []
    for (const category of categories) {
      console.log(JSON.stringify({ preview_category: category }))
      try {
        const resolved = await resolveStockCategory(
          { ...category, next_page: 1, cycle: "", expected_total: null },
          remoteExecute,
        )
        const page = await fetchStockPage(
          resolved.web_category!,
          resolved.web_subcategory!,
          1,
        )
        const current: Array<{ lcsc: number; stock: number | null }> =
          await remoteExecute(
            `SELECT lcsc, stock FROM component_catalog WHERE lcsc IN (${page.rows.map((row) => row.lcsc).join(",")});`,
          )
        const byCode = new Map(page.rows.map((row) => [row.lcsc, row.stock]))
        report.push({
          ...category,
          web_category: resolved.web_category,
          web_subcategory: resolved.web_subcategory,
          website_parts: page.total,
          compared: current.length,
          mismatched: current.filter(
            (row) => row.stock !== byCode.get(row.lcsc),
          ).length,
          stale_positive: current.filter(
            (row) =>
              row.stock !== null && row.stock > 0 && byCode.get(row.lcsc) === 0,
          ).length,
        })
      } catch (error) {
        report.push({ ...category, error: String(error) })
      }
    }
    console.log(JSON.stringify(report, null, 2))
    await Bun.write(
      process.env.LIVE_STOCK_REPORT_PATH || "live-stock-report.json",
      JSON.stringify(report, null, 2),
    )
    if (report.some((row) => "error" in row))
      throw new Error("Live stock preview found unsupported categories")
    return
  }
  // A production-free probe validates the actual website response in Actions.
  if (process.argv.includes("--probe")) {
    const category = process.env.LIVE_STOCK_CATEGORY || "Switches"
    const subcategory = process.env.LIVE_STOCK_SUBCATEGORY || "Slide Switches"
    const first = await fetchStockPage(category, subcategory, 1)
    console.log(
      JSON.stringify({
        category,
        subcategory,
        total: first.total,
        checked: first.rows.length,
        rows: first.rows,
      }),
    )
    return
  }
  await runLiveStockCrawl().finally(invalidateStockCache)
}

export async function runLiveStockCrawl({
  env = process.env,
  execute = remoteExecute,
  createCleanupExecute = () => stockCleanupQueryFromEnv(env),
  fetcher = fetch,
  cleanupPause = () => Bun.sleep(1000),
}: {
  env?: Record<string, string | undefined>
  execute?: Execute
  createCleanupExecute?: () => Promise<Execute>
  fetcher?: typeof fetch
  cleanupPause?: () => Promise<unknown>
} = {}) {
  const maxPages = Number(env.LIVE_STOCK_MAX_PAGES || 1000)
  const pagesPerCategory = Number(env.LIVE_STOCK_PAGES_PER_CATEGORY || 1000)
  const cleanupMaxPages = Number(
    env.LIVE_STOCK_CLEANUP_MAX_PAGES || DEFAULT_STOCK_CLEANUP_MAX_PAGES,
  )
  if (
    ![maxPages, pagesPerCategory].every(
      (n) => Number.isSafeInteger(n) && n > 0 && n <= 2000,
    )
  )
    throw new Error("Invalid live stock crawl budget")
  if (
    !Number.isSafeInteger(cleanupMaxPages) ||
    cleanupMaxPages < 0 ||
    cleanupMaxPages > 1000
  )
    throw new Error("Invalid stock cleanup page budget")
  const targets = stockSyncTargetsFromSchema(
    await execute(STOCK_SYNC_TARGETS_QUERY),
  )
  if (
    !targets.some((t) => t.name === "component_catalog") ||
    !targets.some((t) => t.name === "search_index")
  )
    throw new Error("Missing required production stock tables")
  const cleanupErrors: { stage: string; error: string }[] = []
  const runCleanup = async (stage: string, action: () => Promise<number>) => {
    try {
      return await action()
    } catch (error) {
      const failure = { stage, error: String(error) }
      cleanupErrors.push(failure)
      console.error(
        JSON.stringify({ event: "stock_cleanup_error", ...failure }),
      )
      // Partial work may have succeeded. Keep its checkpoint and do not report
      // zero cleared parts as though cleanup finished successfully.
      return null
    }
  }
  const expired = await runCleanup("expired_stock", () =>
    markStaleStock(execute),
  )
  const cleanup = cleanupMaxPages
    ? Promise.resolve().then(createCleanupExecute)
    : null
  const unverifiedExpired = cleanup
    ? await runCleanup("unverified_stock", async () =>
        expireUnverifiedStock(
          await cleanup,
          targets,
          cleanupMaxPages,
          cleanupPause,
        ),
      )
    : 0
  const restorationCandidates =
    cleanup && unverifiedExpired !== null
      ? await runCleanup("restore_cleared_stock", async () =>
          restoreClearedStock(
            await cleanup,
            targets,
            cleanupMaxPages,
            cleanupPause,
          ),
        )
      : 0
  const categories: (StockCategory & { oldest_check: number | null })[] =
    await execute(CATEGORY_CRAWL_QUERY)
  const dueCategories = categories.filter((c) => c.oldest_check != null).length
  let remainingDue = dueCategories
  let pages = 0
  let checked = 0
  let failures = 0
  let duplicateRows = 0
  let rejectedRows = 0
  let truncatedCategories = 0
  let consecutiveFailures = 0
  const visited = new Set<string>()
  for (const category of categories) {
    if (pages >= maxPages || consecutiveFailures >= 3) break
    // Split the remaining budget among sources at risk. Small scans return
    // their unused share immediately. Ordinary rotation gets the balance.
    const remaining = maxPages - pages
    let allowance = remaining
    if (category.oldest_check != null) {
      allowance = Math.ceil(remaining / remainingDue)
      remainingDue--
    }
    let attempts = 0
    try {
      const resolved = await resolveStockCategory(category, execute, fetcher)
      const website = JSON.stringify([
        resolved.web_category,
        resolved.web_subcategory,
      ])
      if (visited.has(website)) {
        // A previously unmapped alias resolved to a source visited this run.
        // Save the mapping without claiming a second successful scan.
        await execute(`INSERT INTO _jlcsearch_stock_categories
          (category,subcategory,web_category,web_subcategory)
          VALUES (${sqlString(category.category)},${sqlString(category.subcategory)},
            ${sqlString(resolved.web_category)},${sqlString(resolved.web_subcategory)})
          ON CONFLICT(category,subcategory) DO UPDATE SET
            web_category=excluded.web_category,web_subcategory=excluded.web_subcategory;`)
        continue
      }
      visited.add(website)
      const result = await crawlCategory({
        category: resolved,
        execute,
        targets,
        maxPages: Math.min(pagesPerCategory, allowance),
        fetcher,
        onPageAttempt: () => {
          attempts++
        },
      })
      consecutiveFailures = 0
      if (result.truncated) truncatedCategories++
      pages += result.pages
      checked += result.checked
      duplicateRows += result.duplicateRows
      rejectedRows += result.rejectedRows
      console.log(JSON.stringify({ ...category, ...result }))
    } catch (error) {
      failures++
      // A failed request costs one page, not the remaining run. Also bound
      // taxonomy failures and stop after repeated upstream errors.
      consecutiveFailures++
      pages += Math.max(1, attempts)
      console.error(
        `${category.category}/${category.subcategory}: ${String(error)}`,
      )
      // Retain its cursor but stop prioritizing a failing scan. On resuming,
      // it can update quantities but cannot infer missing parts in this pass.
      await execute(`INSERT INTO _jlcsearch_stock_categories (category, subcategory, attempted_at,consistent)
        VALUES (${sqlString(category.category)},${sqlString(category.subcategory)},unixepoch(),0)
        ON CONFLICT(category, subcategory) DO UPDATE SET attempted_at=excluded.attempted_at, cycle='', consistent=0;`)
    }
  }
  const coverage = await execute(STOCK_COVERAGE_QUERY)
  const report = {
    pages,
    checked,
    dueCategories,
    truncatedCategories,
    expired,
    unverifiedExpired,
    restorationCandidates,
    cleanup: {
      maxPages: cleanupMaxPages,
      unverifiedStatus: !cleanupMaxPages
        ? "disabled"
        : unverifiedExpired === null
          ? "failed"
          : "completed",
      errors: cleanupErrors,
    },
    failures,
    duplicateRows,
    rejectedRows,
    coverage,
  }
  console.log(JSON.stringify(report, null, 2))
  await Bun.write(
    env.LIVE_STOCK_REPORT_PATH || "live-stock-report.json",
    JSON.stringify(report, null, 2),
  )
  // Mark maintenance failures only after crawling and saving the report, so
  // they stay visible in Actions without preventing fresh observations.
  if (failures || cleanupErrors.length)
    throw new Error(
      `${failures} stock categories and ${cleanupErrors.length} cleanup stages failed; completed observations and cleanup checkpoints were retained`,
    )
}

if (import.meta.main) await main()
