# BOM inventory freshness

Exact numeric or C-prefixed `/api/search?q=C7519` requests enroll that part in
`_jlcsearch_requested_parts`. This includes empty searches. The hourly live
inventory workflow refreshes recently requested parts in a separate job from
the category crawl, using JLCPCB's exact part-number website lookup. Requests remain active
for 30 days. No per-project allowlist is needed.

The refresh processes the oldest attempts first (up to 300 IDs and about ten
minutes per run). It batches D1 updates without a shared staging table and uses its own concurrency
group so catalog imports and long category crawls cannot block it. Failed lookups retain their previous verification
time, record an error, and fail the workflow after processing the other parts.
A validated empty supplier search is recorded as unknown and does not fail the
whole run; it never becomes zero stock. The workflow uploads its per-part report
for inspection. Monitor failures and
backlog as demand grows; the bounded queue is not a guarantee of hourly coverage
under an unlimited request rate.

Exact lookups bypass the cache. After six hours, they prefer a newer live
observation. Older counts keep their original `stock_checked_at` and include
`is_stock_stale: true`. Zero means sold out. Unknown stock stays `null`.
Broad searches filter for positive quantities, including stale counts.

A first lookup queues a refresh and returns available catalog data. Rebuild
saved circuits to update their inventory warnings.

## Staff price refresh

Signed-in staff can refresh one part directly or while estimating a board.

```sh
tsci quote refresh-component-price C2060769
tsci quote estimate board.circuit.tsx --quantity 30 --assembled 30 --refresh-price C2060769
```

The CLI uses the session from `tsci auth login` or `TSCIRCUIT_TOKEN` to send
`POST /components/list.json?search=C2060769&refresh_price=true` for the selected part.
Other BOM parts use ordinary jlcsearch lookups.
The API returns verified quantity tiers and `price_checked_at`.
A supplier lookup without valid tiers returns an error and preserves the saved price.

## Deploy and audit a BOM

Apply D1 migrations before deploying the Worker. Merge the workflow changes so
scheduled refreshes use the same code. A one-time BOM backfill uses a JSON array
of distinct IDs, e.g. `["C7519","C11702"]`:

```sh
REQUESTED_PARTS_FILE=/path/to/parts.json \
REQUESTED_STOCK_REPORT_PATH=/path/to/report.json \
  bun scripts/refresh-requested-stock.ts
```

This explicitly requeues the supplied parts. Compare every unique BOM ID against
`/api/search?q=<id>&limit=1`, preserving the mapping to all reference designators.
Do not infer zero from an empty JLCPCB response, an HTTP error, or a timeout.
