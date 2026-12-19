# Orca Tunnel

[English](./README.md) | [简体中文](./README.zh-CN.md)

面向 [Orca](https://github.com/stablyai/orca) 的自托管 WebSocket 隧道 / 中继（[`super3kl/orca-tunnel`](https://github.com/super3kl/orca-tunnel)）：一个公网域名、VPS 上一个 Node 进程，以及**零运行时 npm 依赖、零外部二进制**的纯 TypeScript 插件（无需 frpc / Cloudflare Tunnel / Rust 侧车）。

## 核心特性

- **纯 TypeScript Orca 插件** — trusted-worker 面板 + 桥接客户端，插件树无运行时 `node_modules`
- **单进程 VPS 中转** — `server/relay-server.mjs` 将桌面 / 移动端客户端复用到局域网或无头节点
- **移动端扫码配对** — 将 `orca://pair?code=…` 的 endpoint 改写为 `wss://<relayHost>/s/<serverId>`，并在面板内渲染 QR SVG
- **一键连通性诊断** — 校验配置、`/health`（远端与插件版本对比）、经 `GET /api/servers` 的 Bearer 鉴权，以及本机 Orca 可达性
- **鉴权多机在线总览** — `GET /api/servers` 返回在线节点及 platform / version / mode 元数据
- **中英文界面** — `EN` / `中文` 一键切换，选择写入插件配置
- **无头 Linux 桥接** — `deploy/bridge/install-bridge.sh` + `bridge-daemon.mjs`，无需 Orca 桌面端
- **VPS 一键升级** — `install-vps.sh --upgrade` 保留 `/etc/orca-tunnel/orca-tunnel.env`，刷新代码、重启单元并探测 `/health`

## v0.3.2 更新内容

- **检查更新** — 可随时点击 **更新 → 检查更新**。**中继配置** 中的 **自动检查更新** 默认关闭；开启后，插件每 24 小时查询一次公开的 GitHub Releases 和 Tags，不发送本机配置或令牌。没有有效的 GitHub 数据时，面板会显示近期 Fleet 快照中的最高版本，仅供参考。
- **选择版本** — 展开 **版本与操作指引** 可查看发布摘要、忽略某个新版本或恢复提醒。Fleet 按节点平台和安装方式显示升级步骤，面板不会在你的机器上执行升级命令。
- **macOS 无头桥接** — `deploy/bridge/upgrade-macos-bridge.sh` 仅支持 **v0.3.0 → v0.3.1**，不能升至 v0.3.2。脚本从本地读取升级文件并校验哈希，不下载软件包，支持备份和回滚。正式健康检查仍需通过 HTTPS/WSS 访问中继。对健康的 v0.3.1 桥接重复执行时，默认不替换桥接程序或配置、不重启服务。
  - 需在 `~/.nvm` 下安装 Node 24。在含脚本及 v0.3.1 标签的可信仓库根目录执行 `bash deploy/bridge/upgrade-macos-bridge.sh --git-repo . --git-ref v0.3.1 --dry-run` 预检。
  - 正式操作前请确认独立 SSH 通道可用。非预检模式下，脚本强制检查本机 SSH 端口 `127.0.0.1:22` 是否正在监听，本地控制台不能替代此项检查。

## 架构

```mermaid
flowchart LR
  subgraph clients [客户端]
    Desktop["桌面 Orca<br/>插件桥接"]
    Mobile["移动端 Orca<br/>wss 客户端"]
  end

  subgraph vps [公网 VPS]
    Relay["orca-tunnel<br/>relay-server.mjs<br/>/_bridge · /s/&lt;serverId&gt;<br/>/api/servers · /health"]
  end

  subgraph lan [局域网 / 私有主机]
    Mac["Mac Orca 节点<br/>ws://127.0.0.1:6768"]
    Linux["无头 Linux Orca<br/>bridge-daemon.mjs"]
  end

  Desktop -->|"wss://relay/_bridge<br/>首帧 Bearer token"| Relay
  Linux -->|"wss://relay/_bridge"| Relay
  Mobile -->|"wss://relay/s/&lt;serverId&gt;"| Relay
  Relay --> Mac
  Relay --> Linux
```

二进制信封（`src/wire.mjs`）承载不透明 Orca 流量。鉴权 token **永不**出现在 URL 中。

| 路径 | 作用 |
| --- | --- |
| `WS /_bridge` | 来自本机 Orca（插件或无头守护进程）的鉴权桥接 |
| `WS /s/<serverId>` | 写入配对链接的公开客户端入口 |
| `GET /health` | 仅 `{ ok, version }` — 不枚举桥接或节点 |
| `GET /api/servers` | Bearer 鉴权的多机快照（含 platform / version / mode） |

## 快速开始

### 1. VPS 中继（systemd）

```sh
# 全新安装（必须提供 token；长度 16–256，字符集 A-Za-z0-9._~-）
sudo bash deploy/vps/install-vps.sh --token 'your-long-random-token-here'

# 仅预览，不写文件
bash deploy/vps/install-vps.sh --dry-run

# 原地升级：保留 env、刷新代码、npm ci、重启、curl /health
sudo bash deploy/vps/install-vps.sh --upgrade
bash deploy/vps/install-vps.sh --upgrade --dry-run
```

默认：绑定 `127.0.0.1:8787`，安装前缀 `/opt/orca-tunnel`，环境文件 `/etc/orca-tunnel/orca-tunnel.env`（权限 `0600`）。可选参数：`--prefix`、`--bind`、`--port`、`--ref TAG|BRANCH`（升级时用；默认最新 `v*` 标签，否则 `main`）。

将 DNS + TLS 指向主机（Caddy 示例）：

```caddy
orca.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

也可使用 `deploy/vps/` 下的 Docker Compose（必须设置 `ORCA_TUNNEL_TOKEN`；可选 `caddy` profile，`ORCA_TUNNEL_DOMAIN` 默认为 `orca.example.com`）。

### 2. Orca 桌面插件

```sh
# 目录 / GitHub 正式安装
orca plugin install super3kl/orca-tunnel

# 后续原生更新（使用已安装的 plugin key；目录安装一般为 publisher.package）
orca plugin update super3kl.orca-tunnel
# 本地 / 其他 publisher 的 key 形如 local.orca-tunnel 或 <publisher>.orca-tunnel。
# `orca plugin update --all` 会更新本机全部已安装插件（不只本插件）。
```

在 **Orca Tunnel** 面板中：填写 **Relay host**（如 `orca.example.com`）、**Server ID**（每机唯一）、保存 Bearer token，然后点 **Connect**。可用 **Generate Desktop / Mobile**、扫描 QR，或将 `orca://pair?code=…` 粘贴到改写配对。随时切换 **EN / 中文**；点 **Diagnose** 对比远端 `/health` 版本与插件版本（`0.3.2`），并验证 `GET /api/servers` 鉴权。

本地开发加载（交互式审批）：

```sh
orca plugin validate .
orca plugin dev watch .
```

### 3. 无头 Linux 节点桥接

在已运行 Orca 本机 WebSocket（默认端口 `6768`）但无桌面 UI 的机器上：

```sh
sudo bash deploy/bridge/install-bridge.sh \
  --relay-host orca.example.com \
  --server-id linux-node-1 \
  --token 'your-long-random-token-here'

# 预览
bash deploy/bridge/install-bridge.sh --dry-run
```

环境文件：`/etc/orca-tunnel/orca-tunnel-bridge.env`（`0600`；覆盖需加 `--force`）。单元名：`orca-tunnel-bridge`。可选：`--local-port`、`--prefix`。环境变量：`ORCA_TUNNEL_RELAY_HOST`、`ORCA_TUNNEL_SERVER_ID`、`ORCA_TUNNEL_TOKEN`、`ORCA_TUNNEL_LOCAL_PORT`、`ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK`（仅当为 `1` 时允许回环明文 `ws://`），以及可选 `ORCA_TUNNEL_TLS_ECDH_CURVE`（`auto` / `classic` / 显式曲线）。

无头桥接使用中继下发的心跳间隔，限制在 1–60 秒，缺省为 20 秒。发出 ping 后一个心跳间隔内没有收到合法桥接帧，或持续无入站帧达到 2.5 倍心跳间隔与 15 秒中的较大值，桥接就会重连。

| 可选桥接环境变量 | 默认值（毫秒） | 有效范围（毫秒） |
| --- | ---: | ---: |
| `ORCA_TUNNEL_KEEPALIVE_MS`（TCP 保活初始等待） | 15000 | 1000–120000 |
| `ORCA_TUNNEL_CONNECT_TIMEOUT_MS`（TCP/TLS/WebSocket 握手） | 15000 | 100–120000 |
| `ORCA_TUNNEL_AUTH_TIMEOUT_MS`（发出认证请求后） | 10000 | 100–120000 |

| 可选 TLS 曲线变量 | 取值 | 行为 |
| --- | --- | --- |
| `ORCA_TUNNEL_TLS_ECDH_CURVE` | `auto`（默认）、`classic`、或白名单显式列表（如 `X25519:P-256`） | `auto` 使用 Node/OpenSSL 默认；**连续 2 次 TLS 握手超时**后自动降级到经典曲线 `X25519:P-256:P-384`（不降 TLS 版本、不关闭证书校验）。`classic` 立即固定上述曲线。非法值告警并回落 `auto`。 |

未设置或超出范围时使用默认值。

### 中继路径 MTU / PMTU 黑洞运维基线

Node 24+ / OpenSSL 3.5 可能默认提供后量子 `X25519MLKEM768`，使 TLS 1.3 `ClientHello` 超过小路径 MTU；在 ICMP「需要分片」被过滤时（PMTU 黑洞）握手会卡死。应用层改用经典曲线可缩小握手包，但**不能替代**内核层对后续大数据帧的 MSS 保护。

推荐在公网 `:443` 路径上互补部署（优先使用幂等脚本 `deploy/vps/mss-clamp.example.sh`）：

```sh
# 启用 TCP MTU probing（sysctl；持久化写入 /etc/sysctl.d/）
sysctl -w net.ipv4.tcp_mtu_probing=1

# nftables（inet 同时覆盖 IPv4/IPv6；单次原子 nft -f，失败则保留旧规则；无 destroy 以兼容旧 nft）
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

# iptables / ip6tables 回退（-t mangle、仅 SYN、用 -C 判重保证幂等）
iptables -t mangle -C INPUT -p tcp --dport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -A INPUT -p tcp --dport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
iptables -t mangle -C OUTPUT -p tcp --sport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360 2>/dev/null || \
  iptables -t mangle -A OUTPUT -p tcp --sport 443 --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1360
# ip6tables：使用 MSS-20（下限 536）；若本机无 ip6tables 应明确告警而非谎报双栈成功
```

桌面插件宿主使用 `globalThis.WebSocket`，无法设置 `ecdhCurve`；面板 Diagnose 仅在**同一中继主机**上检测到连续 **open 前** 连接超时时展示 MSS / PMTU 排查提示。

若使用已锁定的 macOS `v0.3.0 → v0.3.1` 升级脚本，**不要**在 `.env` 中新增 `ORCA_TUNNEL_TLS_ECDH_CURVE`（该脚本静态 `.env` 白名单为 9 个键，不包含该变量）。较新版本默认 `auto`，零配置即可生效。

## 多机总览 API（`GET /api/servers`）

需要 `Authorization: Bearer <ORCA_TUNNEL_TOKEN>`（常量时间 SHA-256 比较）。响应带 `Cache-Control: no-store`。缺失/错误 token → `401`；非 `GET` → `405`。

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

`meta.platform` 为 `darwin` | `linux` | `win32` | `other`；`meta.mode` 为 `plugin` | `headless`。若对端仍是 v0.1 中继（`/api/servers` 返回 `404`），面板会给出非致命升级提示，隧道本身仍可工作。

## 安全模型

| 关注点 | 行为 |
| --- | --- |
| 非回环传输 | 强制 `https://` / `wss://`（明文仅在真正回环且开启 `allowInsecureLoopback` 时允许） |
| Token 存储 | 仅 `orca.secrets`（UI 只暴露 `hasToken`）；永不写入 URL |
| Bearer 比较 | 常量时间 SHA-256 摘要（`timingSafeEqual`） |
| HTTP 拉取 | `redirect: 'manual'` — 意外重定向视为失败 |
| 正文 / 流式限额 | 诊断与 fleet 响应有字节上限；中继 `ORCA_TUNNEL_MAX_PAYLOAD_BYTES`（默认 16 MiB） |
| 日志 | `redactSecrets()` 剥离 token / deviceToken / publicKeyB64 / 配对 URL |
| `/health` | 仅 `{ ok, version }` — 不枚举桥接或 serverId |
| 桥接鉴权 | 首帧 JSON + 常量时间 token 比较 |

## 开发与验证

```sh
# 插件门禁（需要 Orca CLI / 桌面宿主）
orca plugin validate . --json
orca plugin types .
npx tsc -p .
orca plugin test . --json
orca plugin check . --json

# 纯 Node 测试（无 Orca 二进制；与 CI 一致）
cd server && npm ci --ignore-scripts && cd ..
node --test server/relay-server.test.mjs
node --test deploy/bridge/bridge-daemon.test.mjs
node --experimental-strip-types --test src/qr.test.ts

# 安装脚本语法检查与 dry-run
bash -n deploy/vps/install-vps.sh
bash deploy/vps/install-vps.sh --dry-run
bash deploy/vps/install-vps.sh --upgrade --dry-run
bash -n deploy/bridge/install-bridge.sh
bash deploy/bridge/install-bridge.sh --dry-run
```

请勿提交 `node_modules/`、`.orca/` 或 `assets/qr-latest.svg`（本地 QR 临时文件）。

## 发布

1. 更新 `orca-plugin.json` 的 `version`（并与 `server/package.json`、桥接 `VERSION` 保持一致）。
2. 提交、推送、打标签 `v<version>`。
3. 添加 GitHub topic `orca-plugin`。
4. `orca plugin release-entry . --json` 生成目录粘贴条目。

## 许可证

MIT — 见 [LICENSE](./LICENSE)。
