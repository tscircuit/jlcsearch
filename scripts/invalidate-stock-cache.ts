import { $ } from "bun"
import path from "node:path"
import { STOCK_CACHE_GENERATION_KEY } from "../cf-proxy/src/cache-key"

// Rotate once per scheduled publication, including partial batches. Use the
// same binding, retry policy and generation key as the Worker deployment.
export async function invalidateStockCache() {
  const generation = crypto.randomUUID()
  await $`bash scripts/retry-command.sh bunx wrangler kv key put ${STOCK_CACHE_GENERATION_KEY} ${generation} --binding CACHE_KV --remote`.cwd(
    path.resolve(import.meta.dir, "../cf-proxy"),
  )
}
