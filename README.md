# Orca Tunnel

[English](./README.md) | [简体中文](./README.zh-CN.md)

Self-hosted WebSocket tunnel/relay for [Orca](https://github.com/stablyai/orca) ([`super3kl/orca-tunnel`](https://github.com/super3kl/orca-tunnel)): one public domain, one Node process on a VPS, and a pure-TypeScript plugin with **zero runtime npm deps** and **zero external binaries** (no frpc / Cloudflare Tunnel / Rust sidecars).

## Features

- **Pure TypeScript Orca plugin** — trusted-worker panel + bridge client, no runtime `node_modules` in the plugin tree
- **Single-process VPS relay** — `server/relay-server.mjs` multiplexes Desktop / Mobile clients onto LAN or headless nodes
- **Mobile QR pairing** — rewrite `orca://pair?code=…` endpoints to `wss://<relayHost>/s/<serverId>` and render an in-panel scannable QR
- **One-click diagnose** — checks config, `/health` (with remote vs plugin version compare), Bearer auth via `GET /api/servers`, and local Orca reachability
- **Authenticated fleet overview** — `GET /api/servers` returns online nodes with platform / version / mode metadata
- **Bilingual UI** — `EN` / `中文` toggle persisted in plugin config
- **Headless Linux bridge** — `deploy/bridge/install-bridge.sh` + `bridge-daemon.mjs` for nodes without the Orca desktop app
- **One-command VPS upgrade** — `install-vps.sh --upgrade` preserves `/etc/orca-tunnel/orca-tunnel.env`, refreshes code, restarts the unit, and probes `/health`

## What's new in v0.3.7

- **Desktop controls at a glance** — The compact `HeroBar` keeps connection status, relay, latency, session count and bridge controls at the top of every tab. Single-line banners appear when needed and can take you straight to setup, diagnostics or an available update.
- **Four tabs for less scrolling** — The single-screen layout renders only the selected tab and remembers your choice. Check online nodes in **Overview**, generate a QR code in **Pairing**, manage credentials and updates in **Settings**, or run checks and read logs in **Diagnostics**.
- **Panel modules and themes** — The top bar, tabs and shared state now live in `src/panel/`. English and Simplified Chinese cover the same 294 keys. Orca 1.4.319’s test loader mounted all eight panel scenarios in light and dark themes. All 16 mounts had zero warnings, errors or `Unsupported` elements.
- **Same security boundaries** — The panel retains the v0.3.6 safeguards, including tokens bound to the relay origin, pairing expiry checks and confirmation before showing downgrade commands. The `ws-tunnel` ID and permissions are unchanged.
- **Only the desktop plugin needs updating** — Relay and headless bridge behavior is unchanged. Wire protocol v1 remains fully compatible with v0.3.1–v0.3.6. All 56 relay and bridge combinations tested on loopback passed registration, text and binary round trips, and normal close. You can keep v0.3.5 or v0.3.6 relays and v0.3.1–v0.3.6 headless bridges running as they are.

## What's new in v0.3.6

- **Desktop credentials** — Tokens are bound to the relay origin (scheme, host and effective port). Switching origins requires a token for the new relay. Clearing the token stops the bridge immediately, even while a save is pending. The active bridge uses the saved relay, `serverId` and token together.
- **Latency checks** — Concurrent manual pings share one probe, including a heartbeat already in flight. The next heartbeat cannot overwrite it. A timeout in the panel clears the latency reading without changing the connection’s heartbeat deadline.
- **Headless reconnects** — The bridge logs a warning and waits a randomized 60–300 seconds after authentication fails (`4001`) or 60–180 seconds after another bridge takes over the same `serverId` (`4009`). This slows repeated takeovers. The ordinary retry counter resets after at least 30 seconds of authenticated uptime.
- **Relay limits** — The relay now checks integer ranges for five existing environment variables. Invalid values trigger a warning and fall back to defaults. The payload limit cannot exceed the wire protocol’s 16 MiB ceiling.
- **Deployment and CI** — `install-vps.sh --upgrade` rejects unsafe or mixed directories before staging and checks again just before the swap. The Linux bridge systemd unit now uses 15 hardening directives, including a dynamic user and read-only installation files. Both fresh relay installs and Docker builds use `npm ci`. CI checks eight release versions on Node.js 22 and 24. The root package declares ESM to avoid the Node 24 module-type warning.
- **Compatibility** — Wire protocol v1, the `ws-tunnel` plugin ID and permissions are unchanged. A v0.3.1 headless bridge can keep running with the new relay, and the desktop plugin remains compatible with v0.3.3+ relays. You can upgrade the components separately.

## What's new in v0.3.5

- **Relay client heartbeat reclaim** — The public relay now probes `/s/<serverId>` client WebSockets (default 25s × 2 missed probes) and reclaims only the zombie session. A frozen session is normally reclaimed in about 50–75 seconds. The relay immediately notifies the connected bridge, then allows the client WebSocket up to one second to close by default. Healthy client sessions and the bridge itself stay up.
- **32 MiB slow-reader backpressure** — Before each send, the relay reclaims the client if the existing send-queue backlog has already reached the cap (`bufferedAmount >= cap`), or if that backlog plus the pending frame payload exceeds the cap (`bufferedAmount + framePayloadBytes > cap`). With the default empty-queue start, two consecutive 8 MiB frames are not treated as a stuck reader.
- **Redacted lifecycle logs and `HEAD /health`** — Relays log `client opened` / `client rejected` as handshake or reject summaries, and write `firstClientMsgMs`, `firstBridgeMsgMs`, and `durationMs` only on the `client closed` line. A valid ID with no live bridge (`no-bridge`) is recorded as `unregistered`; an illegal ID or unmatched path is recorded as `invalid`. These client lifecycle logs omit credentials, client IPs, and payload contents. `GET /health` returns `{ ok, version }`; `HEAD /health` returns 200 with an empty body. Shutdown closes all listeners and cleans up active connections.
- **Backward compatible with v0.3.1–v0.3.4** — Existing desktop plugins and headless bridges keep working. You may upgrade the public relay first; desktop plugin and headless bridge upgrades are optional. Diagnose still treats relay `0.3.3` as compatible. The locked macOS `v0.3.0 → v0.3.1` upgrader is unchanged.

## What's new in v0.3.4

- **Desktop plugin ID is now `ws-tunnel`** — The Git install key is `super3kl.ws-tunnel` (local loads use `local.ws-tunnel`). Display name, panel/command/status-bar IDs, GitHub repository `super3kl/orca-tunnel`, and internal `orcaTunnel.*` keys stay the same. This avoids current Orca builds that reserve the `orca-` plugin-ID prefix.
- **Relay and headless bridge are unchanged** — Public protocol, VPS deploy, and the locked macOS `v0.3.0 → v0.3.1` upgrader stay on the v0.3.3 line. You do not need to upgrade the relay or headless bridge to install desktop plugin v0.3.4. Diagnose treats relay and headless 0.3.3 as compatible with desktop 0.3.4.
- **Existing desktop installs cannot rename in place** — `orca plugin update` cannot turn `super3kl.orca-tunnel` into `super3kl.ws-tunnel`. Follow the migration steps below.

## What's new in v0.3.3

- **In-panel mobile pairing QR** — Generate or rewrite a mobile pairing link and the panel draws a scannable Box run-length QR with a seamless four-module quiet zone. The plugin tree is not written; the latest pairing stays in worker memory with a short TTL and can be restored within the TTL after a remount until it expires or the relay, server, or token changes.
- **Small-MTU TLS handshake** — Headless bridges default `ORCA_TUNNEL_TLS_ECDH_CURVE=auto`. After two consecutive TLS handshake timeouts, it retries with classic curves to shrink the ClientHello and work around a potential PMTU blackhole. TLS version and certificate checks stay unchanged. Desktop Diagnose still shows the MSS / PMTU checklist after consecutive pre-open timeouts.
- **Relay dual-stack MSS clamp baseline** — Public `:443` ops notes and `deploy/vps/mss-clamp.example.sh` document IPv4/IPv6 SYN MSS clamping plus TCP MTU probing. This is complementary to the application-side curve fallback and does not change the locked macOS `v0.3.0 → v0.3.1` upgrader.

## Architecture

```mermaid
flowchart LR
  subgraph clients [Clients]
    Desktop["Desktop Orca<br/>plugin bridge"]
    Mobile["Mobile Orca<br/>wss client"]
  end

  subgraph vps [Public VPS]
    Relay["orca-tunnel<br/>relay-server.mjs<br/>/_bridge · /s/&lt;serverId&gt;<br/>/api/servers · /health"]
  end

  subgraph lan [LAN / private hosts]
    Mac["Mac Orca node<br/>ws://127.0.0.1:6768"]
    Linux["Headless Linux Orca<br/>bridge-daemon.mjs"]
  end

  Desktop -->|"wss://relay/_bridge<br/>Bearer token (first frame)"| Relay
  Linux -->|"wss://relay/_bridge"| Relay
  Mobile -->|"wss://relay/s/&lt;serverId&gt;"| Relay
  Relay --> Mac
  Relay --> Linux
```

Multiplexed binary envelopes (`src/wire.mjs`) carry opaque Orca traffic. The auth token never appears in URLs.

| Path | Role |
| --- | --- |
| `WS /_bridge` | Authenticated bridge from a local Orca (plugin or headless daemon) |
| `WS /s/<serverId>` | Public client endpoint rewritten into pairing links |
| `GET /health` | `{ ok, version }` only — no bridge inventory |
| `HEAD /health` | HTTP 200 with an empty body — no bridge inventory |
| `GET /api/servers` | Bearer-authed fleet snapshot (platform / version / mode meta) |

## Quick start

### 1. VPS relay (systemd)

For a fresh install, run this in Bash and enter a random token of 16–256 characters from `A-Za-z0-9._~-`. The prompt hides input and the subshell limits the export to this installation. Both installers still accept `--token`, which can expose the value in shell history and process arguments.

```bash
bash deploy/vps/install-vps.sh --dry-run
(
  read -rsp 'Token: ' ORCA_TUNNEL_TOKEN && echo &&
  export ORCA_TUNNEL_TOKEN &&
  sudo --preserve-env=ORCA_TUNNEL_TOKEN bash deploy/vps/install-vps.sh
)
```

To upgrade, use the same `--prefix` as the original install. Preview first. Both commands require an existing relay directory separate from the source checkout and the bridge. Older relay-only installs without `.orca-tunnel-component` are supported. If the check finds bridge files or unexpected top-level entries, review them and separate the installations before retrying.

```sh
sudo bash deploy/vps/install-vps.sh --upgrade --dry-run
# Preserve the env file, install locked dependencies, restart and check /health
sudo bash deploy/vps/install-vps.sh --upgrade
```

Defaults: bind `127.0.0.1:8787`, prefix `/opt/orca-tunnel`, env file `/etc/orca-tunnel/orca-tunnel.env` (`0600`). Optional flags: `--prefix`, `--bind`, `--port`, `--ref TAG|BRANCH` (upgrade; defaults to newest `v*` tag, else `main`).

The relay accepts decimal integers in these inclusive ranges. For invalid settings it logs the variable name, range and default without printing the input value.

| Relay environment variable | Default | Valid range |
| --- | ---: | ---: |
| `ORCA_TUNNEL_PORT` | 8787 | 1–65535 |
| `ORCA_TUNNEL_MAX_CONNECTIONS_PER_SERVER` | 32 | 1–4096 |
| `ORCA_TUNNEL_MAX_PAYLOAD_BYTES` | 16777216 | 1024–16777216 |
| `ORCA_TUNNEL_AUTH_TIMEOUT_MS` | 5000 | 100–2147483647 |
| `ORCA_TUNNEL_HEARTBEAT_MS` | 20000 | 1000–2147483647 |

Optional relay client liveness and buffer limits. Invalid values fall back to the defaults. Millisecond timers accept `0` or `1..2147483647`. `ORCA_TUNNEL_CLIENT_HEARTBEAT_MS=0` disables client heartbeat probes. `ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES` accepts `1..1000` (default `2`); `0`, illegal, or out-of-range values fall back to `2` and do not disable reclaim. `ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES` accepts `0` (disabled) or `1..MAX_SAFE_INTEGER` (default `33554432`, 32 MiB).

Before each send, when the cap is enabled, the relay reclaims the client if the existing send-queue backlog has already reached the cap (`bufferedAmount >= cap`), or if that backlog plus the pending frame payload byte count exceeds the cap (`bufferedAmount + framePayloadBytes > cap`). That check keeps a slow reader from accumulating unbounded memory. It is a send-time estimate: `bufferedAmount` already includes framing already in the queue, while the candidate frame is counted as payload bytes only. It is not a strict any-instant hard byte cap that also includes the new frame header. The default is twice the default 16 MiB payload so a legal burst such as two 8 MiB frames is not treated as a stuck reader.

| Optional relay environment variable | Default | Meaning |
| --- | ---: | --- |
| `ORCA_TUNNEL_CLIENT_HEARTBEAT_MS` | 25000 | Interval for `/s/<serverId>` WebSocket ping probes. Accepts `0` or `1..2147483647`. `0` turns client heartbeat off. |
| `ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES` | 2 | Consecutive missed client probes before that session is reclaimed. Accepts `1..1000`. Illegal or out-of-range values, including `0`, fall back to `2`. |
| `ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES` | 33554432 | When enabled, reclaim if `bufferedAmount >= cap` or `bufferedAmount + framePayloadBytes > cap`. Accepts `0` or `1..MAX_SAFE_INTEGER`. `0` turns the cap off. |

A client `ping`, `pong`, or any business message resets liveness. With the default interval and miss count, a frozen connection is usually reclaimed in about 50–75 seconds. `clientCloseGraceMs` is a programmatic `createRelayServer()` option, not an environment variable. It defaults to `1000` and accepts `0` or `1..2147483647`; `0` means terminate immediately. Use a non-sensitive machine name for `serverId`.

Relay logs now include redacted `/s/<serverId>` `client opened`, `client rejected`, and `client closed` lines. `client opened` and `client rejected` are handshake or reject summaries. `firstClientMsgMs`, `firstBridgeMsgMs`, frame counts, and byte counts are written on the `client closed` line. Logs record a registered `serverId` (or `unregistered` / `invalid` when the target is not a live bridge), a short connection id, and close reason, and they omit credentials, client IPs, query strings, and message payloads. These lines help diagnose slow mobile resume and leftover zombie sessions.

Point DNS + TLS at the host (Caddy example):

```caddy
orca.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Or use Docker Compose under `deploy/vps/` (`ORCA_TUNNEL_TOKEN` required; optional `caddy` profile with `ORCA_TUNNEL_DOMAIN` defaulting to `orca.example.com`).

### 2. Orca desktop plugin

This plugin is installed from GitHub, not from the official Orca catalog. The install coordinate is the repository `owner/repo`; the installed plugin key is `<publisher>.<manifest.id>` (`super3kl.ws-tunnel` for a Git install of this repo). `publisher.package` is not the key format.

```sh
# Fresh Git install of the current desktop plugin (identity introduced in v0.3.4)
orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local

# Later in-place updates of an existing super3kl.ws-tunnel install
orca plugin update super3kl.ws-tunnel --environment local
orca plugin list --environment local
# Local / alternate publisher keys look like local.ws-tunnel or <publisher>.ws-tunnel.
# `orca plugin update --all` refreshes every installed plugin. It cannot rename super3kl.orca-tunnel.
```

`update` follows the installed source. A Git version tag tracks the newest version tag, a branch tracks its latest commit, and a commit pin stays fixed. A fresh install requires approval. If Orca asks for approval, review the source and permissions before running the command it prints.

**Migrating from `super3kl.orca-tunnel` (v0.3.3 and earlier).** Do not uninstall first: uninstall deletes that plugin's config directory. `update` cannot rename the plugin in place.

1. Write down the current relay host, server ID, port, language, and update preferences, and confirm you can retrieve the token from a trusted secret store.
2. Disconnect, turn off auto-connect, then disable the old desktop plugin: `orca plugin disable super3kl.orca-tunnel --environment local`.
3. Run `orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local` and review the permission prompt.
4. Re-enter relay host, server ID, and token, restore a non-default port, language, and update-check preferences if needed, then connect and verify Diagnose / pairing.
5. After the new plugin is stable, decide whether to run `orca plugin uninstall super3kl.orca-tunnel --environment local`.

The same relay host and server ID must not stay online from the old desktop plugin, the new desktop plugin, and a headless bridge at once; a later authenticated bridge replaces the earlier one (close code 4009).

Open **Orca Tunnel** → **Settings**, enter **Relay host**, **Auth token** and a unique **Server ID**, then select **Save settings**. Select **Connect** in the top bar. If an older token cannot be matched to the saved relay on upgrade, verify the host and enter its token again.

In **Pairing**, generate a desktop or mobile pairing code, scan the mobile QR code, or paste an existing pairing link to rewrite it. Switch between **EN** and **中文** in the top bar. In **Diagnostics**, select **Run diagnose** to compare the relay’s `/health` version with the plugin (`0.3.7`) and verify `GET /api/servers` authentication. The version check accepts relay `0.3.3` and later.

Local development load (interactive approval):

```sh
orca plugin validate .
orca plugin dev watch .
```

### 3. Headless Linux bridge

On a machine running Orca’s local WebSocket (default port `6768`) without a desktop UI, enter the same token at the Bash prompt. The two installers share a default prefix. Use a separate bridge directory as shown here if they run on the same host.

```bash
bash deploy/bridge/install-bridge.sh --prefix /opt/orca-tunnel-bridge --dry-run
(
  read -rsp 'Token: ' ORCA_TUNNEL_TOKEN && echo &&
  export ORCA_TUNNEL_TOKEN &&
  sudo --preserve-env=ORCA_TUNNEL_TOKEN bash deploy/bridge/install-bridge.sh \
    --prefix /opt/orca-tunnel-bridge \
    --relay-host orca.example.com \
    --server-id linux-node-1
)
```

Env file: `/etc/orca-tunnel/orca-tunnel-bridge.env` (`0600`; pass `--force` to overwrite). Unit: `orca-tunnel-bridge`. Optional: `--local-port`, `--prefix`. Env vars: `ORCA_TUNNEL_RELAY_HOST`, `ORCA_TUNNEL_SERVER_ID`, `ORCA_TUNNEL_TOKEN`, `ORCA_TUNNEL_LOCAL_PORT`, `ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK` (`1` only enables plaintext `ws://` on loopback), optional `ORCA_TUNNEL_TLS_ECDH_CURVE` (`auto` / `classic` / explicit curves).

The bridge uses the relay's advertised heartbeat interval (clamped to 1–60 seconds, with a 20-second fallback). It reconnects when no valid bridge frame arrives within one interval of a ping or when total inbound inactivity reaches the greater of 2.5 intervals and 15 seconds.

| Optional bridge environment variable | Default (ms) | Valid range (ms) |
| --- | ---: | ---: |
| `ORCA_TUNNEL_KEEPALIVE_MS` (TCP keepalive initial delay) | 15000 | 1000–120000 |
| `ORCA_TUNNEL_CONNECT_TIMEOUT_MS` (TCP/TLS/WebSocket handshake) | 15000 | 100–120000 |
| `ORCA_TUNNEL_AUTH_TIMEOUT_MS` (after sending auth) | 10000 | 100–120000 |

| Optional TLS curve variable | Values | Behavior |
| --- | --- | --- |
| `ORCA_TUNNEL_TLS_ECDH_CURVE` | `auto` (default), `classic`, or an explicit allowlisted list (e.g. `X25519:P-256`) | `auto` uses Node/OpenSSL defaults and, after **2 consecutive TLS handshake timeouts**, downgrades to classic `X25519:P-256:P-384` (TLS 1.3 + cert verify unchanged). `classic` pins those curves immediately. Invalid values warn and fall back to `auto`. |

Omitted or out-of-range values use the defaults.

### Relay path MTU / PMTU blackhole baseline

Node 24+ / OpenSSL 3.5 may offer post-quantum `X25519MLKEM768`, which can inflate the TLS 1.3 `ClientHello` past a small path MTU and hang the handshake when ICMP fragmentation-needed is filtered (PMTU blackhole). Application-side classic curves shrink the hello; they do **not** replace kernel-level protection for later large frames.

Recommended complementary relay ops baseline on the public `:443` path (prefer the idempotent helper `deploy/vps/mss-clamp.example.sh`):

```sh
# Enable TCP MTU probing (sysctl; persist via /etc/sysctl.d/)
sysctl -w net.ipv4.tcp_mtu_probing=1

# nftables (inet covers IPv4+IPv6; one atomic nft -f transaction — failure keeps prior rules)
nft -f - <<'EOF'
add table inet orca_mss_clamp
flush table inet orca_mss_clamp
table inet orca_mss_clamp {
  chain input {
    type filter hook input priority mangle; policy accept;
    tcp dport 443 tcp flags syn / syn,rst tcp option maxseg size set 1360
  }
  chain output {
    type filter hook output priority mangle; policy accept;
    tcp sport 443 tcp flags syn / syn,rst tcp option maxseg size set 1360
  }
}
EOF

# iptables / ip6tables fallback (-t mangle, SYN-only, -C for idempotency)
iptables -t mangle -C INPUT -p tcp --dport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -A INPUT -p tcp --dport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
iptables -t mangle -C OUTPUT -p tcp --sport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -A OUTPUT -p tcp --sport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
# ip6tables: use MSS-20 (floor 536), same flags / mangle hooks; warn if ip6tables is missing
```

Desktop plugin hosts use `globalThis.WebSocket` and cannot set `ecdhCurve`; the panel Diagnose card surfaces the MSS / PMTU checklist when consecutive **pre-open** connect timeouts are detected on the same relay host.

When upgrading an existing macOS headless bridge with the locked `v0.3.0 → v0.3.1` upgrader, do **not** add `ORCA_TUNNEL_TLS_ECDH_CURVE` to `.env` (that script’s static `.env` allowlist has 9 keys and does not include this variable). Newer releases default to `auto` with zero config.

## Fleet API (`GET /api/servers`)

Requires `Authorization: Bearer <ORCA_TUNNEL_TOKEN>` (constant-time SHA-256 compare). Responses use `Cache-Control: no-store`. Missing/invalid token → `401`; non-`GET` → `405`.

```json
{
  "ok": true,
  "serverTime": 0,
  "uptimeMs": 0,
  "servers": [
    {
      "serverId": "mac-1",
      "connectedAt": 0,
      "lastSeenAt": 0,
      "activeSessions": 0,
      "meta": { "platform": "darwin", "version": "0.3.3", "mode": "plugin" }
    }
  ]
}
```

`meta.platform` is `darwin` | `linux` | `win32` | `other`; `meta.mode` is `plugin` | `headless`. Against a v0.1 relay (`404` on `/api/servers`), the panel shows a non-fatal upgrade hint while tunneling still works.

## Security model

| Concern | Behavior |
| --- | --- |
| Non-loopback transport | Forced `https://` / `wss://` (plaintext only with `allowInsecureLoopback` on true loopback) |
| Token storage | `orca.secrets` only (`hasToken` in UI state); never placed in URLs |
| Bearer compare | Constant-time SHA-256 digests (`timingSafeEqual`) |
| HTTP fetches | `redirect: 'manual'` — unexpected redirects are treated as failures |
| Body / stream caps | Diagnose / fleet responses byte-capped; relay `ORCA_TUNNEL_MAX_PAYLOAD_BYTES` (default 16 MiB) |
| Logs | `redactSecrets()` strips token / deviceToken / publicKeyB64 / pairing URLs / Bearer credentials |
| `/health` | `{ ok, version }` only — does not enumerate bridges or server IDs |
| Bridge auth | First-frame JSON + constant-time token compare |

## Develop & verify

CI runs on Node.js 22 and 24. It checks eight release versions, validates the deployment scripts and runs the relay, bridge, isolated VPS install and upgrade, QR and update checker tests. The upgrade tests create a temporary relay and simulate service management and network calls.

```sh
# Plugin gates (requires Orca CLI / desktop host)
npm ci --ignore-scripts
orca plugin validate . --json
orca plugin types .
npx tsc -p . --noEmit --incremental false
orca plugin test . --json
orca plugin check . --json

# CI checks without Orca
npm ci --prefix server --ignore-scripts
npm run check:versions -- --test
npm run test:pure
(for script in deploy/vps/*.sh deploy/bridge/*.sh; do bash -n "$script" || exit 1; done)
node --check deploy/bridge/upgrade-macos-bridge.mjs
node --check deploy/bridge/upgrade-bridge-probe.mjs
```

Do **not** commit `node_modules/` or `.orca/`.

## Publish

1. Update `orca-plugin.json`, `src/protocol.ts`, both package manifests and lockfiles, both `VERSION` constants and the VPS installer and Compose defaults. Run `node scripts/check-versions.mjs --test`. Keep the compatibility floor and the v0.3.4 plugin ID cutoff independent of the release number.
2. Commit, push, tag `v<version>`.
3. Add GitHub topic `orca-plugin`.
4. `orca plugin release-entry . --json` for catalog paste.

## License

MIT — see [LICENSE](./LICENSE).
