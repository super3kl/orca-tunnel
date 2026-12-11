#!/usr/bin/env bash
# Install headless orca-tunnel bridge (systemd). Supports --dry-run and --force.
set -euo pipefail

DRY_RUN=0
FORCE=0
PREFIX="/opt/orca-tunnel"
ENV_DIR="/etc/orca-tunnel"
ENV_FILE="${ENV_DIR}/orca-tunnel-bridge.env"
SERVICE_NAME="orca-tunnel-bridge"
RELAY_HOST="${ORCA_TUNNEL_RELAY_HOST:-}"
SERVER_ID="${ORCA_TUNNEL_SERVER_ID:-}"
TOKEN="${ORCA_TUNNEL_TOKEN:-}"
LOCAL_PORT="${ORCA_TUNNEL_LOCAL_PORT:-6768}"
ALLOW_INSECURE="${ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK:-0}"

usage() {
  cat <<'EOF'
Usage: install-bridge.sh [--dry-run] [--force] [--prefix DIR]
                         [--relay-host HOST] [--server-id ID] [--token TOKEN]
                         [--local-port PORT]

Installs the headless bridge systemd unit.
Requires ORCA_TUNNEL_RELAY_HOST, ORCA_TUNNEL_SERVER_ID, ORCA_TUNNEL_TOKEN
(or the matching flags). Refuses to overwrite an existing env file without --force.
EOF
}

validate_path() {
  local p="$1"
  local name="$2"
  if [[ ! "$p" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
    echo "error: invalid ${name}: refused by path allowlist" >&2
    exit 1
  fi
  if [[ "$p" == *..* ]]; then
    echo "error: invalid ${name}: path traversal refused" >&2
    exit 1
  fi
  if [[ "$p" == *" "* || "$p" == *\"* || "$p" == *\'* || "$p" == *\&* ]]; then
    echo "error: invalid ${name}: unsafe characters" >&2
    exit 1
  fi
}

validate_token() {
  local t="$1"
  local len=${#t}
  if (( len < 16 || len > 256 )); then
    echo "error: invalid token (need 16-256 chars of A-Za-z0-9._~-)" >&2
    exit 1
  fi
  if [[ ! "$t" =~ ^[A-Za-z0-9._~-]+$ ]]; then
    echo "error: invalid token (need 16-256 chars of A-Za-z0-9._~-)" >&2
    exit 1
  fi
}

validate_server_id() {
  local s="$1"
  if [[ ! "$s" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$ ]]; then
    echo "error: invalid server id" >&2
    exit 1
  fi
}

validate_host() {
  local h="$1"
  if [[ -z "$h" || "$h" == *[[:space:]]* || "$h" == *://* || "$h" == *"/"* || "$h" == *"@"* ]]; then
    echo "error: invalid relay host" >&2
    exit 1
  fi
  if [[ "$h" == *..* || "$h" == *\"* || "$h" == *\'* || "$h" == *\&* ]]; then
    echo "error: invalid relay host" >&2
    exit 1
  fi
}

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --force) FORCE=1; shift ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --relay-host) RELAY_HOST="$2"; shift 2 ;;
    --server-id) SERVER_ID="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --local-port) LOCAL_PORT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

validate_path "$PREFIX" "prefix"
validate_path "$ENV_DIR" "env dir"
validate_path "$ENV_FILE" "env file"

if [[ "$DRY_RUN" -eq 1 ]]; then
  RELAY_HOST="${RELAY_HOST:-relay.example.com}"
  SERVER_ID="${SERVER_ID:-bridge-1}"
  TOKEN="${TOKEN:-dry-run-token-0123456789ab}"
fi

if [[ -z "$RELAY_HOST" || -z "$SERVER_ID" || -z "$TOKEN" ]]; then
  echo "error: --relay-host, --server-id, and --token (or env) are required" >&2
  exit 1
fi

validate_host "$RELAY_HOST"
validate_server_id "$SERVER_ID"
validate_token "$TOKEN"

if [[ ! "$LOCAL_PORT" =~ ^[0-9]+$ ]] || (( LOCAL_PORT < 1 || LOCAL_PORT > 65535 )); then
  echo "error: invalid local port" >&2
  exit 1
fi

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ $*"
  else
    "$@"
  fi
}

echo "orca-tunnel bridge install (dry-run=${DRY_RUN} force=${FORCE})"
echo "  repo:   ${REPO_ROOT}"
echo "  prefix: ${PREFIX}"
echo "  env:    ${ENV_FILE}"

if [[ -e "$ENV_FILE" && "$FORCE" -ne 1 ]]; then
  echo "error: ${ENV_FILE} exists; pass --force to overwrite" >&2
  exit 1
fi

run mkdir -p "$PREFIX" "$ENV_DIR"
run mkdir -p "$PREFIX/deploy/bridge" "$PREFIX/src"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ cp ${REPO_ROOT}/src/wire.mjs ${PREFIX}/src/wire.mjs"
  echo "+ cp ${REPO_ROOT}/deploy/bridge/bridge-daemon.mjs ${PREFIX}/deploy/bridge/bridge-daemon.mjs"
else
  cp "${REPO_ROOT}/src/wire.mjs" "${PREFIX}/src/wire.mjs"
  cp "${REPO_ROOT}/deploy/bridge/bridge-daemon.mjs" "${PREFIX}/deploy/bridge/bridge-daemon.mjs"
fi

ENV_CONTENT=$(cat <<EOF
ORCA_TUNNEL_RELAY_HOST=${RELAY_HOST}
ORCA_TUNNEL_SERVER_ID=${SERVER_ID}
ORCA_TUNNEL_TOKEN=${TOKEN}
ORCA_TUNNEL_LOCAL_PORT=${LOCAL_PORT}
ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK=${ALLOW_INSECURE}
EOF
)

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ write ${ENV_FILE} mode 0600 (token redacted)"
  echo "ORCA_TUNNEL_RELAY_HOST=${RELAY_HOST}"
  echo "ORCA_TUNNEL_SERVER_ID=${SERVER_ID}"
  echo "ORCA_TUNNEL_TOKEN=[REDACTED]"
  echo "ORCA_TUNNEL_LOCAL_PORT=${LOCAL_PORT}"
else
  tmp="$(mktemp "${ENV_DIR}/orca-tunnel-bridge.env.XXXXXX")"
  printf '%s\n' "$ENV_CONTENT" >"$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$ENV_FILE"
fi

UNIT_SRC="${SCRIPT_DIR}/orca-tunnel-bridge.service.example"
UNIT_DST="/etc/systemd/system/${SERVICE_NAME}.service"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ install unit ${UNIT_DST}"
  echo "+ systemctl daemon-reload"
  echo "+ systemctl enable --now ${SERVICE_NAME}"
else
  esc_prefix="$(sed_escape "$PREFIX")"
  sed -e "s|/opt/orca-tunnel|${esc_prefix}|g" "$UNIT_SRC" >"$UNIT_DST"
  systemctl daemon-reload
  if systemctl is-active --quiet "$SERVICE_NAME"; then
    systemctl restart "$SERVICE_NAME"
  else
    systemctl enable --now "$SERVICE_NAME"
  fi
fi

echo "done."
