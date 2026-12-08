# Orca Tunnel

Self-hosted WebSocket tunnel/relay for [Orca](https://github.com/stablyai/orca) ([`super3kl/orca-tunnel`](https://github.com/super3kl/orca-tunnel)): one normal domain, one Node process on a VPS, a pure-TypeScript plugin with **zero runtime npm deps** and **zero external binaries**.

自托管 WebSocket 中继：单域名、单进程 VPS 中继 + 纯 TypeScript Orca 插件（零运行时依赖、无 frpc/Rust 等外部二进制）。

## Architecture

```text
Phone / remote Orca          VPS (Caddy TLS)           Desktop Orca
wss://host/s/<serverId>  →  relay-server.mjs  ←──  plugin bridge
                            /_bridge (auth)         ws://127.0.0.1:6768
                            /s/<serverId>           (local runtime)
                            /health
```

Multiplexed binary envelopes (`src/wire.mjs`) carry opaque Orca traffic. The auth token never appears in URLs.

## Install the plugin

```sh
# From GitHub / the official or community catalog once published:
orca plugin install super3kl/orca-tunnel

# Local development (loads the folder; approval is interactive):
orca plugin validate .
orca plugin dev watch .
```

Do **not** commit `node_modules/` or `.orca/`.

## Deploy the VPS relay

### Docker Compose

```sh
export ORCA_TUNNEL_TOKEN='your-long-random-token-here'
export ORCA_TUNNEL_DOMAIN='orca.example.com'   # optional; defaults in Caddyfile
cd deploy/vps
docker compose up -d orca-tunnel
# Optional TLS terminator (Caddy reaches the relay as orca-tunnel:8787 on the Compose network):
# docker compose --profile caddy up -d
```

`Caddyfile.example` uses `{$ORCA_TUNNEL_UPSTREAM:127.0.0.1:8787}`. Compose sets `ORCA_TUNNEL_UPSTREAM=orca-tunnel:8787` so the Caddy container talks to the relay service — not its own loopback.

### Host Caddy (systemd / bare metal)

Point DNS at the host and include:

```caddy
orca.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

Or reuse `deploy/vps/Caddyfile.example` (defaults to `127.0.0.1:8787` when `ORCA_TUNNEL_UPSTREAM` is unset). No wildcard cert needed.

### systemd

```sh
sudo bash deploy/vps/install-vps.sh --token 'your-long-random-token-here'
# Preview only:
bash deploy/vps/install-vps.sh --dry-run
```

Env file: `/etc/orca-tunnel/orca-tunnel.env` (`0600`). Unit: `deploy/vps/orca-tunnel.service.example`.

## Multi-machine pairing

1. On the VPS, set a strong `ORCA_TUNNEL_TOKEN` (16–256 chars: `A-Za-z0-9._~-`).
2. In the Orca Tunnel panel: set **Relay host** (`orca.example.com`), **Server ID** (unique per machine), save the token.
3. Click **Connect**. Status bar shows `Orca Tunnel: Connected <rtt>ms`.
4. Use **Generate Desktop / Mobile** or paste an `orca://pair?code=…` link into **Rewrite pairing**.
5. The rewritten link points at `wss://<relayHost>/s/<serverId>` while preserving the Orca `v: 2` payload fields.

## Security model

| Concern | Behavior |
| --- | --- |
| Token storage | `orca.secrets` only (`hasToken` in UI state) |
| Token in URLs | Never |
| Transport | `wss://` required except loopback tests |
| Logs | `redactSecrets()` strips token / deviceToken / publicKeyB64 / pairing URLs |
| Health | `{ ok, version }` only — no bridge inventory |
| Auth | First-frame JSON + constant-time SHA-256 compare |

## Develop & verify

```sh
# Plugin
orca plugin validate . --json
npx tsc -p .
orca plugin test . --json
orca plugin check . --json

# Server (install deps under server/ only; gitignored)
cd server && npm install && cd ..
node --test server/relay-server.test.mjs

# Installer syntax + dry-run
bash -n deploy/vps/install-vps.sh
bash deploy/vps/install-vps.sh --dry-run
```

## Publish

1. Bump `version` in `orca-plugin.json`.
2. Commit, push, tag `v<version>`.
3. Add GitHub topic `orca-plugin`.
4. `orca plugin release-entry . --json` for catalog paste.

## License

MIT — see [LICENSE](./LICENSE).
