# BOM inventory freshness

Exact numeric or C-prefixed `/api/search?q=C7519` requests enroll that part in
`_jlcsearch_requested_parts`. This includes empty searches. The hourly live
inventory workflow refreshes recently requested parts in a separate job from
the category crawl, using JLCPCB's exact part-number website lookup. Requests remain active
for 30 days. No per-project allowlist is needed.

The refresh processes up to 300 IDs per run (about ten minutes at a 500 ms
lookup pause). It skips parts verified within the last six hours unless they
were explicitly requeued, and prioritizes the queue in tiers: explicit requeues
(`REQUESTED_PARTS_FILE` audits and previously verified parts reset to
`attempted_at = 0`) run first; next, up to 200 slots are reserved for actively
re-requested stale verified parts (`requested_at > MAX(attempted_at, verified_at)`)
and up to 100 slots for never-attempted IDs (most recently requested first),
with healthy active parts (oldest verification first) running ahead of the
new-ID quota, failed-then-re-requested parts retrying round-robin (oldest
attempt first) right after it, and unused slots from either bucket spilling
over to the other; any remaining capacity refreshes idle verified parts (not
re-requested since their last verification, oldest first) before retrying
un-re-requested failed lookups.
It batches D1 updates without a shared staging table and uses its own concurrency
group so catalog imports and long category crawls cannot block it. Failed lookups retain their previous verification
time, record an error, and fail the workflow after processing the other parts.
A validated empty supplier search is recorded as unknown and does not fail the
whole run; it never becomes zero stock. The workflow uploads its per-part report
for inspection. Monitor failures and
backlog as demand grows; the bounded queue is not a guarantee of hourly coverage
under an unlimited request rate.

Verified exact results survive nightly catalog replacements, including metadata
for parts absent from the upstream snapshot. Stock also updates every existing
category table through the normal stock-sync policy. Exact API responses bypass
cached empty results and preserve `stock: null` for unknown data and `stock: 0`
for a confirmed zero. After six hours without a successful exact refresh, an
exact lookup uses a newer live observation within the live-stock freshness
window, if available. The response includes `stock_checked_at` when available.
Broad text searches continue filtering for positive stock.

A first lookup enrolls a new part; it does not synchronously call JLCPCB. Until
the next successful scheduled refresh it returns existing catalog stock, or an
empty result if no metadata exists. The availability caller must distinguish
unknown stock from confirmed zero. Existing saved circuit warnings require a
rebuild after the inventory data is corrected.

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
