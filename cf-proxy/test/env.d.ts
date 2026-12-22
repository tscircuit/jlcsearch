declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database
    TEST_INVENTORY_MIGRATIONS: D1Migration[]
    EASYEDA_COMPONENT_CACHE: R2Bucket
    CACHE_KV: KVNamespace
  }

  export const env: ProvidedEnv
  export const SELF: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  }
}
