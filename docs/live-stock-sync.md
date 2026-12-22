# Live inventory synchronization

JLCPCB supplies stock. The jlcparts archive supplies metadata.

## Rotation and coverage

`Refresh live inventory` runs hourly with a default budget of 1,000 pages.
Catalog aliases share one scan per JLCPCB category.

- **Priority scans** are due after 24 hours by default. They use up to half
  the budget, capped at 50 pages per category. Above 1,000 parts, they
  prioritize in-stock items.
- **Full scans** resume saved pages first. Only a complete scan of a part’s
  source can mark it missing.

Check `priorityRefresh` and `within_freshness_limit` in `live-stock-coverage`.
Adjust `max_pages` and `pages_per_category` as needed.

## Stock precedence and expiration

D1 keeps the latest verified quantity across imports. Zero means out of stock.
Missing or expired stock is `NULL`. The default lifetime is 72 hours.
Only verification updates `checked_at`.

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
