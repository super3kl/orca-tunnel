/**
 * Orca trusted-worker entry: secrets, storage, settings, status bar, commands, RPCs.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir, hostname, platform } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeClient, type WebSocketFactory } from './bridge-client.ts'
import {
  formatLocalizedError,
  resolveLocale,
  t,
  type ErrorParams,
  type Locale,
  type MessageKey
} from './i18n.ts'
import { redactSecrets, rewritePairingEndpoint } from './pairing.ts'
import { createConnection } from 'node:net'
import {
  assertFleetApiUrl,
  assertHealthUrl,
  clientEndpointFor,
  compareVersions,
  fleetApiUrlFor,
  healthUrlFor,
  isLoopbackHostname,
  localizeBridgeState,
  localizeFleetResult,
  normalizeConfig,
  parseRelayAuthority,
  relayTarget,
  DEFAULT_PLUGIN_KEY,
  MIN_COMPAT_SERVER_VERSION,
  PLUGIN_KEY,
  PLUGIN_VERSION,
  sanitizeFleetMeta,
  SECRET_KEYS,
  statusLabel,
  STORAGE_KEYS,
  suggestServerId,
  type BridgeState,
  type DiagnoseItem,
  type DiagnoseResult,
  type FleetErrorResult,
  type FleetResult,
  type FleetServerNode,
  type FleetSnapshot,
  type LatestPairingSnapshot,
  PAIRING_URL_DISPLAY_MAX,
  type PairingMode,
  type PairingResult,
  type PrepareQrResult,
  type RelayConfig,
  type UpdateView
} from './protocol.ts'
import { encodeQrRuns, QR_NODE_BUDGET } from './qr.ts'
import {
  checkForUpdates, nextCheckAt, restoreUpdates, UPDATE_TTL, updateView, type UpdateStore
} from './update-checker.ts'
import { validateServerId, validateToken } from './wire.mjs'

const PAIRING_CACHE_TTL_MS = 5 * 60 * 1000
let pairingGen = 0
let pairingEpoch = 0
let latestPairing: LatestPairingSnapshot | null = null
let pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined

function beginPairingRequest(): {
  gen: number
  epoch: number
  activation: number
  relayHost: string
  serverId: string
} {
  const gen = ++pairingGen
  return {
    gen,
    epoch: pairingEpoch,
    activation: activationGen,
    relayHost: config.relayHost,
    serverId: config.serverId
  }
}

function isPairingRequestCurrent(req: {
  gen: number
  epoch: number
  activation: number
  relayHost: string
  serverId: string
}): boolean {
  return (
    !disposed &&
    req.gen === pairingGen &&
    req.epoch === pairingEpoch &&
    req.activation === activationGen &&
    req.relayHost === config.relayHost &&
    req.serverId === config.serverId
  )
}

function pairingCacheTtlMs(): number {
  const override = workerOptions.pairingCacheTtlMs
  return typeof override === 'number' && Number.isFinite(override) && override > 0
    ? override
    : PAIRING_CACHE_TTL_MS
}

function clearPairingExpiryTimer(): void {
  if (pairingExpiryTimer != null) {
    clearTimeout(pairingExpiryTimer)
    pairingExpiryTimer = undefined
  }
}

function armPairingExpiryTimer(): void {
  clearPairingExpiryTimer()
  if (!latestPairing) return
  const delay = Math.max(1, latestPairing.expiresAt - Date.now())
  pairingExpiryTimer = setTimeout(() => {
    pairingExpiryTimer = undefined
    if (latestPairing && Date.now() >= latestPairing.expiresAt) {
      latestPairing = null
    }
  }, delay)
  pairingExpiryTimer.unref?.()
}

function clearLatestPairingCache(): void {
  latestPairing = null
  clearPairingExpiryTimer()
}

function cancelPairingRequests(): void {
  pairingGen++
  clearLatestPairingCache()
}

function invalidatePairingContext(): void {
  pairingEpoch++
  cancelPairingRequests()
}

function snapshotLatestPairing(): LatestPairingSnapshot | null {
  if (!latestPairing) return null
  if (Date.now() >= latestPairing.expiresAt) {
    latestPairing = null
    clearPairingExpiryTimer()
    return null
  }
  return { ...latestPairing }
}

function rememberLatestPairing(snapshot: LatestPairingSnapshot): void {
  latestPairing = { ...snapshot }
  armPairingExpiryTimer()
}

function pairingUrlTooLong(url: string): boolean {
  return url.length > PAIRING_URL_DISPLAY_MAX
}

function prepareQrMemory(text: string): PrepareQrResult {
  const qr = encodeQrRuns(typeof text === 'string' ? text : '', { ecc: 'L' })
  if (!qr.ok) {
    return {
      ok: false,
      errorCode: qr.errorCode,
      maxBytes: qr.maxBytes,
      inputBytes: qr.inputBytes
    }
  }
  if (qr.nodeCount > QR_NODE_BUDGET) {
    return { ok: false, errorCode: 'pairing.qrBudget', maxBytes: QR_NODE_BUDGET, inputBytes: qr.nodeCount }
  }
  return {
    ok: true,
    qrRows: qr.rows,
    dim: qr.dim,
    version: qr.version,
    size: qr.size,
    nodeCount: qr.nodeCount
  }
}

function attachMobileQr(
  pairingUrl: string,
  endpoint: string,
  mode: PairingMode
): Extract<PairingResult, { ok: true }> {
  const qr = prepareQrMemory(pairingUrl)
  const now = Date.now()
  const expiresAt = now + pairingCacheTtlMs()
  const result: Extract<PairingResult, { ok: true }> = qr.ok
    ? {
        ok: true,
        pairingUrl,
        endpoint,
        expiresAt,
        qrRows: qr.qrRows,
        qrDim: qr.dim,
        qrVersion: qr.version
      }
    : {
        ok: true,
        pairingUrl,
        endpoint,
        expiresAt,
        qrErrorCode: qr.errorCode
      }
  rememberLatestPairing({
    mode,
    pairingUrl,
    endpoint,
    ...(qr.ok
      ? { qrRows: qr.qrRows, qrDim: qr.dim, qrVersion: qr.version }
      : { qrErrorCode: qr.errorCode }),
    createdAt: now,
    expiresAt
  })
  return result
}

function rememberDesktopPairing(pairingUrl: string, endpoint: string): Extract<PairingResult, { ok: true }> {
  const now = Date.now()
  const expiresAt = now + pairingCacheTtlMs()
  rememberLatestPairing({
    mode: 'desktop',
    pairingUrl,
    endpoint,
    createdAt: now,
    expiresAt
  })
  return { ok: true, pairingUrl, endpoint, expiresAt }
}

const execFileAsync = promisify(execFile)

const ALLOWED_PLUGIN_KEYS = [PLUGIN_KEY, DEFAULT_PLUGIN_KEY] as const
const CLI_TIMEOUT_MS = 10_000
const CLI_MAX_BUFFER = 2 * 1024 * 1024
const FLEET_TIMEOUT_MS = 8_000
const FLEET_MAX_BODY_BYTES = 1024 * 1024
const FLEET_MAX_SERVERS = 1000

export type RunOrcaCli = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
export type FetchLike = typeof globalThis.fetch

export type WorkerOptions = {
  /** Test transport for observing auth frames without opening a real socket. */
  webSocketFactory?: WebSocketFactory
  /** Override for `orca` CLI invocations (unit tests). */
  runOrcaCli?: RunOrcaCli
  /** Override for HTTP fetch (unit tests). */
  fetchImpl?: FetchLike
  /** Override for /api/servers fetch timeout in ms (unit tests). */
  fleetTimeoutMs?: number
  /** Override for system locale auto-detection (unit tests). */
  systemLocale?: string
  /** Override in-memory pairing cache TTL in ms (unit tests). */
  pairingCacheTtlMs?: number
}

let orcaRef: OrcaWorkerApi | null = null
let bridge: BridgeClient | null = null
let config: RelayConfig = normalizeConfig({}, suggestServerId(hostname()))
let token = ''
let disposed = false
let activationGen = 0
let fleetConfigGen = 0
let fleetReqSeq = 0
let lastState: BridgeState | null = null
let lastFleet: FleetResult | null = null
let cachedPluginKey: string | null = null
let workerOptions: WorkerOptions = {}
const activeFleetControllers = new Set<AbortController>()

function activeLocale(cfg: RelayConfig = config): Locale {
  return resolveLocale(cfg.locale, workerOptions.systemLocale)
}

function abortActiveFleetRequests(): void {
  for (const controller of [...activeFleetControllers]) {
    try {
      if (!controller.signal.aborted) controller.abort()
    } catch {
      // ignore
    }
  }
  activeFleetControllers.clear()
}

function invalidateFleetState(): void {
  fleetConfigGen++
  fleetReqSeq++
  lastFleet = null
  updates?.invalidate()
  abortActiveFleetRequests()
  diagnoseConfigGen++
  diagnoseReqSeq++
  abortActiveDiagnoseRequests()
}

function diagnoseConfigSnapshot(): {
  relayHost: string
  serverId: string
  localOrcaPort: number
  allowInsecureLoopback: boolean
  token: string
  activationGen: number
  configGen: number
} {
  return {
    relayHost: config.relayHost,
    serverId: config.serverId,
    localOrcaPort: config.localOrcaPort,
    allowInsecureLoopback: Boolean(config.allowInsecureLoopback),
    token,
    activationGen,
    configGen: diagnoseConfigGen
  }
}

/** Inject CLI / test doubles before `activate` / `mountWorker`. Cleared by `deactivate`. */
export function setWorkerOptions(options: WorkerOptions = {}): void {
  workerOptions = options
  cachedPluginKey = null
  invalidatePairingContext()
}

function withFleet(state: BridgeState): BridgeState {
  const locale = activeLocale(state.config)
  return localizeBridgeState(
    { ...state, fleet: lastFleet, configGen: diagnoseConfigGen, pairingEpoch },
    locale
  )
}

function publish(state: BridgeState): BridgeState {
  const enriched = withFleet(state)
  lastState = enriched
  orcaRef?.panels.post('orcaTunnel.state', enriched)
  void updateStatusBar(enriched)
  return enriched
}

function statusBarTooltip(state: BridgeState): string {
  const locale = activeLocale(state.config)
  const label = statusLabel(state.status, locale)
  const text = state.status === 'connected' && state.latencyMs != null
    ? t(locale, 'statusBar.tooltipLatency', { label, ms: Math.round(state.latencyMs) })
    : t(locale, 'statusBar.tooltip', { label })
  return state.authenticated ? `${text} · ${state.authenticated.serverId}@${state.authenticated.relayHost}` : text
}

function formatStatusSummary(
  state: BridgeState,
  opts?: { includeSessions?: boolean; workspaceNote?: boolean }
): string {
  const locale = activeLocale(state.config)
  const parts: string[] = []
  const label = statusLabel(state.status, locale)
  if (state.status === 'connected' && state.latencyMs != null) {
    parts.push(t(locale, 'summary.headLatency', { label, ms: Math.round(state.latencyMs) }))
  } else {
    parts.push(t(locale, 'summary.head', { label }))
  }
  if (state.clientEndpoint) parts.push(state.clientEndpoint)
  if (opts?.includeSessions) {
    const n = state.activeSessions
    parts.push(
      n === 1
        ? t(locale, 'summary.sessionsOne')
        : t(locale, 'summary.sessionsMany', { count: n })
    )
  }
  let text = parts.join(' · ')
  if (opts?.workspaceNote) {
    text += t(locale, 'summary.workspaceNote')
  }
  return text
}

async function updateStatusBar(state: BridgeState): Promise<void> {
  if (!orcaRef) return
  const locale = activeLocale(state.config)
  let text = t(locale, 'statusBar.off')
  let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  switch (state.status) {
    case 'connected':
      text =
        state.latencyMs != null
          ? t(locale, 'statusBar.connectedLatency', { ms: Math.round(state.latencyMs) })
          : t(locale, 'statusBar.connected')
      tone = 'success'
      break
    case 'starting':
      text = t(locale, 'statusBar.starting')
      tone = 'accent'
      break
    case 'reconnecting':
      text = t(locale, 'statusBar.reconnecting')
      tone = 'warning'
      break
    case 'error':
      text = t(locale, 'statusBar.error')
      tone = 'danger'
      break
    default:
      text = t(locale, 'statusBar.off')
      tone = 'neutral'
  }
  try {
    await orcaRef.host.call('statusBar.update', {
      id: 'orca-tunnel',
      text,
      tone,
      tooltip: statusBarTooltip(state),
      icon: 'plug'
    })
  } catch {
    // Status bar may be unavailable in tests / non-desktop.
  }
}

function ensureBridge(): BridgeClient {
  if (!bridge) {
    bridge = new BridgeClient({
      config,
      token,
      webSocketFactory: workerOptions.webSocketFactory,
      onStateChange: (state) => publish(state)
    })
  }
  return bridge
}

function currentState(): BridgeState {
  if (bridge) return withFleet(bridge.getState())
  if (lastState) return withFleet(lastState)
  return withFleet({
    status: 'stopped',
    config: { ...config },
    hasToken: token.length > 0,
    configGen: diagnoseConfigGen,
    pairingEpoch,
    latencyMs: null,
    connectedAt: null,
    activeSessions: 0,
    lastError: null,
    clientEndpoint: clientEndpointFor(config),
    logs: [],
    fleet: lastFleet
  })
}

async function disposeResponseAndAbort(
  res: Response | null | undefined,
  controller: AbortController
): Promise<void> {
  try {
    await res?.body?.cancel()
  } catch {
    // ignore
  }
  try {
    if (!controller.signal.aborted) {
      controller.abort()
    }
  } catch {
    // ignore
  }
}

async function readResponseTextBounded(
  res: Response,
  maxBytes: number,
  controller: AbortController,
  isStillValid: () => boolean
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: 'too_large' | 'superseded' }
> {
  const clHeader = res.headers?.get?.('content-length')
  if (clHeader != null) {
    const cl = Number(clHeader.trim())
    if (Number.isFinite(cl) && cl > maxBytes) {
      await disposeResponseAndAbort(res, controller)
      return { ok: false, reason: 'too_large' }
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      while (true) {
        if (!isStillValid()) {
          try {
            await reader.cancel('superseded')
          } catch {
            // ignore
          }
          if (!controller.signal.aborted) controller.abort()
          return { ok: false, reason: 'superseded' }
        }
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
        totalBytes += chunk.byteLength
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel('response body exceeded limit')
          } catch {
            // ignore
          }
          try {
            if (!controller.signal.aborted) controller.abort()
          } catch {
            // ignore
          }
          return { ok: false, reason: 'too_large' }
        }
        chunks.push(chunk)
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    }
    if (!isStillValid()) {
      if (!controller.signal.aborted) controller.abort()
      return { ok: false, reason: 'superseded' }
    }
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(combined) }
  }

  // Fallback for synthetic Response mocks without ReadableStream body
  if (typeof res.arrayBuffer === 'function') {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (!isStillValid()) return { ok: false, reason: 'superseded' }
    if (buf.byteLength > maxBytes) {
      if (!controller.signal.aborted) controller.abort()
      return { ok: false, reason: 'too_large' }
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(buf) }
  }
  const text = await res.text()
  if (!isStillValid()) return { ok: false, reason: 'superseded' }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    if (!controller.signal.aborted) controller.abort()
    return { ok: false, reason: 'too_large' }
  }
  return { ok: true, text }
}

function makeFleetError(
  errorCode: MessageKey,
  opts?: {
    errorParams?: ErrorParams
    errorDetail?: string
    fetchedAt?: number
    serverUpgradeRequired?: boolean
    statusCode?: number
    stale?: boolean
  }
): FleetErrorResult {
  const locale = activeLocale()
  const base: FleetErrorResult = {
    ok: false,
    error: '',
    errorCode,
    ...(opts?.errorParams ? { errorParams: opts.errorParams } : {}),
    ...(opts?.errorDetail ? { errorDetail: opts.errorDetail } : {}),
    fetchedAt: opts?.fetchedAt ?? Date.now(),
    ...(opts?.serverUpgradeRequired ? { serverUpgradeRequired: true } : {}),
    ...(opts?.statusCode != null ? { statusCode: opts.statusCode } : {}),
    ...(opts?.stale ? { stale: true } : {})
  }
  return localizeFleetResult(base, locale) as FleetErrorResult
}

function parseFleetPayload(
  raw: unknown,
  relayHost: string,
  fetchedAt: number
): FleetSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.ok !== true) return null
  if (typeof obj.serverTime !== 'number' || !Number.isFinite(obj.serverTime) || obj.serverTime < 0) {
    return null
  }
  if (typeof obj.uptimeMs !== 'number' || !Number.isFinite(obj.uptimeMs) || obj.uptimeMs < 0) {
    return null
  }
  if (!Array.isArray(obj.servers) || obj.servers.length > FLEET_MAX_SERVERS) return null

  const servers: FleetServerNode[] = []
  for (const item of obj.servers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const rec = item as Record<string, unknown>
    if (typeof rec.serverId !== 'string' || !validateServerId(rec.serverId)) return null
    if (
      typeof rec.connectedAt !== 'number' ||
      !Number.isFinite(rec.connectedAt) ||
      rec.connectedAt < 0
    ) {
      return null
    }
    if (
      typeof rec.lastSeenAt !== 'number' ||
      !Number.isFinite(rec.lastSeenAt) ||
      rec.lastSeenAt < 0
    ) {
      return null
    }
    if (
      typeof rec.activeSessions !== 'number' ||
      !Number.isInteger(rec.activeSessions) ||
      rec.activeSessions < 0
    ) {
      return null
    }
    const meta = sanitizeFleetMeta(rec.meta)
    servers.push({
      serverId: rec.serverId,
      connectedAt: rec.connectedAt,
      lastSeenAt: rec.lastSeenAt,
      activeSessions: rec.activeSessions,
      endpoint: clientEndpointFor({ relayHost, serverId: rec.serverId }),
      ...(meta ? { meta } : {})
    })
  }
  servers.sort((a, b) => (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0))

  return {
    ok: true,
    serverTime: obj.serverTime,
    uptimeMs: obj.uptimeMs,
    servers,
    fetchedAt
  }
}

const DIAGNOSE_TIMEOUT_MS = 8_000
const DIAGNOSE_MAX_BODY_BYTES = 64 * 1024
let diagnoseReqSeq = 0
let diagnoseConfigGen = 0
const activeDiagnoseControllers = new Set<AbortController>()

function abortActiveDiagnoseRequests(): void {
  for (const controller of [...activeDiagnoseControllers]) {
    try {
      if (!controller.signal.aborted) controller.abort()
    } catch {
      // ignore
    }
  }
  activeDiagnoseControllers.clear()
}

async function probeLocalOrcaPort(port: number): Promise<{ ok: boolean; detail?: string }> {
  return await new Promise((resolve) => {
    let settled = false
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = (ok: boolean, detail?: string) => {
      if (settled) return
      settled = true
      try {
        socket.removeAllListeners()
        socket.destroy()
      } catch {
        // ignore
      }
      resolve(ok ? { ok: true } : { ok: false, detail })
    }
    const timer = setTimeout(() => finish(false, 'timeout'), 1500)
    if (typeof timer.unref === 'function') timer.unref()
    socket.once('connect', () => {
      clearTimeout(timer)
      finish(true)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      finish(false, redactSecrets(err.message, [token]).slice(0, 120))
    })
  })
}

function staleDiagnoseResult(checkedAt: number, items: DiagnoseItem[] = []): DiagnoseResult {
  return {
    ok: false,
    checkedAt,
    items,
    pluginVersion: PLUGIN_VERSION,
    stale: true
  }
}

async function runDiagnose(gen: number): Promise<DiagnoseResult> {
  const reqSeq = ++diagnoseReqSeq
  abortActiveDiagnoseRequests()
  const checkedAt = Date.now()
  const snap = diagnoseConfigSnapshot()
  const snapshotConfig = {
    relayHost: snap.relayHost,
    serverId: snap.serverId,
    localOrcaPort: snap.localOrcaPort,
    allowInsecureLoopback: snap.allowInsecureLoopback,
    locale: config.locale,
    autoConnect: config.autoConnect,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    localOrcaPath: config.localOrcaPath
  }
  const snapshotToken = snap.token
  const items: DiagnoseItem[] = []

  const isCurrent = (): boolean =>
    !disposed &&
    gen === activationGen &&
    reqSeq === diagnoseReqSeq &&
    snap.configGen === diagnoseConfigGen &&
    snap.activationGen === activationGen &&
    snap.relayHost === config.relayHost &&
    snap.serverId === config.serverId &&
    snap.localOrcaPort === config.localOrcaPort &&
    snap.allowInsecureLoopback === Boolean(config.allowInsecureLoopback) &&
    snap.token === token

  // 1) config
  if (!isCurrent()) return staleDiagnoseResult(checkedAt)
  if (!snapshotConfig.relayHost || !snapshotConfig.serverId || !snapshotToken) {
    items.push({
      id: 'config',
      status: 'fail',
      messageCode: 'diagnose.configIncomplete'
    })
  } else {
    const auth = parseRelayAuthority(snapshotConfig.relayHost)
    if (!auth.ok) {
      items.push({
        id: 'config',
        status: 'fail',
        messageCode: 'diagnose.configInvalidHost'
      })
    } else {
      const loopback = isLoopbackHostname(auth.hostname)
      if (!loopback && Boolean(snapshotConfig.allowInsecureLoopback)) {
        items.push({
          id: 'config',
          status: 'warn',
          messageCode: 'diagnose.configInsecureIgnored'
        })
      } else {
        void loopback
        items.push({
          id: 'config',
          status: 'ok',
          messageCode: 'diagnose.configOk'
        })
      }
    }
  }

  const configOk = items[0]?.status === 'ok' || items[0]?.status === 'warn'
  let remoteVersion: string | undefined

  // 2) health
  if (!isCurrent()) return staleDiagnoseResult(checkedAt, items)
  if (!configOk || !snapshotConfig.relayHost) {
    items.push({
      id: 'health',
      status: 'skip',
      messageCode: 'diagnose.skipped'
    })
  } else {
    const controller = new AbortController()
    activeDiagnoseControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), DIAGNOSE_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    let resRef: Response | null = null
    try {
      const url = assertHealthUrl(
        healthUrlFor(snapshotConfig),
        Boolean(snapshotConfig.allowInsecureLoopback)
      )
      const fetchImpl = workerOptions.fetchImpl ?? globalThis.fetch
      const started = Date.now()
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal
      })
      resRef = res
      const latencyMs = Date.now() - started
      if (!isCurrent()) {
        await disposeResponseAndAbort(res, controller)
        return staleDiagnoseResult(checkedAt, items)
      }
      if (res.status >= 300 && res.status < 400) {
        await disposeResponseAndAbort(res, controller)
        items.push({
          id: 'health',
          status: 'fail',
          messageCode: 'diagnose.healthRedirect',
          messageParams: { status: res.status },
          latencyMs
        })
      } else if (!res.ok) {
        await disposeResponseAndAbort(res, controller)
        items.push({
          id: 'health',
          status: 'fail',
          messageCode: 'diagnose.healthHttp',
          messageParams: { status: res.status },
          latencyMs
        })
      } else {
        const bodyRead = await readResponseTextBounded(
          res,
          DIAGNOSE_MAX_BODY_BYTES,
          controller,
          isCurrent
        )
        if (!isCurrent()) {
          return staleDiagnoseResult(checkedAt, items)
        }
        if (!bodyRead.ok) {
          items.push({
            id: 'health',
            status: 'fail',
            messageCode:
              bodyRead.reason === 'too_large' ? 'diagnose.healthTooLarge' : 'diagnose.skipped',
            latencyMs
          })
        } else {
          let version: string | undefined
          try {
            const parsed = JSON.parse(bodyRead.text) as { version?: unknown }
            if (typeof parsed.version === 'string') version = parsed.version
          } catch {
            // ignore parse — connectivity still ok
          }
          remoteVersion = version
          const cmp =
            version != null ? compareVersions(version, MIN_COMPAT_SERVER_VERSION) : null
          if (cmp != null && cmp < 0) {
            items.push({
              id: 'health',
              status: 'warn',
              messageCode: 'diagnose.healthVersionLow',
              messageParams: { remote: version!, local: PLUGIN_VERSION },
              latencyMs,
              remoteVersion: version
            })
          } else if (version) {
            items.push({
              id: 'health',
              status: 'ok',
              messageCode: 'diagnose.healthOk',
              messageParams: { remote: version, local: PLUGIN_VERSION },
              latencyMs,
              remoteVersion: version
            })
          } else {
            items.push({
              id: 'health',
              status: 'ok',
              messageCode: 'diagnose.healthOkNoVersion',
              latencyMs
            })
          }
        }
      }
    } catch (err) {
      const wasAborted =
        controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
      await disposeResponseAndAbort(resRef, controller)
      if (!isCurrent()) {
        return staleDiagnoseResult(checkedAt, items)
      }
      const raw = err instanceof Error ? err.message : String(err)
      const detail = redactSecrets(raw, [snapshotToken]).replace(/\s+/g, ' ').trim()
      items.push({
        id: 'health',
        status: 'fail',
        messageCode: wasAborted ? 'diagnose.healthTimeout' : 'diagnose.healthNetwork',
        ...(detail ? { detail } : {})
      })
    } finally {
      clearTimeout(timer)
      activeDiagnoseControllers.delete(controller)
    }
  }

  // 3) auth (/api/servers)
  if (!isCurrent()) return staleDiagnoseResult(checkedAt, items)
  if (!configOk || !snapshotToken || !snapshotConfig.relayHost) {
    items.push({
      id: 'auth',
      status: 'skip',
      messageCode: 'diagnose.skipped'
    })
  } else {
    const controller = new AbortController()
    activeDiagnoseControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), DIAGNOSE_TIMEOUT_MS)
    if (typeof timer.unref === 'function') timer.unref()
    let resRef: Response | null = null
    try {
      const url = assertFleetApiUrl(
        fleetApiUrlFor(snapshotConfig),
        Boolean(snapshotConfig.allowInsecureLoopback)
      )
      const fetchImpl = workerOptions.fetchImpl ?? globalThis.fetch
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${snapshotToken}`,
          Accept: 'application/json'
        },
        redirect: 'manual',
        signal: controller.signal
      })
      resRef = res
      await disposeResponseAndAbort(res, controller)
      if (!isCurrent()) {
        return staleDiagnoseResult(checkedAt, items)
      }
      if (res.status === 200) {
        items.push({ id: 'auth', status: 'ok', messageCode: 'diagnose.authOk' })
      } else if (res.status === 401 || res.status === 403) {
        items.push({
          id: 'auth',
          status: 'fail',
          messageCode: 'diagnose.authUnauthorized',
          messageParams: { status: res.status }
        })
      } else if (res.status === 404) {
        items.push({
          id: 'auth',
          status: 'warn',
          messageCode: 'diagnose.authLegacy',
          messageParams: { status: 404 }
        })
      } else if (res.status >= 300 && res.status < 400) {
        items.push({
          id: 'auth',
          status: 'fail',
          messageCode: 'diagnose.authRedirect',
          messageParams: { status: res.status }
        })
      } else {
        items.push({
          id: 'auth',
          status: 'fail',
          messageCode: 'diagnose.authHttp',
          messageParams: { status: res.status }
        })
      }
    } catch (err) {
      const wasAborted =
        controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
      await disposeResponseAndAbort(resRef, controller)
      if (!isCurrent()) {
        return staleDiagnoseResult(checkedAt, items)
      }
      const raw = err instanceof Error ? err.message : String(err)
      const detail = redactSecrets(raw, [snapshotToken]).replace(/\s+/g, ' ').trim()
      items.push({
        id: 'auth',
        status: 'fail',
        messageCode: wasAborted ? 'diagnose.authTimeout' : 'diagnose.authNetwork',
        ...(detail ? { detail } : {})
      })
    } finally {
      clearTimeout(timer)
      activeDiagnoseControllers.delete(controller)
    }
  }

  // 4) localOrca TCP probe
  if (!isCurrent()) return staleDiagnoseResult(checkedAt, items)
  const port = snapshotConfig.localOrcaPort
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    items.push({
      id: 'localOrca',
      status: 'fail',
      messageCode: 'diagnose.localPortInvalid'
    })
  } else {
    const probe = await probeLocalOrcaPort(port)
    if (!isCurrent()) {
      return staleDiagnoseResult(checkedAt, items)
    }
    if (probe.ok) {
      items.push({
        id: 'localOrca',
        status: 'ok',
        messageCode: 'diagnose.localOk',
        messageParams: { port }
      })
    } else {
      items.push({
        id: 'localOrca',
        status: 'warn',
        messageCode: 'diagnose.localUnreachable',
        messageParams: { port },
        ...(probe.detail ? { detail: probe.detail } : {})
      })
    }
  }

  if (!isCurrent()) return staleDiagnoseResult(checkedAt, items)
  const ok = items.every((it) => it.status === 'ok' || it.status === 'skip' || it.status === 'warn')
  void remoteVersion
  return { ok, checkedAt, items, pluginVersion: PLUGIN_VERSION }
}

async function fetchFleetSnapshot(gen: number): Promise<FleetResult> {
  const reqSeq = ++fleetReqSeq
  const cfgGen = fleetConfigGen
  const now = Date.now()
  const snapshotConfig = { ...config }
  const snapshotToken = token

  // Abort older in-flight fleet requests so superseded sockets are reclaimed promptly.
  abortActiveFleetRequests()

  const isCurrent = (): boolean =>
    !disposed && gen === activationGen && cfgGen === fleetConfigGen && reqSeq === fleetReqSeq

  const staleResult = (fetchedAt = Date.now()): FleetErrorResult =>
    makeFleetError('fleet.errSuperseded', { fetchedAt, stale: true })

  const commit = (result: FleetResult): FleetResult => {
    if (!isCurrent()) {
      return staleResult(result.fetchedAt)
    }
    lastFleet = result
    publish(currentState())
    updates?.invalidate()
    return localizeFleetResult(result, activeLocale())
  }

  if (!snapshotConfig.relayHost) {
    return commit(makeFleetError('fleet.errMissingHost', { fetchedAt: now }))
  }
  if (!snapshotToken) {
    return commit(makeFleetError('fleet.errMissingToken', { fetchedAt: now }))
  }

  let url: string
  try {
    url = assertFleetApiUrl(
      fleetApiUrlFor(snapshotConfig),
      Boolean(snapshotConfig.allowInsecureLoopback)
    )
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const detail = redactSecrets(raw, [snapshotToken]).replace(/\s+/g, ' ').trim()
    return commit(
      makeFleetError('fleet.errInvalidUrl', {
        errorDetail: detail || undefined,
        fetchedAt: now
      })
    )
  }

  const fetchImpl = workerOptions.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return commit(makeFleetError('fleet.errNetwork', { fetchedAt: now }))
  }

  const controller = new AbortController()
  activeFleetControllers.add(controller)
  const timeoutMs = workerOptions.fleetTimeoutMs ?? FLEET_TIMEOUT_MS
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  let resRef: Response | null = null
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${snapshotToken}`,
        Accept: 'application/json'
      },
      redirect: 'manual',
      signal: controller.signal
    })
    resRef = res
    const fetchedAt = Date.now()

    if (!isCurrent()) {
      await disposeResponseAndAbort(res, controller)
      return staleResult(fetchedAt)
    }

    if (res.status === 404) {
      await disposeResponseAndAbort(res, controller)
      return commit(
        makeFleetError('fleet.upgradeBody', {
          fetchedAt,
          serverUpgradeRequired: true,
          statusCode: 404
        })
      )
    }
    if (res.status === 401 || res.status === 403) {
      await disposeResponseAndAbort(res, controller)
      return commit(
        makeFleetError('fleet.errUnauthorized', {
          fetchedAt,
          statusCode: res.status
        })
      )
    }
    if (res.status === 405) {
      await disposeResponseAndAbort(res, controller)
      return commit(
        makeFleetError('fleet.errMethodNotAllowed', {
          fetchedAt,
          statusCode: 405
        })
      )
    }
    if (res.status >= 300 && res.status < 400) {
      await disposeResponseAndAbort(res, controller)
      return commit(
        makeFleetError('fleet.errRedirect', {
          errorParams: { status: res.status },
          fetchedAt,
          statusCode: res.status
        })
      )
    }
    if (!res.ok) {
      await disposeResponseAndAbort(res, controller)
      return commit(
        makeFleetError('fleet.errHttpStatus', {
          errorParams: { status: res.status },
          fetchedAt,
          statusCode: res.status
        })
      )
    }

    const bodyRead = await readResponseTextBounded(
      res,
      FLEET_MAX_BODY_BYTES,
      controller,
      isCurrent
    )
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'superseded' || !isCurrent()) {
        return staleResult(fetchedAt)
      }
      return commit(makeFleetError('fleet.errTooLarge', { fetchedAt }))
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyRead.text)
    } catch {
      return commit(makeFleetError('fleet.errInvalidResponse', { fetchedAt }))
    }

    const snapshot = parseFleetPayload(parsed, snapshotConfig.relayHost, fetchedAt)
    if (!snapshot) {
      return commit(makeFleetError('fleet.errInvalidResponse', { fetchedAt }))
    }
    return commit(snapshot)
  } catch (err) {
    const wasAborted =
      timedOut || controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')
    await disposeResponseAndAbort(resRef, controller)
    const fetchedAt = Date.now()
    if (!isCurrent()) {
      return staleResult(fetchedAt)
    }
    if (wasAborted) {
      return commit(makeFleetError('fleet.errTimeout', { fetchedAt }))
    }
    const raw = err instanceof Error ? err.message : String(err)
    const safe = redactSecrets(raw, [snapshotToken]).replace(/\s+/g, ' ').trim()
    return commit(
      makeFleetError('fleet.errNetwork', {
        errorDetail: safe || undefined,
        fetchedAt
      })
    )
  } finally {
    clearTimeout(timer)
    activeFleetControllers.delete(controller)
  }
}

// Serialize configuration, credential migration and deletion across activation boundaries.
// A rejected request must still allow later writes (in particular, clearToken) to run.
let configWrites = Promise.resolve()
function enqueueConfigWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = configWrites.then(write)
  configWrites = result.then(() => {}, () => {})
  return result
}

function readCredential(raw: string | null, target: string | null): string {
  if (!raw || !target) return ''
  try {
    const record = JSON.parse(raw)
    if (record?.target === target && validateToken(record.token)) return record.token
  } catch {
    // Malformed records never authorize a connection.
  }
  return ''
}

async function loadPersistedSnapshot(orca: OrcaWorkerApi, gen: number): Promise<{
  config: RelayConfig
  token: string
}> {
  const suggested = suggestServerId(hostname())
  const stored = await orca.storage.get(STORAGE_KEYS.config)
  const saved = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  let nextConfig = normalizeConfig(saved as Partial<RelayConfig>, suggested)
  const storedMode = saved.allowInsecureLoopback
  const storedTarget = storedMode === undefined || typeof storedMode === 'boolean'
    ? relayTarget(nextConfig) : null
  let settingsRead = false
  try {
    const settings = await orca.settings.get()
    settingsRead = settings.relayHost === undefined || typeof settings.relayHost === 'string'
    const patch: Partial<RelayConfig> = {}
    if (typeof settings.relayHost === 'string' && settings.relayHost.trim()) {
      patch.relayHost = settings.relayHost.trim()
    }
    if (typeof settings.serverId === 'string' && settings.serverId.trim()) {
      patch.serverId = settings.serverId.trim()
    }
    if (typeof settings.localOrcaPort === 'number') {
      patch.localOrcaPort = settings.localOrcaPort
    }
    if (typeof settings.autoConnect === 'boolean') {
      patch.autoConnect = settings.autoConnect
    }
    if (Object.keys(patch).length > 0) {
      nextConfig = normalizeConfig({ ...nextConfig, ...patch }, nextConfig.serverId)
    }
  } catch {
    // settings may be unavailable
  }

  const target = relayTarget(nextConfig)
  const raw = await orca.secrets.get(SECRET_KEYS.credential)
  const legacy = await orca.secrets.get(SECRET_KEYS.legacyToken)
  let savedToken = readCredential(raw, target)
  if (validateToken(legacy) && !disposed && gen === activationGen) {
    // Only storage records the previous transport mode. A settings-only target,
    // conflicting authorities, or an existing credential cannot claim a legacy token.
    await enqueueConfigWrite(async () => {
      if (raw == null && settingsRead && storedTarget && storedTarget === target) {
        await orca.secrets.set(SECRET_KEYS.credential, JSON.stringify({ target, token: legacy }))
        savedToken = legacy
      }
      // Retire ambiguous secrets too, before a later save can make them look trustworthy.
      try {
        await orca.secrets.delete(SECRET_KEYS.legacyToken)
      } catch {
        await orca.secrets.set(SECRET_KEYS.legacyToken, '{}')
      }
    }).catch(() => {
      throw new Error(t(activeLocale(nextConfig), 'worker.saveFailed'))
    })
  }
  return { config: nextConfig, token: savedToken }
}

/** The secret is the final write. An interrupted save can never authorize a different target. */
async function persistConfig(orca: OrcaWorkerApi, next: RelayConfig, saveSettings: boolean, credential?: string) {
  const undo: Array<() => Promise<void>> = []
  try {
    if (saveSettings) {
      const previous = await orca.storage.get(STORAGE_KEYS.config)
      const settings = await orca.settings.get()
      await orca.storage.set(STORAGE_KEYS.config, next)
      undo.push(() => previous == null
        ? orca.storage.delete(STORAGE_KEYS.config)
        : orca.storage.set(STORAGE_KEYS.config, previous))
      for (const key of ['relayHost', 'serverId', 'localOrcaPort', 'autoConnect'] as const) {
        const value = settings[key] ?? config[key]
        if (settings[key] === next[key]) continue
        await orca.settings.set(key, next[key])
        undo.push(() => orca.settings.set(key, value))
      }
    }
    if (credential) {
      const target = relayTarget(next)
      await orca.secrets.set(SECRET_KEYS.credential, JSON.stringify({ target, token: credential }))
    } else if (credential === '') {
      await orca.secrets.delete(SECRET_KEYS.credential)
    }
  } catch {
    let restored = true
    for (const rollback of undo.reverse()) {
      try {
        await rollback()
      } catch {
        restored = false
      }
    }
    // Storage errors may include the rejected payload. Only expose fixed messages.
    throw new Error(t(activeLocale(), restored ? 'worker.saveFailed' : 'worker.rollbackFailed'))
  }
}

/** Exact argv for Orca 1.4.295: Desktop = `pair --json`, Mobile = `pair --mobile --json`. */
export function orcaPairArgs(platform: 'desktop' | 'mobile'): string[] {
  return platform === 'mobile' ? ['pair', '--mobile', '--json'] : ['pair', '--json']
}

function executableNames(): string[] {
  // Never hand .cmd/.bat to execFile({ shell: false }): Node 22+/24 rejects them with EINVAL.
  return platform() === 'win32' ? ['orca.exe'] : ['orca']
}

function isCmdShim(candidate: string): boolean {
  return /\.(cmd|bat)$/i.test(candidate)
}

/** Absolute, regular, executable file. Rejects directories, relative paths, and Windows shims. */
export function isTrustedOrcaCliPath(
  candidate: string,
  plat: NodeJS.Platform = platform()
): boolean {
  if (typeof candidate !== 'string' || !candidate.trim()) return false
  if (!isAbsolute(candidate)) return false
  if (isCmdShim(candidate)) return false
  if (plat === 'win32' && !/\.exe$/i.test(candidate)) return false
  try {
    const st = statSync(candidate)
    if (!st.isFile()) return false
    if (plat !== 'win32') accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function firstTrusted(paths: readonly string[]): string | null {
  for (const candidate of paths) {
    if (!candidate) continue
    if (isTrustedOrcaCliPath(candidate)) return candidate
  }
  return null
}

function searchPathForOrca(pathValue: string | undefined): string | null {
  if (!pathValue) return null
  const names = executableNames()
  const hits: string[] = []
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue
    for (const name of names) hits.push(join(dir, name))
  }
  return firstTrusted(hits)
}

function macCliFallbacks(): string[] {
  const home = homedir()
  const out = [
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
    join(home, 'Library/Application Support/orca/cli/bin/orca')
  ]
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (typeof resources === 'string' && resources) {
    out.push(join(resources, 'bin/orca'))
  }
  return out
}

/**
 * Resolve the Orca CLI: `ORCA_CLI_COMMAND` first, then PATH (`orca` / `orca.exe`),
 * then common macOS/Windows install locations. Never uses a shell and never
 * execFile's `.cmd` / `.bat` shims.
 */
export function resolveOrcaCliCommand(env: NodeJS.ProcessEnv = process.env): string {
  const override = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : ''
  if (override) {
    if (!isTrustedOrcaCliPath(override)) {
      throw new Error('ORCA_CLI_COMMAND is not a trusted executable')
    }
    return override
  }

  const fromPath = searchPathForOrca(env.PATH ?? env.Path)
  if (fromPath) return fromPath

  if (platform() === 'darwin') {
    const fallback = firstTrusted(macCliFallbacks())
    if (fallback) return fallback
  }
  if (platform() === 'win32') {
    const home = homedir()
    const winPaths: string[] = []
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (typeof resources === 'string' && resources) {
      winPaths.push(join(resources, 'bin/orca.exe'))
    }
    winPaths.push(join(home, 'AppData/Local/orca/cli/bin/orca.exe'))
    const winHit = firstTrusted(winPaths)
    if (winHit) return winHit
  }
  throw new Error('orca CLI executable was not found')
}

/** Run `orca` with argv; returns stdout even when the CLI exits non-zero with JSON on stdout. */
export async function runOrcaCli(
  args: readonly string[],
  opts?: { timeout?: number; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  const cli = resolveOrcaCliCommand()
  try {
    const { stdout, stderr } = await execFileAsync(cli, [...args], {
      encoding: 'utf8',
      timeout: opts?.timeout ?? CLI_TIMEOUT_MS,
      maxBuffer: opts?.maxBuffer ?? CLI_MAX_BUFFER,
      shell: false
    })
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string }
    if (typeof e.stdout === 'string') {
      return { stdout: e.stdout, stderr: String(e.stderr ?? '') }
    }
    throw err
  }
}

function activeRunOrcaCli(): RunOrcaCli {
  return workerOptions.runOrcaCli ?? runOrcaCli
}

async function runOrcaPair(platform: 'desktop' | 'mobile'): Promise<string> {
  const args = orcaPairArgs(platform)
  const { stdout } = workerOptions.runOrcaCli
    ? await workerOptions.runOrcaCli(args)
    : await runOrcaCli(args, { timeout: 15_000, maxBuffer: 1024 * 1024 })
  const parsed = JSON.parse(stdout) as { result?: { pairingUrl?: string }; pairingUrl?: string }
  const url = parsed.result?.pairingUrl ?? parsed.pairingUrl
  if (typeof url !== 'string' || !url) {
    throw new Error('orca pair did not return pairingUrl')
  }
  return url
}

function commandStatusText(): string {
  const state = currentState()
  return statusLabel(state.status, activeLocale(state.config))
}

type PluginListEntry = { pluginKey?: unknown; status?: unknown }

export function pickOrcaTunnelPluginKey(plugins: PluginListEntry[]): string | null {
  const found = new Map<string, PluginListEntry>()
  for (const entry of plugins) {
    if (typeof entry.pluginKey !== 'string') continue
    if (!(ALLOWED_PLUGIN_KEYS as readonly string[]).includes(entry.pluginKey)) continue
    if (!found.has(entry.pluginKey)) found.set(entry.pluginKey, entry)
  }
  const present = ALLOWED_PLUGIN_KEYS.filter((key) => found.has(key))
  if (present.length === 0) return null
  const running = present.filter((key) => found.get(key)?.status === 'running')
  return (running.length > 0 ? running : present)[0] ?? null
}

async function resolvePluginKey(
  runCli: RunOrcaCli
): Promise<{ key: string; cacheable: boolean }> {
  if (cachedPluginKey) return { key: cachedPluginKey, cacheable: true }
  try {
    const { stdout } = await runCli(['plugin', 'list', '--json'])
    const parsed = JSON.parse(stdout) as {
      ok?: unknown
      result?: { plugins?: PluginListEntry[] }
      plugins?: PluginListEntry[]
    }
    if (parsed?.ok === false) {
      return { key: DEFAULT_PLUGIN_KEY, cacheable: false }
    }
    const plugins = parsed.result?.plugins ?? parsed.plugins
    if (!Array.isArray(plugins)) {
      return { key: DEFAULT_PLUGIN_KEY, cacheable: false }
    }
    const key = pickOrcaTunnelPluginKey(plugins)
    if (key) return { key, cacheable: true }
  } catch {
    // Transient list failure — fall back for this call without caching.
  }
  return { key: DEFAULT_PLUGIN_KEY, cacheable: false }
}

async function notifyStatusSafe(body: string): Promise<void> {
  if (!orcaRef) return
  try {
    await orcaRef.host.call('notifications.show', {
      title: 'Orca Tunnel',
      body
    })
  } catch {
    // notifications:show may be unavailable
  }
}

function recoverableOpenSummary(
  reason: string,
  opts?: { includeSessions?: boolean; workspaceNote?: boolean }
): string {
  const summary = formatStatusSummary(currentState(), opts)
  const redacted = redactSecrets(reason, [token]).replace(/\s+/g, ' ').trim()
  if (!redacted) return summary
  // Keep the reason short so the command result stays scannable.
  const short = redacted.length > 160 ? `${redacted.slice(0, 157)}...` : redacted
  return `${summary} — ${short}`
}

async function openStatusPanel(runCli: RunOrcaCli): Promise<string> {
  const resolved = await resolvePluginKey(runCli)
  const pluginKey = resolved.key
  let parsed: {
    ok?: unknown
    error?: { code?: unknown; message?: unknown }
  }
  try {
    const { stdout } = await runCli([
      'plugin',
      'open',
      pluginKey,
      '--panel',
      'orca-tunnel',
      '--json'
    ])
    parsed = JSON.parse(stdout) as typeof parsed
  } catch (err) {
    cachedPluginKey = null
    const msg = err instanceof Error ? err.message : String(err)
    const summary = recoverableOpenSummary(msg)
    await notifyStatusSafe(summary)
    return summary
  }

  if (parsed.ok === true) {
    cachedPluginKey = resolved.cacheable ? pluginKey : null
    return formatStatusSummary(currentState())
  }

  cachedPluginKey = null
  const code = typeof parsed.error?.code === 'string' ? parsed.error.code : ''

  if (code === 'no_workspace') {
    const summary = formatStatusSummary(currentState(), {
      includeSessions: true,
      workspaceNote: true
    })
    await notifyStatusSafe(summary)
    return summary
  }

  const raw =
    typeof parsed.error?.message === 'string' && parsed.error.message
      ? parsed.error.message
      : `plugin open failed${code ? ` (${code})` : ''}`
  const summary = recoverableOpenSummary(raw)
  await notifyStatusSafe(summary)
  return summary
}

let updates: ReturnType<typeof registerUpdates> | null = null
let stopping: Promise<void> | undefined

/** Activation-local lifecycle. Never route these writes through persistConfig or ensureBridge. */
function registerUpdates(orca: OrcaWorkerApi, gen: number, initial: UpdateStore) {
  let store = initial
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let flight: Promise<UpdateView> | undefined
  let writes = Promise.resolve()
  let errorCode: MessageKey | undefined
  let autoNotBefore = 0
  const active = () => !disposed && gen === activationGen
  const view = () => updateView(store, lastFleet, Date.now(), !!flight, errorCode)
  const invalidate = () => {
    if (active()) orca.panels.post('orcaTunnel.updatesChanged', {})
  }
  const persist = () => {
    const snapshot = store
    // Admission is fenced by active() in the handlers. Once accepted, even a queued
    // opt-out must reach storage before shutdown (and the next activation) completes.
    writes = writes.then(async () => {
      try {
        await orca.storage.set(STORAGE_KEYS.updates, snapshot)
      } catch {
        if (store === snapshot) {
          errorCode = 'updates.storageFailed'
          store = { ...store, checkUpdates: false }
          cancel()
          invalidate()
        }
      }
    })
    return writes
  }
  function cancel() {
    clearTimeout(timer)
    controller?.abort()
    controller = undefined
    flight = undefined
  }
  function schedule() {
    clearTimeout(timer)
    if (!active() || !store.checkUpdates || flight) return
    const delay = Math.max(nextCheckAt(store), autoNotBefore) - Date.now()
    if (delay <= 0) {
      void check(false)
      return
    }
    timer = setTimeout(schedule, Math.min(delay, UPDATE_TTL))
    timer.unref?.()
  }
  function check(manual: boolean): Promise<UpdateView> {
    if (flight) return flight
    if (!active() || (store.retryAt ?? 0) > Date.now()) return Promise.resolve(view())
    controller = new AbortController()
    const { signal } = controller
    errorCode = undefined
    flight = checkForUpdates(store, { manual, signal, fetch: workerOptions.fetchImpl })
      .then(async result => {
        if (!active() || signal.aborted) return
        // Preserve preferences changed during the network round trip.
        store = { ...result.store, checkUpdates: store.checkUpdates, ignoredVersion: store.ignoredVersion }
        errorCode = result.errorCode
        const latest = view()
        if (latest.source === 'github' && latest.latestVersion && store.ignoredVersion &&
            compareVersions(latest.latestVersion, store.ignoredVersion) === 1) {
          store.ignoredVersion = null
        }
        // A failed check has no checkedAt. Avoid silent retry loops in this activation;
        // successful responses use their own timestamps and manual checks bypass TTL.
        autoNotBefore = result.errorCode || store.retryAt ? Date.now() + UPDATE_TTL : 0
        await persist()
      })
      .finally(() => {
        if (!active() || signal.aborted) return
        controller = undefined
        flight = undefined
        invalidate()
        schedule()
      }).then(view)
    invalidate()
    return flight
  }
  orca.panels.handle('orcaTunnel.getUpdates', async () => view())
  orca.panels.handle('orcaTunnel.checkUpdates', () => check(true))
  orca.panels.handle('orcaTunnel.setUpdatePrefs', async input => {
    if (!active()) return view()
    const next = { ...store }
    if (input?.ignoredVersion === null) next.ignoredVersion = null
    else if (input?.ignoredVersion !== undefined) {
      const current = view()
      if (current.source !== 'github' || !current.versions.some(i => i.version === input.ignoredVersion) ||
          compareVersions(input.ignoredVersion, PLUGIN_VERSION) !== 1) {
        return { ...current, errorCode: 'updates.invalidVersion' as const }
      }
      next.ignoredVersion = input.ignoredVersion
    }
    if (typeof input?.checkUpdates === 'boolean') next.checkUpdates = input.checkUpdates
    if (input?.checkUpdates === false) cancel()
    if (errorCode === 'updates.storageFailed') errorCode = undefined
    store = next
    await persist()
    invalidate()
    schedule()
    return view()
  })
  schedule()
  return {
    invalidate,
    stop() {
      cancel()
      return writes
    }
  }
}

export default async function activate(
  orca: OrcaWorkerApi,
  options?: WorkerOptions
): Promise<void> {
  const gen = ++activationGen
  if (stopping) await stopping
  if (gen !== activationGen) return
  if (options) {
    workerOptions = { ...workerOptions, ...options }
  }
  const runCli = activeRunOrcaCli()
  orcaRef = orca
  disposed = false

  const [loaded, updateStore] = await Promise.all([
    loadPersistedSnapshot(orca, gen),
    orca.storage.get(STORAGE_KEYS.updates).then(raw => restoreUpdates(raw)).catch(() => restoreUpdates(null))
  ])
  // Fence: deactivate() during pending persistence must leave ZERO registrations / sockets.
  if (disposed || gen !== activationGen) return

  config = loaded.config
  token = loaded.token
  ensureBridge()
  publish(currentState())

  if (disposed || gen !== activationGen) return

  orca.commands.register('orca-tunnel.openPanel', async () => openStatusPanel(runCli))
  orca.commands.register('orca-tunnel.connect', async () => {
    await ensureBridge().connect()
    publish(currentState())
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.disconnect', async () => {
    await ensureBridge().disconnect()
    publish(currentState())
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.reconnect', async () => {
    await ensureBridge().reconnect()
    publish(currentState())
    return commandStatusText()
  })

  orca.panels.handle('orcaTunnel.getState', async () => currentState())
  updates = registerUpdates(orca, gen, updateStore)

  let credentialEpoch = 0
  function revokeCredential() {
    token = ''
    invalidateFleetState()
    invalidatePairingContext()
    bridge?.setToken('')
  }

  function save(input: Partial<RelayConfig> & { token?: string }, tokenOnly = false) {
    const { token: offered, ...patch } = input
    const draft = normalizeConfig({ ...config, ...patch }, config.serverId)
    const submittedTarget = relayTarget(draft)
    if (patch.relayHost && !draft.relayHost) {
      return Promise.reject(new Error(t(activeLocale(), 'fleet.errInvalidUrl')))
    }
    // Stop even if another write is still pending. Its completion cannot re-enable the bridge.
    const pause = !tokenOnly && offered === undefined && submittedTarget !== relayTarget(config)
    if (pause) {
      credentialEpoch++
      revokeCredential()
    }
    const epoch = credentialEpoch
    return enqueueConfigWrite(async () => {
      const previous = config
      const next = normalizeConfig({ ...previous, ...patch }, previous.serverId)
      const target = relayTarget(next)
      const changed = target !== relayTarget(previous)
      if (tokenOnly || offered !== undefined) {
        if (!validateToken(offered)) {
          throw Object.assign(new Error(t(activeLocale(), 'worker.invalidToken')), { code: 'invalid_params' })
        }
        if (!target || submittedTarget !== target) {
          throw new Error(t(activeLocale(), 'worker.configureFirst'))
        }
      }

      const credential = offered ?? (changed || pause ? '' : undefined)
      // A preceding queued save may itself have changed the target.
      if (changed && !offered && !pause) revokeCredential()
      try {
        await persistConfig(orca, next, !tokenOnly, credential)
      } catch (error) {
        if (credential === '') {
          // Roll back from the last durable pair, never from an earlier queued draft.
          const saved = await orca.secrets.get(SECRET_KEYS.credential).catch(() => null)
          if (epoch === credentialEpoch && !disposed && gen === activationGen) {
            token = readCredential(saved, relayTarget(previous))
            bridge?.updateConfig(previous, token)
          }
        }
        throw error
      }

      config = next
      if (disposed || gen !== activationGen) return currentState()
      if (credential !== undefined && epoch === credentialEpoch) token = credential

      const identityChanged = next.relayHost !== previous.relayHost ||
        next.serverId !== previous.serverId || credential !== undefined
      if (identityChanged || next.localOrcaPort !== previous.localOrcaPort ||
          next.allowInsecureLoopback !== previous.allowInsecureLoopback) invalidateFleetState()
      if (identityChanged) invalidatePairingContext()
      ensureBridge().updateConfig(config, token)
      return currentState()
    })
  }

  orca.panels.handle('orcaTunnel.saveConfig', input => save(input ?? {}))
  orca.panels.handle('orcaTunnel.setToken', ({ token }) => save({ token }, true))

  orca.panels.handle('orcaTunnel.clearToken', () => {
    credentialEpoch++
    revokeCredential()
    return enqueueConfigWrite(async () => {
      try {
        await orca.secrets.delete(SECRET_KEYS.credential)
      } catch {
        // If deletion alone is unavailable, prevent auto-connect on the next activation too.
        await orca.secrets.set(SECRET_KEYS.credential, '{}').catch(() => {})
        throw new Error(t(activeLocale(), 'worker.clearFailed'))
      }
      return currentState()
    })
  })

  orca.panels.handle('orcaTunnel.connect', async () => {
    await ensureBridge().connect()
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.disconnect', async () => {
    await ensureBridge().disconnect()
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.reconnect', async () => {
    await ensureBridge().reconnect()
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.ping', async () => {
    await ensureBridge().ping(3000)
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.generatePairing', async (input) => {
    const locale = activeLocale()
    const mode: PairingMode = input?.platform === 'mobile' ? 'mobile' : 'desktop'
    if (!config.relayHost || !config.serverId) {
      return {
        ok: false as const,
        error: t(locale, 'worker.configureFirst'),
        errorCode: 'worker.configureFirst' as const
      }
    }
    const req = beginPairingRequest()
    try {
      const pairingUrl = await runOrcaPair(mode)
      if (!isPairingRequestCurrent(req)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errCliFailed'),
          errorCode: 'pairing.errCliFailed' as const
        }
      }
      const rewritten = rewritePairingEndpoint(pairingUrl, req.relayHost, req.serverId)
      if (!rewritten.ok) {
        return {
          ok: false as const,
          error:
            formatLocalizedError(
              locale,
              rewritten.errorCode,
              rewritten.errorParams,
              rewritten.error,
              rewritten.errorDetail
            ) ?? rewritten.error,
          ...(rewritten.errorCode ? { errorCode: rewritten.errorCode } : {}),
          ...(rewritten.errorParams ? { errorParams: rewritten.errorParams } : {}),
          ...(rewritten.errorDetail ? { errorDetail: rewritten.errorDetail } : {})
        }
      }
      if (!isPairingRequestCurrent(req)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errCliFailed'),
          errorCode: 'pairing.errCliFailed' as const
        }
      }
      if (pairingUrlTooLong(rewritten.pairingUrl)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errTooLong', {
            length: rewritten.pairingUrl.length,
            max: PAIRING_URL_DISPLAY_MAX
          }),
          errorCode: 'pairing.errTooLong' as const,
          errorParams: { length: rewritten.pairingUrl.length, max: PAIRING_URL_DISPLAY_MAX }
        }
      }
      if (!isPairingRequestCurrent(req)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errCliFailed'),
          errorCode: 'pairing.errCliFailed' as const
        }
      }
      if (mode === 'mobile') {
        return attachMobileQr(rewritten.pairingUrl, rewritten.endpoint, 'mobile')
      }
      return rememberDesktopPairing(rewritten.pairingUrl, rewritten.endpoint)
    } catch (err) {
      if (!isPairingRequestCurrent(req)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errCliFailed'),
          errorCode: 'pairing.errCliFailed' as const
        }
      }
      const detail = redactSecrets(err instanceof Error ? err.message : String(err), [token])
        .replace(/\s+/g, ' ')
        .trim()
      return {
        ok: false as const,
        error:
          formatLocalizedError(locale, 'pairing.errCliFailed', null, null, detail) ??
          t(locale, 'pairing.errCliFailed'),
        errorCode: 'pairing.errCliFailed' as const,
        ...(detail ? { errorDetail: detail } : {})
      }
    }
  })

  orca.panels.handle('orcaTunnel.rewritePairing', async ({ pairing }) => {
    const locale = activeLocale()
    if (!config.relayHost || !config.serverId) {
      return {
        ok: false as const,
        error: t(locale, 'worker.configureFirst'),
        errorCode: 'worker.configureFirst' as const
      }
    }
    if (typeof pairing !== 'string' || pairing.length > PAIRING_URL_DISPLAY_MAX) {
      const length = typeof pairing === 'string' ? pairing.length : 0
      return {
        ok: false as const,
        error: t(locale, 'pairing.errTooLong', {
          length,
          max: PAIRING_URL_DISPLAY_MAX
        }),
        errorCode: 'pairing.errTooLong' as const,
        errorParams: { length, max: PAIRING_URL_DISPLAY_MAX }
      }
    }
    const req = beginPairingRequest()
    const rewritten = rewritePairingEndpoint(pairing, req.relayHost, req.serverId)
    if (!rewritten.ok) {
      return {
        ok: false as const,
        error:
          formatLocalizedError(
            locale,
            rewritten.errorCode,
            rewritten.errorParams,
            rewritten.error,
            rewritten.errorDetail
          ) ?? rewritten.error,
        ...(rewritten.errorCode ? { errorCode: rewritten.errorCode } : {}),
        ...(rewritten.errorParams ? { errorParams: rewritten.errorParams } : {}),
        ...(rewritten.errorDetail ? { errorDetail: rewritten.errorDetail } : {})
      }
    }
    if (!isPairingRequestCurrent(req)) {
      return {
        ok: false as const,
        error: t(locale, 'pairing.errCliFailed'),
        errorCode: 'pairing.errCliFailed' as const
      }
    }
    if (pairingUrlTooLong(rewritten.pairingUrl) || pairing.length > PAIRING_URL_DISPLAY_MAX) {
      return {
        ok: false as const,
        error: t(locale, 'pairing.errTooLong', {
          length: Math.max(rewritten.pairingUrl.length, pairing.length),
          max: PAIRING_URL_DISPLAY_MAX
        }),
        errorCode: 'pairing.errTooLong' as const,
        errorParams: {
          length: Math.max(rewritten.pairingUrl.length, pairing.length),
          max: PAIRING_URL_DISPLAY_MAX
        }
      }
    }
    if (!isPairingRequestCurrent(req)) {
      return {
        ok: false as const,
        error: t(locale, 'pairing.errCliFailed'),
        errorCode: 'pairing.errCliFailed' as const
      }
    }
    const writeQr = rewritten.payload.scope !== 'runtime'
    if (!writeQr) {
      return rememberDesktopPairing(rewritten.pairingUrl, rewritten.endpoint)
    }
    return attachMobileQr(rewritten.pairingUrl, rewritten.endpoint, 'mobile')
  })

  orca.panels.handle('orcaTunnel.clearLogs', async () => {
    ensureBridge().clearLogs()
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.fetchFleet', async () => fetchFleetSnapshot(gen))

  orca.panels.handle('orcaTunnel.diagnose', async () => runDiagnose(gen))

  orca.panels.handle('orcaTunnel.prepareQr', async (input) => {
    const text = typeof input?.text === 'string' ? input.text : ''
    if (text.length > PAIRING_URL_DISPLAY_MAX) {
      return { ok: false as const, errorCode: 'pairing.errTooLong' as const }
    }
    return prepareQrMemory(text)
  })

  orca.panels.handle('orcaTunnel.getLatestPairing', async () => {
    return { ok: true as const, pairing: snapshotLatestPairing() }
  })

  orca.panels.handle('orcaTunnel.clearLatestPairing', async () => {
    // Cancel in-flight pair requests without bumping the panel-visible pairingEpoch.
    cancelPairingRequests()
    return { ok: true as const, pairing: null }
  })

  // Fenced autoConnect: deactivate during activation must not spawn a bridge afterwards.
  if (config.autoConnect && token && config.relayHost) {
    queueMicrotask(() => {
      if (disposed || gen !== activationGen) return
      void ensureBridge()
        .connect()
        .then(() => {
          if (disposed || gen !== activationGen) return
          publish(currentState())
        })
        .catch(() => {
          /* logged via bridge */
        })
    })
  }
}

export function deactivate(): Promise<void> {
  // Fence even a new activation still waiting for the previous stop to drain.
  activationGen++
  disposed = true
  workerOptions = {}
  return stopping ??= stopWorker().finally(() => { stopping = undefined })
}

async function stopWorker(): Promise<void> {
  invalidatePairingContext()
  token = ''
  const pendingWrites = updates?.stop()
  updates = null
  invalidateFleetState()
  try {
    if (bridge) {
      await bridge.dispose()
      bridge = null
    }
    orcaRef = null
    lastState = null
    cachedPluginKey = null
  } finally {
    await Promise.all([pendingWrites, configWrites])
  }
}
