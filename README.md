# Orca Tunnel

[English](./README.md) | [简体中文](./README.zh-CN.md)

Self-hosted WebSocket tunnel/relay for [Orca](https://github.com/stablyai/orca) ([`super3kl/orca-tunnel`](https://github.com/super3kl/orca-tunnel)): one public domain, one Node process on a VPS, and a pure-TypeScript plugin with **zero runtime npm deps** and **zero external binaries** (no frpc / Cloudflare Tunnel / Rust sidecars).

## Features

- **Pure TypeScript Orca plugin** — trusted-worker panel + bridge client, no runtime `node_modules` in the plugin tree
- **Single-process VPS relay** — `server/relay-server.mjs` multiplexes Desktop / Mobile clients onto LAN or headless nodes
- **Mobile QR pairing** — rewrite `orca://pair?code=…` endpoints to `wss://<relayHost>/s/<serverId>` and render an in-panel QR SVG
- **One-click diagnose** — checks config, `/health` (with remote vs plugin version compare), Bearer auth via `GET /api/servers`, and local Orca reachability
- **Authenticated fleet overview** — `GET /api/servers` returns online nodes with platform / version / mode metadata
- **Bilingual UI** — `EN` / `中文` toggle persisted in plugin config
- **Headless Linux bridge** — `deploy/bridge/install-bridge.sh` + `bridge-daemon.mjs` for nodes without the Orca desktop app
- **One-command VPS upgrade** — `install-vps.sh --upgrade` preserves `/etc/orca-tunnel/orca-tunnel.env`, refreshes code, restarts the unit, and probes `/health`

## What's new in v0.3.2

- **Update checks** — Use **Updates → Check for updates** anytime. **Automatically check for updates** is off by default in **Relay settings**. When enabled, the plugin checks public GitHub Releases and Tags every 24 hours without sending your configuration or tokens. If no fresh GitHub data is available, the highest version in a recent Fleet snapshot is shown for reference only.
- **Version selection** — Open **Versions and instructions** to read a release summary, ignore a newer version or restore reminders. Fleet shows upgrade steps for each node’s platform and installation mode. The panel never runs upgrade commands on your machines.
- **Headless macOS bridge** — `deploy/bridge/upgrade-macos-bridge.sh` only upgrades **v0.3.0 → v0.3.1**. It verifies local files by hash without downloading packages and supports backups and rollback. Live health checks still require HTTPS/WSS access to the relay. On a healthy v0.3.1 bridge, reruns keep the existing program and configuration and skip the restart by default.
  - Install Node 24 under `~/.nvm`. From a trusted checkout containing the script and the v0.3.1 tag, preview with `bash deploy/bridge/upgrade-macos-bridge.sh --git-repo . --git-ref v0.3.1 --dry-run`.
  - Verify independent SSH access before applying. The script requires a local SSH listener on `127.0.0.1:22` for non-dry runs. Console access cannot bypass this check.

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
| `GET /api/servers` | Bearer-authed fleet snapshot (platform / version / mode meta) |

## Quick start

### 1. VPS relay (systemd)

```sh
# Fresh install (token required; 16–256 chars of A-Za-z0-9._~-)
sudo bash deploy/vps/install-vps.sh --token 'your-long-random-token-here'

# Preview without writing files
bash deploy/vps/install-vps.sh --dry-run

# Upgrade in place: preserve env, refresh code, npm ci, restart, curl /health
sudo bash deploy/vps/install-vps.sh --upgrade
bash deploy/vps/install-vps.sh --upgrade --dry-run
```

Defaults: bind `127.0.0.1:8787`, prefix `/opt/orca-tunnel`, env file `/etc/orca-tunnel/orca-tunnel.env` (`0600`). Optional flags: `--prefix`, `--bind`, `--port`, `--ref TAG|BRANCH` (upgrade; defaults to newest `v*` tag, else `main`).

Point DNS + TLS at the host (Caddy example):

```caddy
orca.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Or use Docker Compose under `deploy/vps/` (`ORCA_TUNNEL_TOKEN` required; optional `caddy` profile with `ORCA_TUNNEL_DOMAIN` defaulting to `orca.example.com`).

### 2. Orca desktop plugin

```sh
# Catalog / GitHub install
orca plugin install super3kl/orca-tunnel

# Later updates (use your installed plugin key; publisher.package for catalog installs)
orca plugin update super3kl.orca-tunnel
# Local / alternate publisher keys look like local.orca-tunnel or <publisher>.orca-tunnel.
# `orca plugin update --all` refreshes every installed plugin (not just this one).
```

In the **Orca Tunnel** panel: set **Relay host** (`orca.example.com`), **Server ID** (unique per machine), save the Bearer token, then **Connect**. Use **Generate Desktop / Mobile**, scan the QR, or paste an `orca://pair?code=…` link into rewrite pairing. Toggle **EN / 中文** anytime; run **Diagnose** to compare remote `/health` version against the plugin (`0.3.2`) and verify `GET /api/servers` auth.

Local development load (interactive approval):

```sh
orca plugin validate .
orca plugin dev watch .
```

### 3. Headless Linux bridge

On a machine that already runs Orca’s local WebSocket (default port `6768`) but has no desktop UI:

```sh
sudo bash deploy/bridge/install-bridge.sh \
  --relay-host orca.example.com \
  --server-id linux-node-1 \
  --token 'your-long-random-token-here'

# Preview
bash deploy/bridge/install-bridge.sh --dry-run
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
      "meta": { "platform": "darwin", "version": "0.3.2", "mode": "plugin" }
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
| Logs | `redactSecrets()` strips token / deviceToken / publicKeyB64 / pairing URLs |
| `/health` | `{ ok, version }` only — does not enumerate bridges or server IDs |
| Bridge auth | First-frame JSON + constant-time token compare |

## Develop & verify

```sh
# Plugin gates (requires Orca CLI / desktop host)
orca plugin validate . --json
orca plugin types .
npx tsc -p .
orca plugin test . --json
orca plugin check . --json

# Pure Node tests (no Orca binary; what CI runs)
cd server && npm ci --ignore-scripts && cd ..
node --test server/relay-server.test.mjs
node --test deploy/bridge/bridge-daemon.test.mjs
node --experimental-strip-types --test src/qr.test.ts

# Installer syntax + dry-run
bash -n deploy/vps/install-vps.sh
bash deploy/vps/install-vps.sh --dry-run
bash deploy/vps/install-vps.sh --upgrade --dry-run
bash -n deploy/bridge/install-bridge.sh
bash deploy/bridge/install-bridge.sh --dry-run
```

Do **not** commit `node_modules/`, `.orca/`, or `assets/qr-latest.svg` (local QR scratch file).

## Publish

1. Bump `version` in `orca-plugin.json` (and keep `server/package.json` / bridge `VERSION` in sync).
2. Commit, push, tag `v<version>`.
3. Add GitHub topic `orca-plugin`.
4. `orca plugin release-entry . --json` for catalog paste.

## License

MIT — see [LICENSE](./LICENSE).
