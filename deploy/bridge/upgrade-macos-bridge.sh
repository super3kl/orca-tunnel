#!/bin/bash
# macOS Bash 3.2 entry point. Keep both upgrade-*.mjs files next to this script.
# Node 24 built-ins + /usr/bin/python3 for the kernel file lock; no npm.
# --health-timeout defaults to 240s (minimum 180s); the Node CLI owns defaults.
# Every --rollback requires --manifest-sha256 from independent custody.
set +x
CDPATH=""
set -euo pipefail
umask 077
uid=$(/usr/bin/id -u)
if [ "$uid" = 0 ]; then
  echo 'Refusing to manage a user LaunchAgent as root.' >&2
  exit 1
fi
# Use only a private, versioned Node 24 installation. Never execute a binary
# found on PATH to discover its version. Multiple installs require an explicit
# selection, e.g. --node-version v24.MINOR.PATCH as the first option.
base="$HOME/.nvm/versions/node"
if [ "${1:-}" = --node-version ]; then
  version=${2:-}
  [ "$#" -ge 2 ] && shift 2
else
  candidates=("$base"/v24.*/bin/node)
  if [ "${#candidates[@]}" -ne 1 ]; then
    echo 'Select the deployment runtime with --node-version v24.MINOR.PATCH first.' >&2
    exit 1
  fi
  version=${candidates[0]%/bin/node}
  version=${version##*/}
fi
if [ "${ORCA_UPGRADE_TEST_HOME+x}" = x ] || [ "${1:-}" = --isolated-test ]; then
  echo 'Production entry does not accept test settings.' >&2
  exit 1
fi
here=$(cd -P "$(/usr/bin/dirname "$0")" && pwd -P)
pattern='^v24\.[0-9]+\.[0-9]+$'
if ! [[ $version =~ $pattern ]]; then
  echo 'Expected an installed Node v24.MINOR.PATCH.' >&2
  exit 1
fi
node_bin="$base/$version/bin/node"
for path in "$HOME" "$HOME/.nvm" "$HOME/.nvm/versions" "$base" "$base/$version" "$base/$version/bin" "$node_bin"; do
  metadata=$(/usr/bin/stat -f '%u:%Lp' "$path" 2>/dev/null) || exit 1
  acl=$(/bin/ls -lde "$path" 2>/dev/null) || exit 1
  if [ -L "$path" ] || [ "${metadata%%:*}" != "$uid" ] || (( (8#${metadata#*:} & 07022) != 0 )) || [[ $acl = *' allow '* ]]; then
    echo 'Unsafe deployment Node path, mode, owner or ACL.' >&2
    exit 1
  fi
done
[ -f "$node_bin" ] && [ -x "$node_bin" ] || exit 1
# No inherited Node preloads, debug logging, proxy configuration or credentials.
exec /usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  "$node_bin" --no-warnings "$here/upgrade-macos-bridge.mjs" "$@"
