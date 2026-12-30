// Shared config, status, pairing result, fleet overview, and typed panel <-> worker RPC / post messages.

import {
  formatLocalizedError,
  normalizeLocale,
  t,
  type ErrorParams,
  type Locale,
  type MessageKey
} from './i18n.ts'
import { validateServerId } from './wire.mjs'

export type { ErrorParams, Locale, MessageKey }

export type BridgeStatus = 'stopped' | 'starting' | 'connected' | 'reconnecting' | 'error'

export type RelayConfig = {
  /** Host or host:port, e.g. `orca.example.com` or `orca.example.com:8443`. */
  relayHost: string
  /** Machine id; suggested from sanitized os.hostname(). */
  serverId: string
  /** Local Orca runtime WebSocket port. */
  localOrcaPort: number
  /** Local Orca WebSocket path (default `/`). */
  localOrcaPath: string
  /** Connect on worker activation when a token is present. */
  autoConnect: boolean
  /** App-level ping interval in ms. */
  heartbeatIntervalMs: number
  /**
   * Allow plaintext `ws://` / `http://` only for loopback hosts.
   * Public hosts MUST use `wss://` / `https://`.
   */
  allowInsecureLoopback?: boolean
  /** UI & status bar language override; auto-detected when unset. */
  locale?: Locale
}

export const PLUGIN_VERSION = '0.3.5'
/** Desktop plugin identity starting with this release. Not the GitHub repo name. */
export const PLUGIN_ID = 'ws-tunnel'
/** First desktop version that ships PLUGIN_ID; older tags still use the reserved orca-tunnel id. */
export const PLUGIN_ID_MIN_VERSION = '0.3.4'
/**
 * Diagnose and headless compatibility baseline.
 * v0.3.4 remains the desktop-only identity release; v0.3.5 aligns relay and
 * headless bridge versions. Protocol stays compatible with 0.3.3–0.3.5, so
 * diagnose treats a 0.3.3 relay as compatible and does not force an upgrade.
 */
export const MIN_COMPAT_SERVER_VERSION = '0.3.3'

export type UpdatePrefs = { checkUpdates: boolean; ignoredVersion: string | null }

export type UpdateVersion = {
  version: string
  kind: 'release' | 'tag'
  summary?: string
}

export type UpdateView = UpdatePrefs & {
  currentVersion: string
  source: 'github' | 'fleet' | 'unavailable'
  latestVersion: string | null
  /** Only GitHub entries, never versions inferred from the relay. */
  versions: UpdateVersion[]
  checkedAt: number | null
  checking: boolean
  stale: boolean
  errorCode?: MessageKey
  retryAt?: number
  /** When the panel should refresh its local view (not a network check). */
  expiresAt?: number
}

export function isStableVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 31 &&
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value)
}

export const GITHUB_REPO = 'super3kl/orca-tunnel'
/** Git install key: `<GITHUB_REPO owner>.<PLUGIN_ID>`. */
export const PLUGIN_KEY = `${GITHUB_REPO.slice(0, GITHUB_REPO.indexOf('/'))}.${PLUGIN_ID}`
/** Local folder install key used when the host has not assigned a Git publisher. */
export const DEFAULT_PLUGIN_KEY = `local.${PLUGIN_ID}`

export function versionLink(item: UpdateVersion): string | undefined {
  if (!isStableVersion(item.version)) return undefined
  const path = item.kind === 'release' ? 'releases/tag' : 'tree'
  return `https://github.com/${GITHUB_REPO}/${path}/v${item.version}`
}

export type BridgeNodeMeta = {
  platform?: 'darwin' | 'linux' | 'win32' | 'other'
  version?: string
  mode?: 'plugin' | 'headless'
}

export type FleetServerNode = {
  serverId: string
  connectedAt: number
  lastSeenAt: number
  activeSessions: number
  endpoint: string | null
  meta?: BridgeNodeMeta
}

export type DiagnoseStatus = 'ok' | 'warn' | 'fail' | 'skip'

export type DiagnoseItem = {
  id: 'config' | 'health' | 'auth' | 'localOrca'
  status: DiagnoseStatus
  messageCode: MessageKey
  messageParams?: ErrorParams
  detail?: string
  latencyMs?: number
  remoteVersion?: string
}

export type DiagnoseResult = {
  ok: boolean
  checkedAt: number
  items: DiagnoseItem[]
  pluginVersion: string
  /** True when the request was superseded by a newer diagnose / config change. */
  stale?: boolean
}

export type FleetSnapshot = {
  ok: true
  serverTime: number
  uptimeMs: number
  servers: FleetServerNode[]
  fetchedAt: number
}

export type FleetErrorResult = {
  ok: false
  error: string
  errorCode?: MessageKey
  errorParams?: ErrorParams
  errorDetail?: string
  fetchedAt: number
  serverUpgradeRequired?: boolean
  statusCode?: number
  stale?: boolean
}

export type FleetResult = FleetSnapshot | FleetErrorResult

export type LogEntry = {
  at: number
  level: 'info' | 'warn' | 'error' | 'debug'
  message: string
}

export type BridgeState = {
  status: BridgeStatus
  /** Captured at auth_ok. Drafts and subsequent saves cannot rename this connection. */
  authenticated?: Pick<RelayConfig, 'relayHost' | 'serverId'> | null
  config: RelayConfig
  hasToken: boolean
  /** Non-sensitive generation bumped on saveConfig / setToken / clearToken. */
  configGen: number
  /** Non-sensitive pairing context epoch; bumped when host/server/token is invalidated. */
  pairingEpoch: number
  latencyMs: number | null
  connectedAt: number | null
  activeSessions: number
  lastError: string | null
  lastErrorCode?: MessageKey | null
  lastErrorParams?: ErrorParams | null
  lastErrorDetail?: string | null
  clientEndpoint: string | null
  logs: LogEntry[]
  fleet?: FleetResult | null
}

export type PairingMode = 'desktop' | 'mobile'

export const PAIRING_URL_DISPLAY_MAX = 16 * 1024

export type QrRun = { dark: boolean; len: number }

export type PairingResult = {
  ok: true
  pairingUrl: string
  endpoint: string
  expiresAt: number
  /** Horizontal QR runs for declarative Box rendering. Never a file path. */
  qrRows?: QrRun[][]
  qrDim?: number
  qrVersion?: number
  qrErrorCode?: MessageKey
} | {
  ok: false
  error: string
  errorCode?: MessageKey
  errorParams?: ErrorParams
  errorDetail?: string
}

export type PrepareQrResult =
  | { ok: true; qrRows: QrRun[][]; dim: number; version: number; size: number; nodeCount: number }
  | {
      ok: false
      errorCode: MessageKey
      maxBytes?: number
      inputBytes?: number
    }

/** In-memory pairing snapshot. Never persisted to storage:own. */
export type LatestPairingSnapshot = {
  mode: PairingMode
  pairingUrl: string
  endpoint: string
  qrRows?: QrRun[][]
  qrDim?: number
  qrVersion?: number
  qrErrorCode?: MessageKey
  createdAt: number
  expiresAt: number
}

export type LatestPairingResult =
  | { ok: true; pairing: LatestPairingSnapshot | null }
  | { ok: false; error: string }

export type RelayAuthority =
  | { ok: true; host: string; hostname: string; port: number | null }
  | { ok: false; error: string }

export const DEFAULT_CONFIG: RelayConfig = {
  relayHost: '',
  serverId: '',
  localOrcaPort: 6768,
  localOrcaPath: '/',
  autoConnect: false,
  heartbeatIntervalMs: 20_000,
  allowInsecureLoopback: false
}

export const STORAGE_KEYS = {
  config: 'orcaTunnel.config',
  updates: 'orcaTunnel.updates.v1'
} as const

export const SECRET_KEYS = {
  legacyToken: 'orcaTunnel.token',
  credential: 'orcaTunnel.relayCredential.v1'
} as const

const DNS_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/
const IPV4_HOST_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** Sanitize a hostname into a valid serverId suggestion. */
export function suggestServerId(hostname: string): string {
  const cleaned = hostname
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 64)
  if (validateServerId(cleaned)) return cleaned
  return `host-${Date.now().toString(36)}`.slice(0, 64)
}

function isValidIpv4(hostname: string): boolean {
  const m = IPV4_HOST_RE.exec(hostname)
  if (!m) return false
  return m.slice(1).every((part) => {
    const n = Number(part)
    return Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === part
  })
}

function isValidDnsHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false
  if (hostname.includes('..') || hostname.startsWith('.') || hostname.endsWith('.')) return false
  return hostname.split('.').every((label) => DNS_LABEL.test(label))
}

function isValidIpv6Literal(hostname: string): boolean {
  // hostname without brackets; use URL parser for a trustworthy check
  try {
    const u = new URL(`http://[${hostname}]/`)
    return Boolean(u.hostname)
  } catch {
    return false
  }
}

/**
 * Strict loopback hostname check — NEVER use a textual `127.` prefix alone.
 * Allows: localhost, ::1 / [::1], and validated IPv4 127.x.y.z (octets 0..255).
 * WHATWG `URL.hostname` for IPv6 is bracketed (`[::1]`); normalize one pair.
 */
export function isLoopbackHostname(hostname: string): boolean {
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']') && h.indexOf(']') === h.length - 1) {
    h = h.slice(1, -1)
  }
  if (h === 'localhost') return true
  if (h === '::1') return true
  if (!isValidIpv4(h)) return false
  return h.startsWith('127.')
}

/** @deprecated Prefer isLoopbackHostname after parsing; kept for callers that pass a hostname. */
export function isLoopbackHost(host: string): boolean {
  const parsed = parseRelayAuthority(host)
  if (!parsed.ok) {
    // Fall back carefully: only exact known loopbacks, never 127. prefix on DNS
    const h = host.trim().toLowerCase()
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1') return true
    return false
  }
  return isLoopbackHostname(parsed.hostname)
}

/**
 * Canonical relay authority parser shared by config + pairing.
 * Accepts bare `host`, `host:port`, `[ipv6]`, `[ipv6]:port`.
 * Rejects whitespace, out-of-range ports, credentials, schemes, queries, fragments.
 */
export function parseRelayAuthority(input: string): RelayAuthority {
  if (typeof input !== 'string') return { ok: false, error: 'Host must be a string' }
  const raw = input.trim()
  if (!raw) return { ok: false, error: 'Empty host' }
  if (raw !== input.trim() || /\s/.test(raw)) {
    return { ok: false, error: 'Host must not contain whitespace' }
  }
  if (raw.includes('/') || raw.includes('#') || raw.includes('?') || raw.includes('@')) {
    return { ok: false, error: 'Host must not contain path, query, fragment, or credentials' }
  }
  if (raw.includes('://')) {
    return { ok: false, error: 'Host must not include a URI scheme' }
  }

  let hostname: string
  let port: number | null = null

  if (raw.startsWith('[')) {
    const end = raw.indexOf(']')
    if (end <= 1) return { ok: false, error: 'Invalid IPv6 host' }
    hostname = raw.slice(1, end)
    const rest = raw.slice(end + 1)
    if (rest) {
      if (!rest.startsWith(':') || rest.length === 1) {
        return { ok: false, error: 'Invalid IPv6 host:port' }
      }
      const portText = rest.slice(1)
      if (!/^\d{1,5}$/.test(portText)) return { ok: false, error: 'Invalid port' }
      port = Number(portText)
    }
    if (!isValidIpv6Literal(hostname)) return { ok: false, error: 'Invalid IPv6 address' }
  } else {
    // host or host:port — last colon separates port only when host is not bare IPv6
    const colon = raw.lastIndexOf(':')
    if (colon > 0 && raw.indexOf(':') === colon && /^\d{1,5}$/.test(raw.slice(colon + 1))) {
      hostname = raw.slice(0, colon)
      port = Number(raw.slice(colon + 1))
    } else if (raw.includes(':')) {
      // Unbracketed IPv6 is ambiguous with host:port — require brackets
      return { ok: false, error: 'IPv6 hosts must be wrapped in brackets' }
    } else {
      hostname = raw
    }
    // All-numeric dotted shapes that fail IPv4 must NOT fall through as DNS labels
    // (e.g. 999.0.0.1 / 256.1.1.1 produce unusable wss:// URLs).
    if (/^\d+(\.\d+)*$/.test(hostname)) {
      if (!isValidIpv4(hostname)) {
        return { ok: false, error: 'Invalid IPv4 address' }
      }
    } else if (!isValidDnsHostname(hostname)) {
      return { ok: false, error: 'Invalid hostname' }
    }
  }

  if (port != null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    return { ok: false, error: 'Port out of range (1–65535)' }
  }

  const host = port != null
    ? hostname.includes(':')
      ? `[${hostname}]:${port}`
      : `${hostname}:${port}`
    : hostname.includes(':')
      ? `[${hostname}]`
      : hostname

  // Canonicalize through the same URL implementation WebSocket uses.
  try {
    void new URL(`wss://${host}/`)
  } catch {
    return { ok: false, error: 'Invalid host authority' }
  }

  return { ok: true, host, hostname, port }
}

export function validateRelayHost(value: unknown): value is string {
  if (typeof value !== 'string') return false
  return parseRelayAuthority(value).ok
}

export function normalizeLocalPath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0) return '/'
  const trimmed = path.trim()
  if (!trimmed.startsWith('/')) return `/${trimmed}`
  return trimmed
}

export function clientEndpointFor(config: Pick<RelayConfig, 'relayHost' | 'serverId'>): string | null {
  if (!config.relayHost || !config.serverId) return null
  const auth = parseRelayAuthority(config.relayHost)
  if (!auth.ok || !validateServerId(config.serverId)) return null
  return `wss://${auth.host}/s/${config.serverId}`
}

/** WebSocket and HTTP share this canonical authority, effective port and TLS mode. */
export function relayTarget(config: Pick<RelayConfig, 'relayHost' | 'allowInsecureLoopback'>): string | null {
  if (!parseRelayAuthority(config.relayHost).ok) return null
  return new URL(fleetApiUrlFor(config)).origin
}

export function bridgeUrlFor(config: RelayConfig): string {
  const auth = parseRelayAuthority(config.relayHost)
  if (!auth.ok) throw new Error(auth.error)
  const loopback = isLoopbackHostname(auth.hostname)
  const allowInsecure = Boolean(config.allowInsecureLoopback) && loopback
  const scheme = allowInsecure ? 'ws' : 'wss'
  return `${scheme}://${auth.host}/_bridge`
}

/**
 * Build the authenticated fleet overview endpoint URL.
 * Always uses `https://`, except loopback hosts when `allowInsecureLoopback` is enabled.
 */
export function fleetApiUrlFor(
  config: Pick<RelayConfig, 'relayHost' | 'allowInsecureLoopback'>
): string {
  const auth = parseRelayAuthority(config.relayHost)
  if (!auth.ok) throw new Error(auth.error)
  const loopback = isLoopbackHostname(auth.hostname)
  const allowInsecure = Boolean(config.allowInsecureLoopback) && loopback
  const scheme = allowInsecure ? 'http' : 'https'
  return `${scheme}://${auth.host}/api/servers`
}

/** Public health URL (same scheme rules as fleet API). */
export function healthUrlFor(
  config: Pick<RelayConfig, 'relayHost' | 'allowInsecureLoopback'>
): string {
  const auth = parseRelayAuthority(config.relayHost)
  if (!auth.ok) throw new Error(auth.error)
  const loopback = isLoopbackHostname(auth.hostname)
  const allowInsecure = Boolean(config.allowInsecureLoopback) && loopback
  const scheme = allowInsecure ? 'http' : 'https'
  return `${scheme}://${auth.host}/health`
}

/**
 * Defense-in-depth URL guard for /health (same TLS rules as fleet).
 */
export function assertHealthUrl(url: string, allowInsecureLoopback = false): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid health URL')
  }
  if (parsed.protocol === 'http:') {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error('Plaintext http:// is only allowed for loopback hosts')
    }
    if (!allowInsecureLoopback) {
      throw new Error('allowInsecureLoopback is required for http:// loopback')
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error('Health URL must use https:// (or http:// loopback in tests)')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Health URL must not contain credentials')
  }
  if (parsed.search || parsed.hash || url.includes('token=')) {
    throw new Error('Health URL must not contain query, fragment, or token')
  }
  if (parsed.pathname !== '/health') {
    throw new Error('Health URL path must be /health')
  }
  return parsed.toString()
}

/**
 * Strict SemVer compare (-1/0/1). Returns null for invalid strings.
 * Rejects empty identifiers, numeric leading zeros, illegal build/prerelease.
 * Numeric identifiers compared via BigInt (no IEEE precision collapse).
 */
export function compareVersions(a: string, b: string): number | null {
  const CORE = /^(0|[1-9]\d*)$/
  const PRE_NUM = /^(0|[1-9]\d*)$/
  const PRE_ALPHA = /^[0-9A-Za-z-]+$/
  const BUILD_ID = /^[0-9A-Za-z-]+$/

  type Parsed = { core: bigint[]; pre: string[] | null }
  const parse = (v: string): Parsed | null => {
    const raw = v.trim()
    if (!raw) return null
    let main = raw
    let build: string | undefined
    const plus = raw.indexOf('+')
    if (plus >= 0) {
      build = raw.slice(plus + 1)
      main = raw.slice(0, plus)
      if (!build || build.split('.').some((id) => !id || !BUILD_ID.test(id))) return null
    }
    let preRaw: string | undefined
    const dash = main.indexOf('-')
    if (dash >= 0) {
      preRaw = main.slice(dash + 1)
      main = main.slice(0, dash)
    }
    const coreParts = main.split('.')
    if (coreParts.length !== 3) return null
    const core: bigint[] = []
    for (const p of coreParts) {
      if (!CORE.test(p)) return null
      try {
        core.push(BigInt(p))
      } catch {
        return null
      }
    }
    let pre: string[] | null = null
    if (preRaw != null) {
      const ids = preRaw.split('.')
      if (ids.length === 0 || ids.some((id) => !id)) return null
      for (const id of ids) {
        if (/^\d+$/.test(id)) {
          if (!PRE_NUM.test(id)) return null
        } else if (!PRE_ALPHA.test(id)) {
          return null
        }
      }
      pre = ids
    }
    return { core, pre }
  }

  const cmpBig = (x: bigint, y: bigint): number => (x < y ? -1 : x > y ? 1 : 0)

  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i++) {
    const c = cmpBig(pa.core[i], pb.core[i])
    if (c !== 0) return c
  }
  if (pa.pre == null && pb.pre == null) return 0
  if (pa.pre == null) return 1
  if (pb.pre == null) return -1
  const n = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x == null) return -1
    if (y == null) return 1
    const xNum = /^\d+$/.test(x)
    const yNum = /^\d+$/.test(y)
    if (xNum && yNum) {
      const c = cmpBig(BigInt(x), BigInt(y))
      if (c !== 0) return c
      continue
    }
    if (xNum) return -1
    if (yNum) return 1
    if (x < y) return -1
    if (x > y) return 1
  }
  return 0
}

export function sanitizeFleetMeta(raw: unknown): BridgeNodeMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const src = raw as Record<string, unknown>
  const out: BridgeNodeMeta = {}
  if (
    src.platform === 'darwin' ||
    src.platform === 'linux' ||
    src.platform === 'win32' ||
    src.platform === 'other'
  ) {
    out.platform = src.platform
  }
  if (typeof src.version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(src.version)) {
    out.version = src.version
  }
  if (src.mode === 'plugin' || src.mode === 'headless') {
    out.mode = src.mode
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Defense-in-depth URL guard before attaching `Authorization: Bearer` headers.
 * Never permits plaintext `http://` to any non-loopback host.
 */
export function assertFleetApiUrl(url: string, allowInsecureLoopback = false): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('Invalid fleet API URL')
  }
  if (parsed.protocol === 'http:') {
    if (!isLoopbackHostname(parsed.hostname)) {
      throw new Error('Plaintext http:// is only allowed for loopback hosts')
    }
    if (!allowInsecureLoopback) {
      throw new Error('allowInsecureLoopback is required for http:// loopback')
    }
  } else if (parsed.protocol !== 'https:') {
    throw new Error('Fleet API URL must use https:// (or http:// loopback in tests)')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Fleet API URL must not contain credentials')
  }
  if (parsed.search || parsed.hash || url.includes('token=')) {
    throw new Error('Fleet API URL must not contain query, fragment, or token')
  }
  if (parsed.pathname !== '/api/servers') {
    throw new Error('Fleet API URL path must be /api/servers')
  }
  return parsed.toString()
}

export function normalizeConfig(input: Partial<RelayConfig> | null | undefined, fallbackServerId = ''): RelayConfig {
  const base = { ...DEFAULT_CONFIG, ...(input ?? {}) }
  let relayHost = typeof base.relayHost === 'string' ? base.relayHost.trim() : ''
  if (relayHost) {
    const auth = parseRelayAuthority(relayHost)
    relayHost = auth.ok ? auth.host : ''
  }
  let serverId = typeof base.serverId === 'string' ? base.serverId.trim() : ''
  if (!validateServerId(serverId)) {
    serverId = validateServerId(fallbackServerId) ? fallbackServerId : suggestServerId(fallbackServerId || 'host')
  }
  const localOrcaPort =
    typeof base.localOrcaPort === 'number' &&
    Number.isInteger(base.localOrcaPort) &&
    base.localOrcaPort > 0 &&
    base.localOrcaPort <= 65535
      ? base.localOrcaPort
      : DEFAULT_CONFIG.localOrcaPort
  const heartbeatIntervalMs =
    typeof base.heartbeatIntervalMs === 'number' &&
    Number.isFinite(base.heartbeatIntervalMs) &&
    base.heartbeatIntervalMs >= 1000
      ? Math.min(Math.floor(base.heartbeatIntervalMs), 300_000)
      : DEFAULT_CONFIG.heartbeatIntervalMs
  const locale = normalizeLocale(base.locale)
  return {
    relayHost,
    serverId,
    localOrcaPort,
    localOrcaPath: normalizeLocalPath(base.localOrcaPath),
    autoConnect: Boolean(base.autoConnect),
    heartbeatIntervalMs,
    allowInsecureLoopback: Boolean(base.allowInsecureLoopback),
    ...(locale ? { locale } : {})
  }
}

export function statusLabel(status: BridgeStatus, locale: Locale = 'en'): string {
  switch (status) {
    case 'starting':
      return t(locale, 'status.starting')
    case 'connected':
      return t(locale, 'status.connected')
    case 'reconnecting':
      return t(locale, 'status.reconnecting')
    case 'error':
      return t(locale, 'status.error')
    case 'stopped':
    default:
      return t(locale, 'status.stopped')
  }
}

export function localizeFleetResult(result: FleetResult, locale: Locale): FleetResult {
  if (result.ok) return result
  if (result.serverUpgradeRequired) {
    return {
      ...result,
      errorCode: result.errorCode ?? 'fleet.upgradeBody',
      error: t(locale, 'fleet.upgradeBody')
    }
  }
  const translated = formatLocalizedError(
    locale,
    result.errorCode,
    result.errorParams,
    result.error,
    result.errorDetail
  )
  return {
    ...result,
    error: translated ?? result.error
  }
}

export function localizeBridgeState(state: BridgeState, locale: Locale): BridgeState {
  const localizedError = formatLocalizedError(
    locale,
    state.lastErrorCode,
    state.lastErrorParams,
    state.lastError,
    state.lastErrorDetail
  )
  const localizedFleet = state.fleet ? localizeFleetResult(state.fleet, locale) : state.fleet
  return {
    ...state,
    lastError: localizedError,
    fleet: localizedFleet
  }
}

declare module 'orca' {
  interface PluginRequests {
    'orcaTunnel.getState': { output: BridgeState }
    'orcaTunnel.getUpdates': { output: UpdateView }
    'orcaTunnel.checkUpdates': { output: UpdateView }
    'orcaTunnel.setUpdatePrefs': { input: Partial<UpdatePrefs>; output: UpdateView }
    'orcaTunnel.saveConfig': {
      input: Partial<RelayConfig> & { token?: string }
      output: BridgeState
    }
    'orcaTunnel.setToken': {
      input: { token: string }
      output: BridgeState
    }
    'orcaTunnel.clearToken': { output: BridgeState }
    'orcaTunnel.connect': { output: BridgeState }
    'orcaTunnel.disconnect': { output: BridgeState }
    'orcaTunnel.reconnect': { output: BridgeState }
    'orcaTunnel.ping': { output: BridgeState & { latencyMs: number | null } }
    'orcaTunnel.generatePairing': {
      input: { platform?: 'desktop' | 'mobile' }
      output: PairingResult
    }
    'orcaTunnel.rewritePairing': {
      input: { pairing: string }
      output: PairingResult
    }
    'orcaTunnel.clearLogs': { output: BridgeState }
    'orcaTunnel.fetchFleet': { output: FleetResult }
    'orcaTunnel.diagnose': { output: DiagnoseResult }
    'orcaTunnel.prepareQr': {
      input: { text: string }
      output: PrepareQrResult
    }
    'orcaTunnel.getLatestPairing': {
      output: LatestPairingResult
    }
    'orcaTunnel.clearLatestPairing': {
      output: LatestPairingResult
    }
  }

  interface PluginPanelEvents {
    'orcaTunnel.state': BridgeState
    'orcaTunnel.updatesChanged': Record<string, never>
  }
}
