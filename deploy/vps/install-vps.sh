#!/usr/bin/env bash
# Auditable systemd installer / upgrader for orca-tunnel.
# Safe path allowlist, token validation, atomic 0600 env, staging upgrade + rollback.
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
EXPECTED_VERSION="${ORCA_TUNNEL_EXPECTED_VERSION:-0.3.0}"
REPO_ROOT=""

usage() {
  cat <<'EOF'
Usage: install-vps.sh [--dry-run] [--upgrade] [--ref TAG|BRANCH|COMMIT]
                      [--prefix DIR] [--token TOKEN] [--bind HOST] [--port PORT]

Installs (or upgrades) the orca-tunnel systemd unit.
Requires ORCA_TUNNEL_TOKEN via --token or environment for fresh install.
--upgrade preserves /etc/orca-tunnel/orca-tunnel.env, stages a new release,
runs npm ci --omit=dev --ignore-scripts, switches atomically, restarts the
unit, checks /health (ok+version), and rolls back on failure.
--ref defaults to the newest v* tag after fetch, else main.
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
  # Reject Git option injection (leading dash) and unsafe chars
  if [[ "$r" == -* ]]; then
    echo "error: invalid --ref (must not start with -)" >&2
    exit 1
  fi
  if [[ ! "$r" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    echo "error: invalid --ref (allowlist A-Za-z0-9._/- only)" >&2
    exit 1
  fi
  if [[ "$r" == *..* || "$r" == /* ]]; then
    echo "error: invalid --ref (path traversal refused)" >&2
    exit 1
  fi
  if command -v git >/dev/null 2>&1; then
    if ! git check-ref-format --allow-onelevel "$r" >/dev/null 2>&1 \
      && ! git check-ref-format "refs/tags/$r" >/dev/null 2>&1 \
      && ! git check-ref-format "refs/heads/$r" >/dev/null 2>&1; then
      # Allow 7–40 hex commits even if check-ref-format is picky
      if [[ ! "$r" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
        echo "error: invalid --ref (git check-ref-format refused)" >&2
        exit 1
      fi
    fi
  fi
}

sed_escape() {
  printf '%s' "$1" | sed -e 's/[\\|&]/\\&/g'
}

# Safely extract KEY=VALUE from env file without sourcing it.
read_env_kv() {
  local file="$1"
  local key="$2"
  local line value
  line="$(grep -E "^${key}=" "$file" 2>/dev/null | tail -n 1 || true)"
  if [[ -z "$line" ]]; then
    return 1
  fi
  value="${line#*=}"
  value="${value%$'\r'}"
  # Strip optional surrounding quotes
  if [[ "$value" =~ ^\".*\"$ || "$value" =~ ^\'.*\'$ ]]; then
    value="${value:1:${#value}-2}"
  fi
  printf '%s' "$value"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --upgrade) UPGRADE=1; shift ;;
    --ref)
      if [[ $# -lt 2 ]]; then
        echo "error: --ref requires a value" >&2
        exit 1
      fi
      REF="$2"
      shift 2
      ;;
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

resolve_ref_after_fetch() {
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

resolve_commit() {
  local ref="$1"
  git -C "$REPO_ROOT" rev-parse --verify "${ref}^{commit}"
}

health_check() {
  local bind="$1"
  local port="$2"
  local url="http://${bind}:${port}/health"
  local body
  body="$(curl -fsS --connect-timeout 3 --max-time 8 "$url")" || return 1
  printf '%s' "$body" | grep -q '"ok"[[:space:]]*:[[:space:]]*true' || return 1
  if [[ -n "$EXPECTED_VERSION" ]]; then
    printf '%s' "$body" | grep -q "\"version\"[[:space:]]*:[[:space:]]*\"${EXPECTED_VERSION}\"" || return 1
  fi
  return 0
}

echo "orca-tunnel install (dry-run=${DRY_RUN} upgrade=${UPGRADE})"
echo "  repo:   ${REPO_ROOT}"
echo "  prefix: ${PREFIX}"
echo "  env:    ${ENV_FILE}"

if [[ "$UPGRADE" -eq 1 ]]; then
  if [[ ! -f "$ENV_FILE" && "$DRY_RUN" -eq 0 ]]; then
    echo "error: missing ${ENV_FILE}; refuse upgrade without existing env" >&2
    exit 1
  fi

  # Prefer real bind/port from existing env (never source the file).
  HEALTH_BIND="$BIND"
  HEALTH_PORT="$PORT"
  if [[ -f "$ENV_FILE" ]]; then
    if env_bind="$(read_env_kv "$ENV_FILE" ORCA_TUNNEL_BIND)"; then
      if [[ "$env_bind" =~ ^[A-Za-z0-9.:_\[\]-]+$ ]]; then
        HEALTH_BIND="$env_bind"
      fi
    fi
    if env_port="$(read_env_kv "$ENV_FILE" ORCA_TUNNEL_PORT)"; then
      if [[ "$env_port" =~ ^[0-9]+$ ]] && (( env_port >= 1 && env_port <= 65535 )); then
        HEALTH_PORT="$env_port"
      fi
    fi
  fi
  echo "  health: ${HEALTH_BIND}:${HEALTH_PORT}"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ git -C ${REPO_ROOT} fetch --tags --quiet"
    ACTIVE_REF="$(resolve_ref_after_fetch)"
    validate_ref "$ACTIVE_REF"
    echo "  ref:    ${ACTIVE_REF}"
    echo "+ resolve ${ACTIVE_REF} to commit (fail closed)"
    echo "+ stage release under ${PREFIX}.staging.*"
    echo "+ npm ci --omit=dev --ignore-scripts in staging"
    echo "+ backup live ${PREFIX} + unit; atomic switch"
    echo "+ systemctl restart ${SERVICE_NAME}"
    echo "+ curl health ${HEALTH_BIND}:${HEALTH_PORT} (ok+version ${EXPECTED_VERSION})"
    echo "+ on failure: restore backup + old unit and restart"
    echo "done (upgrade dry-run)."
    exit 0
  fi

  if ! command -v git >/dev/null 2>&1; then
    echo "error: git is required for --upgrade" >&2
    exit 1
  fi

  git -C "$REPO_ROOT" fetch --tags --quiet
  ACTIVE_REF="$(resolve_ref_after_fetch)"
  validate_ref "$ACTIVE_REF"
  echo "  ref:    ${ACTIVE_REF}"
  ACTIVE_COMMIT="$(resolve_commit "$ACTIVE_REF")" || {
    echo "error: cannot resolve --ref ${ACTIVE_REF} to a commit" >&2
    exit 1
  }
  echo "  commit: ${ACTIVE_COMMIT}"

  STAMP="$(date +%Y%m%d%H%M%S)"
  STAGING="${PREFIX}.staging.${STAMP}"
  BACKUP="${PREFIX}.bak.${STAMP}"
  UNIT_DST="/etc/systemd/system/${SERVICE_NAME}.service"
  UNIT_BAK="${UNIT_DST}.bak.${STAMP}"
  UNIT_SRC="${SCRIPT_DIR}/orca-tunnel.service.example"

  rollback_upgrade() {
    echo "error: upgrade failed — rolling back" >&2
    if [[ -d "$BACKUP" ]]; then
      rm -rf "$PREFIX"
      mv "$BACKUP" "$PREFIX"
    fi
    if [[ -f "$UNIT_BAK" ]]; then
      cp -a "$UNIT_BAK" "$UNIT_DST"
      systemctl daemon-reload || true
    fi
    systemctl restart "$SERVICE_NAME" || true
    rm -rf "$STAGING" 2>/dev/null || true
  }

  mkdir -p "$STAGING/server" "$STAGING/src" "$ENV_DIR"

  # Materialize staging from the resolved commit without touching the live prefix
  # or mutating the operator's working tree checkout.
  TMP_TREE="$(mktemp -d "${TMPDIR:-/tmp}/orca-tunnel-tree.XXXXXX")"
  cleanup_tree() { rm -rf "$TMP_TREE" "$STAGING" 2>/dev/null || true; }
  trap 'rollback_upgrade; cleanup_tree' ERR

  git -C "$REPO_ROOT" archive --format=tar "$ACTIVE_COMMIT" \
    src/wire.mjs server/relay-server.mjs server/package.json server/package-lock.json \
    | tar -x -C "$TMP_TREE"

  cp "$TMP_TREE/src/wire.mjs" "$STAGING/src/wire.mjs"
  cp "$TMP_TREE/server/relay-server.mjs" "$STAGING/server/relay-server.mjs"
  cp "$TMP_TREE/server/package.json" "$STAGING/server/package.json"
  if [[ -f "$TMP_TREE/server/package-lock.json" ]]; then
    cp "$TMP_TREE/server/package-lock.json" "$STAGING/server/package-lock.json"
  fi
  rm -rf "$TMP_TREE"

  for f in "$STAGING/src/wire.mjs" "$STAGING/server/relay-server.mjs" "$STAGING/server/package.json"; do
    if [[ ! -s "$f" ]]; then
      echo "error: staging missing required file $f" >&2
      exit 1
    fi
  done

  (cd "$STAGING/server" && npm ci --omit=dev --ignore-scripts)

  # Backup live release + unit, then switch
  if [[ -d "$PREFIX" ]]; then
    cp -a "$PREFIX" "$BACKUP"
  fi
  if [[ -f "$UNIT_DST" ]]; then
    cp -a "$UNIT_DST" "$UNIT_BAK"
  fi

  if [[ -d "$PREFIX" ]]; then
    rm -rf "$PREFIX"
  fi
  mv "$STAGING" "$PREFIX"
  STAGING=""  # moved

  esc_prefix="$(sed_escape "$PREFIX")"
  sed -e "s|/opt/orca-tunnel|${esc_prefix}|g" "$UNIT_SRC" >"$UNIT_DST"
  systemctl daemon-reload
  systemctl restart "$SERVICE_NAME"
  sleep 1
  if ! health_check "$HEALTH_BIND" "$HEALTH_PORT"; then
    echo "error: /health check failed after upgrade" >&2
    exit 1
  fi

  trap - ERR
  echo "done (upgrade)."
  exit 0
fi

echo "  bind:   ${BIND}:${PORT}"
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
