#!/usr/bin/env bash
# Auditable systemd installer / upgrader for orca-tunnel.
# Safe path allowlist, token validation, atomic 0600 env, --dry-run / --upgrade support.
set -euo pipefail

DRY_RUN=0
UPGRADE=0
PREFIX="/opt/orca-tunnel"
ENV_DIR="/etc/orca-tunnel"
ENV_FILE="${ENV_DIR}/orca-tunnel.env"
SERVICE_NAME="orca-tunnel"
TOKEN="${ORCA_TUNNEL_TOKEN:-}"
BIND="${ORCA_TUNNEL_BIND:-127.0.0.1}"
PORT="${ORCA_TUNNEL_PORT:-8787}"
REF="${ORCA_TUNNEL_REF:-}"
REPO_ROOT=""

usage() {
  cat <<'EOF'
Usage: install-vps.sh [--dry-run] [--upgrade] [--ref TAG|BRANCH]
                      [--prefix DIR] [--token TOKEN] [--bind HOST] [--port PORT]

Installs (or upgrades) the orca-tunnel systemd unit.
Requires ORCA_TUNNEL_TOKEN via --token or environment for fresh install.
--upgrade preserves /etc/orca-tunnel/orca-tunnel.env, backs up /opt/orca-tunnel,
refreshes code, runs npm ci --omit=dev --ignore-scripts, restarts the unit,
and checks /health. --ref defaults to the newest v* tag, else main.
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

validate_ref() {
  local r="$1"
  if [[ -z "$r" ]]; then
    return 0
  fi
  # Refuse path injection / shell metacharacters
  if [[ ! "$r" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    echo "error: invalid --ref (allowlist A-Za-z0-9._/- only)" >&2
    exit 1
  fi
  if [[ "$r" == *..* || "$r" == /* ]]; then
    echo "error: invalid --ref (path traversal refused)" >&2
    exit 1
  fi
}

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --upgrade) UPGRADE=1; shift ;;
    --ref) REF="$2"; shift 2 ;;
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
validate_ref "$REF"

if [[ "$UPGRADE" -eq 0 ]]; then
  if [[ -z "$TOKEN" ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      TOKEN="dry-run-token-0123456789ab"
    else
      echo "error: ORCA_TUNNEL_TOKEN / --token is required" >&2
      exit 1
    fi
  fi
  validate_token "$TOKEN"
fi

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

resolve_ref() {
  if [[ -n "$REF" ]]; then
    printf '%s' "$REF"
    return 0
  fi
  if command -v git >/dev/null 2>&1; then
    local tag
    tag="$(git -C "$REPO_ROOT" tag -l 'v*' --sort=-v:refname 2>/dev/null | head -n 1 || true)"
    if [[ -n "$tag" ]]; then
      printf '%s' "$tag"
      return 0
    fi
  fi
  printf '%s' "main"
}

echo "orca-tunnel install (dry-run=${DRY_RUN} upgrade=${UPGRADE})"
echo "  repo:   ${REPO_ROOT}"
echo "  prefix: ${PREFIX}"
echo "  env:    ${ENV_FILE}"
echo "  bind:   ${BIND}:${PORT}"

if [[ "$UPGRADE" -eq 1 ]]; then
  ACTIVE_REF="$(resolve_ref)"
  validate_ref "$ACTIVE_REF"
  echo "  ref:    ${ACTIVE_REF}"

  if [[ ! -f "$ENV_FILE" && "$DRY_RUN" -eq 0 ]]; then
    echo "error: missing ${ENV_FILE}; refuse upgrade without existing env" >&2
    exit 1
  fi

  BACKUP="${PREFIX}.bak.$(date +%Y%m%d%H%M%S)"
  run mkdir -p "$PREFIX" "$ENV_DIR"
  if [[ -d "$PREFIX" ]]; then
    run cp -a "$PREFIX" "$BACKUP"
  fi

  # Refresh code from the local checkout (tag/branch checkout is advisory in dry-run)
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ git -C ${REPO_ROOT} fetch --tags --quiet (best-effort)"
    echo "+ git -C ${REPO_ROOT} checkout ${ACTIVE_REF} (best-effort)"
    echo "+ preserve ${ENV_FILE} (token untouched)"
    echo "+ cp wire + relay-server + package.json into ${PREFIX}"
    echo "+ (cd ${PREFIX}/server && npm ci --omit=dev --ignore-scripts)"
    echo "+ systemctl restart ${SERVICE_NAME}"
    echo "+ curl -fsS http://${BIND}:${PORT}/health"
  else
    if command -v git >/dev/null 2>&1; then
      git -C "$REPO_ROOT" fetch --tags --quiet || true
      git -C "$REPO_ROOT" checkout "$ACTIVE_REF" || true
    fi
    mkdir -p "$PREFIX/server" "$PREFIX/src"
    cp "${REPO_ROOT}/src/wire.mjs" "${PREFIX}/src/wire.mjs"
    cp "${REPO_ROOT}/server/relay-server.mjs" "${PREFIX}/server/relay-server.mjs"
    cp "${REPO_ROOT}/server/package.json" "${PREFIX}/server/package.json"
    if [[ -f "${REPO_ROOT}/server/package-lock.json" ]]; then
      cp "${REPO_ROOT}/server/package-lock.json" "${PREFIX}/server/package-lock.json"
    fi
    (cd "${PREFIX}/server" && npm ci --omit=dev --ignore-scripts)
    # Never rewrite ENV_FILE on upgrade
    UNIT_SRC="${SCRIPT_DIR}/orca-tunnel.service.example"
    UNIT_DST="/etc/systemd/system/${SERVICE_NAME}.service"
    esc_prefix="$(sed_escape "$PREFIX")"
    sed -e "s|/opt/orca-tunnel|${esc_prefix}|g" "$UNIT_SRC" >"$UNIT_DST"
    systemctl daemon-reload
    systemctl restart "$SERVICE_NAME"
    # health check (loopback default)
    sleep 1
    if ! curl -fsS "http://${BIND}:${PORT}/health" >/dev/null; then
      echo "error: /health check failed after upgrade" >&2
      exit 1
    fi
  fi
  echo "done (upgrade)."
  exit 0
fi

run mkdir -p "$PREFIX" "$ENV_DIR"
run mkdir -p "$PREFIX/server" "$PREFIX/src"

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
