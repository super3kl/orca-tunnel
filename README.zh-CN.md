# Orca Tunnel

[English](./README.md) | [简体中文](./README.zh-CN.md)

面向 [Orca](https://github.com/stablyai/orca) 的自托管 WebSocket 隧道 / 中继（[`super3kl/orca-tunnel`](https://github.com/super3kl/orca-tunnel)）：一个公网域名、VPS 上一个 Node 进程，以及**零运行时 npm 依赖、零外部二进制**的纯 TypeScript 插件（无需 frpc / Cloudflare Tunnel / Rust 侧车）。

## 核心特性

- **纯 TypeScript Orca 插件** — trusted-worker 面板 + 桥接客户端，插件树无运行时 `node_modules`
- **单进程 VPS 中转** — `server/relay-server.mjs` 将桌面 / 移动端客户端复用到局域网或无头节点
- **移动端扫码配对** — 将 `orca://pair?code=…` 的 endpoint 改写为 `wss://<relayHost>/s/<serverId>`，并在面板内渲染可扫码的二维码
- **一键连通性诊断** — 校验配置、`/health`（远端与插件版本对比）、经 `GET /api/servers` 的 Bearer 鉴权，以及本机 Orca 可达性
- **鉴权多机在线总览** — `GET /api/servers` 返回在线节点及 platform / version / mode 元数据
- **中英文界面** — `EN` / `中文` 一键切换，选择写入插件配置
- **无头 Linux 桥接** — `deploy/bridge/install-bridge.sh` + `bridge-daemon.mjs`，无需 Orca 桌面端
- **VPS 一键升级** — `install-vps.sh --upgrade` 保留 `/etc/orca-tunnel/orca-tunnel.env`，刷新代码、重启单元并探测 `/health`

## v0.3.7 更新内容

- **桌面面板一屏掌握连接状态** — 紧凑的顶部主控条 `HeroBar` 在每个页签都显示连接状态、中继、延迟、会话数和桥接控制按钮。单行横幅仅在需要时出现，可直接跳转到配置、诊断或可用更新。
- **四个页签，减少上下滚动** — 在「总览」查看在线节点，在「配对」生成二维码，在「配置」管理凭据和更新，在「诊断」运行检查、查看日志。面板只渲染当前页签的内容，并记住上次选择的页签。
- **模块化与明暗主题** — 主控条、页签和共享状态已拆分到 `src/panel/`。简体中文和英文的 294 个文案键完全一致。使用 Orca 1.4.319 测试加载器分别以浅色和深色主题挂载全部 8 个面板场景，16 组均无警告、错误或 `Unsupported` 元素。
- **安全边界不变** — 保留 v0.3.6 的安全措施，包括令牌与中继来源绑定、配对码过期检查、显示降级命令前确认。插件 ID `ws-tunnel` 和权限不变。
- **只需更新桌面插件** — 中继与无头桥接行为不变，线协议仍为 v1，与 v0.3.1–v0.3.6 完全兼容。本机回环测试中的 56 种中继与桥接组合均通过注册、文本与二进制消息往返和正常关闭检查。现有 v0.3.5 / v0.3.6 中继和 v0.3.1–v0.3.6 无头桥接均无需升级。

## v0.3.6 更新内容

- **桌面凭据隔离** — 令牌绑定到中继的源（origin，由协议、主机和有效端口组成）。切换到其他源时需提供新目标的令牌。清除令牌会立即停止桥接，即使上一次保存尚未完成。活动桥接使用同一次保存生效的中继地址、`serverId` 和令牌。
- **延迟测速** — 并发的手动 `ping` 共用一次探测，已有心跳探测时可直接复用。下一次周期心跳不会覆盖这次探测。面板测速超时会清空延迟读数，连接的心跳超时期限保持不变。
- **无头桥接重连** — 认证失败（`4001`）或同一 `serverId` 被其他桥接接替（`4009`）时，桥接会记录告警，分别随机等待 60–300 秒或 60–180 秒再重连，减少反复抢占。认证后连接稳定至少 30 秒，常规重试计数才会归零。
- **中继参数校验** — 五项已有数值环境变量增加严格的整数范围校验。非法值触发告警并回落到默认值，载荷上限与线协议的 16 MiB 保持一致。
- **部署与 CI** — `install-vps.sh --upgrade` 在准备升级前和切换目录前各检查一次，拒绝不安全或混装的目录。Linux 无头桥接的 systemd 单元现采用 15 项最小权限设置，包括动态用户和只读安装目录。中继初装与 Docker 构建统一使用 `npm ci`。CI 在 Node.js 22 和 24 上检查 8 处版本一致性，根包显式声明 ESM，消除 Node 24 的模块类型告警。
- **兼容性** — 线协议保持 v1，插件 ID `ws-tunnel` 和权限不变。v0.3.1 无头桥接可继续连接新版中继，桌面插件仍兼容 v0.3.3 及以上中继，各组件可分步升级。

## v0.3.5 新增

- **中继客户端心跳回收** — 公网中继对 `/s/<serverId>` 客户端 WebSocket 做探活（默认 25 秒 × 连续 2 次未响应），只摘除该僵尸会话。冻结连接默认约 50–75 秒被摘除，中继随即通知仍在线的原桥接释放对应本地连接，再给客户端 WebSocket 默认 1 秒的关闭宽限期。健康客户端会话与桥接本身不受影响。
- **32 MiB 慢读者背压** — 每次向客户端发送前判定一次：已有发送队列积压达到上限（`bufferedAmount >= cap`），或已有积压加待发帧 payload 超过上限（`bufferedAmount + framePayloadBytes > cap`）时回收该客户端。默认上限下，从空队列起连续两帧 8 MiB 不会被当成僵死慢读者。
- **脱敏生命周期日志与 `HEAD /health`** — 中继记录 `client opened` / `client rejected` 作为握手或拒绝摘要；`firstClientMsgMs`、`firstBridgeMsgMs` 与 `durationMs` 仅汇总于 `client closed` 行。合法 ID 但无在线桥接（`no-bridge`）记为 `unregistered`，非法 ID 或未匹配路径记为 `invalid`。这些客户端生命周期日志不含凭据、客户端 IP 或业务内容。`GET /health` 返回 `{ ok, version }`，`HEAD /health` 返回 200 且无响应体。停服会关闭所有监听并清理现有连接。
- **与 v0.3.1–v0.3.4 向后兼容** — 现有桌面插件与无头桥接可继续工作。可按需先升级公网中继，无需强制同步升级无头桥接或桌面插件。Diagnose 仍将中继 `0.3.3` 视为兼容。已锁定的 macOS `v0.3.0 → v0.3.1` 升级脚本保持不变。

## v0.3.4 更新内容

- **桌面插件 ID 改为 `ws-tunnel`** — Git 安装后的插件键为 `super3kl.ws-tunnel`（本地加载为 `local.ws-tunnel`）。展示名、面板 / 命令 / 状态栏 ID、GitHub 仓库 `super3kl/orca-tunnel` 以及内部 `orcaTunnel.*` 键名保持不变。此变更用于避开当前 Orca 将 `orca-` 插件 ID 前缀保留给官方插件的策略。
- **中继与无头桥接不变** — 公网协议、VPS 部署以及已锁定的 macOS `v0.3.0 → v0.3.1` 升级脚本仍停留在 v0.3.3 兼容线。安装桌面插件 v0.3.4 不要求同步升级中继或无头桥接。Diagnose 将中继与无头桥接 0.3.3 视为与桌面 0.3.4 兼容。
- **旧桌面安装无法原地改名** — `orca plugin update` 不能把 `super3kl.orca-tunnel` 变成 `super3kl.ws-tunnel`。请按下方迁移步骤操作。

## v0.3.3 更新内容

- **面板内移动端配对二维码** — 生成或改写移动端配对链接后，面板绘制可扫码的 Box 游程二维码，并带无缝四模块静区。插件树不再写盘；最新配对仅保存在 worker 内存中，带短时 TTL，TTL 内面板重挂时可尝试恢复，直到过期或中继、节点、令牌变更。
- **小 MTU TLS 握手** — 无头桥接默认 `ORCA_TUNNEL_TLS_ECDH_CURVE=auto`。连续两次 TLS 握手超时后，下次使用经典曲线重试以缩小 ClientHello，绕开可能的 PMTU 黑洞。TLS 版本与证书校验不变。桌面端 Diagnose 在连续预开启超时后仍会给出 MSS / PMTU 检查清单。
- **中继双栈 MSS 钳制基线** — 公网 `:443` 运维说明与 `deploy/vps/mss-clamp.example.sh` 记录 IPv4/IPv6 SYN MSS 钳制及 TCP MTU probing。它与应用层曲线回落互补，不改变已锁定的 macOS `v0.3.0 → v0.3.1` 升级脚本。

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
| `HEAD /health` | HTTP 200 且无响应体 — 不枚举桥接或节点 |
| `GET /api/servers` | Bearer 鉴权的多机快照（含 platform / version / mode） |

## 快速开始

### 1. VPS 中继（systemd）

全新安装时，在 Bash 中执行以下命令，按提示输入 16–256 位随机 token（字符集 `A-Za-z0-9._~-`）。输入时不回显，导出的变量仅在安装子 Shell 中生效。两个安装脚本仍兼容 `--token`，但直接传参可能让凭据出现在 Shell 历史和进程参数中。

```bash
bash deploy/vps/install-vps.sh --dry-run
(
  read -rsp 'Token: ' ORCA_TUNNEL_TOKEN && echo &&
  export ORCA_TUNNEL_TOKEN &&
  sudo --preserve-env=ORCA_TUNNEL_TOKEN bash deploy/vps/install-vps.sh
)
```

升级时沿用初装的 `--prefix`，先预演再执行。两条命令都会检查现有中继目录，要求它与源码仓库和桥接目录相互独立。没有 `.orca-tunnel-component` 标识的旧版独占中继目录仍可升级。如发现桥接文件或未知顶层条目，请先人工核对并分离目录，再重试。

```sh
sudo bash deploy/vps/install-vps.sh --upgrade --dry-run
# 保留环境文件，按锁文件安装依赖，重启服务并检查 /health
sudo bash deploy/vps/install-vps.sh --upgrade
```

默认：绑定 `127.0.0.1:8787`，安装前缀 `/opt/orca-tunnel`，环境文件 `/etc/orca-tunnel/orca-tunnel.env`（权限 `0600`）。可选参数：`--prefix`、`--bind`、`--port`、`--ref TAG|BRANCH`（升级时用；默认最新 `v*` 标签，否则 `main`）。

中继按下表校验十进制整数，范围包含两端。配置非法时，告警会列出变量名、范围和默认值，不输出原始输入。

| 中继环境变量 | 默认值 | 有效范围 |
| --- | ---: | ---: |
| `ORCA_TUNNEL_PORT` | 8787 | 1–65535 |
| `ORCA_TUNNEL_MAX_CONNECTIONS_PER_SERVER` | 32 | 1–4096 |
| `ORCA_TUNNEL_MAX_PAYLOAD_BYTES` | 16777216 | 1024–16777216 |
| `ORCA_TUNNEL_AUTH_TIMEOUT_MS` | 5000 | 100–2147483647 |
| `ORCA_TUNNEL_HEARTBEAT_MS` | 20000 | 1000–2147483647 |

中继客户端探活与发送缓冲的可选环境变量如下。非法值回落到默认值。毫秒定时器接受 `0` 或 `1..2147483647`。`ORCA_TUNNEL_CLIENT_HEARTBEAT_MS=0` 关闭客户端心跳探测。`ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES` 接受 `1..1000`（默认 `2`）；写成 `0`、非法值或超限都会回落到默认值 `2`，并不会关闭回收。`ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES` 接受 `0`（关闭）或 `1..MAX_SAFE_INTEGER`（默认 `33554432`，即 32 MiB）。

每次发送前，若已启用上限，则当已有发送队列积压达到上限（`bufferedAmount >= cap`），或已有积压加待发帧 payload 字节数超过上限（`bufferedAmount + framePayloadBytes > cap`）时，中继回收该客户端。该检查用于防止慢读者无限堆积内存。这是发送前估算：`bufferedAmount` 已包含队列中已有帧头，待发新帧只计入 payload 字节。它不是把新帧头也算进去的任意时刻严格字节硬上限。默认值取 16 MiB 载荷上限的两倍，使连续两帧 8 MiB 这类合法突发不会被当成僵死慢读者。

| 可选中继环境变量 | 默认值 | 含义 |
| --- | ---: | --- |
| `ORCA_TUNNEL_CLIENT_HEARTBEAT_MS` | 25000 | `/s/<serverId>` WebSocket ping 探活间隔。接受 `0` 或 `1..2147483647`。`0` 关闭客户端心跳。 |
| `ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES` | 2 | 连续未完成客户端探活的次数，达到后回收该会话。接受 `1..1000`。非法值、超限或 `0` 回落到 `2`。 |
| `ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES` | 33554432 | 启用时，若 `bufferedAmount >= cap` 或 `bufferedAmount + framePayloadBytes > cap` 即回收。接受 `0` 或 `1..MAX_SAFE_INTEGER`。`0` 关闭该上限。 |

客户端 `ping`、`pong` 或任意业务消息都会重置活性。在默认间隔与失败次数下，冻结连接通常约 50–75 秒被回收。`clientCloseGraceMs` 是 `createRelayServer()` 的编程选项，不是环境变量。默认 `1000`，接受 `0` 或 `1..2147483647`；`0` 表示立即强制终止。`serverId` 应使用非敏感机器名。

中继日志现已包含脱敏的 `/s/<serverId>` `client opened`、`client rejected` 与 `client closed` 记录。`client opened` 与 `client rejected` 仅输出握手或拒绝摘要。`firstClientMsgMs`、`firstBridgeMsgMs`、帧数与字节数汇总在 `client closed` 日志行中输出。日志记录已登记的 `serverId`（目标不是在线桥时记为 `unregistered` / `invalid`）、短连接 ID 和关闭原因，不记录凭据、客户端 IP、查询串或消息内容，便于排查移动端恢复慢与僵尸会话。

将 DNS + TLS 指向主机（Caddy 示例）：

```caddy
orca.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

也可使用 `deploy/vps/` 下的 Docker Compose（必须设置 `ORCA_TUNNEL_TOKEN`；可选 `caddy` profile，`ORCA_TUNNEL_DOMAIN` 默认为 `orca.example.com`）。

### 2. Orca 桌面插件

本插件从 GitHub 安装，不是官方 Orca 目录条目。安装坐标是仓库 `owner/repo`；安装后的插件键是 `<publisher>.<manifest.id>`（对本仓库做 Git 安装时为 `super3kl.ws-tunnel`）。`publisher.package` 不是插件键格式。

```sh
# 全新 Git 安装当前桌面插件（v0.3.4 起使用的身份）
orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local

# 已安装 super3kl.ws-tunnel 后的原地更新
orca plugin update super3kl.ws-tunnel --environment local
orca plugin list --environment local
# 本地 / 其他 publisher 的 key 形如 local.ws-tunnel 或 <publisher>.ws-tunnel。
# `orca plugin update --all` 会更新本机全部已安装插件，但不能把 super3kl.orca-tunnel 改名。
```

`update` 跟随安装来源。按版本标签安装时会更新到最新版本标签，按分支安装时会跟随该分支，固定到提交时会保留原提交。首次安装需要审批。若 Orca 提示审批，请先核对来源和权限，再执行它给出的命令。

**从 `super3kl.orca-tunnel`（v0.3.3 及更早）迁移。** 不要先卸载：卸载会删除该插件的配置目录。`update` 不能原地改名。

1. 记下当前中继地址、serverId、端口、语言和更新偏好，并确认能从可信凭据处重新取得 token。
2. 断开连接、关闭自动连接，然后禁用旧桌面插件：`orca plugin disable super3kl.orca-tunnel --environment local`。
3. 运行 `orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local` 安装新身份，并自行审核权限提示。
4. 重新填写中继地址、serverId 和 token，并按需恢复非默认端口、语言和更新检查偏好，连接后核对 Diagnose / 配对。
5. 确认新插件稳定后，再决定是否执行 `orca plugin uninstall super3kl.orca-tunnel --environment local`。

同一中继、同一 serverId 不要让旧桌面插件、新桌面插件与无头桥接同时在线；后接入的已认证桥会顶替先接入的会话（关闭码 4009）。

打开 **Orca Tunnel** → **配置**，填写「中继主机」「认证令牌」和每台机器唯一的「节点 ID」，点击「保存配置」，再点击顶部的「连接」。升级时若无法确认旧令牌属于已保存的中继，请核对主机后重新输入令牌。

在「配对」页签生成桌面端或移动端配对码、扫描移动端二维码，或粘贴已有的配对链接进行转换。可在顶部切换 **EN / 中文**。在「诊断」页签点击「开始诊断」，即可对比中继 `/health` 版本与插件版本（`0.3.7`），并验证 `GET /api/servers` 鉴权。版本检查仍将 `0.3.3` 及以上中继视为兼容。

本地开发加载（交互式审批）：

```sh
orca plugin validate .
orca plugin dev watch .
```

### 3. 无头 Linux 节点桥接

在已运行 Orca 本机 WebSocket（默认端口 `6768`）但无桌面 UI 的机器上，按 Bash 提示输入与中继相同的 token。两个安装脚本共用默认前缀，同机部署时请像下面这样为桥接指定独立目录。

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
      "meta": { "platform": "darwin", "version": "0.3.3", "mode": "plugin" }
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
| 日志 | `redactSecrets()` 剥离 token / deviceToken / publicKeyB64 / 配对 URL / Bearer 凭据 |
| `/health` | 仅 `{ ok, version }` — 不枚举桥接或 serverId |
| 桥接鉴权 | 首帧 JSON + 常量时间 token 比较 |

## 开发与验证

CI 在 Node.js 22 和 24 上校验 8 处发布版本、检查部署脚本，并运行中继、桥接、VPS 隔离安装与升级、二维码和更新检查测试。升级测试会在临时目录中创建中继，并模拟服务管理和网络调用。

```sh
# 插件门禁（需要 Orca CLI / 桌面宿主）
npm ci --ignore-scripts
orca plugin validate . --json
orca plugin types .
npx tsc -p . --noEmit --incremental false
orca plugin test . --json
orca plugin check . --json

# 无需 Orca 的 CI 检查
npm ci --prefix server --ignore-scripts
npm run check:versions -- --test
npm run test:pure
(for script in deploy/vps/*.sh deploy/bridge/*.sh; do bash -n "$script" || exit 1; done)
node --check deploy/bridge/upgrade-macos-bridge.mjs
node --check deploy/bridge/upgrade-bridge-probe.mjs
```

请勿提交 `node_modules/` 或 `.orca/`。

## 发布

1. 同步更新 `orca-plugin.json`、`src/protocol.ts`、两份包清单及其锁文件、中继与无头桥接的 `VERSION`、VPS 安装器与 Compose 默认版本，运行 `node scripts/check-versions.mjs --test`。兼容下限与 v0.3.4 插件 ID 迁移分界独立于发行号。
2. 提交、推送、打标签 `v<version>`。
3. 添加 GitHub topic `orca-plugin`。
4. `orca plugin release-entry . --json` 生成目录粘贴条目。

## 许可证

MIT — 见 [LICENSE](./LICENSE)。
