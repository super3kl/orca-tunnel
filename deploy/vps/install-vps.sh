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
unset ORCA_TUNNEL_TOKEN  # Keep the token out of child processes such as npm.
BIND="${ORCA_TUNNEL_BIND:-127.0.0.1}"
PORT="${ORCA_TUNNEL_PORT:-8787}"
REF="${ORCA_TUNNEL_REF:-}"
EXPECTED_VERSION="${ORCA_TUNNEL_EXPECTED_VERSION:-0.3.7}"
REPO_ROOT=""

usage() {
  cat <<'EOF'
Usage: install-vps.sh [--dry-run] [--upgrade] [--ref TAG|BRANCH|COMMIT]
                      [--prefix DIR] [--token TOKEN] [--bind HOST] [--port PORT]

Installs (or upgrades) the orca-tunnel systemd unit.
For fresh installs, set ORCA_TUNNEL_TOKEN (--token is also supported).
--upgrade and its dry-run require an existing, dedicated relay directory.
--upgrade preserves /etc/orca-tunnel/orca-tunnel.env, stages a new release,
runs npm ci --omit=dev --ignore-scripts, switches atomically, restarts the
unit, checks /health (ok+version), and rolls back on failure.
--ref defaults to the newest v* tag after fetch, else main.

Path-MTU note (ops, not applied by this script): on small-MTU / PMTU-blackhole
networks, clamp TCP MSS on :443 (e.g. 1360) and set net.ipv4.tcp_mtu_probing=1.
See deploy/vps/mss-clamp.example.sh and README "Relay path MTU". Classic TLS
curves on the headless bridge shrink ClientHello only; MSS clamp still protects
later large frames.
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

# A whole-directory swap is safe only for a dedicated relay installation.
# Resolve trailing slashes and /./ before lstat so they cannot hide a symlink
# or put the staging and backup siblings inside the live directory.
check_upgrade_prefix() {
  node - "$PREFIX" "$REPO_ROOT" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const prefix = path.resolve(process.argv[2])
const repo = fs.realpathSync(process.argv[3])
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false })
function refuse(reason) {
  console.error('error: refusing to replace ' + prefix + ': ' + reason)
  process.exit(1)
}

if (path.dirname(prefix) === '/') refuse('root and top-level directories are unsafe')
const target = stat(prefix)
if (target?.isSymbolicLink()) refuse('prefix is a symbolic link')
if (!target?.isDirectory()) refuse('expected an existing relay directory')
const real = fs.realpathSync(prefix)
if (path.dirname(real) === '/') refuse('root and top-level directories are unsafe')
if (real === repo || real.startsWith(repo + '/') || repo.startsWith(real + '/')) {
  refuse('prefix overlaps the source repository')
}

const entries = fs.readdirSync(real)
const isDir = name => stat(path.join(real, name))?.isDirectory()
const dirs = ['.', 'server', 'src']
if (isDir('deploy')) dirs.push('deploy/bridge')
for (const dir of dirs) {
  if (!isDir(dir)) continue
  if (stat(path.join(real, dir, 'bridge-daemon.mjs')) || stat(path.join(real, dir, 'orca-tunnel-bridge.env'))) {
    refuse('bridge files found. Install the bridge and relay in separate directories')
  }
}
const marker = '.orca-tunnel-component'
for (const name of entries) {
  if (!['server', 'src', marker].includes(name)) {
    refuse('unexpected entry ' + JSON.stringify(name) + '. Review and move unrelated files manually before upgrading')
  }
}
if (entries.includes(marker)) {
  const file = path.join(real, marker)
  const info = stat(file)
  if (!info?.isFile() || info.size > 6 || !/^relay\n?$/.test(fs.readFileSync(file, 'utf8'))) {
    refuse('invalid component marker. Expected a dedicated relay directory')
  }
}
for (const file of ['server/relay-server.mjs', 'src/wire.mjs']) {
  if (!isDir(path.dirname(file)) || !stat(path.join(real, file))?.isFile()) {
    refuse('missing or linked relay file ' + file)
  }
}
process.stdout.write(prefix)
NODE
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

install_relay_files() {
  local source="$1" dest="$2" file marker
  for file in src/wire.mjs server/relay-server.mjs server/package.json server/package-lock.json; do
    if [[ ! -s "$source/$file" ]]; then
      echo "error: missing required file $source/$file" >&2
      exit 1
    fi
    run cp "$source/$file" "$dest/$file"
  done
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ npm ci --omit=dev --ignore-scripts in $dest/server"
    echo "+ write $dest/.orca-tunnel-component (relay, mode 0444)"
    return
  fi
  (cd "$dest/server" && npm ci --omit=dev --ignore-scripts)
  marker="$(mktemp "$dest/.orca-tunnel-component.XXXXXX")"
  printf 'relay\n' >"$marker"
  chmod 0444 "$marker"
  mv -f "$marker" "$dest/.orca-tunnel-component"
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

# Portable bind allowlist (Bash 3.2 + Linux). Rejects silently-broken char classes with \[].
validate_bind() {
  local b="$1"
  if [[ "$b" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    return 0
  fi
  if [[ "$b" == "localhost" || "$b" == "::" ]]; then
    return 0
  fi
  # Bracketed IPv6, e.g. [::1]
  if [[ "$b" =~ ^\[[0-9A-Fa-f:]+\]$ ]]; then
    return 0
  fi
  return 1
}

# Map wildcard / any-address binds to a loopback probe target for curl.
health_probe_host() {
  local bind="$1"
  case "$bind" in
    0.0.0.0) printf '%s' '127.0.0.1' ;;
    ::) printf '%s' '[::1]' ;;
    *) printf '%s' "$bind" ;;
  esac
}

health_check() {
  local bind="$1"
  local port="$2"
  local expected="$3"
  local probe host_url url body
  probe="$(health_probe_host "$bind")"
  # IPv6 literals must keep brackets in the URL host.
  host_url="$probe"
  url="http://${host_url}:${port}/health"
  body="$(curl -fsS --connect-timeout 3 --max-time 8 "$url")" || return 1
  # Strict JSON parse via Node (no grep regex that treats '.' as wildcard).
  EXPECTED_VERSION_FOR_NODE="$expected" node -e '
    const fs = require("fs");
    const expected = process.env.EXPECTED_VERSION_FOR_NODE || "";
    let raw = "";
    try { raw = fs.readFileSync(0, "utf8"); } catch { process.exit(1); }
    if (Buffer.byteLength(raw) > 65536) process.exit(1);
    let parsed;
    try { parsed = JSON.parse(raw); } catch { process.exit(1); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) process.exit(1);
    if (parsed.ok !== true) process.exit(1);
    if (typeof parsed.version !== "string" || parsed.version !== expected) process.exit(1);
  ' <<<"$body" || return 1
  return 0
}

echo "orca-tunnel install (dry-run=${DRY_RUN} upgrade=${UPGRADE})"
echo "  repo:   ${REPO_ROOT}"
echo "  prefix: ${PREFIX}"
echo "  env:    ${ENV_FILE}"

if [[ "$UPGRADE" -eq 1 ]]; then
  PREFIX="$(check_upgrade_prefix)"
  if [[ ! -f "$ENV_FILE" && "$DRY_RUN" -eq 0 ]]; then
    echo "error: missing ${ENV_FILE}; refuse upgrade without existing env" >&2
    exit 1
  fi

  # Prefer real bind/port from existing env (never source the file).
  HEALTH_BIND="$BIND"
  HEALTH_PORT="$PORT"
  if [[ -f "$ENV_FILE" ]]; then
    if env_bind="$(read_env_kv "$ENV_FILE" ORCA_TUNNEL_BIND)"; then
      if validate_bind "$env_bind"; then
        HEALTH_BIND="$env_bind"
      else
        echo "error: invalid ORCA_TUNNEL_BIND in ${ENV_FILE}: ${env_bind}" >&2
        exit 1
      fi
    fi
    if env_port="$(read_env_kv "$ENV_FILE" ORCA_TUNNEL_PORT)"; then
      if [[ "$env_port" =~ ^[0-9]+$ ]] && (( env_port >= 1 && env_port <= 65535 )); then
        HEALTH_PORT="$env_port"
      else
        echo "error: invalid ORCA_TUNNEL_PORT in ${ENV_FILE}: ${env_port}" >&2
        exit 1
      fi
    fi
  fi
  HEALTH_PROBE="$(health_probe_host "$HEALTH_BIND")"
  echo "  health: ${HEALTH_PROBE}:${HEALTH_PORT}"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "+ git -C ${REPO_ROOT} fetch --tags --quiet"
    ACTIVE_REF="$(resolve_ref_after_fetch)"
    validate_ref "$ACTIVE_REF"
    echo "  ref:    ${ACTIVE_REF}"
    echo "+ resolve ${ACTIVE_REF} to commit (fail closed)"
    echo "+ stage release under ${PREFIX}.staging.*"
    echo "+ npm ci --omit=dev --ignore-scripts in staging"
    echo "+ write staging/.orca-tunnel-component (relay, mode 0444)"
    echo "+ read expected version from staging server/package.json"
    echo "+ backup live ${PREFIX} + unit; rename-based switch"
    echo "+ systemctl restart ${SERVICE_NAME}"
    echo "+ curl health ${HEALTH_PROBE}:${HEALTH_PORT} (strict JSON ok+version)"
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
  UNIT_TMP="${UNIT_DST}.tmp.$$"
  UNIT_SRC="${SCRIPT_DIR}/orca-tunnel.service.example"
  OLD_MOVED=0
  NEW_INSTALLED=0
  UNIT_CHANGED=0
  TMP_TREE=""

  rollback_upgrade() {
    echo "error: upgrade failed — rolling back" >&2
    # Restore live tree if we moved it aside and/or installed a new prefix.
    if [[ "$OLD_MOVED" -eq 1 || "$NEW_INSTALLED" -eq 1 ]]; then
      if [[ -d "$BACKUP" ]]; then
        if [[ -d "$PREFIX" ]]; then
          rm -rf "${PREFIX}.broken.${STAMP}" 2>/dev/null || true
          mv "$PREFIX" "${PREFIX}.broken.${STAMP}" 2>/dev/null || rm -rf "$PREFIX"
        fi
        mv "$BACKUP" "$PREFIX"
        rm -rf "${PREFIX}.broken.${STAMP}" 2>/dev/null || true
      fi
    fi
    # Restore unit whenever we marked a change or live unit no longer matches backup.
    local unit_needs_restore=0
    if [[ "$UNIT_CHANGED" -eq 1 ]]; then
      unit_needs_restore=1
    elif [[ -f "$UNIT_BAK" && -f "$UNIT_DST" ]]; then
      if ! cmp -s "$UNIT_BAK" "$UNIT_DST" 2>/dev/null; then
        unit_needs_restore=1
      fi
    elif [[ -f "$UNIT_BAK" && ! -f "$UNIT_DST" ]]; then
      unit_needs_restore=1
    fi
    if [[ "$unit_needs_restore" -eq 1 && -f "$UNIT_BAK" ]]; then
      cp -a "$UNIT_BAK" "$UNIT_DST" || true
      systemctl daemon-reload || true
    fi
    if [[ "$OLD_MOVED" -eq 1 || "$NEW_INSTALLED" -eq 1 || "$UNIT_CHANGED" -eq 1 || "$unit_needs_restore" -eq 1 ]]; then
      systemctl restart "$SERVICE_NAME" || true
    fi
  }

  cleanup_staging() {
    rm -rf "$TMP_TREE" 2>/dev/null || true
    if [[ -n "$STAGING" && -d "$STAGING" ]]; then
      rm -rf "$STAGING" 2>/dev/null || true
    fi
    if [[ -n "${UNIT_TMP:-}" ]]; then
      rm -f "$UNIT_TMP" 2>/dev/null || true
    fi
    rm -rf "${PREFIX}.broken.${STAMP}" 2>/dev/null || true
  }

  on_exit() {
    local ec=$?
    if [[ "$ec" -ne 0 ]]; then
      if [[ "$OLD_MOVED" -eq 1 || "$NEW_INSTALLED" -eq 1 || "$UNIT_CHANGED" -eq 1 ]]; then
        rollback_upgrade
      fi
    fi
    cleanup_staging
    exit "$ec"
  }
  trap on_exit EXIT

  mkdir -p "$STAGING/server" "$STAGING/src" "$ENV_DIR"

  # Materialize staging from the resolved commit without touching the live prefix
  # or mutating the operator's working tree checkout.
  TMP_TREE="$(mktemp -d "${TMPDIR:-/tmp}/orca-tunnel-tree.XXXXXX")"

  git -C "$REPO_ROOT" archive --format=tar "$ACTIVE_COMMIT" \
    src/wire.mjs server/relay-server.mjs server/package.json server/package-lock.json \
    | tar -x -C "$TMP_TREE"

  install_relay_files "$TMP_TREE" "$STAGING"
  rm -rf "$TMP_TREE"
  TMP_TREE=""

  # Expected version from the staged package; fall back to env/default when absent.
  if staged_version="$(node -e '
    const fs = require("fs");
    let p = {};
    try { p = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
    if (typeof p.version === "string" && p.version.length > 0) process.stdout.write(p.version);
    else process.exit(2);
  ' "$STAGING/server/package.json")"; then
    EXPECTED_VERSION="$staged_version"
  fi
  echo "  expect: ${EXPECTED_VERSION}"

  # Unit backup first (before any destructive live move), then rename-based switch.
  if [[ -f "$UNIT_DST" ]]; then
    if ! cp -a "$UNIT_DST" "$UNIT_BAK"; then
      echo "error: failed to backup unit ${UNIT_DST}" >&2
      exit 1
    fi
  fi

  # Fetch and npm ci may have taken a while. Check again immediately before moving.
  check_upgrade_prefix >/dev/null
  if ! mv "$PREFIX" "$BACKUP"; then
    echo "error: failed to move live prefix aside" >&2
    exit 1
  fi
  OLD_MOVED=1

  if ! mv "$STAGING" "$PREFIX"; then
    echo "error: failed to install staging into ${PREFIX}" >&2
    exit 1
  fi
  STAGING=""
  NEW_INSTALLED=1

  esc_prefix="$(sed_escape "$PREFIX")"
  # Render into a sibling temp file first so a failing sed cannot truncate the live unit.
  if ! sed -e "s|/opt/orca-tunnel|${esc_prefix}|g" "$UNIT_SRC" >"$UNIT_TMP"; then
    echo "error: failed to write unit ${UNIT_DST}" >&2
    rm -f "$UNIT_TMP" 2>/dev/null || true
    exit 1
  fi
  if [[ ! -s "$UNIT_TMP" ]]; then
    echo "error: rendered unit ${UNIT_TMP} is empty" >&2
    rm -f "$UNIT_TMP" 2>/dev/null || true
    exit 1
  fi
  UNIT_CHANGED=1
  if ! mv "$UNIT_TMP" "$UNIT_DST"; then
    echo "error: failed to install unit ${UNIT_DST}" >&2
    exit 1
  fi
  UNIT_TMP=""
  if ! systemctl daemon-reload; then
    echo "error: systemctl daemon-reload failed" >&2
    exit 1
  fi
  if ! systemctl restart "$SERVICE_NAME"; then
    echo "error: systemctl restart ${SERVICE_NAME} failed" >&2
    exit 1
  fi
  sleep 1
  if ! health_check "$HEALTH_BIND" "$HEALTH_PORT" "$EXPECTED_VERSION"; then
    echo "error: /health check failed after upgrade (ok/version)" >&2
    exit 1
  fi

  OLD_MOVED=0
  NEW_INSTALLED=0
  UNIT_CHANGED=0
  trap - EXIT
  cleanup_staging
  echo "done (upgrade)."
  exit 0
fi

echo "  bind:   ${BIND}:${PORT}"
run mkdir -p "$PREFIX" "$ENV_DIR"
run mkdir -p "$PREFIX/server" "$PREFIX/src"

install_relay_files "$REPO_ROOT" "$PREFIX"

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
