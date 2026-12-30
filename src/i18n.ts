/**
 * Lightweight zero-dependency i18n module for Orca Tunnel (EN / 简体中文).
 */

export type Locale = 'en' | 'zh-CN'

const EN = {
  'app.subtitle': 'Self-hosted WebSocket relay',
  'app.loading': 'Loading Orca Tunnel',
  'app.switchedLocale': 'Switched language to English',

  'status.stopped': 'Disconnected',
  'status.starting': 'Starting',
  'status.connected': 'Connected',
  'status.reconnecting': 'Reconnecting',
  'status.error': 'Error',

  'statusBar.off': 'Orca Tunnel: Off',
  'statusBar.starting': 'Orca Tunnel: Starting',
  'statusBar.connected': 'Orca Tunnel: Connected',
  'statusBar.connectedLatency': 'Orca Tunnel: Connected {ms}ms',
  'statusBar.reconnecting': 'Orca Tunnel: Reconnecting',
  'statusBar.error': 'Orca Tunnel: Error',
  'statusBar.tooltip': 'Orca Tunnel: {label} — Click to open status panel',
  'statusBar.tooltipLatency': 'Orca Tunnel: {label} ({ms}ms) — Click to open status panel',

  'summary.head': 'Orca Tunnel: {label}',
  'summary.headLatency': 'Orca Tunnel: {label} ({ms}ms)',
  'summary.sessionsOne': '1 active session',
  'summary.sessionsMany': '{count} active sessions',
  'summary.workspaceNote': ' — Switch to a workspace to view the full panel',

  'card.status.title': 'Status',
  'card.status.desc': 'Connection state and live RTT',
  'status.latency': 'Latency:',
  'status.sessions': 'Sessions:',
  'status.connectedSince': 'Connected',
  'status.clientEndpoint': 'Client endpoint:',
  'status.clientEndpointUnset': 'Client endpoint: configure relayHost + serverId',
  'action.connect': 'Connect',
  'action.disconnect': 'Disconnect',
  'action.reconnect': 'Reconnect',
  'action.testLatency': 'Test latency',

  'settings.checkUpdates': 'Automatically check for updates',
  'settings.updatePrivacy': 'When enabled, this worker quietly checks public GitHub versions every 24 hours. No local configuration or tokens are sent.',
  'updates.title': 'Updates',
  'updates.current': 'Current v{version}',
  'updates.latest': 'Available v{version}',
  'updates.fleet': 'Fleet highest: v{version} (not an official release confirmation)',
  'updates.unavailable': 'Unable to confirm a version right now',
  'updates.stale': 'Expired GitHub cache — for reference only.',
  'updates.checked': 'GitHub checked',
  'updates.never': 'No successful GitHub check yet',
  'updates.check': 'Check for updates',
  'updates.checking': 'Checking…',
  'updates.details': 'Versions and instructions',
  'updates.target': 'Target version',
  'updates.github': 'Official GitHub repository',
  'updates.tag': 'Tag only (no release notes)',
  'updates.noNotes': 'No release notes',
  'updates.ignore': 'Ignore v{version}',
  'updates.ignored': 'Ignored v{version}',
  'updates.restore': 'Restore reminders',
  'updates.failed': 'GitHub check failed. Try again later.',
  'updates.timeout': 'GitHub check timed out.',
  'updates.rateLimited': 'GitHub rate limit reached.',
  'updates.retry': 'Retry after {time}',
  'updates.storageFailed': 'Unable to save update settings or cache. Automatic checks are off for this session.',
  'updates.invalidVersion': 'Only newer versions confirmed by GitHub can be ignored.',
  'updates.rpcFailed': 'Unable to load or change update settings.',
  'updates.manage': 'Manage / upgrade guide',
  'updates.active': 'Upgrading will disconnect active sessions ({count}).',
  'updates.unknown': 'Unknown version',
  'updates.verify': 'Verify the node version, platform and installation method manually.',
  'updates.needGithub': 'Check GitHub for a confirmed target before following installation instructions.',
  'updates.ahead': 'This node is newer than the target. No upgrade is needed.',
  'updates.downgrade': 'Downgrade to v{version}? Back up the installation and settings first. Older versions may be incompatible.',
  'updates.confirm': 'I understand — show downgrade commands',
  'updates.copy': 'Run on the target machine only. Select and press ⌘C / Ctrl+C to copy. Refresh nodes or reopen the panel to verify.',
  'updates.list': 'Check the local installation',
  'updates.plugin': 'Only proceed for a non-dev install with key super3kl.ws-tunnel and the same source. Otherwise check Settings → Plugins. Review any approval request yourself.',
  'updates.legacyPluginId': 'Versions below v{version} use the previous plugin ID (orca-tunnel / super3kl.orca-tunnel). Current Orca builds block that reserved orca- prefix. You cannot switch or downgrade in place from super3kl.ws-tunnel.',
  'updates.migrate': 'This desktop node still uses super3kl.orca-tunnel. Do not run update. Disable the old plugin first and do not uninstall yet, install the new identity, re-enter relay host, server ID, token, port, language and update preferences, verify the connection, then decide whether to uninstall the old plugin.',
  'updates.disable': 'Disable the old desktop plugin',
  'updates.headlessCompat': 'Compatible — no upgrade needed (v{version} only changes the desktop plugin ID).',
  'updates.follow': 'Follow installed source (not a version pin)',
  'updates.install': 'Install this Git tag (future updates may advance)',
  'updates.mac': 'The macOS tool is locked to v0.3.0 → v0.3.1. Use Node 24 in a trusted checkout containing the tool. Verify independent SSH or console access before applying.',
  'updates.macUnsupported': 'The macOS tool only upgrades v0.3.0 → v0.3.1. Verify other versions manually; do not substitute a different tag.',
  'updates.dryRun': 'Preflight',
  'updates.apply': 'Apply only after confirming out-of-band access',
  'updates.linux': 'Use independent SSH and a trusted checkout. Verify src/wire.mjs and deploy/bridge/bridge-daemon.mjs at the tag. Back up both, preserve .env, follow the original deployment procedure, then restart and verify. Restore both files together if needed.',
  'updates.commit': 'Verify tag commit',
  'updates.service': 'Inspect service',

  'card.fleet.title': 'Online nodes',
  'card.fleet.desc': 'Live machines connected to this relay',
  'fleet.refresh': 'Refresh',
  'fleet.refreshing': 'Refreshing...',
  'fleet.loading': 'Loading online nodes',
  'fleet.needConfig': 'Configure Relay host and save your Auth token to inspect online nodes.',
  'fleet.summaryNodes': 'Nodes:',
  'fleet.previous': 'Previous page',
  'fleet.next': 'Next page',
  'fleet.page': 'Page {page} of {pages}',
  'fleet.summaryUptime': 'VPS uptime:',
  'fleet.summaryUpdated': 'Updated',
  'fleet.thisMachine': 'This machine',
  'fleet.connectedFor': 'Connected {duration}',
  'fleet.sessionsOne': '1 session',
  'fleet.sessionsMany': '{count} sessions',
  'fleet.copyEndpoint': 'Copy address',
  'fleet.selectedEndpointLabel': 'Client endpoint (select and press ⌘C / Ctrl+C to copy)',
  'fleet.endpointReady': 'Endpoint ready to copy: {endpoint}',
  'fleet.dismiss': 'Hide',
  'fleet.emptyTitle': 'No online nodes',
  'fleet.emptyDesc': 'No bridges are currently connected to this relay.',
  'fleet.upgradeTitle': 'Relay server upgrade recommended',
  'fleet.upgradeBody':
    'Relay server appears to be v0.1 (/api/servers returned 404). Upgrade the VPS relay to v0.2+ to view online nodes. Existing tunneling continues to work normally.',
  'fleet.errorTitle': 'Failed to load online nodes',
  'fleet.errMissingHost': 'Configure Relay host first',
  'fleet.errMissingToken': 'Save an Auth token first',
  'fleet.errUnauthorized': 'Authentication failed (check Auth token)',
  'fleet.errMethodNotAllowed': 'Relay server rejected GET /api/servers (405)',
  'fleet.errRedirect': 'Relay server returned unexpected redirect ({status})',
  'fleet.errHttpStatus': 'Relay server returned HTTP {status}',
  'fleet.errInvalidResponse': 'Relay server returned an invalid fleet payload',
  'fleet.errTooLarge': 'Relay server response exceeded size limit',
  'fleet.errTimeout': 'Request to relay server timed out',
  'fleet.errNetwork': 'Unable to reach relay server',
  'fleet.errInvalidUrl': 'Invalid relay server address',
  'fleet.errSuperseded': 'Fleet refresh was superseded by a newer request',

  'bridge.errMissingToken': 'Auth token is required',
  'bridge.errMissingRelayHost': 'Relay host is required',
  'bridge.errInvalidUrl': 'Invalid bridge URL',
  'bridge.errInsecureWs': 'Plaintext ws:// is only allowed for loopback hosts',
  'bridge.errLoopbackOptRequired': 'allowInsecureLoopback is required for ws:// loopback',
  'bridge.errUnauthorized': 'Unauthorized (4001)',
  'bridge.errSuperseded': 'Superseded by another bridge (4009)',
  'bridge.errClosed': 'Bridge closed ({code})',
  'bridge.errConnectFailed': 'Bridge connection failed',
  'bridge.errHeartbeatTimeout': 'Bridge heartbeat timed out',
  'bridge.errSoftDeathTimeout': 'Bridge response timed out (soft timeout)',
  'bridge.hintPmtuBlackhole':
    'Repeated bridge connect timeouts. On small-MTU / PMTU-blackhole networks, Node 24+ post-quantum TLS (ML-KEM) can inflate ClientHello past path MTU. Ensure the relay :443 path clamps TCP MSS (e.g. 1360) and enables tcp_mtu_probing; headless bridges can set ORCA_TUNNEL_TLS_ECDH_CURVE=classic',

  'pairing.errInputTooLarge': 'Pairing input too large',
  'pairing.errNoCode': 'No pairing code found',
  'pairing.errCodeTooLarge': 'Pairing code too large',
  'pairing.errInvalidBase64': 'Pairing code is not valid base64url',
  'pairing.errInvalidJson': 'Pairing payload is not valid JSON',
  'pairing.errMustBeObject': 'Pairing payload must be a JSON object',
  'pairing.errUnsupportedVersion': 'Unsupported pairing version (expected v: 2, got {version})',
  'pairing.errMissingEndpoint': 'Pairing payload missing endpoint',
  'pairing.errEndpointTooLarge': 'Pairing endpoint too large',
  'pairing.errMissingDeviceToken': 'Pairing payload missing deviceToken',
  'pairing.errDeviceTokenTooLarge': 'deviceToken too large',
  'pairing.errMissingPublicKey': 'Pairing payload missing publicKeyB64',
  'pairing.errPublicKeyTooLarge': 'publicKeyB64 too large',
  'pairing.errInvalidScope': "Invalid scope (expected 'mobile' | 'runtime')",
  'pairing.errInvalidPairedDeviceId': 'Invalid pairedDeviceId',
  'pairing.errInvalidRelay': 'Invalid relay offer',
  'pairing.errInvalidServerId': 'Invalid serverId',
  'pairing.errInvalidRelayHost': 'Invalid relay host',
  'pairing.errCliFailed': 'Failed to generate pairing link',

  'card.settings.title': 'Relay settings',
  'card.settings.desc': 'Non-secret config stored locally',
  'settings.relayHost': 'Relay host',
  'settings.relayHostPlaceholder': 'orca.example.com or orca.example.com:8443',
  'settings.serverId': 'Server ID',
  'settings.serverIdPlaceholder': 'unique-per-machine',
  'settings.localPort': 'Local Orca port',
  'settings.autoConnect': 'Auto-connect on start',
  'settings.save': 'Save settings',
  'settings.reset': 'Reset drafts',
  'notice.settingsSaved': 'Settings saved',
  'token.replacing': 'This replaces the token for {host}. To switch relays, edit the host before saving.',
  'token.relayRequired': 'Enter a token for {host}. You can save the relay and token together.',
  'worker.saveFailed': 'Could not save changes. Check storage permissions and try again.',
  'worker.rollbackFailed': 'Could not restore all settings. Check the saved relay before connecting.',
  'worker.clearFailed': 'Bridge stopped. Could not delete the saved token. Try clearing it again.',
  'notice.draftsReset': 'Drafts reset',

  'card.token.title': 'Encrypted token',
  'card.token.desc': 'Stored in orca.secrets — never echoed back',
  'token.status': 'Token:',
  'token.set': 'Set',
  'token.notSet': 'Not set',
  'token.inputLabel': 'Auth token',
  'token.placeholderSet': '•••••••• (enter to replace)',
  'token.placeholderUnset': '16–256 chars',
  'token.save': 'Save token',
  'token.clear': 'Clear token',
  'notice.enterTokenFirst': 'Enter a token first',
  'notice.tokenSaved': 'Token saved',
  'notice.tokenCleared': 'Token cleared',

  'card.pairing.title': 'Cross-network pairing',
  'card.pairing.desc': 'Create pairing codes that reach this machine through the relay',
  'pairing.genDesktop': 'Generate desktop pairing code',
  'pairing.genMobile': 'Generate mobile pairing code (with QR)',
  'pairing.manualToggle': 'Have a pairing code? Convert manually',
  'pairing.inputLabel': 'Paste pairing link or code',
  'pairing.rewrite': 'Convert to relay pairing link',
  'pairing.outputLabel': 'Relay pairing URL',
  'pairing.qrLabel': 'Mobile pairing QR code',
  'pairing.qrTooLarge': 'Pairing link is too long for a QR code — copy the link instead',
  'pairing.qrEmpty': 'Generate a mobile pairing code to show a QR',
  'pairing.clear': 'Clear pairing code',
  'pairing.errRequestFailed': 'Pairing request failed',
  'pairing.errTooLong': 'Pairing link is too long to display ({length} > {max} characters)',
  'pairing.errExpired': 'Pairing code expired',
  'pairing.qrBudgetTitle': 'QR code omitted',
  'pairing.qrBudget': 'QR is too large to render in this panel — copy the pairing link instead',
  'notice.desktopPairingReady': 'Desktop pairing code ready',
  'notice.mobilePairingReady': 'Mobile pairing code ready (scan the QR)',
  'notice.mobilePairingLinkReady': 'Mobile pairing link ready — copy the link below',
  'notice.rewroteEndpoint': 'Converted endpoint → {endpoint}',
  'notice.pairingCleared': 'Pairing code cleared',
  'notice.pairingExpired': 'Pairing code expired',

  'settings.editConfig': 'Edit config',
  'settings.hideConfig': 'Hide config',
  'settings.connectedSummary': 'Connected to {host} as {serverId}',
  'settings.compactHint': 'Config form is collapsed while connected. Edit to change Relay host / Server ID / token drafts.',

  'card.diagnose.title': 'One-click diagnose',
  'card.diagnose.desc': 'Check config, relay health, auth, and local Orca port',
  'diagnose.run': 'Run diagnose',
  'diagnose.running': 'Diagnosing...',
  'diagnose.configOk': 'Relay host, Server ID, and token look complete',
  'diagnose.configIncomplete': 'Relay host, Server ID, or token is missing',
  'diagnose.configInvalidHost': 'Relay host is invalid',
  'diagnose.configInsecureIgnored': 'allowInsecureLoopback is set but host is not loopback (HTTPS still required)',
  'diagnose.healthOk': 'Health OK (server {remote}, plugin {local})',
  'diagnose.healthOkNoVersion': 'Health OK (no version in response)',
  'diagnose.healthVersionLow': 'Relay server {remote} is older than plugin {local} — upgrade the VPS server',
  'diagnose.healthHttp': 'Health check returned HTTP {status}',
  'diagnose.healthRedirect': 'Health check returned redirect HTTP {status}',
  'diagnose.healthNetwork': 'Unable to reach /health',
  'diagnose.healthTimeout': 'Health check timed out',
  'diagnose.healthTooLarge': 'Health response exceeded size limit',
  'diagnose.authOk': 'Auth OK (/api/servers 200)',
  'diagnose.authUnauthorized': 'Token mismatch (/api/servers {status})',
  'diagnose.authLegacy': 'Legacy v0.1 server (/api/servers 404) — upgrade recommended',
  'diagnose.authHttp': 'Auth check returned HTTP {status}',
  'diagnose.authRedirect': 'Auth check returned redirect HTTP {status}',
  'diagnose.authNetwork': 'Unable to reach /api/servers',
  'diagnose.authTimeout': 'Auth check timed out',
  'diagnose.localOk': 'Local Orca port {port} accepts TCP',
  'diagnose.localUnreachable': 'Local Orca port {port} is not accepting connections',
  'diagnose.localPortInvalid': 'Local Orca port is invalid',
  'diagnose.skipped': 'Skipped',
  'diagnose.status.ok': 'ok',
  'diagnose.status.warn': 'warn',
  'diagnose.status.fail': 'fail',
  'diagnose.status.skip': 'skip',
  'diagnose.item.config': 'Config',
  'diagnose.item.health': 'Relay health',
  'diagnose.item.auth': 'Auth',
  'diagnose.item.localOrca': 'Local Orca',
  'diagnose.pmtuHint':
    'If Connect hangs with timeouts on restricted networks: check relay :443 bidirectional TCP MSS clamp (≈1360) and net.ipv4.tcp_mtu_probing=1. Desktop WebSocket cannot set TLS curves; headless bridges use ORCA_TUNNEL_TLS_ECDH_CURVE=auto|classic.',

  'fleet.autoRefresh': 'Auto-refresh while panel is open',
  'fleet.lastSeen': 'Last seen',
  'fleet.metaPlatform': 'Platform',
  'fleet.metaVersion': 'Version',
  'fleet.metaMode': 'Mode',
  'fleet.modePlugin': 'plugin',
  'fleet.modeHeadless': 'headless',
  'fleet.platformDarwin': 'macOS',
  'fleet.platformLinux': 'Linux',
  'fleet.platformWin32': 'Windows',
  'fleet.platformOther': 'Other',

  'qr.errTooLarge': 'Input too large for QR ({inputBytes} > {maxBytes} bytes)',
  'qr.errEmpty': 'Nothing to encode as QR',

  'card.logs.title': 'Redacted logs',
  'card.logs.desc': 'Secrets are stripped before display',
  'logs.clear': 'Clear logs',
  'logs.refresh': 'Refresh',
  'logs.label': 'Logs',
  'logs.empty': '(empty)',
  'logs.truncated': '... (older log entries truncated to fit display limit)',

  'tabs.label': 'Orca Tunnel sections',
  'tabs.overview': 'Overview',
  'tabs.pairing': 'Pairing',
  'tabs.settings': 'Settings',
  'tabs.diagnostics': 'Diagnostics',

  'hero.relay': 'Relay',
  'hero.rtt': 'RTT',
  'hero.sessions': 'Sessions',
  'hero.node': 'Node',
  'hero.localTarget': 'Local',

  'banner.openDiagnose': 'Diagnose',
  'banner.needSetup': 'Configure your relay host and auth token to connect.',
  'banner.goSettings': 'Configure',
  'banner.updateAvailable': 'Update available: v{version}',
  'banner.viewUpdate': 'View update',
  'action.dismiss': 'Dismiss',
  'action.requestFailed': 'Request failed',

  'overview.connectionTitle': 'This machine',
  'overview.version': 'Version',

  'pairing.expires': 'Expires',
  'pairing.copyHint': 'Select the link above and press ⌘C / Ctrl+C to copy.',

  'settings.allowInsecureLoopback': 'Allow plaintext ws:// on loopback only',
  'settings.tokenHint': 'Encrypted in orca.secrets — never echoed back.',
  'settings.loadFailedTitle': 'Configuration not loaded',
  'settings.loadFailedBody': 'Failed to read the saved relay configuration. Reload before saving so existing settings are not overwritten.',
  'settings.retryLoad': 'Retry load',

  'diagnose.pmtuTitle': 'Network / MTU hint',
  'diagnose.idleHint': 'Run a quick check to verify config, relay health, auth, and local Orca port.',

  'worker.invalidToken': 'Invalid token (16-256 chars of A-Za-z0-9._~-)',
  'worker.configureFirst': 'Configure relayHost and serverId first'
} as const

export type MessageKey = keyof typeof EN

const ZH_CN: Record<MessageKey, string> = {
  'app.subtitle': '自托管 WebSocket 中继',
  'app.loading': '正在加载 Orca Tunnel',
  'app.switchedLocale': '已切换为简体中文',

  'status.stopped': '已断开',
  'status.starting': '连接中',
  'status.connected': '已连接',
  'status.reconnecting': '重连中',
  'status.error': '错误',

  'statusBar.off': 'Orca Tunnel：未连接',
  'statusBar.starting': 'Orca Tunnel：连接中',
  'statusBar.connected': 'Orca Tunnel：已连接',
  'statusBar.connectedLatency': 'Orca Tunnel：已连接 {ms}ms',
  'statusBar.reconnecting': 'Orca Tunnel：重连中',
  'statusBar.error': 'Orca Tunnel：错误',
  'statusBar.tooltip': 'Orca Tunnel：{label} — 点击打开状态面板',
  'statusBar.tooltipLatency': 'Orca Tunnel：{label} ({ms}ms) — 点击打开状态面板',

  'summary.head': 'Orca Tunnel：{label}',
  'summary.headLatency': 'Orca Tunnel：{label} ({ms}ms)',
  'summary.sessionsOne': '1 个活跃会话',
  'summary.sessionsMany': '{count} 个活跃会话',
  'summary.workspaceNote': ' — 请先切换到任意工作区以查看完整面板',

  'card.status.title': '连接状态',
  'card.status.desc': '隧道连接状态与实时延迟',
  'status.latency': '延迟：',
  'status.sessions': '活跃会话：',
  'status.connectedSince': '连接于',
  'status.clientEndpoint': '客户端接入地址：',
  'status.clientEndpointUnset': '客户端接入地址：请先配置中继主机与节点 ID',
  'action.connect': '连接',
  'action.disconnect': '断开',
  'action.reconnect': '重连',
  'action.testLatency': '测速',

  'settings.checkUpdates': '自动检查更新',
  'settings.updatePrivacy': '开启后，运行插件的机器每 24 小时静默查询 GitHub 公开版本，不发送本机配置或令牌。',
  'updates.title': '更新',
  'updates.current': '当前 v{version}',
  'updates.latest': '可用 v{version}',
  'updates.fleet': 'Fleet 最高 v{version}（非官方发布确认）',
  'updates.unavailable': '暂无法确认',
  'updates.stale': 'GitHub 缓存已过期，仅供查看。',
  'updates.checked': '上次检查 GitHub',
  'updates.never': '暂无成功的 GitHub 检查记录',
  'updates.check': '检查更新',
  'updates.checking': '检查中…',
  'updates.details': '版本与操作指引',
  'updates.target': '目标版本',
  'updates.github': 'GitHub 官方仓库',
  'updates.tag': '仅标签（无发布说明）',
  'updates.noNotes': '暂无发布说明',
  'updates.ignore': '忽略此版本 v{version}',
  'updates.ignored': '已忽略 v{version}',
  'updates.restore': '恢复提醒',
  'updates.failed': 'GitHub 检查失败，请稍后重试。',
  'updates.timeout': '检查 GitHub 超时。',
  'updates.rateLimited': 'GitHub 已限流。',
  'updates.retry': '请在 {time} 后重试',
  'updates.storageFailed': '无法保存更新偏好或缓存，本次会话已关闭自动检查。',
  'updates.invalidVersion': '仅可忽略 GitHub 已确认的较新版本。',
  'updates.rpcFailed': '无法读取或更改更新设置。',
  'updates.manage': '管理 / 升级指引',
  'updates.active': '升级会中断 {count} 个活跃会话。',
  'updates.unknown': '版本未知',
  'updates.verify': '请人工核对节点版本、平台和安装方式。',
  'updates.needGithub': '请先检查 GitHub，确认目标版本后再查看安装指引。',
  'updates.ahead': '该节点版本高于目标版本，无需升级。',
  'updates.downgrade': '降级到 v{version} 可能导致兼容性问题，请先备份程序和配置。',
  'updates.confirm': '已了解风险，显示降级命令',
  'updates.copy': '仅在目标机上执行。选中后按 ⌘C / Ctrl+C 复制，完成后刷新节点或重开面板核对。',
  'updates.list': '核对本机插件',
  'updates.plugin': '仅在确认非开发安装、插件键为 super3kl.ws-tunnel 且来源相同时继续。否则请到设置 → 插件中核对。如需审批，请自行审核。',
  'updates.legacyPluginId': '低于 v{version} 的历史版本使用旧插件 ID（orca-tunnel / super3kl.orca-tunnel）。该 ID 现已被新版 Orca 的 orca- 保留前缀策略拦截。无法从 super3kl.ws-tunnel 原地切换或降级。',
  'updates.migrate': '该桌面节点仍使用 super3kl.orca-tunnel。不要执行 update。请先禁用旧插件且不要先卸载，再安装新身份，重填中继地址、serverId、token、端口、语言和更新偏好，确认连接后再决定是否卸载旧插件。',
  'updates.disable': '禁用旧桌面插件',
  'updates.headlessCompat': '兼容，无需升级（v{version} 仅变更桌面插件 ID）。',
  'updates.follow': '跟随安装来源更新（不锁版本）',
  'updates.install': '按 Git 标签切版（后续更新仍可能前进）',
  'updates.mac': 'macOS 工具锁定 v0.3.0 → v0.3.1。请在含此工具的可信仓库根目录使用 Node 24，执行前确认独立 SSH 或本地控制台可用。',
  'updates.macUnsupported': 'macOS 工具仅支持 v0.3.0 → v0.3.1 升级。其他版本请人工核对，不要直接替换标签。',
  'updates.dryRun': '预检',
  'updates.apply': '仅在确认带外通道后执行',
  'updates.linux': '使用独立 SSH，在可信仓库核对目标标签的 src/wire.mjs 和 deploy/bridge/bridge-daemon.mjs。备份两份文件，保留 .env，按原部署流程人工升级并重启验证。回退时使用同一组备份。',
  'updates.commit': '核对标签提交',
  'updates.service': '核对服务',

  'card.fleet.title': 'Relay 在线节点总览',
  'card.fleet.desc': '当前连接到此中继服务器的在线节点',
  'fleet.refresh': '刷新',
  'fleet.refreshing': '刷新中...',
  'fleet.loading': '正在加载在线节点',
  'fleet.needConfig': '请先配置中继主机并保存认证令牌，即可查看多机在线总览。',
  'fleet.summaryNodes': '在线节点：',
  'fleet.previous': '上一页',
  'fleet.next': '下一页',
  'fleet.page': '第 {page} / {pages} 页',
  'fleet.summaryUptime': 'VPS 运行时长：',
  'fleet.summaryUpdated': '最后刷新',
  'fleet.thisMachine': '本机',
  'fleet.connectedFor': '已连接 {duration}',
  'fleet.sessionsOne': '1 个活跃会话',
  'fleet.sessionsMany': '{count} 个活跃会话',
  'fleet.copyEndpoint': '复制地址',
  'fleet.selectedEndpointLabel': '客户端接入地址（选中后按 ⌘C / Ctrl+C 复制）',
  'fleet.endpointReady': '已准备好复制接入地址：{endpoint}',
  'fleet.dismiss': '收起',
  'fleet.emptyTitle': '暂无在线节点',
  'fleet.emptyDesc': '当前没有机器桥接到此中继服务器。',
  'fleet.upgradeTitle': '建议升级中继服务端',
  'fleet.upgradeBody':
    '服务端版本较旧（v0.1），升级 VPS 中转服务至 v0.2+ 后可查看多机在线总览。现有隧道桥接不受影响。',
  'fleet.errorTitle': '获取在线节点失败',
  'fleet.errMissingHost': '请先配置中继主机',
  'fleet.errMissingToken': '请先保存认证令牌',
  'fleet.errUnauthorized': '鉴权失败，请检查认证令牌',
  'fleet.errMethodNotAllowed': '中继服务端拒绝了 GET /api/servers 请求（405）',
  'fleet.errRedirect': '中继服务端返回了异常重定向（HTTP {status}）',
  'fleet.errHttpStatus': '中继服务端返回异常状态码（HTTP {status}）',
  'fleet.errInvalidResponse': '中继服务端返回的节点总览数据格式无效',
  'fleet.errTooLarge': '中继服务端响应体超过大小上限',
  'fleet.errTimeout': '请求中继服务端超时',
  'fleet.errNetwork': '无法连接到中继服务端',
  'fleet.errInvalidUrl': '中继服务端地址无效',
  'fleet.errSuperseded': '节点刷新请求已被更新的请求取代',

  'bridge.errMissingToken': '请先设置认证令牌',
  'bridge.errMissingRelayHost': '请先配置中继主机',
  'bridge.errInvalidUrl': '无效的桥接地址',
  'bridge.errInsecureWs': '仅回环地址允许使用明文 ws://',
  'bridge.errLoopbackOptRequired': '回环地址使用 ws:// 需要启用 allowInsecureLoopback',
  'bridge.errUnauthorized': '认证失败，请检查认证令牌（4001）',
  'bridge.errSuperseded': '当前节点已被另一个桥接连接接管（4009）',
  'bridge.errClosed': '桥接连接已断开（{code}）',
  'bridge.errConnectFailed': '桥接连接失败',
  'bridge.errHeartbeatTimeout': '桥接心跳响应超时',
  'bridge.errSoftDeathTimeout': '桥接响应超时（软超时）',
  'bridge.hintPmtuBlackhole':
    '桥接连续连接超时。在小 MTU / PMTU 黑洞网络上，Node 24+ 后量子 TLS（ML-KEM）可能使 ClientHello 超过路径 MTU。请确认中继 443 路径钳制 TCP MSS（例如 1360）并启用 tcp_mtu_probing；无头桥接可设置 ORCA_TUNNEL_TLS_ECDH_CURVE=classic',

  'pairing.errInputTooLarge': '配对输入过长',
  'pairing.errNoCode': '未找到有效的配对码',
  'pairing.errCodeTooLarge': '配对码过长',
  'pairing.errInvalidBase64': '配对码不是有效的 base64url 编码',
  'pairing.errInvalidJson': '配对内容不是有效的 JSON',
  'pairing.errMustBeObject': '配对内容必须是 JSON 对象',
  'pairing.errUnsupportedVersion': '不支持的配对版本（需要 v: 2，实际为 {version}）',
  'pairing.errMissingEndpoint': '配对内容缺少 endpoint 字段',
  'pairing.errEndpointTooLarge': '配对 endpoint 过长',
  'pairing.errMissingDeviceToken': '配对内容缺少 deviceToken 字段',
  'pairing.errDeviceTokenTooLarge': 'deviceToken 过长',
  'pairing.errMissingPublicKey': '配对内容缺少 publicKeyB64 字段',
  'pairing.errPublicKeyTooLarge': 'publicKeyB64 过长',
  'pairing.errInvalidScope': '配对 scope 无效（应为 mobile 或 runtime）',
  'pairing.errInvalidPairedDeviceId': 'pairedDeviceId 无效',
  'pairing.errInvalidRelay': '配对中的 relay 配置无效',
  'pairing.errInvalidServerId': '节点 ID 无效',
  'pairing.errInvalidRelayHost': '中继主机格式无效',
  'pairing.errCliFailed': '生成配对链接失败',

  'card.settings.title': '中继配置',
  'card.settings.desc': '保存在本地的非敏感配置',
  'settings.relayHost': '中继主机',
  'settings.relayHostPlaceholder': 'orca.example.com 或 orca.example.com:8443',
  'settings.serverId': '节点 ID',
  'settings.serverIdPlaceholder': '每台机器唯一标识',
  'settings.localPort': '本地 Orca 端口',
  'settings.autoConnect': '启动时自动连接',
  'settings.save': '保存配置',
  'settings.reset': '重置草稿',
  'notice.settingsSaved': '配置已保存',
  'token.replacing': '保存后将替换 {host} 的令牌。如需切换中继，请先修改中继地址。',
  'token.relayRequired': '请为 {host} 输入认证令牌。中继地址与令牌可以一起保存。',
  'worker.saveFailed': '保存失败，请检查存储权限后重试。',
  'worker.rollbackFailed': '未能完全恢复配置，请在连接前核对已保存的中继地址。',
  'worker.clearFailed': '桥接已停止，但未能删除已保存的令牌。请再次尝试清除。',
  'notice.draftsReset': '已重置草稿',

  'card.token.title': '加密令牌',
  'card.token.desc': '加密保存在 orca.secrets 中，绝不回显',
  'token.status': '令牌状态：',
  'token.set': '已设置',
  'token.notSet': '未设置',
  'token.inputLabel': '认证令牌',
  'token.placeholderSet': '••••••••（输入以替换）',
  'token.placeholderUnset': '16–256 位字符',
  'token.save': '保存令牌',
  'token.clear': '清除令牌',
  'notice.enterTokenFirst': '请先输入认证令牌',
  'notice.tokenSaved': '令牌已保存',
  'notice.tokenCleared': '令牌已清除',

  'card.pairing.title': '跨网配对',
  'card.pairing.desc': '生成通过中继访问本机的配对码',
  'pairing.genDesktop': '生成桌面端配对码',
  'pairing.genMobile': '生成移动端配对码（含二维码）',
  'pairing.manualToggle': '已有配对码？手动转换',
  'pairing.inputLabel': '粘贴配对链接或配对码',
  'pairing.rewrite': '转为中继配对链接',
  'pairing.outputLabel': '中继配对链接',
  'pairing.qrLabel': '移动端配对二维码',
  'pairing.qrTooLarge': '配对链接过长，无法生成二维码，请直接复制链接',
  'pairing.qrEmpty': '生成移动端配对码后将显示二维码',
  'pairing.clear': '清除配对码',
  'pairing.errRequestFailed': '配对请求失败',
  'pairing.errTooLong': '配对链接过长，无法展示（{length} > {max} 字符）',
  'pairing.errExpired': '配对码已过期',
  'pairing.qrBudgetTitle': '暂不展示二维码',
  'pairing.qrBudget': '二维码过大，无法在此面板渲染，请直接复制配对链接',
  'notice.desktopPairingReady': '桌面端配对码已生成',
  'notice.mobilePairingReady': '移动端配对码已生成（可扫码）',
  'notice.mobilePairingLinkReady': '移动端配对链接已生成，请直接复制下方链接',
  'notice.rewroteEndpoint': '已转为中继接入地址 → {endpoint}',
  'notice.pairingCleared': '配对码已清除',
  'notice.pairingExpired': '配对码已过期',

  'settings.editConfig': '编辑配置',
  'settings.hideConfig': '收起配置',
  'settings.connectedSummary': '已连接 {host}（节点 {serverId}）',
  'settings.compactHint': '已连接且无未保存草稿时默认收起配置表单，点编辑可修改中继主机 / 节点 ID / 令牌。',

  'card.diagnose.title': '一键诊断',
  'card.diagnose.desc': '检查配置、中继健康、鉴权与本地 Orca 端口',
  'diagnose.run': '开始诊断',
  'diagnose.running': '诊断中...',
  'diagnose.configOk': '中继主机、节点 ID 与令牌配置完整',
  'diagnose.configIncomplete': '缺少中继主机、节点 ID 或令牌',
  'diagnose.configInvalidHost': '中继主机格式无效',
  'diagnose.configInsecureIgnored': '已开启 allowInsecureLoopback 但主机非回环（仍强制 HTTPS）',
  'diagnose.healthOk': '健康检查正常（服务端 {remote}，插件 {local}）',
  'diagnose.healthOkNoVersion': '健康检查正常（响应未含版本）',
  'diagnose.healthVersionLow': '中继服务端 {remote} 低于插件 {local}，请升级 VPS 服务端',
  'diagnose.healthHttp': '健康检查返回 HTTP {status}',
  'diagnose.healthRedirect': '健康检查返回异常重定向 HTTP {status}',
  'diagnose.healthNetwork': '无法访问 /health',
  'diagnose.healthTimeout': '健康检查超时',
  'diagnose.healthTooLarge': '健康检查响应体过大',
  'diagnose.authOk': '鉴权正常（/api/servers 200）',
  'diagnose.authUnauthorized': '令牌不匹配（/api/servers {status}）',
  'diagnose.authLegacy': '检测到 v0.1 旧版服务端（/api/servers 404），建议升级',
  'diagnose.authHttp': '鉴权检查返回 HTTP {status}',
  'diagnose.authRedirect': '鉴权检查返回异常重定向 HTTP {status}',
  'diagnose.authNetwork': '无法访问 /api/servers',
  'diagnose.authTimeout': '鉴权检查超时',
  'diagnose.localOk': '本地 Orca 端口 {port} 可连通',
  'diagnose.localUnreachable': '本地 Orca 端口 {port} 未接受连接',
  'diagnose.localPortInvalid': '本地 Orca 端口无效',
  'diagnose.skipped': '已跳过',
  'diagnose.status.ok': '正常',
  'diagnose.status.warn': '警告',
  'diagnose.status.fail': '失败',
  'diagnose.status.skip': '跳过',
  'diagnose.item.config': '配置',
  'diagnose.item.health': '中继健康',
  'diagnose.item.auth': '鉴权',
  'diagnose.item.localOrca': '本地 Orca',
  'diagnose.pmtuHint':
    '若在受限网络上 Connect 持续超时：检查中继 443 双向 TCP MSS 钳制（约 1360）与 net.ipv4.tcp_mtu_probing=1。桌面 WebSocket 无法设置 TLS 曲线；无头桥接使用 ORCA_TUNNEL_TLS_ECDH_CURVE=auto|classic。',

  'fleet.autoRefresh': '面板开启时自动刷新',
  'fleet.lastSeen': '最近心跳',
  'fleet.metaPlatform': '平台',
  'fleet.metaVersion': '版本',
  'fleet.metaMode': '模式',
  'fleet.modePlugin': '插件',
  'fleet.modeHeadless': '无头',
  'fleet.platformDarwin': 'macOS',
  'fleet.platformLinux': 'Linux',
  'fleet.platformWin32': 'Windows',
  'fleet.platformOther': '其他',

  'qr.errTooLarge': '内容过长，无法生成二维码（{inputBytes} > {maxBytes} 字节）',
  'qr.errEmpty': '没有可编码为二维码的内容',

  'card.logs.title': '脱敏日志',
  'card.logs.desc': '展示前已自动清除敏感信息',
  'logs.clear': '清空日志',
  'logs.refresh': '刷新',
  'logs.label': '日志',
  'logs.empty': '（暂无日志）',
  'logs.truncated': '…（更早的日志已截断以适配显示上限）',

  'tabs.label': 'Orca Tunnel 功能区',
  'tabs.overview': '总览',
  'tabs.pairing': '配对',
  'tabs.settings': '配置',
  'tabs.diagnostics': '诊断',

  'hero.relay': '中继',
  'hero.rtt': '延迟',
  'hero.sessions': '会话',
  'hero.node': '节点',
  'hero.localTarget': '本机',

  'banner.openDiagnose': '去诊断',
  'banner.needSetup': '请先配置中继主机与认证令牌后再连接。',
  'banner.goSettings': '前往配置',
  'banner.updateAvailable': '发现新版本：v{version}',
  'banner.viewUpdate': '查看更新',
  'action.dismiss': '关闭',
  'action.requestFailed': '请求失败',

  'overview.connectionTitle': '本机连接',
  'overview.version': '版本',

  'pairing.expires': '有效期',
  'pairing.copyHint': '选中上方链接并按 ⌘C / Ctrl+C 复制。',

  'settings.allowInsecureLoopback': '仅回环地址允许明文 ws://',
  'settings.tokenHint': '加密保存在 orca.secrets 中，绝不回显。',
  'settings.loadFailedTitle': '尚未加载已保存配置',
  'settings.loadFailedBody': '读取已保存配置失败。为避免覆盖原有配置，请先重新读取后再保存。',
  'settings.retryLoad': '重新读取',

  'diagnose.pmtuTitle': '网络 / MTU 排查提示',
  'diagnose.idleHint': '点击开始诊断，一键检查配置、中继健康、鉴权与本地 Orca 端口。',

  'worker.invalidToken': '令牌格式无效（需为 16–256 位 A-Za-z0-9._~- 字符）',
  'worker.configureFirst': '请先配置中继主机与节点 ID'
}

const DICTIONARIES: Record<Locale, Record<MessageKey, string>> = {
  en: EN,
  'zh-CN': ZH_CN
}

export function normalizeLocale(input: unknown): Locale | undefined {
  if (typeof input !== 'string') return undefined
  const cleaned = input.trim().split(/[.@]/)[0]?.replace(/_/g, '-').toLowerCase() ?? ''
  if (!cleaned) return undefined
  if (cleaned === 'zh' || cleaned === 'zh-cn' || cleaned.startsWith('zh-')) return 'zh-CN'
  if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en'
  return undefined
}

export function detectSystemLocale(hint?: string): Locale {
  const fromHint = normalizeLocale(hint)
  if (fromHint) return fromHint
  try {
    const envLang =
      typeof process !== 'undefined' && process?.env
        ? process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
        : undefined
    const fromEnv = normalizeLocale(envLang)
    if (fromEnv) return fromEnv
  } catch {
    // ignore in restricted runtimes
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().locale
    const fromIntl = normalizeLocale(resolved)
    if (fromIntl) return fromIntl
  } catch {
    // ignore
  }
  return 'en'
}

export function resolveLocale(configured?: Locale | string | null, hint?: string): Locale {
  return normalizeLocale(configured) ?? detectSystemLocale(hint)
}

export function t(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const template = DICTIONARIES[locale]?.[key] ?? EN[key]
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`
  )
}

export function formatDuration(ms: number, locale: Locale): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  const days = Math.floor(safe / 86_400)
  const hours = Math.floor((safe % 86_400) / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const seconds = safe % 60

  if (locale === 'zh-CN') {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`
    if (hours > 0) return minutes > 0 ? `${hours}小时${minutes}分` : `${hours}小时`
    if (minutes > 0) return `${minutes}分钟`
    return `${seconds}秒`
  }

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  if (minutes > 0) return `${minutes}m`
  return `${seconds}s`
}

export type ErrorParams = Record<string, string | number>

export function formatLocalizedError(
  locale: Locale,
  code?: MessageKey | null,
  params?: ErrorParams | null,
  fallback?: string | null,
  detail?: string | null
): string | null {
  const base = code ? t(locale, code, params ?? undefined) : (fallback ?? null)
  if (!base) return null
  const trimmedDetail = detail?.trim()
  if (trimmedDetail && trimmedDetail !== base) {
    return `${base}: ${trimmedDetail}`
  }
  return base
}

export function formatSessionCount(count: number, locale: Locale): string {
  return count === 1 ? t(locale, 'fleet.sessionsOne') : t(locale, 'fleet.sessionsMany', { count })
}
