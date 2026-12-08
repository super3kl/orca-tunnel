#!/usr/bin/env bash
# Auditable systemd installer for orca-tunnel.
# Safe path allowlist, token validation, atomic 0600 env, --dry-run support.
set -euo pipefail

DRY_RUN=0
PREFIX="/opt/orca-tunnel"
ENV_DIR="/etc/orca-tunnel"
ENV_FILE="${ENV_DIR}/orca-tunnel.env"
SERVICE_NAME="orca-tunnel"
TOKEN="${ORCA_TUNNEL_TOKEN:-}"
BIND="${ORCA_TUNNEL_BIND:-127.0.0.1}"
PORT="${ORCA_TUNNEL_PORT:-8787}"
REPO_ROOT=""

usage() {
  cat <<'EOF'
Usage: install-vps.sh [--dry-run] [--prefix DIR] [--token TOKEN] [--bind HOST] [--port PORT]

Installs (or upgrades) the orca-tunnel systemd unit.
Requires ORCA_TUNNEL_TOKEN via --token or environment.
EOF
}

# Strict path allowlist: ^/[A-Za-z0-9._/-]+$ rejecting .., &, spaces, quotes, etc.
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

# Mirror validateToken: ^[A-Za-z0-9._~-]{16,256}$
# Avoid {n,m} — macOS bash 3.2 / BSD regex rejects the upper bound.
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

# Safe sed replacement escaping for | delimiter
sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --bind) BIND="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

validate_path "$PREFIX" "prefix"
validate_path "$ENV_DIR" "env dir"
validate_path "$ENV_FILE" "env file"

if [[ -z "$TOKEN" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    TOKEN="dry-run-token-0123456789ab"
  else
    echo "error: ORCA_TUNNEL_TOKEN / --token is required" >&2
    exit 1
  fi
fi
validate_token "$TOKEN"

if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "error: invalid port" >&2
  exit 1
fi

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ $*"
  else
    "$@"
  fi
}

echo "orca-tunnel install (dry-run=${DRY_RUN})"
echo "  repo:   ${REPO_ROOT}"
echo "  prefix: ${PREFIX}"
echo "  env:    ${ENV_FILE}"
echo "  bind:   ${BIND}:${PORT}"

run mkdir -p "$PREFIX" "$ENV_DIR"
run mkdir -p "$PREFIX/server" "$PREFIX/src"

# Copy runtime files
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ cp ${REPO_ROOT}/src/wire.mjs ${PREFIX}/src/wire.mjs"
  echo "+ cp ${REPO_ROOT}/server/relay-server.mjs ${PREFIX}/server/relay-server.mjs"
  echo "+ cp ${REPO_ROOT}/server/package.json ${PREFIX}/server/package.json"
else
  cp "${REPO_ROOT}/src/wire.mjs" "${PREFIX}/src/wire.mjs"
  cp "${REPO_ROOT}/server/relay-server.mjs" "${PREFIX}/server/relay-server.mjs"
  cp "${REPO_ROOT}/server/package.json" "${PREFIX}/server/package.json"
  (cd "${PREFIX}/server" && npm install --omit=dev --ignore-scripts)
fi

# Atomic 0600 env file
ENV_CONTENT=$(cat <<EOF
ORCA_TUNNEL_BIND=${BIND}
ORCA_TUNNEL_PORT=${PORT}
ORCA_TUNNEL_TOKEN=${TOKEN}
EOF
)

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ write ${ENV_FILE} mode 0600 (token redacted)"
  echo "ORCA_TUNNEL_BIND=${BIND}"
  echo "ORCA_TUNNEL_PORT=${PORT}"
  echo "ORCA_TUNNEL_TOKEN=[REDACTED]"
else
  tmp="$(mktemp "${ENV_DIR}/orca-tunnel.env.XXXXXX")"
  printf '%s\n' "$ENV_CONTENT" >"$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$ENV_FILE"
fi

UNIT_SRC="${SCRIPT_DIR}/orca-tunnel.service.example"
UNIT_DST="/etc/systemd/system/${SERVICE_NAME}.service"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "+ install unit ${UNIT_DST}"
  echo "+ systemctl daemon-reload"
  echo "+ systemctl enable --now ${SERVICE_NAME}"
else
  # Substitute WorkingDirectory / ExecStart paths safely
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
