/**
 * Reactive panel state, timers, and worker RPC actions.
 * Pure atoms — no React hooks/DOM, no direct network.
 * Live status pushes update status atoms ONLY and NEVER overwrite unsaved form drafts.
 * Every async callback, timer, and finally block is fenced to its originating mount lifecycle.
 */
import {
  atom,
  env,
  plugin,
  read,
  set,
  type PanelContext,
  type ReadonlyAtom
} from 'orca'
import {
  formatLocalizedError,
  resolveLocale,
  t,
  type ErrorParams,
  type Locale,
  type MessageKey
} from '../i18n.ts'
import {
  compareVersions,
  PAIRING_URL_DISPLAY_MAX,
  PLUGIN_VERSION,
  relayTarget,
  type BridgeState,
  type BridgeStatus,
  type DiagnoseResult,
  type FleetResult,
  type LogEntry,
  type QrRun,
  type RelayConfig,
  type UpdatePrefs,
  type UpdateView
} from '../protocol.ts'
import { redactSecrets } from '../pairing.ts'
import { countQrRunNodes, QR_NODE_BUDGET } from '../qr.ts'

export type PanelTab = 'overview' | 'pairing' | 'settings' | 'diagnostics'

const VALID_TABS: readonly PanelTab[] = ['overview', 'pairing', 'settings', 'diagnostics']

function isPanelTab(value: unknown): value is PanelTab {
  return typeof value === 'string' && (VALID_TABS as readonly string[]).includes(value)
}

export const FLEET_PAGE_SIZE = 20
export const LOGS_MAX_CHARS = 65_536
const MAX_RESYNC_FOLLOWUPS = 3

type MountGuard = {
  sig: AbortSignal
  gen: number
}

// Core panel & navigation atoms
export const loading = atom(true)
export const draftsInitialized = atom(false)
export const configLoaded = atom(false)
export const initialLoadFailed = atom(false)
export const retryingLoad = atom(false)
export const activeTab = atom<PanelTab>('overview')
const persistedTab = atom<string>('orcaTunnel.activeTab', '', { persist: 'plugin' })
let tabUserSelected = false

// Connection & telemetry atoms
export const status = atom<BridgeStatus>('stopped')
export const latencyMs = atom<number | null>(null)
export const connectedAt = atom<number | null>(null)
export const activeSessions = atom(0)
export const hasToken = atom(false)
export const lastError = atom<string | null>(null)
export const lastErrorCode = atom<MessageKey | null>(null)
export const lastErrorParams = atom<ErrorParams | null>(null)
export const lastErrorDetail = atom<string | null>(null)
export const clientEndpoint = atom<string | null>(null)
export const logEntries = atom<readonly LogEntry[]>([])
export const notice = atom<string | null>(null)
export const pinging = atom(false)

// Saved config & identity atoms
export const authenticated = atom<BridgeState['authenticated']>(null)
export const savedRelayHost = atom('')
export const savedServerId = atom('')
export const savedLocalOrcaPort = atom('6768')
export const savedAutoConnect = atom(false)
export const savedAllowInsecureLoopback = atom(false)
export const savedConfigGen = atom(0)
export const savedPairingEpoch = atom(0)
export const configuredLocale = atom<Locale | undefined>(undefined)

// Draft form atoms (isolated from live status broadcasts)
export const draftRelayHost = atom('')
export const draftServerId = atom('')
export const draftLocalOrcaPort = atom('6768')
export const draftAutoConnect = atom(false)
export const draftAllowInsecureLoopback = atom(false)
export const draftToken = atom('')
export const saving = atom(false)

// Fleet atoms
export const fleet = atom<FleetResult | null>(null)
export const fleetLoading = atom(false)
export const selectedEndpoint = atom('')
export const fleetAutoRefresh = atom(false)
export const fleetPage = atom(0)

// Updates atoms
export const updates = atom<UpdateView | null>(null)
export const updateError = atom<MessageKey | null>(null)
export const updatesOpen = atom(false)
export const selectedVersion = atom('')
export const managedNode = atom('')
export const confirmedDowngrade = atom('')

// Pairing atoms
export const pairingInput = atom('')
export const pairingOutput = atom('')
export const pairingQrRows = atom<QrRun[][] | null>(null)
export const pairingQrDim = atom(0)
export const pairingQrError = atom<MessageKey | null>(null)
export const pairingBusy = atom(false)
export const pairingManualOpen = atom(false)
export const pairingExpiresAt = atom<number | null>(null)

// Diagnose atoms
export const diagnoseLoading = atom(false)
export const diagnoseResult = atom<DiagnoseResult | null>(null)

// Lifecycle & strictly monotonic fencing state (never reset back to 0 across mounts)
let panelSignal: AbortSignal | null = null
let activeMountGen = 0
let panelVisibleAtom: ReadonlyAtom<boolean> | null = null
let statusPrimed = false
let stateCommitSeq = 0
let workerResetCommitSeq = 0
let restartPushSeq = 0
let writeOpSeq = 0
let resetDraftsSeq = 0
let resyncSeq = 0
let resyncActive = false
let resyncNeedsFollowUp = false
let retryLoadSeq = 0
let expiryPruneScheduled = false
let updateSeq = 0
let updateExpiry: ReturnType<typeof setTimeout> | undefined
let retryExpiry: ReturnType<typeof setTimeout> | undefined
let pairingOpSeq = 0
let pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined
/** Skip pairing-cache invalidation until the first getState/status snapshot. */
let pairingStatusPrimed = false
let fleetRequestSeq = 0
let fleetContextGen = 0
let fleetAutoTimer: ReturnType<typeof setInterval> | null = null
let diagnoseRequestSeq = 0
let diagnoseContextGen = 0
let logsRequestSeq = 0
let logsRevision = 0

function captureMount(): MountGuard | null {
  if (!panelSignal || panelSignal.aborted) return null
  return { sig: panelSignal, gen: activeMountGen }
}

function isMounted(mount: MountGuard | null): mount is MountGuard {
  return (
    mount !== null &&
    mount.sig === panelSignal &&
    mount.gen === activeMountGen &&
    !mount.sig.aborted
  )
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown }
  return e.name === 'AbortError' || e.code === 'aborted'
}

function reportRpcError(err: unknown, mount: MountGuard | null): void {
  if (!isMounted(mount) || isAbortError(err)) return
  const raw = err instanceof Error ? err.message : String(err)
  const cleaned = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  set(notice, cleaned || t(currentLocale(), 'action.requestFailed'))
}

export function observePanelVisibility(): void {
  if (panelVisibleAtom) read(panelVisibleAtom)
}

export function currentLocale(): Locale {
  return resolveLocale(read(configuredLocale), env.locale)
}

export function isPairingExpired(now = Date.now()): boolean {
  const exp = read(pairingExpiresAt)
  return exp != null && exp <= now
}

export function pruneExpiredPairing(opts?: { silent?: boolean }): boolean {
  const exp = read(pairingExpiresAt)
  if (exp != null && Date.now() >= exp) {
    clearPairingView({ clearManual: true, keepBusy: read(pairingBusy) })
    if (!opts?.silent) {
      set(notice, t(currentLocale(), 'notice.pairingExpired'))
    }
    return true
  }
  return false
}

/**
 * Schedules a single post-render microtask cleanup when a clock jump / visibility restore
 * detects an expired pairing during render (atoms cannot be written during render).
 */
export function scheduleExpiredPairingPrune(): void {
  if (expiryPruneScheduled) return
  const mount = captureMount()
  if (!mount) return
  expiryPruneScheduled = true
  queueMicrotask(() => {
    expiryPruneScheduled = false
    if (!isMounted(mount)) return
    pruneExpiredPairing()
  })
}

export function selectTab(next: PanelTab): void {
  tabUserSelected = true
  if (next === 'pairing') {
    pruneExpiredPairing()
  }
  set(activeTab, next)
  set(persistedTab, next)
}

export function statusTone(s: BridgeStatus): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (s) {
    case 'connected':
      return 'success'
    case 'starting':
      return 'accent'
    case 'reconnecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

export function formatLogsText(entries: readonly LogEntry[], locale: Locale): string {
  if (entries.length === 0) return ''
  const lines = entries
    .slice()
    .reverse()
    .map((e) => {
      const ts = new Date(e.at).toISOString().slice(11, 19)
      return redactSecrets(`[${ts}] ${e.level}: ${e.message}`)
    })
  const full = lines.join('\n')
  if (full.length <= LOGS_MAX_CHARS) return full

  const marker = t(locale, 'logs.truncated')
  const suffix = `\n${marker}`
  const budget = LOGS_MAX_CHARS - suffix.length
  if (budget <= 0) {
    return marker.slice(0, LOGS_MAX_CHARS)
  }

  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const sep = kept.length > 0 ? 1 : 0
    if (used + sep + line.length <= budget) {
      kept.push(line)
      used += sep + line.length
    } else {
      if (kept.length === 0) {
        kept.push(line.slice(0, budget))
      }
      break
    }
  }
  return `${kept.join('\n')}${suffix}`
}

export function invertQrRows(rows: QrRun[][]): QrRun[][] {
  return rows.map((row) => row.map((run) => ({ dark: !run.dark, len: run.len })))
}

export function prepareDisplayQrRows(rows: QrRun[][]): { drawn: QrRun[][]; fitsBudget: boolean } {
  const drawn = env.theme.colorScheme === 'dark' ? invertQrRows(rows) : rows
  return { drawn, fitsBudget: countQrRunNodes(drawn) <= QR_NODE_BUDGET }
}

export function draftsDirty(): boolean {
  return (
    read(draftRelayHost).trim() !== read(savedRelayHost).trim() ||
    read(draftServerId).trim() !== read(savedServerId).trim() ||
    read(draftLocalOrcaPort).trim() !== read(savedLocalOrcaPort).trim() ||
    read(draftAutoConnect) !== read(savedAutoConnect) ||
    read(draftAllowInsecureLoopback) !== read(savedAllowInsecureLoopback) ||
    read(draftToken).trim().length > 0
  )
}

export function draftRelayChanged(): boolean {
  return (
    relayTarget({
      relayHost: read(draftRelayHost),
      allowInsecureLoopback: read(draftAllowInsecureLoopback)
    }) !==
    relayTarget({
      relayHost: read(savedRelayHost),
      allowInsecureLoopback: read(savedAllowInsecureLoopback)
    })
  )
}

// Recheck on every render too: timers can be delayed while a panel is suspended.
export function currentUpdates(): UpdateView | null {
  const cached = read(updates)
  if (!cached) return null
  const now = Date.now()
  const view = { ...cached }
  if (view.retryAt != null && view.retryAt <= now) {
    delete view.retryAt
    if (view.errorCode === 'updates.rateLimited') delete view.errorCode
  }
  if (view.expiresAt != null && view.expiresAt <= now) {
    delete view.expiresAt
    view.source = 'unavailable'
    view.latestVersion = null
    view.stale = view.versions.length > 0
  }
  return view
}

export function selectedUpdateItem(view: UpdateView | null) {
  return view?.versions.find((v) => v.version === read(selectedVersion)) ?? view?.versions[0]
}

/** Shared actionable latest-version check used by both Hero banner and Overview card. */
export function actionableLatestUpdate(view: UpdateView | null): string | null {
  if (!view || view.source !== 'github' || view.stale) return null
  const latest = view.latestVersion
  const current = view.currentVersion ?? PLUGIN_VERSION
  if (!latest || latest === view.ignoredVersion) return null
  if (compareVersions(latest, current) !== 1) return null
  if (!view.versions.some((v) => v.version === latest)) return null
  return latest
}

/** Shared jump handler for update shortcuts: selects the displayed latest and clears stale downgrade confirmation. */
export function openLatestUpdate(): void {
  const latest = actionableLatestUpdate(currentUpdates())
  set(confirmedDowngrade, '')
  if (latest) {
    set(selectedVersion, latest)
  }
  set(updatesOpen, true)
  selectTab('settings')
}

function clearUpdateTimers(): void {
  clearTimeout(updateExpiry)
  clearTimeout(retryExpiry)
}

function scheduleUpdateDeadlines(mount: MountGuard | null = captureMount()): void {
  clearUpdateTimers()
  const view = currentUpdates()
  if (!view || !isMounted(mount)) return
  const arm = (at: number) =>
    setTimeout(() => {
      if (!isMounted(mount)) return
      // Revoke expired advice locally before waiting on any RPC. Preserve the
      // other deadline even if the worker is slow, unavailable or returns an error.
      set(updates, currentUpdates())
      scheduleUpdateDeadlines(mount)
      if (Date.now() >= at) void loadUpdates('read', mount)
    }, Math.max(1, Math.min(86_400_000, at - Date.now())))
  if (view.retryAt != null) retryExpiry = arm(view.retryAt)
  if (view.expiresAt != null) updateExpiry = arm(view.expiresAt)
}

export async function loadUpdates(
  action: 'read' | 'check' | Partial<UpdatePrefs> = 'read',
  mount: MountGuard | null = captureMount()
): Promise<void> {
  if (!isMounted(mount)) return
  const seq = ++updateSeq
  try {
    const view = await (action === 'read'
      ? plugin.request('orcaTunnel.getUpdates', undefined, { signal: mount.sig })
      : action === 'check'
        ? plugin.request('orcaTunnel.checkUpdates')
        : plugin.request('orcaTunnel.setUpdatePrefs', action))
    if (seq !== updateSeq || !isMounted(mount)) return
    const previous = read(updates)
    set(updateError, null)
    set(updates, view)
    if (
      view.source !== previous?.source ||
      !view.versions.some((v) => v.version === read(selectedVersion))
    ) {
      set(selectedVersion, '')
      set(confirmedDowngrade, '')
    }
  } catch (err) {
    if (seq !== updateSeq || !isMounted(mount) || isAbortError(err)) return
    const previous = currentUpdates()
    if (previous) set(updates, { ...previous, checking: false })
    set(updateError, 'updates.rpcFailed')
  } finally {
    if (seq === updateSeq && isMounted(mount)) scheduleUpdateDeadlines(mount)
  }
}

function invalidatePanelDiagnose(): void {
  diagnoseContextGen++
  diagnoseRequestSeq++
  set(diagnoseLoading, false)
  set(diagnoseResult, null)
}

function clearFleetAutoTimer(): void {
  if (fleetAutoTimer != null) {
    clearInterval(fleetAutoTimer)
    fleetAutoTimer = null
  }
}

function clearPairingExpiryTimer(): void {
  if (pairingExpiryTimer != null) {
    clearTimeout(pairingExpiryTimer)
    pairingExpiryTimer = undefined
  }
}

function clearPairingView(opts?: { clearManual?: boolean; keepBusy?: boolean }): void {
  set(pairingOutput, '')
  set(pairingQrRows, null)
  set(pairingQrDim, 0)
  set(pairingQrError, null)
  set(pairingExpiresAt, null)
  if (!opts?.keepBusy) set(pairingBusy, false)
  if (opts?.clearManual) set(pairingInput, '')
  clearPairingExpiryTimer()
}

function applyLogsOnly(entries: readonly LogEntry[]): void {
  set(logEntries, entries)
}

/**
 * Single-flight authoritative `getState` resync triggered when an unexpected generation
 * regression suggests the worker restarted (e.g. missed `(0,0)` push or stale high-gen reply).
 * Fences against concurrent writes, newer commits, and explicit `(0,0)` restarts; coalesces
 * at most one bounded follow-up read when another regression or concurrent write occurred.
 */
function requestAuthoritativeResync(mount: MountGuard, depth = 0): void {
  if (!isMounted(mount)) return
  if (resyncActive) {
    resyncNeedsFollowUp = true
    return
  }
  resyncActive = true
  resyncNeedsFollowUp = false
  const seq = ++resyncSeq
  const startCommit = stateCommitSeq
  const startWrite = writeOpSeq
  const startRestart = restartPushSeq
  let stale = false
  void plugin
    .request('orcaTunnel.getState', undefined, { signal: mount.sig })
    .then((fresh) => {
      if (!isMounted(mount) || seq !== resyncSeq) return
      if (
        stateCommitSeq !== startCommit ||
        writeOpSeq !== startWrite ||
        restartPushSeq !== startRestart
      ) {
        stale = true
        return
      }
      applyStatus(fresh, mount, { authoritativeResync: true })
    })
    .catch(() => {
      // Leave current UI intact; user or next state push can recover.
    })
    .finally(() => {
      if (!isMounted(mount) || seq !== resyncSeq) return
      resyncActive = false
      const shouldFollowUp =
        (resyncNeedsFollowUp || (stale && restartPushSeq === startRestart)) &&
        depth < MAX_RESYNC_FOLLOWUPS
      resyncNeedsFollowUp = false
      if (shouldFollowUp) {
        requestAuthoritativeResync(mount, depth + 1)
      }
    })
}

export function applyStatus(
  state: BridgeState,
  mount: MountGuard | null = captureMount(),
  opts?: { authoritativeResync?: boolean; fromPush?: boolean; startCommit?: number }
): boolean {
  if (!isMounted(mount)) return false
  // Discard RPC replies initiated before a worker restart / authoritative resync boundary.
  if (
    opts?.startCommit != null &&
    opts.startCommit < workerResetCommitSeq &&
    !opts.authoritativeResync
  ) {
    return false
  }

  const prevHost = read(savedRelayHost)
  const prevServerId = read(savedServerId)
  const prevPort = read(savedLocalOrcaPort)
  const prevHasToken = read(hasToken)
  const prevLoopback = read(savedAllowInsecureLoopback)
  const prevConfigGen = read(savedConfigGen)
  const prevPairingEpoch = read(savedPairingEpoch)
  const nextLoopback = Boolean(state.config.allowInsecureLoopback)
  const nextPort = String(state.config.localOrcaPort)
  const nextConfigGen = typeof state.configGen === 'number' ? state.configGen : prevConfigGen
  const nextPairingEpoch =
    typeof state.pairingEpoch === 'number' ? state.pairingEpoch : prevPairingEpoch

  const workerRestartPush =
    Boolean(opts?.fromPush) && nextConfigGen === 0 && nextPairingEpoch === 0
  const regressed =
    statusPrimed && (nextConfigGen < prevConfigGen || nextPairingEpoch < prevPairingEpoch)

  if (regressed && !opts?.authoritativeResync && !workerRestartPush) {
    // Unexpected generation regression: do not commit stale snapshot, trigger one authoritative
    // getState resync so a restarted worker whose (0,0) broadcast was missed still converges.
    requestAuthoritativeResync(mount)
    return false
  }

  statusPrimed = true
  stateCommitSeq++
  if (workerRestartPush && (regressed || resyncActive)) {
    // Explicit worker restart invalidates any pre-restart in-flight resync immediately.
    restartPushSeq++
    resyncSeq++
    resyncActive = false
    resyncNeedsFollowUp = false
    workerResetCommitSeq = stateCommitSeq
  } else if (opts?.authoritativeResync) {
    workerResetCommitSeq = stateCommitSeq
  }

  // Centralized first-time form initialization BEFORE updating saved* fields so any path
  // (initial getState, Retry load, state push, or locale switch) unlocks an initialized form.
  if (!read(draftsInitialized)) {
    syncDraftsFromConfig(state.config)
    set(draftToken, '')
    set(draftsInitialized, true)
    set(configLoaded, true)
    set(initialLoadFailed, false)
  }

  const pairingContextChanged =
    (prevHost !== '' && state.config.relayHost !== prevHost) ||
    (prevServerId !== '' && state.config.serverId !== prevServerId) ||
    state.hasToken !== prevHasToken ||
    nextPairingEpoch !== prevPairingEpoch
  const fleetContextChanged =
    (prevHost !== '' && state.config.relayHost !== prevHost) ||
    state.hasToken !== prevHasToken ||
    nextLoopback !== prevLoopback ||
    nextConfigGen !== prevConfigGen
  const diagnoseContextChanged =
    (prevHost !== '' && state.config.relayHost !== prevHost) ||
    (prevServerId !== '' && state.config.serverId !== prevServerId) ||
    (prevPort !== '' && nextPort !== prevPort) ||
    state.hasToken !== prevHasToken ||
    nextLoopback !== prevLoopback ||
    nextConfigGen !== prevConfigGen

  set(status, state.status)
  set(authenticated, state.authenticated ?? null)
  set(latencyMs, state.latencyMs)
  set(connectedAt, state.connectedAt)
  set(activeSessions, state.activeSessions)
  set(hasToken, state.hasToken)
  set(lastError, state.lastError)
  set(lastErrorCode, state.lastErrorCode ?? null)
  set(lastErrorParams, state.lastErrorParams ?? null)
  set(lastErrorDetail, state.lastErrorDetail ?? null)
  set(clientEndpoint, state.clientEndpoint)
  set(savedRelayHost, state.config.relayHost)
  set(savedServerId, state.config.serverId)
  set(savedLocalOrcaPort, nextPort)
  set(savedAutoConnect, state.config.autoConnect)
  set(savedAllowInsecureLoopback, nextLoopback)
  set(savedConfigGen, nextConfigGen)
  set(savedPairingEpoch, nextPairingEpoch)
  set(configuredLocale, state.config.locale)

  if (fleetContextChanged || opts?.authoritativeResync) {
    set(fleetPage, 0)
    set(selectedEndpoint, '')
    set(managedNode, '')
    set(confirmedDowngrade, '')
    fleetContextGen++
    fleetRequestSeq++
    set(fleetLoading, false)
    if (read(fleetAutoRefresh)) {
      syncFleetAutoRefresh(true, mount)
    }
  }

  if (diagnoseContextChanged || opts?.authoritativeResync) {
    invalidatePanelDiagnose()
  }

  if (pairingStatusPrimed && (pairingContextChanged || opts?.authoritativeResync)) {
    pairingOpSeq++
    clearPairingView({ clearManual: true })
  }
  pairingStatusPrimed = true

  if (state.fleet != null) {
    if (!state.fleet.ok && state.fleet.stale) {
      // Ignore superseded fleet snapshots
    } else {
      set(fleet, state.fleet)
    }
  } else if (!state.hasToken || !state.config.relayHost || fleetContextChanged || opts?.authoritativeResync) {
    set(fleet, null)
  }

  logsRevision++
  applyLogsOnly(state.logs)
  return true
}

function syncDraftsFromConfig(config: RelayConfig): void {
  set(draftRelayHost, config.relayHost)
  set(draftServerId, config.serverId)
  set(draftLocalOrcaPort, String(config.localOrcaPort))
  set(draftAutoConnect, config.autoConnect)
  set(draftAllowInsecureLoopback, Boolean(config.allowInsecureLoopback))
  set(savedLocalOrcaPort, String(config.localOrcaPort))
  set(savedAutoConnect, config.autoConnect)
  set(savedAllowInsecureLoopback, Boolean(config.allowInsecureLoopback))
}

export async function refreshFleet(
  opts?: { force?: boolean },
  mount: MountGuard | null = captureMount()
): Promise<void> {
  if (!isMounted(mount)) return
  if (!opts?.force && read(fleetLoading)) return
  const seq = ++fleetRequestSeq
  const ctxGen = fleetContextGen
  set(fleetLoading, true)
  try {
    const result = await plugin.request('orcaTunnel.fetchFleet', undefined, { signal: mount.sig })
    if (!isMounted(mount) || seq !== fleetRequestSeq || ctxGen !== fleetContextGen) return
    if (!result.ok && result.stale) return
    set(fleet, result)
  } catch (err) {
    if (!isMounted(mount) || seq !== fleetRequestSeq || ctxGen !== fleetContextGen || isAbortError(err)) {
      return
    }
    const detail = err instanceof Error ? err.message : String(err)
    set(fleet, {
      ok: false,
      error:
        formatLocalizedError(currentLocale(), 'fleet.errNetwork', null, detail, detail) ?? detail,
      errorCode: 'fleet.errNetwork',
      ...(detail ? { errorDetail: detail } : {}),
      fetchedAt: Date.now()
    })
  } finally {
    if (isMounted(mount) && seq === fleetRequestSeq) {
      set(fleetLoading, false)
    }
  }
}

export async function runDiagnose(): Promise<void> {
  const mount = captureMount()
  if (!mount) return
  const seq = ++diagnoseRequestSeq
  const ctxGen = diagnoseContextGen
  set(diagnoseLoading, true)
  try {
    const result = await plugin.request('orcaTunnel.diagnose', undefined, { signal: mount.sig })
    if (!isMounted(mount) || seq !== diagnoseRequestSeq || ctxGen !== diagnoseContextGen) {
      return
    }
    if (result.stale) {
      set(diagnoseResult, null)
      return
    }
    set(diagnoseResult, result)
  } catch (err) {
    if (!isMounted(mount) || seq !== diagnoseRequestSeq || ctxGen !== diagnoseContextGen) {
      return
    }
    reportRpcError(err, mount)
  } finally {
    if (isMounted(mount) && seq === diagnoseRequestSeq) {
      set(diagnoseLoading, false)
    }
  }
}

export async function refreshLogs(): Promise<void> {
  const mount = captureMount()
  if (!mount) return
  const seq = ++logsRequestSeq
  const rev = logsRevision
  const baseConfigGen = read(savedConfigGen)
  const basePairingEpoch = read(savedPairingEpoch)
  try {
    const state = await plugin.request('orcaTunnel.getState', undefined, { signal: mount.sig })
    if (!isMounted(mount) || seq !== logsRequestSeq || rev !== logsRevision) return
    if (
      (typeof state.configGen === 'number' && state.configGen < baseConfigGen) ||
      (typeof state.pairingEpoch === 'number' && state.pairingEpoch < basePairingEpoch)
    ) {
      return
    }
    // Logs-only update: NEVER overwrite token/connection/fleet status or unsaved Settings drafts.
    applyLogsOnly(state.logs)
  } catch (err) {
    if (!isMounted(mount) || seq !== logsRequestSeq) return
    reportRpcError(err, mount)
  }
}

export async function clearLogs(): Promise<void> {
  const mount = captureMount()
  if (!mount) return
  const seq = ++logsRequestSeq
  const rev = ++logsRevision
  try {
    const state = await plugin.request('orcaTunnel.clearLogs')
    // Discard stale empty reply if newer logs arrived via status push while clearLogs was in flight.
    if (!isMounted(mount) || seq !== logsRequestSeq || rev !== logsRevision) return
    logsRevision++
    applyLogsOnly(state.logs)
  } catch (err) {
    if (!isMounted(mount) || seq !== logsRequestSeq) return
    reportRpcError(err, mount)
  }
}

async function refreshState(mount: MountGuard): Promise<void> {
  const startCommit = stateCommitSeq
  const startWrite = writeOpSeq
  const state = await plugin.request('orcaTunnel.getState', undefined, { signal: mount.sig })
  if (!isMounted(mount)) return
  // If a newer push or write already committed and initialized drafts, keep it.
  if (read(draftsInitialized) && (stateCommitSeq !== startCommit || writeOpSeq !== startWrite)) {
    set(loading, false)
    return
  }
  applyStatus(state, mount)
  if (!tabUserSelected) {
    const configured = state.hasToken && Boolean(state.config.relayHost)
    set(activeTab, configured ? 'overview' : 'settings')
  }
  set(loading, false)
  if (!state.fleet && state.hasToken && state.config.relayHost) {
    void refreshFleet({ force: true }, mount)
  }
}

export async function retryInitialLoad(): Promise<void> {
  const mount = captureMount()
  if (!mount || read(retryingLoad)) return
  const seq = ++retryLoadSeq
  const startCommit = stateCommitSeq
  const startWrite = writeOpSeq
  set(retryingLoad, true)
  try {
    const state = await plugin.request('orcaTunnel.getState', undefined, { signal: mount.sig })
    if (!isMounted(mount) || seq !== retryLoadSeq) return
    if (stateCommitSeq === startCommit && (writeOpSeq === startWrite || !read(draftsInitialized))) {
      applyStatus(state, mount, { authoritativeResync: true })
      // Unconditionally replace drafts and wipe any token draft on explicit Retry load.
      syncDraftsFromConfig(state.config)
      set(draftToken, '')
      set(draftsInitialized, true)
      set(configLoaded, true)
      set(initialLoadFailed, false)
    }
    set(notice, null)
    if (!state.fleet && state.hasToken && state.config.relayHost) {
      void refreshFleet({ force: true }, mount)
    }
    void loadUpdates('read', mount)
    void restoreLatestPairing(mount, pairingOpSeq)
  } catch (err) {
    if (!isMounted(mount) || seq !== retryLoadSeq) return
    set(initialLoadFailed, true)
    reportRpcError(err, mount)
  } finally {
    if (isMounted(mount) && seq === retryLoadSeq) {
      set(retryingLoad, false)
    }
  }
}

// Both save buttons submit the displayed authority, explicit allowInsecureLoopback,
// and draft secret together in one RPC. Blocked until authoritative config has initialized drafts.
export async function saveConfig(): Promise<void> {
  const mount = captureMount()
  if (!mount || read(saving) || !read(draftsInitialized)) return
  const port = read(draftLocalOrcaPort)
  const relayHost = read(draftRelayHost).trim()
  const serverId = read(draftServerId).trim()
  const autoConnect = read(draftAutoConnect)
  const allowInsecureLoopback = read(draftAllowInsecureLoopback)
  const token = read(draftToken).trim()
  const replacingToken = !!token && read(hasToken) && !draftRelayChanged()
  const startCommit = stateCommitSeq
  writeOpSeq++
  set(saving, true)
  try {
    const state = await plugin.request('orcaTunnel.saveConfig', {
      relayHost,
      serverId,
      autoConnect,
      allowInsecureLoopback,
      localOrcaPort: Number.parseInt(port, 10) || 6768,
      ...(token ? { token } : {})
    })
    if (!isMounted(mount)) return
    writeOpSeq++
    const applied = applyStatus(state, mount, { startCommit })
    if (!applied) return
    if (
      relayHost === read(draftRelayHost).trim() &&
      serverId === read(draftServerId).trim() &&
      port === read(draftLocalOrcaPort) &&
      autoConnect === read(draftAutoConnect) &&
      allowInsecureLoopback === read(draftAllowInsecureLoopback)
    ) {
      syncDraftsFromConfig(state.config)
    }
    if (token === read(draftToken).trim()) set(draftToken, '')
    set(notice, t(currentLocale(), token ? 'notice.tokenSaved' : 'notice.settingsSaved'))
    // A standalone rotation must not trigger a speculative Fleet request to the prior relay.
    if (!replacingToken && state.hasToken && state.config.relayHost && !draftRelayChanged()) {
      void refreshFleet({ force: true }, mount)
    }
  } catch (err) {
    if (!isMounted(mount)) return
    writeOpSeq++
    if (isAbortError(err)) return
    const message = err instanceof Error ? err.message : t(currentLocale(), 'worker.saveFailed')
    set(notice, redactSecrets(message, [token]))
  } finally {
    if (isMounted(mount)) set(saving, false)
  }
}

export async function clearToken(): Promise<void> {
  const mount = captureMount()
  if (!mount || !read(draftsInitialized)) return
  const startCommit = stateCommitSeq
  writeOpSeq++
  set(draftToken, '')
  set(selectedEndpoint, '')
  invalidatePanelDiagnose()
  logsRevision++
  try {
    const state = await plugin.request('orcaTunnel.clearToken')
    if (!isMounted(mount)) return
    writeOpSeq++
    const applied = applyStatus(state, mount, { startCommit })
    if (!applied) return
    set(notice, t(currentLocale(), 'notice.tokenCleared'))
  } catch {
    if (!isMounted(mount)) return
    writeOpSeq++
    const state = await plugin
      .request('orcaTunnel.getState', undefined, { signal: mount.sig })
      .catch(() => null)
    if (!isMounted(mount)) return
    if (state) applyStatus(state, mount, { startCommit })
    set(notice, t(currentLocale(), 'worker.clearFailed'))
  }
}

export async function switchLocale(next: Locale): Promise<void> {
  const mount = captureMount()
  if (!mount) return
  const startCommit = stateCommitSeq
  writeOpSeq++
  try {
    const state = await plugin.request('orcaTunnel.saveConfig', { locale: next })
    if (!isMounted(mount)) return
    writeOpSeq++
    const applied = applyStatus(state, mount, { startCommit })
    if (!applied) return
    set(notice, t(next, 'app.switchedLocale'))
  } catch (err) {
    if (!isMounted(mount)) return
    writeOpSeq++
    reportRpcError(err, mount)
  }
}

export function resetDrafts(): void {
  const mount = captureMount()
  if (!mount || !read(draftsInitialized)) return
  const seq = ++resetDraftsSeq
  const startCommit = stateCommitSeq
  const startWrite = writeOpSeq
  void plugin
    .request('orcaTunnel.getState', undefined, { signal: mount.sig })
    .then((state) => {
      if (!isMounted(mount) || seq !== resetDraftsSeq) return
      // Discard stale reset read if any save/clear/push committed while getState was pending.
      if (stateCommitSeq !== startCommit || writeOpSeq !== startWrite) return
      const applied = applyStatus(state, mount, { startCommit })
      if (!applied) return
      syncDraftsFromConfig(state.config)
      set(draftToken, '')
      set(notice, t(currentLocale(), 'notice.draftsReset'))
    })
    .catch((err) => {
      reportRpcError(err, mount)
    })
}

export function syncFleetAutoRefresh(
  enabled: boolean,
  mount: MountGuard | null = captureMount()
): void {
  clearFleetAutoTimer()
  if (!enabled || !isMounted(mount) || !read(hasToken) || !read(savedRelayHost)) return
  fleetAutoTimer = setInterval(() => {
    if (!isMounted(mount) || !read(fleetAutoRefresh)) {
      clearFleetAutoTimer()
      return
    }
    if (!read(hasToken) || !read(savedRelayHost) || draftRelayChanged() || read(saving)) return
    void refreshFleet({ force: true }, mount)
  }, 15_000)
}

export function connectBridge(): void {
  const mount = captureMount()
  if (!mount) return
  const startCommit = stateCommitSeq
  void plugin
    .request('orcaTunnel.connect')
    .then((state) => {
      if (!isMounted(mount)) return
      const applied = applyStatus(state, mount, { startCommit })
      if (applied && state.status === 'connected' && state.hasToken && state.config.relayHost) {
        void refreshFleet({ force: true }, mount)
      }
    })
    .catch((err) => {
      reportRpcError(err, mount)
    })
}

export function disconnectBridge(): void {
  const mount = captureMount()
  if (!mount) return
  const startCommit = stateCommitSeq
  void plugin
    .request('orcaTunnel.disconnect')
    .then((state) => {
      if (!isMounted(mount)) return
      applyStatus(state, mount, { startCommit })
    })
    .catch((err) => {
      reportRpcError(err, mount)
    })
}

export function reconnectBridge(): void {
  const mount = captureMount()
  if (!mount) return
  const startCommit = stateCommitSeq
  void plugin
    .request('orcaTunnel.reconnect')
    .then((state) => {
      if (!isMounted(mount)) return
      const applied = applyStatus(state, mount, { startCommit })
      if (applied && state.status === 'connected' && state.hasToken && state.config.relayHost) {
        void refreshFleet({ force: true }, mount)
      }
    })
    .catch((err) => {
      reportRpcError(err, mount)
    })
}

export function pingBridge(): void {
  const mount = captureMount()
  if (!mount || read(pinging)) return
  const startCommit = stateCommitSeq
  set(pinging, true)
  void plugin
    .request('orcaTunnel.ping')
    .then((state) => {
      if (!isMounted(mount)) return
      applyStatus(state, mount, { startCommit })
    })
    .catch((err) => {
      reportRpcError(err, mount)
    })
    .finally(() => {
      if (isMounted(mount)) set(pinging, false)
    })
}

// Pairing helpers & RPC actions
function pairingRequestError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  const detail = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  return (
    formatLocalizedError(currentLocale(), 'pairing.errRequestFailed', null, null, detail) ??
    t(currentLocale(), 'pairing.errRequestFailed')
  )
}

function pairingNoticeError(error: string): string {
  return redactSecrets(error).replace(/\s+/g, ' ').trim()
}

function armPairingExpiry(
  expiresAt: number | undefined,
  mount: MountGuard,
  pairingUrl?: string
): void {
  clearPairingExpiryTimer()
  if (!isMounted(mount) || expiresAt == null || !Number.isFinite(expiresAt)) return
  const boundUrl = pairingUrl ?? read(pairingOutput)
  const delay = Math.max(1, expiresAt - Date.now())
  pairingExpiryTimer = setTimeout(() => {
    pairingExpiryTimer = undefined
    if (!isMounted(mount)) return
    if (read(pairingOutput) !== boundUrl) return
    if (read(pairingExpiresAt) !== expiresAt) return
    if (Date.now() < expiresAt) {
      armPairingExpiry(expiresAt, mount, boundUrl)
      return
    }
    clearPairingView({ clearManual: true, keepBusy: read(pairingBusy) })
    set(notice, t(currentLocale(), 'notice.pairingExpired'))
  }, delay)
}

function pairingStillCurrent(seq: number, epoch: number, mount: MountGuard): boolean {
  return isMounted(mount) && seq === pairingOpSeq && epoch === read(savedPairingEpoch)
}

function beginPairingOp(mount: MountGuard): { seq: number; epoch: number; mount: MountGuard } {
  return { seq: ++pairingOpSeq, epoch: read(savedPairingEpoch), mount }
}

function applyPairingSuccess(
  r: {
    pairingUrl: string
    endpoint: string
    expiresAt?: number
    qrRows?: QrRun[][]
    qrDim?: number
    qrVersion?: number
    qrErrorCode?: MessageKey
  },
  mount: MountGuard,
  noticeKey?: MessageKey,
  noticeParams?: Record<string, string | number>
): void {
  if (!isMounted(mount)) return
  // Clear any previously hidden expired manual input before installing a new expiresAt.
  if (isPairingExpired()) {
    set(pairingInput, '')
  }
  if (typeof r.pairingUrl !== 'string' || r.pairingUrl.length > PAIRING_URL_DISPLAY_MAX) {
    clearPairingView({ clearManual: true })
    set(
      notice,
      t(currentLocale(), 'pairing.errTooLong', {
        length: typeof r.pairingUrl === 'string' ? r.pairingUrl.length : 0,
        max: PAIRING_URL_DISPLAY_MAX
      })
    )
    return
  }
  if (typeof r.expiresAt === 'number' && r.expiresAt <= Date.now()) {
    clearPairingView({ clearManual: true })
    set(notice, t(currentLocale(), 'pairing.errExpired'))
    return
  }
  set(pairingOutput, r.pairingUrl)
  set(pairingExpiresAt, typeof r.expiresAt === 'number' ? r.expiresAt : null)
  if (r.qrRows && r.qrRows.length > 0) {
    set(pairingQrRows, r.qrRows)
    set(pairingQrDim, r.qrDim ?? r.qrRows.length)
    set(pairingQrError, null)
  } else if (r.qrErrorCode) {
    set(pairingQrRows, null)
    set(pairingQrDim, 0)
    set(pairingQrError, r.qrErrorCode)
  } else {
    set(pairingQrRows, null)
    set(pairingQrDim, 0)
    set(pairingQrError, null)
  }
  armPairingExpiry(r.expiresAt, mount, r.pairingUrl)
  if (noticeKey) {
    set(
      notice,
      noticeParams ? t(currentLocale(), noticeKey, noticeParams) : t(currentLocale(), noticeKey)
    )
  }
}

async function restoreLatestPairing(mount: MountGuard, seq = pairingOpSeq): Promise<void> {
  if (!isMounted(mount)) return
  const epoch = read(savedPairingEpoch)
  try {
    const latest = await plugin.request('orcaTunnel.getLatestPairing', undefined, {
      signal: mount.sig
    })
    if (!pairingStillCurrent(seq, epoch, mount)) return
    if (!latest.ok || !latest.pairing) return
    applyPairingSuccess(latest.pairing, mount)
  } catch {
    // Missing cache or older worker: leave the empty pairing view.
  }
}

export function generatePairing(mode: 'desktop' | 'mobile'): void {
  const mount = captureMount()
  if (!mount || read(pairingBusy)) return
  pruneExpiredPairing({ silent: true })
  const op = beginPairingOp(mount)
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.generatePairing', { platform: mode })
    .then((r) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount)) return
      if (r.ok) {
        let noticeKey: MessageKey = 'notice.desktopPairingReady'
        if (mode === 'mobile') {
          const qrRenderable = Boolean(
            r.qrRows && r.qrRows.length > 0 && prepareDisplayQrRows(r.qrRows).fitsBudget
          )
          noticeKey = qrRenderable ? 'notice.mobilePairingReady' : 'notice.mobilePairingLinkReady'
        }
        applyPairingSuccess(r, op.mount, noticeKey)
      } else {
        set(notice, pairingNoticeError(r.error))
      }
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount) || isAbortError(err)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch, op.mount)) set(pairingBusy, false)
    })
}

export function rewriteManualPairing(): void {
  const mount = captureMount()
  if (!mount || read(pairingBusy)) return
  const pruned = pruneExpiredPairing()
  const pairing = read(pairingInput)
  if (!pairing.trim()) {
    if (!pruned) {
      set(notice, t(currentLocale(), 'pairing.errNoCode'))
    }
    return
  }
  if (pairing.length > PAIRING_URL_DISPLAY_MAX) {
    set(
      notice,
      t(currentLocale(), 'pairing.errTooLong', {
        length: pairing.length,
        max: PAIRING_URL_DISPLAY_MAX
      })
    )
    return
  }
  const op = beginPairingOp(mount)
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.rewritePairing', { pairing })
    .then((r) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount)) return
      if (r.ok) {
        applyPairingSuccess(r, op.mount, 'notice.rewroteEndpoint', { endpoint: r.endpoint })
      } else {
        set(notice, pairingNoticeError(r.error))
      }
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount) || isAbortError(err)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch, op.mount)) set(pairingBusy, false)
    })
}

export function clearPairingFromPanel(): void {
  const mount = captureMount()
  if (!mount) return
  const op = beginPairingOp(mount)
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.clearLatestPairing')
    .then((result) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount)) return
      if (!result.ok) {
        set(notice, pairingNoticeError(result.error))
        return
      }
      clearPairingView({ clearManual: true })
      set(notice, t(currentLocale(), 'notice.pairingCleared'))
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch, op.mount) || isAbortError(err)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch, op.mount)) set(pairingBusy, false)
    })
}

export function setup(ctx: PanelContext): () => void {
  const mount: MountGuard = { sig: ctx.signal, gen: ++activeMountGen }
  panelSignal = ctx.signal
  panelVisibleAtom = ctx.visible
  statusPrimed = false
  pairingStatusPrimed = false
  resyncActive = false
  resyncNeedsFollowUp = false
  expiryPruneScheduled = false

  // Bump all monotonic counters so no late callback from a prior mount can ever match.
  stateCommitSeq++
  workerResetCommitSeq = stateCommitSeq
  restartPushSeq++
  writeOpSeq++
  resetDraftsSeq++
  resyncSeq++
  retryLoadSeq++
  updateSeq++
  fleetRequestSeq++
  fleetContextGen++
  diagnoseRequestSeq++
  diagnoseContextGen++
  pairingOpSeq++
  logsRequestSeq++
  logsRevision++

  clearPairingExpiryTimer()
  clearUpdateTimers()
  clearFleetAutoTimer()

  const storedTab = read(persistedTab)
  if (isPanelTab(storedTab)) {
    tabUserSelected = true
    set(activeTab, storedTab)
  } else {
    tabUserSelected = false
    set(activeTab, 'overview')
  }

  set(draftsInitialized, false)
  set(configLoaded, false)
  set(initialLoadFailed, false)
  set(retryingLoad, false)
  set(saving, false)
  set(pinging, false)
  set(fleetLoading, false)
  set(diagnoseLoading, false)
  set(fleetPage, 0)
  set(selectedVersion, '')
  set(managedNode, '')
  set(confirmedDowngrade, '')
  set(updatesOpen, false)
  set(updates, null)
  set(notice, null)

  ctx.subscriptions.push(
    plugin.on('orcaTunnel.updatesChanged', () => {
      if (!isMounted(mount)) return
      void loadUpdates('read', mount)
    })
  )
  void loadUpdates('read', mount)

  ctx.subscriptions.push(
    plugin.on('orcaTunnel.state', (payload) => {
      if (!isMounted(mount)) return
      const prevStatus = read(status)
      const applied = applyStatus(payload, mount, { fromPush: true })
      if (
        applied &&
        prevStatus !== 'connected' &&
        payload.status === 'connected' &&
        payload.hasToken &&
        payload.config.relayHost &&
        !draftRelayChanged() &&
        !read(saving)
      ) {
        void refreshFleet({ force: true }, mount)
      }
    })
  )

  const restoreSeq = pairingOpSeq
  clearPairingView({ clearManual: true })
  void refreshState(mount)
    .then(() => {
      if (!isMounted(mount)) return
      return restoreLatestPairing(mount, restoreSeq)
    })
    .catch((err) => {
      if (!isMounted(mount)) return
      set(initialLoadFailed, true)
      if (!tabUserSelected) {
        set(activeTab, 'settings')
      }
      set(loading, false)
      reportRpcError(err, mount)
    })

  if (read(fleetAutoRefresh)) {
    syncFleetAutoRefresh(true, mount)
  }

  return () => {
    if (panelSignal === ctx.signal && activeMountGen === mount.gen) {
      set(draftToken, '')
      set(saving, false)
      set(pinging, false)
      set(retryingLoad, false)
      panelSignal = null
      panelVisibleAtom = null
      resyncActive = false
      resyncNeedsFollowUp = false
      expiryPruneScheduled = false
      activeMountGen++
      stateCommitSeq++
      restartPushSeq++
      writeOpSeq++
      resetDraftsSeq++
      resyncSeq++
      retryLoadSeq++
      updateSeq++
      clearUpdateTimers()
      fleetRequestSeq++
      fleetContextGen++
      diagnoseRequestSeq++
      diagnoseContextGen++
      pairingOpSeq++
      logsRequestSeq++
      logsRevision++
      clearPairingExpiryTimer()
      clearFleetAutoTimer()
    }
  }
}
