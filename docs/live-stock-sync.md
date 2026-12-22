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

The crawler fills empty quantities once from verified observations. It keeps
original timestamps and skips unindexed tables. Set `cleanup_max_pages` to zero
to pause both cleanup and recovery.

## Response validation and recovery

Partial scans update only verified rows. Failed runs can resume safely.
Keep the `production-d1-sync` lock for shared staging writes.

### Read-only probe

```sh
bun scripts/crawl-live-stock.ts --probe
```

## Inventory response cache

Staff and scheduled writes rotate the inventory cache key. Changes can take
time to propagate. Exact LCSC reads bypass the cache. Listings stay fresh
for 15 minutes with up to an hour of stale fallback.
