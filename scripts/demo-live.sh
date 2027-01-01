#!/usr/bin/env bash
set -euo pipefail

# Run a live end-to-end demo against the running Archway Convert API and local
# PostgreSQL 18 instance with zero external credentials.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

ENV_FILE="${REPO_ROOT}/.env"
API_URL_OVERRIDE=""
TENANT_ID_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: ./scripts/demo-live.sh [--api-url <url>] [--tenant-id <uuid>] [--env-file <path>]

Exercises a live local Archway Convert stack (API + PostgreSQL 18 + Rust/WASM
rules kernel) in one command with zero external OIDC or Shopify credentials:

  1. Reads local ports, database settings, and CONVERT_ADMIN_TOKEN safely from .env.
  2. Verifies GET <api-url>/ready.
  3. Provisions or reuses a local demo tenant (demo-local) in PostgreSQL 18.
  4. Reads the tenant configuration via GET /v1/config/export.
  5. Evaluates a live ruleset via POST /v1/debug/trace-offer and asserts a
     non-empty JSON offer decision.
  6. Prints the live response and copy-paste curl commands.

Options:
  --api-url <url>     API base URL (default: http://127.0.0.1:${PORT:-4420}).
  --tenant-id <uuid>  Reuse an existing tenant UUID and skip PostgreSQL provisioning.
  --env-file <path>   Path to .env file (default: ./.env).
  -h, --help          Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --api-url)
      [[ $# -ge 2 ]] || { echo "Error: --api-url requires a value." >&2; exit 1; }
      API_URL_OVERRIDE="$2"
      shift 2
      ;;
    --tenant-id)
      [[ $# -ge 2 ]] || { echo "Error: --tenant-id requires a value." >&2; exit 1; }
      TENANT_ID_OVERRIDE="$2"
      shift 2
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "Error: --env-file requires a value." >&2; exit 1; }
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Run ./scripts/demo-live.sh --help for usage." >&2
      exit 1
      ;;
  esac
done

UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
if [[ -n "$TENANT_ID_OVERRIDE" && ! "$TENANT_ID_OVERRIDE" =~ $UUID_RE ]]; then
  echo "Error: --tenant-id must be a valid UUID." >&2
  exit 1
fi

load_env_file() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    while [[ "$line" == " "* || "$line" == $'\t'* ]]; do
      line="${line#?}"
    done
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export\ * ]]; then
      line="${line#export }"
      while [[ "$line" == " "* || "$line" == $'\t'* ]]; do
        line="${line#?}"
      done
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    case "$key" in
      PORT)
        if [[ -z "${PORT:-}" ]]; then PORT="$val"; fi
        ;;
      POSTGRES_PORT)
        if [[ -z "${POSTGRES_PORT:-}" ]]; then POSTGRES_PORT="$val"; fi
        ;;
      POSTGRES_DB)
        if [[ -z "${POSTGRES_DB:-}" ]]; then POSTGRES_DB="$val"; fi
        ;;
      POSTGRES_USER)
        if [[ -z "${POSTGRES_USER:-}" ]]; then POSTGRES_USER="$val"; fi
        ;;
      POSTGRES_PASSWORD)
        if [[ -z "${POSTGRES_PASSWORD:-}" ]]; then POSTGRES_PASSWORD="$val"; fi
        ;;
      MIGRATION_DATABASE_URL)
        if [[ -z "${MIGRATION_DATABASE_URL:-}" ]]; then MIGRATION_DATABASE_URL="$val"; fi
        ;;
      CONVERT_ADMIN_TOKEN)
        if [[ -z "${CONVERT_ADMIN_TOKEN:-}" ]]; then CONVERT_ADMIN_TOKEN="$val"; fi
        ;;
    esac
  done <"$file"
}

load_env_file "$ENV_FILE"

if ! command -v curl >/dev/null 2>&1; then
  echo "Error: curl is required to run ./scripts/demo-live.sh." >&2
  exit 1
fi

if [[ -z "${CONVERT_ADMIN_TOKEN:-}" ]]; then
  echo "Error: CONVERT_ADMIN_TOKEN is not set and could not be read from ${ENV_FILE}." >&2
  echo "Run ./scripts/quickstart.sh first or export CONVERT_ADMIN_TOKEN." >&2
  exit 1
fi

API_URL="${API_URL_OVERRIDE:-http://127.0.0.1:${PORT:-4420}}"
API_URL="${API_URL%/}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/convert-demo-live.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

compose_postgres_running() {
  if ! command -v docker >/dev/null 2>&1; then
    return 1
  fi
  local services
  services="$(docker compose -f "${REPO_ROOT}/docker-compose.yml" ps --status running --services 2>/dev/null || true)"
  printf '%s\n' "$services" | grep -qx 'postgres'
}

run_psql() {
  if compose_postgres_running; then
    docker compose -f "${REPO_ROOT}/docker-compose.yml" exec -T postgres \
      psql -v ON_ERROR_STOP=1 -Atq \
      -U "${POSTGRES_USER:-postgres}" \
      -d "${POSTGRES_DB:-convert}"
    return $?
  fi
  if command -v psql >/dev/null 2>&1; then
    if [[ -n "${POSTGRES_PASSWORD:-}" ]]; then
      PGHOST="127.0.0.1" \
      PGPORT="${POSTGRES_PORT:-5443}" \
      PGUSER="${POSTGRES_USER:-postgres}" \
      PGDATABASE="${POSTGRES_DB:-convert}" \
      PGPASSWORD="${POSTGRES_PASSWORD}" \
        psql -v ON_ERROR_STOP=1 -Atq
      return $?
    elif [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
      psql -v ON_ERROR_STOP=1 -Atq "${MIGRATION_DATABASE_URL}"
      return $?
    else
      PGHOST="127.0.0.1" \
      PGPORT="${POSTGRES_PORT:-5443}" \
      PGUSER="${POSTGRES_USER:-postgres}" \
      PGDATABASE="${POSTGRES_DB:-convert}" \
        psql -v ON_ERROR_STOP=1 -Atq
      return $?
    fi
  fi
  echo "Error: Neither a running Docker Compose postgres service nor a local psql binary was found." >&2
  echo "Start Docker Compose (\`docker compose up -d --build --wait\`), install psql, or pass --tenant-id <uuid>." >&2
  return 1
}

verify_export_response() {
  local body_file="$1"
  local expected_tenant="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const expected = process.argv[2].toLowerCase();
      if (!data || typeof data.tenantId !== "string" || data.tenantId.toLowerCase() !== expected) {
        console.error("Config export response did not match tenantId " + expected);
        process.exit(1);
      }
      const version = data.version === undefined ? "0" : String(data.version);
      process.stdout.write(version + "\n");
    ' "$body_file" "$expected_tenant"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
expected = sys.argv[2].lower()
tid = data.get("tenantId") if isinstance(data, dict) else None
if not isinstance(tid, str) or tid.lower() != expected:
    print(f"Config export response did not match tenantId {expected}", file=sys.stderr)
    sys.exit(1)
print(data.get("version", 0))
' "$body_file" "$expected_tenant"
  elif command -v jq >/dev/null 2>&1; then
    if ! jq -e --arg tid "$expected_tenant" '
      type == "object" and
      (.tenantId | type == "string") and
      ((.tenantId | ascii_downcase) == ($tid | ascii_downcase))
    ' "$body_file" >/dev/null; then
      echo "Config export response did not match tenantId ${expected_tenant}" >&2
      return 1
    fi
    jq -r 'if has("version") and .version != null then (.version | tostring) else "0" end' "$body_file" || return $?
  else
    echo "Error: node, python3, or jq is required to verify JSON responses." >&2
    return 1
  fi
}

verify_trace_response() {
  local body_file="$1"
  local expected_tenant="$2"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const expected = process.argv[2].toLowerCase();
      if (
        !data ||
        typeof data.tenantId !== "string" ||
        data.tenantId.toLowerCase() !== expected ||
        data.tenantActive !== true ||
        data.wouldServe !== true ||
        !Array.isArray(data.offers) ||
        data.offers.length === 0
      ) {
        console.error("Trace response did not return an active decision with offers.");
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(data, null, 2) + "\n");
    ' "$body_file" "$expected_tenant"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
expected = sys.argv[2].lower()
if (
    not isinstance(data, dict)
    or not isinstance(data.get("tenantId"), str)
    or data["tenantId"].lower() != expected
    or data.get("tenantActive") is not True
    or data.get("wouldServe") is not True
    or not isinstance(data.get("offers"), list)
    or len(data["offers"]) == 0
):
    print("Trace response did not return an active decision with offers.", file=sys.stderr)
    sys.exit(1)
print(json.dumps(data, indent=2))
' "$body_file" "$expected_tenant"
  elif command -v jq >/dev/null 2>&1; then
    if ! jq -e --arg tid "$expected_tenant" '
      type == "object" and
      (.tenantId | type == "string") and
      ((.tenantId | ascii_downcase) == ($tid | ascii_downcase)) and
      (.tenantActive == true) and
      (.wouldServe == true) and
      (.offers | type == "array" and length > 0)
    ' "$body_file" >/dev/null; then
      echo "Trace response did not return an active decision with offers." >&2
      return 1
    fi
    jq '.' "$body_file" || return $?
  else
    echo "Error: node, python3, or jq is required to verify JSON responses." >&2
    return 1
  fi
}

echo "1/4 Checking Convert API readiness at ${API_URL}/ready ..."
READY_FILE="${TMP_DIR}/ready.json"
READY_STATUS="$(curl -sS --max-time 5 -o "${READY_FILE}" -w '%{http_code}' "${API_URL}/ready" 2>/dev/null || echo "000")"
if [[ "$READY_STATUS" != "200" ]]; then
  echo "Error: Convert API is not ready at ${API_URL}/ready (HTTP ${READY_STATUS})." >&2
  if [[ -s "${READY_FILE}" ]]; then
    cat "${READY_FILE}" >&2
    echo "" >&2
  fi
  echo "Start the local stack first:" >&2
  echo "  ./scripts/quickstart.sh" >&2
  echo "  docker compose up -d --build --wait" >&2
  exit 1
fi

TENANT_ID="$TENANT_ID_OVERRIDE"
if [[ -z "$TENANT_ID" ]]; then
  echo "2/4 Provisioning or reusing local demo tenant in PostgreSQL 18 (:${POSTGRES_PORT:-5443}) ..."
  PROVISION_OUT="$(run_psql <<'SQL'
BEGIN;
DO $$
DECLARE
  v_workspace_id uuid;
BEGIN
  SELECT workspace_id INTO v_workspace_id
  FROM convert.tenants
  WHERE tenant_key = 'demo-local'
  LIMIT 1;

  IF v_workspace_id IS NULL THEN
    v_workspace_id := uuidv7();
  END IF;

  PERFORM set_config('app.workspace_id', v_workspace_id::text, true);

  INSERT INTO convert.tenants (workspace_id, tenant_key, host, deployment, display_name, status)
  VALUES (v_workspace_id, 'demo-local', 'commerce', 'local', 'Local Demo Store', 'active')
  ON CONFLICT (tenant_key) DO UPDATE
    SET status = 'active',
        updated_at = now()
    WHERE convert.tenants.status <> 'active';
END $$;

SELECT workspace_id::text
FROM convert.tenants
WHERE tenant_key = 'demo-local'
LIMIT 1;
COMMIT;
SQL
)"
  TENANT_ID="$(printf '%s\n' "$PROVISION_OUT" | tail -n 1 | tr -d '[:space:]')"
  if [[ ! "$TENANT_ID" =~ $UUID_RE ]]; then
    echo "Error: Failed to provision or resolve local demo tenant (got: ${TENANT_ID})." >&2
    exit 1
  fi
else
  echo "2/4 Using supplied tenant UUID ${TENANT_ID} ..."
fi

echo "3/4 Reading tenant config via GET ${API_URL}/v1/config/export?tenantId=${TENANT_ID} ..."
EXPORT_FILE="${TMP_DIR}/export.json"
EXPORT_STATUS="$(curl -sS --max-time 10 -o "${EXPORT_FILE}" -w '%{http_code}' \
  -H "authorization: Bearer ${CONVERT_ADMIN_TOKEN}" \
  "${API_URL}/v1/config/export?tenantId=${TENANT_ID}")"
if [[ "$EXPORT_STATUS" != "200" ]]; then
  echo "Error: GET /v1/config/export failed with HTTP ${EXPORT_STATUS}." >&2
  cat "${EXPORT_FILE}" >&2
  echo "" >&2
  exit 1
fi
if ! CONFIG_VERSION="$(verify_export_response "${EXPORT_FILE}" "${TENANT_ID}")"; then
  exit 1
fi

TRACE_PAYLOAD="$(cat <<EOF
{
  "tenantId": "${TENANT_ID}",
  "ruleset": {
    "id": "rs_smoke",
    "name": "Gift wrap smoke",
    "version": 1,
    "enabled": true,
    "maxResults": 1,
    "rules": [{
      "id": "r_gt_25",
      "priority": 10,
      "match": "all",
      "conditions": [{ "type": "cart_subtotal", "minCents": 2500 }],
      "action": { "type": "static_variants", "variantIds": ["gid://shopify/ProductVariant/1000000001"] }
    }]
  },
  "context": {
    "countryCode": "US",
    "cart": {
      "currencyCode": "USD",
      "subtotalCents": 4900,
      "lines": [{ "lineId": "l1", "productId": "gid://shopify/Product/2001", "variantId": "gid://shopify/ProductVariant/1000000002", "quantity": 1, "unitPriceCents": 4900 }]
    }
  }
}
EOF
)"

echo "4/4 Evaluating live ruleset via POST ${API_URL}/v1/debug/trace-offer ..."
TRACE_FILE="${TMP_DIR}/trace-offer.json"
TRACE_STATUS="$(curl -sS --max-time 10 -o "${TRACE_FILE}" -w '%{http_code}' \
  -X POST "${API_URL}/v1/debug/trace-offer" \
  -H "authorization: Bearer ${CONVERT_ADMIN_TOKEN}" \
  -H "content-type: application/json" \
  -d "${TRACE_PAYLOAD}")"
if [[ "$TRACE_STATUS" != "200" ]]; then
  echo "Error: POST /v1/debug/trace-offer failed with HTTP ${TRACE_STATUS}." >&2
  cat "${TRACE_FILE}" >&2
  echo "" >&2
  exit 1
fi

if ! PRETTY_TRACE="$(verify_trace_response "${TRACE_FILE}" "${TENANT_ID}")"; then
  exit 1
fi

echo ""
echo "Live local demo succeeded."
echo "  Tenant ID:      ${TENANT_ID}"
echo "  Config version: ${CONFIG_VERSION}"
echo ""
echo "Live trace-offer decision:"
printf '%s\n' "$PRETTY_TRACE"
echo ""
echo "Try it yourself:"
cat <<EOF
  set -a && . ./.env && set +a
  curl -fsS -X POST ${API_URL}/v1/debug/trace-offer \\
    -H "authorization: Bearer \${CONVERT_ADMIN_TOKEN}" \\
    -H "content-type: application/json" \\
    -d '{"tenantId":"${TENANT_ID}","ruleset":{"id":"rs_smoke","name":"Gift wrap smoke","version":1,"enabled":true,"maxResults":1,"rules":[{"id":"r_gt_25","priority":10,"match":"all","conditions":[{"type":"cart_subtotal","minCents":2500}],"action":{"type":"static_variants","variantIds":["gid://shopify/ProductVariant/1000000001"]}}]},"context":{"countryCode":"US","cart":{"currencyCode":"USD","subtotalCents":4900,"lines":[{"lineId":"l1","productId":"gid://shopify/Product/2001","variantId":"gid://shopify/ProductVariant/1000000002","quantity":1,"unitPriceCents":4900}]}}}'
EOF
