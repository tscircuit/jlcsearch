# Live inventory synchronization

JLCPCB supplies stock. The jlcparts archive supplies metadata.

## Rotation and coverage

`Refresh live inventory` runs hourly with a default budget of 1,000 pages.
Catalog aliases share one scan per JLCPCB category.

Each category takes the highest priority of its parts.

1. Expiring by the next run.
2. Expired, oldest check first.
3. Never verified.
4. Routine refreshes, resuming saved pages first.

JLCPCB caps results at 1,000 pages. Only a complete scan can mark parts missing.

In `live-stock-coverage`, check `expiring_before_next_run` for remaining
at-risk parts and `truncatedCategories` for partial scans at the page limit.

## Stock precedence and expiration

D1 keeps the last verified quantity across imports. After 72 hours by default,
listings label it stale. Stock filters still use that quantity. Only a new
verification updates `checked_at`. Zero means sold out. Missing stock is `NULL`.

Unverified archive stock has a seven-day grace period during rollout.
This sets the deadline to 24 hours from now.

```sql
UPDATE _jlcsearch_stock_policy SET grace_until = unixepoch() + 86400 WHERE id = 1;
```

## Restoring previously cleared counts

The hourly crawl makes one pass over the live table in LCSC order. It fills
empty published quantities from expired observations, including zeroes,
and leaves the original check times intact. A newer check or a published
quantity takes precedence. Each run processes up to `cleanup_max_pages`
additional pages of 1,000 observations. Setting that budget to zero pauses
both maintenance tasks. The repair uses the same index checks and paced
writes as the unverified stock cleanup. Tables without a usable LCSC
index are skipped and logged.

The `_jlcsearch_live_stock` row in `_jlcsearch_stock_cleanup_progress`
records the last completed page. A nonzero `completed_at` ends the pass.
The coverage report counts eligible observations in `restorationCandidates`.
An observation can already have a published count.

## Response validation and recovery

Partial scans update only verified rows. Failed runs can resume safely.
Keep the `production-d1-sync` lock for shared staging writes.

### Read-only probe

```sh
bun scripts/crawl-live-stock.ts --probe
```

## Inventory response cache

Clients revalidate inventory listings with the Worker. Staff writes and
scheduled publications rotate a shared KV generation for HTML and JSON
inventory results. This also invalidates cached empty searches. Filter
options use independent keys. A request that started before a refresh can
only populate the previous generation.

KV changes can take time to propagate across locations. Exact LCSC reads
bypass KV. Within a generation the Worker reuses results for 15 minutes
and can serve stale results for up to one hour while refreshing.
