/**
 * Orca trusted-worker entry: secrets, storage, settings, status bar, commands, RPCs.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { dirname, join, resolve as resolvePath, sep as pathSep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { BridgeClient } from './bridge-client.ts'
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
  type RelayConfig,
  type UpdateView
} from './protocol.ts'
import { encodeQr } from './qr.ts'
import {
  checkForUpdates, nextCheckAt, restoreUpdates, UPDATE_TTL, updateView, type UpdateStore
} from './update-checker.ts'
import { validateServerId, validateToken } from './wire.mjs'

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const QR_ASSET_REL = 'assets/qr-latest.svg'
const QR_ASSET_ABS = join(PLUGIN_ROOT, QR_ASSET_REL)
let qrWriteGen = 0
let qrOpChain: Promise<unknown> = Promise.resolve()
let qrSeq = 0

function beginQrRequest(): { gen: number; activation: number } {
  const gen = ++qrWriteGen
  return { gen, activation: activationGen }
}

function isQrRequestCurrent(gen: number, activation: number): boolean {
  return !disposed && gen === qrWriteGen && activation === activationGen
}

function enqueueQrOp<T>(op: () => Promise<T>): Promise<T> {
  const run = qrOpChain.then(op, op)
  qrOpChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function assertSafeQrDir(fs: typeof import('node:fs'), dir: string): void {
  // Refuse symlink assets dir and symlink ancestors within PLUGIN_ROOT only.
  // Do not walk above the plugin root (macOS /tmp → /private/tmp is a symlink).
  const root = resolvePath(PLUGIN_ROOT)
  let cur = resolvePath(dir)
  for (;;) {
    if (cur !== root && !cur.startsWith(root + pathSep)) return
    let st: import('node:fs').Stats
    try {
      st = fs.lstatSync(cur)
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : ''
      if (code === 'ENOENT') {
        const parent = dirname(cur)
        if (parent === cur || cur === root) return
        cur = parent
        continue
      }
      throw err
    }
    if (st.isSymbolicLink()) {
      const e = new Error('QR assets path must not be a symlink') as Error & { code?: string }
      e.code = 'ELOOP'
      throw e
    }
    if (cur === root) return
    const parent = dirname(cur)
    if (parent === cur) return
    cur = parent
  }
}

async function clearQrAssetLocked(
  gen: number,
  activation: number,
  opts?: { force?: boolean }
): Promise<void> {
  if (!opts?.force && !isQrRequestCurrent(gen, activation)) return
  const fs = await import('node:fs')
  if (!opts?.force && !isQrRequestCurrent(gen, activation)) return
  try {
    assertSafeQrDir(fs, dirname(QR_ASSET_ABS))
  } catch {
    return
  }
  try {
    const st = fs.lstatSync(QR_ASSET_ABS)
    if (st.isSymbolicLink()) {
      // Replace a destination symlink by unlinking the link itself only.
      fs.unlinkSync(QR_ASSET_ABS)
      return
    }
  } catch {
    // absent
    return
  }
  if (!opts?.force && !isQrRequestCurrent(gen, activation)) return
  try {
    fs.unlinkSync(QR_ASSET_ABS)
  } catch {
    // absent is fine
  }
}

async function clearQrAsset(): Promise<void> {
  const { gen, activation } = beginQrRequest()
  await enqueueQrOp(() => clearQrAssetLocked(gen, activation))
}

/**
 * Secure QR asset write: 0700 dir (non-symlink), exclusive temp (0600, wx),
 * atomic rename over target (no pre-unlink). Soft-fails on write errors.
 */
async function prepareQrAsset(
  text: string,
  opts?: { write?: boolean; gen?: number; activation?: number }
): Promise<import('./protocol.ts').PrepareQrResult> {
  const captured =
    opts?.gen != null && opts?.activation != null
      ? { gen: opts.gen, activation: opts.activation }
      : beginQrRequest()
  const { gen, activation } = captured

  return enqueueQrOp(async () => {
    const encoded = encodeQr(typeof text === 'string' ? text : '')
    if (!isQrRequestCurrent(gen, activation)) {
      return { ok: false, errorCode: 'qr.errEmpty' as const }
    }
    if (!encoded.ok) {
      await clearQrAssetLocked(gen, activation)
      return {
        ok: false,
        errorCode: encoded.errorCode,
        maxBytes: encoded.maxBytes,
        inputBytes: encoded.inputBytes
      }
    }
    if (opts?.write === false) {
      await clearQrAssetLocked(gen, activation)
      return {
        ok: true,
        src: QR_ASSET_REL,
        version: encoded.version,
        size: encoded.size
      }
    }

    const fs = await import('node:fs')
    const path = await import('node:path')
    if (!isQrRequestCurrent(gen, activation)) {
      return { ok: false, errorCode: 'qr.errEmpty' as const }
    }
    const dir = path.dirname(QR_ASSET_ABS)
    let tmp: string | null = null
    try {
      assertSafeQrDir(fs, dir)
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
      assertSafeQrDir(fs, dir)
      try {
        fs.chmodSync(dir, 0o700)
      } catch {
        // ignore chmod failures on existing dirs we own
      }
      if (!isQrRequestCurrent(gen, activation)) {
        return { ok: false, errorCode: 'qr.errEmpty' as const }
      }
      tmp = path.join(dir, `.qr-${process.pid}-${++qrSeq}-${randomUUID()}.svg.tmp`)
      const fd = fs.openSync(tmp, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, encoded.svg, 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      if (!isQrRequestCurrent(gen, activation)) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          // ignore
        }
        return { ok: false, errorCode: 'qr.errEmpty' as const }
      }
      // Atomic replace: rename over destination without unlinking first.
      const fsp = await import('node:fs/promises')
      if (!isQrRequestCurrent(gen, activation)) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          // ignore
        }
        return { ok: false, errorCode: 'qr.errEmpty' as const }
      }
      await fsp.rename(tmp, QR_ASSET_ABS)
      tmp = null
      try {
        fs.chmodSync(QR_ASSET_ABS, 0o600)
      } catch {
        // ignore
      }
      if (!isQrRequestCurrent(gen, activation)) {
        // Superseded after rename: do not unlink the newer target; just fail.
        return { ok: false, errorCode: 'qr.errEmpty' as const }
      }
      return {
        ok: true,
        src: QR_ASSET_REL,
        version: encoded.version,
        size: encoded.size
      }
    } catch {
      if (tmp) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          // ignore
        }
      }
      // Drop any prior credential so a soft-failed rewrite cannot leave stale QR on disk.
      await clearQrAssetLocked(gen, activation)
      return { ok: false, errorCode: 'qr.errEmpty' as const }
    }
  })
}

const execFileAsync = promisify(execFile)

const DEFAULT_PLUGIN_KEY = 'local.orca-tunnel'
const CLI_TIMEOUT_MS = 10_000
const CLI_MAX_BUFFER = 2 * 1024 * 1024
const FLEET_TIMEOUT_MS = 8_000
const FLEET_MAX_BODY_BYTES = 1024 * 1024
const FLEET_MAX_SERVERS = 1000

export type RunOrcaCli = (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>
export type FetchLike = typeof globalThis.fetch

export type WorkerOptions = {
  /** Override for `orca` CLI invocations (unit tests). */
  runOrcaCli?: RunOrcaCli
  /** Override for HTTP fetch (unit tests). */
  fetchImpl?: FetchLike
  /** Override for /api/servers fetch timeout in ms (unit tests). */
  fleetTimeoutMs?: number
  /** Override for system locale auto-detection (unit tests). */
  systemLocale?: string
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
}

function withFleet(state: BridgeState): BridgeState {
  const locale = activeLocale(state.config)
  return localizeBridgeState(
    { ...state, fleet: lastFleet, configGen: diagnoseConfigGen },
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
  if (state.status === 'connected' && state.latencyMs != null) {
    return t(locale, 'statusBar.tooltipLatency', { label, ms: Math.round(state.latencyMs) })
  }
  return t(locale, 'statusBar.tooltip', { label })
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
      onStateChange: (state) => publish(state)
    })
  } else {
    bridge.updateConfig(config)
    bridge.setToken(token)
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
            version != null ? compareVersions(version, PLUGIN_VERSION) : null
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

async function loadPersistedSnapshot(orca: OrcaWorkerApi): Promise<{
  config: RelayConfig
  token: string
}> {
  const suggested = suggestServerId(hostname())
  let nextConfig = normalizeConfig({}, suggested)

  const stored = await orca.storage.get(STORAGE_KEYS.config)
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    nextConfig = normalizeConfig(stored as Partial<RelayConfig>, suggested)
  }

  try {
    const settings = await orca.settings.get()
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

  const secret = await orca.secrets.get(SECRET_KEYS.token)
  return {
    config: nextConfig,
    token: typeof secret === 'string' ? secret : ''
  }
}

async function persistConfig(orca: OrcaWorkerApi): Promise<void> {
  const toStore: RelayConfig = { ...config }
  await orca.storage.set(STORAGE_KEYS.config, toStore)
  try {
    await orca.settings.set('relayHost', config.relayHost)
    await orca.settings.set('serverId', config.serverId)
    await orca.settings.set('localOrcaPort', config.localOrcaPort)
    await orca.settings.set('autoConnect', config.autoConnect)
  } catch {
    // ignore settings write failures in tests
  }
}

/** Exact argv for Orca 1.4.295: Desktop = `pair --json`, Mobile = `pair --mobile --json`. */
export function orcaPairArgs(platform: 'desktop' | 'mobile'): string[] {
  return platform === 'mobile' ? ['pair', '--mobile', '--json'] : ['pair', '--json']
}

/** Run `orca` with argv; returns stdout even when the CLI exits non-zero with JSON on stdout. */
export async function runOrcaCli(
  args: readonly string[],
  opts?: { timeout?: number; maxBuffer?: number }
): Promise<{ stdout: string; stderr: string }> {
  const cli = process.env.ORCA_CLI_COMMAND || 'orca'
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

function pickOrcaTunnelPluginKey(plugins: PluginListEntry[]): string | null {
  const matches = plugins.filter(
    (p) => typeof p.pluginKey === 'string' && p.pluginKey.endsWith('.orca-tunnel')
  )
  if (matches.length === 0) return null
  const running = matches.find((p) => p.status === 'running')
  const chosen = running ?? matches[0]
  return typeof chosen.pluginKey === 'string' ? chosen.pluginKey : null
}

async function resolvePluginKey(runCli: RunOrcaCli): Promise<string> {
  if (cachedPluginKey) return cachedPluginKey
  try {
    const { stdout } = await runCli(['plugin', 'list', '--json'])
    const parsed = JSON.parse(stdout) as {
      result?: { plugins?: PluginListEntry[] }
      plugins?: PluginListEntry[]
    }
    const plugins = parsed.result?.plugins ?? parsed.plugins ?? []
    const key = pickOrcaTunnelPluginKey(Array.isArray(plugins) ? plugins : [])
    // Only cache a real match; never permanently cache the local fallback.
    if (key) {
      cachedPluginKey = key
      return key
    }
  } catch {
    // Transient list failure — fall back for this call without caching.
  }
  return DEFAULT_PLUGIN_KEY
}

function isPluginNotFoundCode(code: string): boolean {
  return (
    code === 'plugin_not_found' ||
    code === 'unknown_plugin' ||
    code === 'not_found' ||
    /not[_-]?found|unknown[_-]?plugin/i.test(code)
  )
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
  const pluginKey = await resolvePluginKey(runCli)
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
    const msg = err instanceof Error ? err.message : String(err)
    const summary = recoverableOpenSummary(msg)
    await notifyStatusSafe(summary)
    return summary
  }

  if (parsed.ok === true) {
    return formatStatusSummary(currentState())
  }

  const code = typeof parsed.error?.code === 'string' ? parsed.error.code : ''
  if (isPluginNotFoundCode(code)) {
    cachedPluginKey = null
  }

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
    loadPersistedSnapshot(orca),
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
    const state = await ensureBridge().connect()
    publish(state)
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.disconnect', async () => {
    const state = await ensureBridge().disconnect()
    publish(state)
    return commandStatusText()
  })
  orca.commands.register('orca-tunnel.reconnect', async () => {
    const state = await ensureBridge().reconnect()
    publish(state)
    return commandStatusText()
  })

  orca.panels.handle('orcaTunnel.getState', async () => currentState())
  updates = registerUpdates(orca, gen, updateStore)

  orca.panels.handle('orcaTunnel.saveConfig', async (input) => {
    const prev = {
      relayHost: config.relayHost,
      serverId: config.serverId,
      localOrcaPort: config.localOrcaPort,
      allowInsecureLoopback: Boolean(config.allowInsecureLoopback)
    }
    config = normalizeConfig({ ...config, ...(input ?? {}) }, config.serverId)
    if (
      config.relayHost !== prev.relayHost ||
      config.serverId !== prev.serverId ||
      config.localOrcaPort !== prev.localOrcaPort ||
      Boolean(config.allowInsecureLoopback) !== prev.allowInsecureLoopback
    ) {
      invalidateFleetState()
    }
    await persistConfig(orca)
    ensureBridge().updateConfig(config)
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.setToken', async ({ token: next }) => {
    if (!validateToken(next)) {
      const err = new Error(t(activeLocale(), 'worker.invalidToken')) as Error & {
        code?: string
      }
      err.code = 'invalid_params'
      throw err
    }
    token = next
    invalidateFleetState()
    await orca.secrets.set(SECRET_KEYS.token, token)
    ensureBridge().setToken(token)
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.clearToken', async () => {
    token = ''
    invalidateFleetState()
    qrWriteGen++
    await clearQrAsset()
    await orca.secrets.delete(SECRET_KEYS.token)
    ensureBridge().setToken('')
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.connect', async () => {
    const state = await ensureBridge().connect()
    return publish(state)
  })

  orca.panels.handle('orcaTunnel.disconnect', async () => {
    const state = await ensureBridge().disconnect()
    return publish(state)
  })

  orca.panels.handle('orcaTunnel.reconnect', async () => {
    const state = await ensureBridge().reconnect()
    return publish(state)
  })

  orca.panels.handle('orcaTunnel.ping', async () => {
    ensureBridge().ping()
    // Give a brief moment for pong on a live connection
    await new Promise((r) => setTimeout(r, 50))
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.generatePairing', async (input) => {
    const locale = activeLocale()
    const platform = input?.platform === 'mobile' ? 'mobile' : 'desktop'
    if (!config.relayHost || !config.serverId) {
      return {
        ok: false as const,
        error: t(locale, 'worker.configureFirst'),
        errorCode: 'worker.configureFirst' as const
      }
    }
    const req = beginQrRequest()
    try {
      const pairingUrl = await runOrcaPair(platform)
      if (!isQrRequestCurrent(req.gen, req.activation)) {
        return {
          ok: false as const,
          error: t(locale, 'pairing.errCliFailed'),
          errorCode: 'pairing.errCliFailed' as const
        }
      }
      const rewritten = rewritePairingEndpoint(pairingUrl, config.relayHost, config.serverId)
      if (!rewritten.ok) {
        await prepareQrAsset('', { write: false, gen: req.gen, activation: req.activation })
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
      // Mobile pairing writes a QR asset; desktop clears any prior credential file.
      const qr = await prepareQrAsset(rewritten.pairingUrl, {
        write: platform === 'mobile',
        gen: req.gen,
        activation: req.activation
      })
      if (platform !== 'mobile') {
        return {
          ok: true as const,
          pairingUrl: rewritten.pairingUrl,
          endpoint: rewritten.endpoint
        }
      }
      if (qr.ok) {
        return {
          ok: true as const,
          pairingUrl: rewritten.pairingUrl,
          endpoint: rewritten.endpoint,
          qrAsset: qr.src,
          qrVersion: qr.version
        }
      }
      return {
        ok: true as const,
        pairingUrl: rewritten.pairingUrl,
        endpoint: rewritten.endpoint,
        qrErrorCode: qr.errorCode
      }
    } catch (err) {
      await prepareQrAsset('', { write: false, gen: req.gen, activation: req.activation })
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
    const req = beginQrRequest()
    const rewritten = rewritePairingEndpoint(pairing, config.relayHost, config.serverId)
    if (!rewritten.ok) {
      await prepareQrAsset('', { write: false, gen: req.gen, activation: req.activation })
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
    // Only mobile scope writes QR; runtime/desktop clears any prior asset.
    const writeQr = rewritten.payload.scope !== 'runtime'
    const qr = await prepareQrAsset(rewritten.pairingUrl, {
      write: writeQr,
      gen: req.gen,
      activation: req.activation
    })
    if (!writeQr) {
      return {
        ok: true as const,
        pairingUrl: rewritten.pairingUrl,
        endpoint: rewritten.endpoint
      }
    }
    if (qr.ok) {
      return {
        ok: true as const,
        pairingUrl: rewritten.pairingUrl,
        endpoint: rewritten.endpoint,
        qrAsset: qr.src,
        qrVersion: qr.version
      }
    }
    return {
      ok: true as const,
      pairingUrl: rewritten.pairingUrl,
      endpoint: rewritten.endpoint,
      qrErrorCode: qr.errorCode
    }
  })

  orca.panels.handle('orcaTunnel.clearLogs', async () => {
    ensureBridge().clearLogs()
    return publish(currentState())
  })

  orca.panels.handle('orcaTunnel.fetchFleet', async () => fetchFleetSnapshot(gen))

  orca.panels.handle('orcaTunnel.diagnose', async () => runDiagnose(gen))

  orca.panels.handle('orcaTunnel.prepareQr', async (input) => {
    const req = beginQrRequest()
    const text = typeof input?.text === 'string' ? input.text : ''
    return prepareQrAsset(text, {
      write: text.length > 0,
      gen: req.gen,
      activation: req.activation
    })
  })

  // Fenced autoConnect: deactivate during activation must not spawn a bridge afterwards.
  if (config.autoConnect && token && config.relayHost) {
    queueMicrotask(() => {
      if (disposed || gen !== activationGen) return
      void ensureBridge()
        .connect()
        .then((state) => {
          if (disposed || gen !== activationGen) return
          publish(state)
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
  const req = beginQrRequest()
  const pendingWrites = updates?.stop()
  updates = null
  invalidateFleetState()
  try {
    // Drain in-flight QR ops, then force-delete any credential file.
    await enqueueQrOp(async () => {
      await clearQrAssetLocked(req.gen, req.activation, { force: true })
    })
    if (bridge) {
      await bridge.dispose()
      bridge = null
    }
    orcaRef = null
    lastState = null
    cachedPluginKey = null
  } finally {
    await pendingWrites
  }
}
