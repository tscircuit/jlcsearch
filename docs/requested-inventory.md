# BOM inventory freshness

Exact searches such as `/api/search?q=C7519` bypass the cache and enroll parts
for 30 days, including misses. Each hourly run checks up to 300 parts, oldest
attempts first. The latest verified stock wins across exact and category checks.

The six-hour exact freshness window affects only the stale label.
Stock results always include `is_stock_stale` and `stock_checked_at` (UTC or
`null` without a matching check). Zero means sold out. A confirmed absence
clears stock to `null`. Timeouts keep the last count and check time.
Broad search includes only positive counts, including stale ones.

## Staff price refresh

Signed-in staff can refresh one part directly or while estimating a board.

```sh
tsci quote refresh-component-price C2060769
tsci quote estimate board.circuit.tsx --quantity 30 --assembled 30 --refresh-price C2060769
```

The CLI uses the session from `tsci auth login` or `TSCIRCUIT_TOKEN` to send
`POST /components/list.json?search=C2060769&refresh_price=true` for the selected part.
Other BOM parts use ordinary jlcsearch lookups.
The API returns verified quantity tiers and `price_checked_at`. Without valid
tiers, it updates verified stock, preserves the saved price and returns an error.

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
