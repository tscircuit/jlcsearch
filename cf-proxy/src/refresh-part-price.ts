import type { D1Database } from "@cloudflare/workers-types"
import { publishedStockUpdates } from "../../scripts/published-stock"
import { addCorsHeaders } from "./cache-service"
import { logD1OperationError } from "./d1-observability"
import { ExactPartNotFoundError, fetchExactStock } from "./requested-stock"

export async function refreshPartPrice(
  db: D1Database,
  lcsc: number,
  request: Request,
): Promise<Response | null> {
  const error = (status: number, error_code: string) => {
    const headers = new Headers({ "cache-control": "no-store" })
    addCorsHeaders(headers, request.headers.get("origin"))
    return Response.json({ error: { error_code } }, { status, headers })
  }
  const bearer = /^Bearer (\S+)$/i.exec(
    request.headers.get("authorization") ?? "",
  )
  if (!bearer) return error(401, "session_required")

  try {
    const response = await fetch(
      "https://api.tscircuit.com/sessions/check_staff",
      {
        headers: { authorization: `Bearer ${bearer[1]}` },
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      },
    )
    if (response.status === 401) return error(401, "invalid_session")
    if (!response.ok) return error(503, "staff_check_unavailable")
    const session: { is_tscircuit_staff?: boolean } | null =
      await response.json()
    if (session?.is_tscircuit_staff === false)
      return error(403, "staff_required")
    if (session?.is_tscircuit_staff !== true)
      return error(503, "staff_check_unavailable")
  } catch {
    return error(503, "staff_check_unavailable")
  }

  let part: Awaited<ReturnType<typeof fetchExactStock>> | null = null
  try {
    part = await fetchExactStock(lcsc)
  } catch (cause) {
    if (!(cause instanceof ExactPartNotFoundError))
      return error(502, "jlcpcb_unavailable")
  }
  const checkedAt = Math.floor(Date.now() / 1000)
  try {
    // D1 may contain only a subset of the published category tables.
    const { results } = await db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL",
      )
      .all<{ name: string; sql: string }>()
    const targets = results.map(({ name, sql }) => ({
      name,
      has_in_stock: Number(/\bin_stock\b/i.test(sql)),
    }))
    const updates = publishedStockUpdates(targets, "?1").map((sql) =>
      db.prepare(sql).bind(lcsc),
    )
    const metadata = part?.price_tiers
      ? [
          db
            .prepare(`INSERT INTO _jlcsearch_requested_parts
        (lcsc, requested_at, attempted_at, verified_at, component_json)
        VALUES (?1, ?2, ?2, ?2, ?3) ON CONFLICT(lcsc) DO UPDATE SET
          requested_at=MAX(requested_at, excluded.requested_at),
          attempted_at=MAX(attempted_at, excluded.attempted_at),
          verified_at=excluded.verified_at, component_json=excluded.component_json, last_error=NULL
        WHERE verified_at IS NULL OR verified_at <= excluded.verified_at`)
            .bind(lcsc, checkedAt, JSON.stringify(part)),
          db
            .prepare(`UPDATE _jlcsearch_live_stock SET price_tiers=?2, price_checked_at=?3
        WHERE lcsc=?1 AND (price_checked_at IS NULL OR price_checked_at <= ?3)`)
            .bind(lcsc, part.price_tiers, checkedAt),
        ]
      : [
          // Keep the saved price and its original timestamp. Stock is now read
          // from the live observation, including a confirmed absence.
          db
            .prepare(`UPDATE _jlcsearch_requested_parts SET component_json=json_remove(component_json,'$.stock'),
        last_error=?3 WHERE lcsc=?1 AND (verified_at IS NULL OR verified_at <= ?2)`)
            .bind(
              lcsc,
              checkedAt,
              part ? "jlcpcb_price_unavailable" : "part_not_found",
            ),
        ]
    await db.batch([
      db
        .prepare(`INSERT INTO _jlcsearch_live_stock (lcsc, observed_stock, checked_at)
        VALUES (?1, ?2, ?3) ON CONFLICT(lcsc) DO UPDATE SET
          observed_stock=excluded.observed_stock, checked_at=excluded.checked_at, expired=0
        WHERE checked_at <= excluded.checked_at`)
        .bind(lcsc, part?.stock ?? null, checkedAt),
      ...metadata,
      ...updates,
    ])
  } catch (cause) {
    logD1OperationError("refresh_part_price", cause)
    return error(503, "price_save_failed")
  }
  if (!part) return error(404, "part_not_found")
  if (!part.price_tiers) return error(502, "jlcpcb_price_unavailable")
  return null
}
