import {
  defineWorkersConfig,
  readD1Migrations,
} from "@cloudflare/vitest-pool-workers/config"
import { inventoryMigrations } from "../tests/fixtures/inventory-migrations"

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations("./migrations")
  const inventory = migrations.filter(({ name }) =>
    inventoryMigrations.includes(name),
  )
  if (inventory.length !== inventoryMigrations.length)
    throw new Error("Missing inventory migration")

  return {
    test: {
      poolOptions: {
        workers: {
          wrangler: { configPath: "./wrangler.toml" },
          miniflare: {
            bindings: { TEST_INVENTORY_MIGRATIONS: inventory },
            kvNamespaces: ["CACHE_KV"],
            r2Buckets: ["EASYEDA_COMPONENT_CACHE"],
          },
        },
      },
    },
  }
})
