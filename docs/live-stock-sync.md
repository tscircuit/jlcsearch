# Live inventory synchronization

JLCPCB supplies stock. The jlcparts archive supplies metadata.

## Rotation and coverage

`Refresh live inventory` runs hourly with a default budget of 1,000 pages.
Catalog aliases share one scan per JLCPCB category.

- Resume saved pages, then visit the oldest categories first. Stock due to
  expire by the next hourly run takes priority.
- JLCPCB caps results at 1,000 pages. Only a complete scan can mark parts
  missing.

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

## Response validation and recovery

Partial scans update only verified rows. Failed runs can resume safely.
Keep the `production-d1-sync` lock for shared staging writes.

### Read-only probe

```sh
bun scripts/crawl-live-stock.ts --probe
```

The client caches responses for five minutes. KV allows 15 minutes of
fresh data and up to one hour of stale fallback.
