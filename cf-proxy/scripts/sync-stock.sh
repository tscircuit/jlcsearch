#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DB_NAME="${DB_NAME:-jlcsearch}"
SOURCE_DB_PATH="${SOURCE_DB_PATH:-${REPO_ROOT}/db.sqlite3}"
STOCK_BATCH_ROWS="${STOCK_BATCH_ROWS:-1000}"
STOCK_SYNC_INCLUDE_PRICES="${STOCK_SYNC_INCLUDE_PRICES:-0}"
STOCK_SYNC_TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/jlcsearch-stock-sync.XXXXXX")"

if command -v bunx >/dev/null 2>&1; then
  WRANGLER_CMD=(bunx wrangler)
else
  WRANGLER_CMD=(npx wrangler)
fi

run_wrangler() {
  bash "${SCRIPT_DIR}/retry-command.sh" "${WRANGLER_CMD[@]}" "$@"
}

cleanup() {
  if [[ "${KEEP_SYNC_TEMP:-0}" != "1" ]]; then
    rm -rf "${STOCK_SYNC_TEMP_DIR}"
  fi
}

trap cleanup EXIT

if [[ ! -s "${SOURCE_DB_PATH}" ]]; then
  echo "Source database does not exist or is empty: ${SOURCE_DB_PATH}" >&2
  exit 1
fi

if [[ ! "${STOCK_BATCH_ROWS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "STOCK_BATCH_ROWS must be a positive integer." >&2
  exit 1
fi

echo "Discovering deployed stock tables..."
stock_targets_query="$(cd "${REPO_ROOT}" && bun run scripts/generate-stock-sync-sql.ts --print-targets-query)"
if ! run_wrangler d1 execute "${DB_NAME}" --remote --json \
  --command "${stock_targets_query}" > "${STOCK_SYNC_TEMP_DIR}/targets.json"; then
  cat "${STOCK_SYNC_TEMP_DIR}/targets.json" >&2
  exit 1
fi

sync_fields="stock"
if [[ "${STOCK_SYNC_INCLUDE_PRICES}" == "1" ]]; then
  sync_fields="stock and price"
fi

echo "Generating ${sync_fields} D1 update batches..."
(
  cd "${REPO_ROOT}"
  SOURCE_DB_PATH="${SOURCE_DB_PATH}" \
    STOCK_SYNC_OUTPUT_DIR="${STOCK_SYNC_TEMP_DIR}" \
    STOCK_SYNC_TARGETS_PATH="${STOCK_SYNC_TEMP_DIR}/targets.json" \
    STOCK_BATCH_ROWS="${STOCK_BATCH_ROWS}" \
    STOCK_SYNC_INCLUDE_PRICES="${STOCK_SYNC_INCLUDE_PRICES}" \
    bun run scripts/generate-stock-sync-sql.ts
)

shopt -s nullglob
batch_files=("${STOCK_SYNC_TEMP_DIR}"/batch-*.sql)
if [[ "${#batch_files[@]}" -eq 0 ]]; then
  echo "Stock sync did not generate any update batches." >&2
  exit 1
fi

batch_count="${#batch_files[@]}"
batch_number=0
for batch_file in "${batch_files[@]}"; do
  batch_number=$((batch_number + 1))
  echo "Updating ${sync_fields} batch ${batch_number}/${batch_count}..."
  run_wrangler d1 execute "${DB_NAME}" --remote --file "${batch_file}"
done

echo "D1 ${sync_fields} sync complete."
