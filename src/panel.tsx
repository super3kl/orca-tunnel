/**
 * Orca Components sidebar panel.
 * Pure atoms — no React hooks/DOM, no direct network.
 * Live status pushes update status atoms ONLY and NEVER overwrite unsaved form drafts.
 * Fleet auto-refresh uses a panel-lifetime timer cleared on unmount.
 */
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  Input,
  Link,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import {
  formatDuration,
  formatLocalizedError,
  formatSessionCount,
  resolveLocale,
  t,
  type ErrorParams,
  type Locale,
  type MessageKey
} from './i18n.ts'
import {
  clientEndpointFor,
  compareVersions,
  GITHUB_REPO,
  isStableVersion,
  localizeFleetResult,
  MIN_COMPAT_SERVER_VERSION,
  PLUGIN_ID_MIN_VERSION,
  PLUGIN_KEY,
  PLUGIN_VERSION,
  relayTarget,
  statusLabel,
  versionLink,
  type UpdatePrefs,
  type UpdateView,
  type FleetServerNode,
  type BridgeState,
  type BridgeStatus,
  type DiagnoseResult,
  type FleetResult,
  type RelayConfig,
  type QrRun,
  PAIRING_URL_DISPLAY_MAX
} from './protocol.ts'
import { redactSecrets } from './pairing.ts'
import { countQrRunNodes, QR_MODULE_PX, QR_NODE_BUDGET } from './qr.ts'

const loading = atom(true)
const status = atom<BridgeStatus>('stopped')
const latencyMs = atom<number | null>(null)
const connectedAt = atom<number | null>(null)
const activeSessions = atom(0)
const hasToken = atom(false)
const lastError = atom<string | null>(null)
const lastErrorCode = atom<MessageKey | null>(null)
const lastErrorParams = atom<ErrorParams | null>(null)
const lastErrorDetail = atom<string | null>(null)
const clientEndpoint = atom<string | null>(null)
const logsText = atom('')
const notice = atom<string | null>(null)

const authenticated = atom<BridgeState['authenticated']>(null)
const savedRelayHost = atom('')
const savedServerId = atom('')
const savedLocalOrcaPort = atom('6768')
const savedAutoConnect = atom(false)
const savedAllowInsecureLoopback = atom(false)
const savedConfigGen = atom(0)
const savedPairingEpoch = atom(0)
const configuredLocale = atom<Locale | undefined>(undefined)

const fleet = atom<FleetResult | null>(null)
const fleetLoading = atom(false)
const selectedEndpoint = atom('')
const fleetAutoRefresh = atom(false)
const FLEET_PAGE_SIZE = 20
const fleetPage = atom(0)

const updates = atom<UpdateView | null>(null)
const updateError = atom<MessageKey | null>(null)
const updatesOpen = atom(false)
const selectedVersion = atom('')
const managedNode = atom('')
const confirmedDowngrade = atom('')
let updateSeq = 0
let updateExpiry: ReturnType<typeof setTimeout> | undefined
let retryExpiry: ReturnType<typeof setTimeout> | undefined

// Recheck on every render too: timers can be delayed while a panel is suspended.
function currentUpdates(): UpdateView | null {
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

function clearUpdateTimers() {
  clearTimeout(updateExpiry)
  clearTimeout(retryExpiry)
}

function scheduleUpdateDeadlines() {
  clearUpdateTimers()
  const view = currentUpdates()
  if (!view || !panelSignal || panelSignal.aborted) return
  const arm = (at: number) => setTimeout(() => {
    if (!panelSignal || panelSignal.aborted) return
    // Revoke expired advice locally before waiting on any RPC. Preserve the
    // other deadline even if the worker is slow, unavailable or returns an error.
    set(updates, currentUpdates())
    scheduleUpdateDeadlines()
    if (Date.now() >= at) void loadUpdates()
  }, Math.max(1, Math.min(86_400_000, at - Date.now())))
  if (view.retryAt != null) retryExpiry = arm(view.retryAt)
  if (view.expiresAt != null) updateExpiry = arm(view.expiresAt)
}

async function loadUpdates(action: 'read' | 'check' | Partial<UpdatePrefs> = 'read'): Promise<void> {
  const seq = ++updateSeq
  try {
    const view = await (action === 'read' ? plugin.request('orcaTunnel.getUpdates') :
      action === 'check' ? plugin.request('orcaTunnel.checkUpdates') :
      plugin.request('orcaTunnel.setUpdatePrefs', action))
    if (seq !== updateSeq || panelSignal?.aborted) return
    const previous = read(updates)
    set(updateError, null)
    set(updates, view)
    if (view.source !== previous?.source || !view.versions.some(v => v.version === read(selectedVersion))) {
      set(selectedVersion, '')
      set(confirmedDowngrade, '')
    }
  } catch {
    if (seq !== updateSeq || panelSignal?.aborted) return
    const previous = currentUpdates()
    if (previous) set(updates, { ...previous, checking: false })
    set(updateError, 'updates.rpcFailed')
  } finally {
    if (seq === updateSeq) scheduleUpdateDeadlines()
  }
}

const draftRelayHost = atom('')
const draftServerId = atom('')
const draftLocalOrcaPort = atom('6768')
const draftAutoConnect = atom(false)
const draftToken = atom('')
const saving = atom(false)
const pairingInput = atom('')
const pairingOutput = atom('')
const pairingQrRows = atom<QrRun[][] | null>(null)
const pairingQrDim = atom(0)
const pairingQrError = atom<MessageKey | null>(null)
const pairingBusy = atom(false)
const pairingManualOpen = atom(false)
const pairingExpiresAt = atom<number | null>(null)
let pairingOpSeq = 0
let pairingExpiryTimer: ReturnType<typeof setTimeout> | undefined
const settingsExpanded = atom(true)
/** Once true, status broadcasts must not auto-collapse an expanded settings section. */
let settingsUserExpanded = false
let sawConnected = false
/** Skip pairing-cache invalidation until the first getState/status snapshot. */
let pairingStatusPrimed = false

const diagnoseLoading = atom(false)
const diagnoseResult = atom<DiagnoseResult | null>(null)

let panelSignal: AbortSignal | null = null
let fleetRequestSeq = 0
let fleetContextGen = 0
let fleetAutoTimer: ReturnType<typeof setInterval> | null = null
let diagnoseRequestSeq = 0
let diagnoseContextGen = 0

function currentLocale(): Locale {
  return resolveLocale(read(configuredLocale), env.locale)
}

function draftsDirty(): boolean {
  return (
    read(draftRelayHost).trim() !== read(savedRelayHost).trim() ||
    read(draftServerId).trim() !== read(savedServerId).trim() ||
    read(draftLocalOrcaPort).trim() !== read(savedLocalOrcaPort).trim() ||
    read(draftAutoConnect) !== read(savedAutoConnect) ||
    read(draftToken).trim().length > 0
  )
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

function applyStatus(state: BridgeState, opts?: { collapseSettings?: boolean }): void {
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

  if (fleetContextChanged) {
    set(fleetPage, 0)
    set(selectedEndpoint, '')
    set(managedNode, '')
    set(confirmedDowngrade, '')
    fleetContextGen++
    fleetRequestSeq++
    set(fleetLoading, false)
    // Rebuild auto-refresh timer against the new context if still enabled
    if (read(fleetAutoRefresh) && !panelSignal?.aborted) {
      syncFleetAutoRefresh(true)
    }
  }

  if (diagnoseContextChanged) {
    invalidatePanelDiagnose()
  }

  if (pairingStatusPrimed && pairingContextChanged) {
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
  } else if (!state.hasToken || !state.config.relayHost || fleetContextChanged) {
    set(fleet, null)
  }
  set(
    logsText,
    state.logs
      .slice()
      .reverse()
      .map((e) => {
        const ts = new Date(e.at).toISOString().slice(11, 19)
        return `[${ts}] ${e.level}: ${e.message}`
      })
      .join('\n')
  )

  // Collapse only on first transition into connected, or after an explicit save.
  // Never fold on heartbeat. Unsaved drafts still keep the form visible via showSettings.
  if (state.status !== 'connected') {
    sawConnected = false
    settingsUserExpanded = false
    set(settingsExpanded, true)
  } else if (opts?.collapseSettings || (!sawConnected && !settingsUserExpanded)) {
    sawConnected = true
    settingsUserExpanded = false
    set(settingsExpanded, false)
  } else {
    sawConnected = true
  }
}

function syncDraftsFromConfig(config: RelayConfig): void {
  set(draftRelayHost, config.relayHost)
  set(draftServerId, config.serverId)
  set(draftLocalOrcaPort, String(config.localOrcaPort))
  set(draftAutoConnect, config.autoConnect)
  set(savedLocalOrcaPort, String(config.localOrcaPort))
  set(savedAutoConnect, config.autoConnect)
}

function statusTone(s: BridgeStatus): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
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

async function refreshFleet(opts?: { force?: boolean }): Promise<void> {
  if (!opts?.force && read(fleetLoading)) return
  const seq = ++fleetRequestSeq
  const ctxGen = fleetContextGen
  set(fleetLoading, true)
  try {
    const result = await plugin.request('orcaTunnel.fetchFleet')
    if (panelSignal?.aborted || seq !== fleetRequestSeq || ctxGen !== fleetContextGen) return
    if (!result.ok && result.stale) return
    set(fleet, result)
  } catch (err) {
    if (panelSignal?.aborted || seq !== fleetRequestSeq || ctxGen !== fleetContextGen) return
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
    if (!panelSignal?.aborted && seq === fleetRequestSeq) {
      set(fleetLoading, false)
    }
  }
}

async function runDiagnose(): Promise<void> {
  const seq = ++diagnoseRequestSeq
  const ctxGen = diagnoseContextGen
  set(diagnoseLoading, true)
  try {
    const result = await plugin.request('orcaTunnel.diagnose')
    if (
      panelSignal?.aborted ||
      seq !== diagnoseRequestSeq ||
      ctxGen !== diagnoseContextGen
    ) {
      return
    }
    if (result.stale) {
      set(diagnoseResult, null)
      return
    }
    set(diagnoseResult, result)
  } catch (err) {
    if (
      panelSignal?.aborted ||
      seq !== diagnoseRequestSeq ||
      ctxGen !== diagnoseContextGen
    ) {
      return
    }
    set(notice, err instanceof Error ? err.message : String(err))
  } finally {
    if (!panelSignal?.aborted && seq === diagnoseRequestSeq) {
      set(diagnoseLoading, false)
    }
  }
}

async function refreshState(): Promise<void> {
  const state = await plugin.request('orcaTunnel.getState')
  if (panelSignal?.aborted) return
  applyStatus(state)
  syncDraftsFromConfig(state.config)
  set(loading, false)
  if (!state.fleet && state.hasToken && state.config.relayHost) {
    void refreshFleet({ force: true })
  }
}

function draftRelayChanged(): boolean {
  const allowInsecureLoopback = read(savedAllowInsecureLoopback)
  return relayTarget({ relayHost: read(draftRelayHost), allowInsecureLoopback }) !==
    relayTarget({ relayHost: read(savedRelayHost), allowInsecureLoopback })
}

// Both save buttons submit the displayed authority with the draft secret in one RPC.
async function saveConfig(): Promise<void> {
  if (read(saving)) return
  const port = read(draftLocalOrcaPort)
  const relayHost = read(draftRelayHost).trim()
  const serverId = read(draftServerId).trim()
  const autoConnect = read(draftAutoConnect)
  const token = read(draftToken).trim()
  const replacingToken = !!token && read(hasToken) && !draftRelayChanged()
  set(saving, true)
  try {
    const state = await plugin.request('orcaTunnel.saveConfig', {
      relayHost, serverId, autoConnect,
      localOrcaPort: Number.parseInt(port, 10) || 6768,
      ...(token ? { token } : {})
    })
    if (panelSignal?.aborted) return
    settingsUserExpanded = false
    applyStatus(state, { collapseSettings: true })
    if (relayHost === read(draftRelayHost).trim() && serverId === read(draftServerId).trim() &&
        port === read(draftLocalOrcaPort) && autoConnect === read(draftAutoConnect)) {
      syncDraftsFromConfig(state.config)
    }
    if (token === read(draftToken).trim()) set(draftToken, '')
    set(notice, t(currentLocale(), token ? 'notice.tokenSaved' : 'notice.settingsSaved'))
    // A standalone rotation must not trigger a speculative Fleet request to the prior relay.
    if (!replacingToken && state.hasToken && state.config.relayHost && !draftRelayChanged()) {
      void refreshFleet({ force: true })
    }
  } catch (err) {
    if (panelSignal?.aborted) return
    const message = err instanceof Error ? err.message : t(currentLocale(), 'worker.saveFailed')
    set(notice, redactSecrets(message, [token]))
  } finally {
    set(saving, false)
  }
}

async function clearToken(): Promise<void> {
  set(draftToken, '')
  set(selectedEndpoint, '')
  invalidatePanelDiagnose()
  try {
    const state = await plugin.request('orcaTunnel.clearToken')
    if (panelSignal?.aborted) return
    applyStatus(state)
    set(notice, t(currentLocale(), 'notice.tokenCleared'))
  } catch {
    const state = await plugin.request('orcaTunnel.getState').catch(() => null)
    if (panelSignal?.aborted) return
    if (state) applyStatus(state)
    set(notice, t(currentLocale(), 'worker.clearFailed'))
  }
}

async function switchLocale(next: Locale): Promise<void> {
  try {
    const state = await plugin.request('orcaTunnel.saveConfig', { locale: next })
    if (panelSignal?.aborted) return
    applyStatus(state)
    set(notice, t(next, 'app.switchedLocale'))
  } catch (err) {
    if (panelSignal?.aborted) return
    set(notice, err instanceof Error ? err.message : String(err))
  }
}

function resetDrafts(): void {
  void plugin.request('orcaTunnel.getState').then((state) => {
    if (panelSignal?.aborted) return
    applyStatus(state)
    syncDraftsFromConfig(state.config)
    set(draftToken, '')
    set(notice, t(currentLocale(), 'notice.draftsReset'))
  })
}

function syncFleetAutoRefresh(enabled: boolean): void {
  clearFleetAutoTimer()
  if (!enabled || panelSignal?.aborted || !read(hasToken) || !read(savedRelayHost)) return
  fleetAutoTimer = setInterval(() => {
    if (panelSignal?.aborted || !read(fleetAutoRefresh)) {
      clearFleetAutoTimer()
      return
    }
    if (!read(hasToken) || !read(savedRelayHost) || draftRelayChanged() || read(saving)) return
    void refreshFleet({ force: true })
  }, 15_000)
}

export function setup(ctx: PanelContext): () => void {
  panelSignal = ctx.signal
  pairingOpSeq++
  clearPairingExpiryTimer()
  clearUpdateTimers()
  set(fleetPage, 0)
  set(selectedVersion, '')
  set(managedNode, '')
  set(confirmedDowngrade, '')
  set(updatesOpen, false)
  set(updates, null)
  ctx.subscriptions.push(plugin.on('orcaTunnel.updatesChanged', () => void loadUpdates()))
  void loadUpdates()
  fleetRequestSeq = 0
  fleetContextGen = 0
  diagnoseRequestSeq = 0
  diagnoseContextGen = 0
  settingsUserExpanded = false
  sawConnected = false
  pairingStatusPrimed = false
  clearFleetAutoTimer()
  ctx.subscriptions.push(
    plugin.on('orcaTunnel.state', (payload) => {
      const prevStatus = read(status)
      applyStatus(payload)
      if (
        prevStatus !== 'connected' &&
        payload.status === 'connected' &&
        payload.hasToken &&
        payload.config.relayHost && !draftRelayChanged() && !read(saving)
      ) {
        void refreshFleet({ force: true })
      }
    })
  )
  const restoreSeq = pairingOpSeq
  clearPairingView({ clearManual: true })
  void refreshState()
    .then(() => {
      if (panelSignal?.aborted) return
      return restoreLatestPairing(restoreSeq)
    })
    .catch((err) => {
      if (panelSignal?.aborted) return
      set(loading, false)
      set(notice, err instanceof Error ? err.message : String(err))
    })
  // Restore auto-refresh timer if the switch was left on across remounts of this module
  if (read(fleetAutoRefresh)) {
    syncFleetAutoRefresh(true)
  }
  return () => {
    if (panelSignal === ctx.signal) {
      set(draftToken, '')
      panelSignal = null
      updateSeq++
      clearUpdateTimers()
      fleetRequestSeq++
      fleetContextGen++
      diagnoseRequestSeq++
      diagnoseContextGen++
      pairingOpSeq++
      clearPairingExpiryTimer()
      clearFleetAutoTimer()
    }
  }
}

export default function Panel() {
  const locale = currentLocale()

  if (read(loading)) {
    return (
      <Stack gap="md">
        <Spinner label={t(locale, 'app.loading')} />
      </Stack>
    )
  }

  const st = read(status)
  const lat = read(latencyMs)
  const endpoint = read(clientEndpoint)
  const err = formatLocalizedError(
    locale,
    read(lastErrorCode),
    read(lastErrorParams),
    read(lastError),
    read(lastErrorDetail)
  )
  const msg = read(notice)
  const tokenSet = read(hasToken) && !draftRelayChanged()
  const relay = read(draftRelayHost).trim()
  const connected = read(connectedAt)
  const showSettings = read(settingsExpanded) || st !== 'connected' || draftsDirty()

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap gap="xs">
        <Heading>Orca Tunnel</Heading>
        <Row gap="xs" align="center">
          <Badge tone={statusTone(st)}>{statusLabel(st, locale)}</Badge>
          <Button
            size="xs"
            variant={locale === 'en' ? 'solid' : 'ghost'}
            onPress={() => void switchLocale('en')}
          >
            EN
          </Button>
          <Button
            size="xs"
            variant={locale === 'zh-CN' ? 'solid' : 'ghost'}
            onPress={() => void switchLocale('zh-CN')}
          >
            中文
          </Button>
        </Row>
      </Row>
      <Text muted size="xs">
        {t(locale, 'app.subtitle')}
      </Text>

      {msg ? (
        <Text size="sm" tone="accent">
          {msg}
        </Text>
      ) : null}
      {err ? (
        <Text size="sm" tone="danger">
          {err}
        </Text>
      ) : null}

      <Card title={t(locale, 'card.status.title')} description={t(locale, 'card.status.desc')}>
        <Stack gap="sm">
          <Row gap="sm" wrap>
            <Text size="sm">
              {t(locale, 'status.latency')}{' '}
              <Text weight="semibold">{lat == null ? '—' : `${Math.round(lat)}ms`}</Text>
            </Text>
            <Text size="sm">
              {t(locale, 'status.sessions')}{' '}
              <Text weight="semibold">{String(read(activeSessions))}</Text>
            </Text>
          </Row>
          {connected != null ? (
            <Row gap="xs" align="center">
              <Text size="sm" muted>
                {t(locale, 'status.connectedSince')}
              </Text>
              <RelativeTime at={connected} />
            </Row>
          ) : null}
          {endpoint ? (
            <Text size="xs">
              {t(locale, 'status.clientEndpoint')} <Code>{endpoint}</Code>
            </Text>
          ) : (
            <Text size="xs" muted>
              {t(locale, 'status.clientEndpointUnset')}
            </Text>
          )}
          <ToolbarConnect locale={locale} />
        </Stack>
      </Card>

      <DiagnoseCard locale={locale} />

      <UpdatesCard locale={locale} />

      <FleetCard locale={locale} />

      <Card title={t(locale, 'card.settings.title')} description={t(locale, 'card.settings.desc')}>
        <Stack gap="sm">
          {!showSettings ? (
            <Stack gap="xs">
              <Text size="sm">
                {t(locale, 'settings.connectedSummary', {
                  host: read(authenticated)?.relayHost || read(savedRelayHost) || '—',
                  serverId: read(authenticated)?.serverId || read(savedServerId) || '—'
                })}
              </Text>
              <Text size="xs" muted>
                {t(locale, 'settings.compactHint')}
              </Text>
              <Button
                size="sm"
                variant="outline"
                onPress={() => {
                  settingsUserExpanded = true
                  set(settingsExpanded, true)
                }}
              >
                {t(locale, 'settings.editConfig')}
              </Button>
            </Stack>
          ) : (
            <Stack gap="sm">
              {st === 'connected' && !draftsDirty() ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onPress={() => {
                    settingsUserExpanded = false
                    set(settingsExpanded, false)
                  }}
                >
                  {t(locale, 'settings.hideConfig')}
                </Button>
              ) : null}
              <Input
                label={t(locale, 'settings.relayHost')}
                placeholder={t(locale, 'settings.relayHostPlaceholder')}
                value={read(draftRelayHost)}
                onChange={(v) => set(draftRelayHost, v)}
              />
              <Input
                label={t(locale, 'settings.serverId')}
                placeholder={t(locale, 'settings.serverIdPlaceholder')}
                value={read(draftServerId)}
                onChange={(v) => set(draftServerId, v)}
              />
              <Input
                label={t(locale, 'settings.localPort')}
                value={read(draftLocalOrcaPort)}
                onChange={(v) => set(draftLocalOrcaPort, v)}
              />
              <Switch
                label={t(locale, 'settings.autoConnect')}
                checked={read(draftAutoConnect)}
                onChange={(v) => set(draftAutoConnect, v)}
              />
              <Row gap="xs" wrap>
                <Button disabled={read(saving)} onPress={() => void saveConfig()}>{t(locale, 'settings.save')}</Button>
                <Button variant="ghost" onPress={resetDrafts}>
                  {t(locale, 'settings.reset')}
                </Button>
              </Row>
            </Stack>
          )}
          <Switch
            label={t(locale, 'settings.checkUpdates')}
            checked={read(updates)?.checkUpdates ?? false}
            onChange={checkUpdates => void loadUpdates({ checkUpdates })}
          />
          <Text size="xs" muted>{t(locale, 'settings.updatePrivacy')}</Text>
        </Stack>
      </Card>

      <Card title={t(locale, 'card.token.title')} description={t(locale, 'card.token.desc')}>
        <Stack gap="sm">
          <Text size="sm">
            {t(locale, 'token.status')}{' '}
            <Badge tone={tokenSet ? 'success' : 'neutral'}>
              {tokenSet ? t(locale, 'token.set') : t(locale, 'token.notSet')}
            </Badge>
          </Text>
          {relay && (!tokenSet || read(draftToken).trim()) ? (
            <Text size="sm" tone="warning">
              {t(locale, tokenSet ? 'token.replacing' : 'token.relayRequired', { host: relay })}
            </Text>
          ) : null}
          {showSettings ? (
            <>
              <Input
                label={t(locale, 'token.inputLabel')}
                type="password"
                placeholder={
                  tokenSet ? t(locale, 'token.placeholderSet') : t(locale, 'token.placeholderUnset')
                }
                value={read(draftToken)}
                onChange={(v) => set(draftToken, v)}
              />
              <Row gap="xs" wrap>
                <Button
                  disabled={read(saving)}
                  onPress={() => {
                    if (read(draftToken).trim()) void saveConfig()
                    else set(notice, t(currentLocale(), 'notice.enterTokenFirst'))
                  }}
                >
                  {t(locale, 'token.save')}
                </Button>
                <Button variant="ghost" tone="danger" onPress={() => void clearToken()}>
                  {t(locale, 'token.clear')}
                </Button>
              </Row>
            </>
          ) : null}
        </Stack>
      </Card>

      <PairingCard locale={locale} />

      <Card title={t(locale, 'card.logs.title')} description={t(locale, 'card.logs.desc')}>
        <Stack gap="sm">
          <Row gap="xs">
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                void plugin.request('orcaTunnel.clearLogs').then((state) => applyStatus(state))
              }}
            >
              {t(locale, 'logs.clear')}
            </Button>
          </Row>
          <Textarea
            label={t(locale, 'logs.label')}
            labelHidden
            rows={8}
            value={read(logsText) || t(locale, 'logs.empty')}
            onChange={() => {
              /* read-only display */
            }}
          />
        </Stack>
      </Card>
    </Stack>
  )
}

function diagnoseTone(
  status: 'ok' | 'warn' | 'fail' | 'skip'
): 'success' | 'warning' | 'danger' | 'neutral' {
  switch (status) {
    case 'ok':
      return 'success'
    case 'warn':
      return 'warning'
    case 'fail':
      return 'danger'
    default:
      return 'neutral'
  }
}

function DiagnoseCard({ locale }: { locale: Locale }) {
  const result = read(diagnoseResult)
  const busy = read(diagnoseLoading)
  const showPmtuHint = read(lastErrorCode) === 'bridge.hintPmtuBlackhole'
  return (
    <Card title={t(locale, 'card.diagnose.title')} description={t(locale, 'card.diagnose.desc')}>
      <Stack gap="sm">
        {showPmtuHint ? (
          <Text size="xs" muted>
            {t(locale, 'diagnose.pmtuHint')}
          </Text>
        ) : null}
        <Button
          size="sm"
          icon="activity"
          disabled={busy}
          onPress={() => void runDiagnose()}
        >
          {busy ? t(locale, 'diagnose.running') : t(locale, 'diagnose.run')}
        </Button>
        {busy && !result ? <Spinner label={t(locale, 'diagnose.running')} /> : null}
        {result ? (
          <Stack gap="xs">
            {result.items.map((item) => {
              const titleKey =
                item.id === 'config'
                  ? 'diagnose.item.config'
                  : item.id === 'health'
                    ? 'diagnose.item.health'
                    : item.id === 'auth'
                      ? 'diagnose.item.auth'
                      : 'diagnose.item.localOrca'
              const msg =
                formatLocalizedError(
                  locale,
                  item.messageCode,
                  item.messageParams ?? null,
                  null,
                  item.detail ?? null
                ) ?? t(locale, item.messageCode, item.messageParams)
              return (
                <Box key={item.id} border padding="sm" radius="md" gap="xs">
                  <Row justify="between" align="center" wrap gap="xs">
                    <Text size="sm" weight="semibold">
                      {t(locale, titleKey)}
                    </Text>
                    <Badge tone={diagnoseTone(item.status)}>
                      {t(
                        locale,
                        item.status === 'ok'
                          ? 'diagnose.status.ok'
                          : item.status === 'warn'
                            ? 'diagnose.status.warn'
                            : item.status === 'fail'
                              ? 'diagnose.status.fail'
                              : 'diagnose.status.skip'
                      )}
                    </Badge>
                  </Row>
                  <Text size="xs">{msg}</Text>
                  {item.latencyMs != null ? (
                    <Text size="xs" muted>
                      {Math.round(item.latencyMs)}ms
                    </Text>
                  ) : null}
                </Box>
              )
            })}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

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

function clearPairingExpiryTimer(): void {
  if (pairingExpiryTimer != null) {
    clearTimeout(pairingExpiryTimer)
    pairingExpiryTimer = undefined
  }
}

function armPairingExpiry(expiresAt: number | undefined, pairingUrl?: string): void {
  clearPairingExpiryTimer()
  if (expiresAt == null || !Number.isFinite(expiresAt)) return
  const boundUrl = pairingUrl ?? read(pairingOutput)
  const delay = Math.max(1, expiresAt - Date.now())
  pairingExpiryTimer = setTimeout(() => {
    pairingExpiryTimer = undefined
    if (panelSignal?.aborted) return
    if (read(pairingOutput) !== boundUrl) return
    if (read(pairingExpiresAt) !== expiresAt) return
    if (Date.now() < expiresAt) {
      armPairingExpiry(expiresAt, boundUrl)
      return
    }
    clearPairingView({ clearManual: true, keepBusy: read(pairingBusy) })
    set(notice, t(currentLocale(), 'notice.pairingExpired'))
  }, delay)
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

function pairingStillCurrent(seq: number, epoch: number): boolean {
  return !panelSignal?.aborted && seq === pairingOpSeq && epoch === read(savedPairingEpoch)
}

function beginPairingOp(): { seq: number; epoch: number } {
  return { seq: ++pairingOpSeq, epoch: read(savedPairingEpoch) }
}

function invertQrRows(rows: QrRun[][]): QrRun[][] {
  return rows.map((row) => row.map((run) => ({ dark: !run.dark, len: run.len })))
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
  noticeKey?: MessageKey,
  noticeParams?: Record<string, string | number>
): void {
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
  armPairingExpiry(r.expiresAt, r.pairingUrl)
  if (noticeKey) {
    set(
      notice,
      noticeParams ? t(currentLocale(), noticeKey, noticeParams) : t(currentLocale(), noticeKey)
    )
  }
}

async function restoreLatestPairing(seq = pairingOpSeq): Promise<void> {
  const epoch = read(savedPairingEpoch)
  try {
    const latest = await plugin.request('orcaTunnel.getLatestPairing')
    if (!pairingStillCurrent(seq, epoch)) return
    if (!latest.ok || !latest.pairing) return
    applyPairingSuccess(latest.pairing)
  } catch {
    // Missing cache or older worker: leave the empty pairing card.
  }
}

function generatePairing(mode: 'desktop' | 'mobile'): void {
  if (read(pairingBusy)) return
  const op = beginPairingOp()
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.generatePairing', { platform: mode })
    .then((r) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      if (r.ok) {
        applyPairingSuccess(
          r,
          mode === 'mobile' ? 'notice.mobilePairingReady' : 'notice.desktopPairingReady'
        )
      } else {
        set(notice, pairingNoticeError(r.error))
      }
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch)) set(pairingBusy, false)
    })
}

function PairingQr({ rows, dim, locale }: { rows: QrRun[][]; dim: number; locale: Locale }) {
  const drawn = env.theme.colorScheme === 'dark' ? invertQrRows(rows) : rows
  const nodes = countQrRunNodes(drawn)
  if (nodes > QR_NODE_BUDGET) {
    return (
      <Callout tone="warning" title={t(locale, 'pairing.qrBudget')}>
        <Text size="xs">{t(locale, 'pairing.qrBudget')}</Text>
      </Callout>
    )
  }
  const totalPx = dim * QR_MODULE_PX
  return (
    <Box
      key="pairing-qr"
      background="card"
      shrink={false}
      width={totalPx}
      height={totalPx}
      gap="none"
    >
      {drawn.map((row, y) => (
        <Box key={`qr-row-${y}`} direction="row" height={QR_MODULE_PX} gap="none">
          {row.map((run, i) =>
            run.dark ? (
              <Box
                key={`qr-${y}-${i}`}
                width={QR_MODULE_PX * run.len}
                height={QR_MODULE_PX}
                border="accent"
              >
                <Box height={2} border="accent" />
              </Box>
            ) : (
              <Box
                key={`qr-${y}-${i}`}
                width={QR_MODULE_PX * run.len}
                height={QR_MODULE_PX}
              />
            )
          )}
        </Box>
      ))}
    </Box>
  )
}

function rewriteManualPairing(): void {
  if (read(pairingBusy)) return
  const pairing = read(pairingInput)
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
  const op = beginPairingOp()
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.rewritePairing', { pairing })
    .then((r) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      if (r.ok) {
        applyPairingSuccess(r, 'notice.rewroteEndpoint', { endpoint: r.endpoint })
      } else {
        set(notice, pairingNoticeError(r.error))
      }
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch)) set(pairingBusy, false)
    })
}

function clearPairingFromPanel(): void {
  const op = beginPairingOp()
  set(pairingBusy, true)
  void plugin
    .request('orcaTunnel.clearLatestPairing')
    .then((result) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      if (!result.ok) {
        set(notice, pairingNoticeError(result.error))
        return
      }
      clearPairingView({ clearManual: true })
      set(notice, t(currentLocale(), 'notice.pairingCleared'))
    })
    .catch((err) => {
      if (!pairingStillCurrent(op.seq, op.epoch)) return
      set(notice, pairingRequestError(err))
    })
    .finally(() => {
      if (pairingStillCurrent(op.seq, op.epoch)) set(pairingBusy, false)
    })
}

function PairingCard({ locale }: { locale: Locale }) {
  const output = read(pairingOutput)
  const qrRows = read(pairingQrRows)
  const qrDim = read(pairingQrDim)
  const qrErr = read(pairingQrError)
  const busy = read(pairingBusy)
  return (
    <Card title={t(locale, 'card.pairing.title')} description={t(locale, 'card.pairing.desc')}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Button size="sm" disabled={busy} onPress={() => generatePairing('desktop')}>
            {t(locale, 'pairing.genDesktop')}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onPress={() => generatePairing('mobile')}
          >
            {t(locale, 'pairing.genMobile')}
          </Button>
          {output ? (
            <Button size="sm" variant="ghost" onPress={() => clearPairingFromPanel()}>
              {t(locale, 'pairing.clear')}
            </Button>
          ) : null}
        </Row>

        {output ? (
          <Stack gap="xs">
            <Text size="xs" muted>
              {t(locale, 'pairing.outputLabel')}
            </Text>
            <Code block>{output}</Code>
            {qrRows && qrDim > 0 ? (
              <Stack gap="xs">
                <Text size="xs" muted>
                  {t(locale, 'pairing.qrLabel')}
                </Text>
                <Box align="center" justify="center">
                  <PairingQr rows={qrRows} dim={qrDim} locale={locale} />
                </Box>
              </Stack>
            ) : qrErr ? (
              <Callout tone="warning" title={t(locale, 'pairing.qrTooLarge')}>
                <Text size="xs">{t(locale, qrErr)}</Text>
              </Callout>
            ) : null}
          </Stack>
        ) : (
          <Text size="xs" muted>
            {t(locale, 'pairing.qrEmpty')}
          </Text>
        )}

        <Collapsible
          title={t(locale, 'pairing.manualToggle')}
          open={read(pairingManualOpen)}
          onChange={(open) => set(pairingManualOpen, open)}
        >
          <Stack gap="sm">
            <Textarea
              label={t(locale, 'pairing.inputLabel')}
              rows={3}
              maxLength={PAIRING_URL_DISPLAY_MAX}
              value={read(pairingInput)}
              onChange={(v) => set(pairingInput, v)}
            />
            <Button disabled={busy} onPress={() => rewriteManualPairing()}>
              {t(locale, 'pairing.rewrite')}
            </Button>
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function selectedItem(view: UpdateView | null) {
  return view?.versions.find(v => v.version === read(selectedVersion)) ?? view?.versions[0]
}

function UpdatesCard({ locale }: { locale: Locale }) {
  const view = currentUpdates()
  const current = view?.currentVersion ?? PLUGIN_VERSION
  const latest = view?.latestVersion
  const ignored = view?.ignoredVersion
  const selected = selectedItem(view)
  const error = read(updateError) ?? view?.errorCode
  const newer = latest && compareVersions(latest, current) === 1 && latest !== ignored
  return (
    <Card title={t(locale, 'updates.title')}>
      <Stack gap="xs">
        <Row gap="xs" wrap align="center">
          <Text size="sm">{t(locale, 'updates.current', { version: current })}</Text>
          {latest && view?.source === 'github' ? (
            <Badge tone={newer ? 'accent' : 'neutral'}>{t(locale, 'updates.latest', { version: latest })}</Badge>
          ) : (
            <Text size="xs" muted>{latest ? t(locale, 'updates.fleet', { version: latest }) : t(locale, 'updates.unavailable')}</Text>
          )}
          {ignored ? (
            <>
              <Text size="xs" muted>{t(locale, 'updates.ignored', { version: ignored })}</Text>
              <Button size="xs" variant="ghost" onPress={() => void loadUpdates({ ignoredVersion: null })}>
                {t(locale, 'updates.restore')}
              </Button>
            </>
          ) : null}
        </Row>
        <Row gap="xs" wrap align="center">
          <Text size="xs" muted>{t(locale, view?.checkedAt != null ? 'updates.checked' : 'updates.never')}</Text>
          {view?.checkedAt != null ? <RelativeTime at={view.checkedAt} format="short" muted /> : null}
          <Button size="sm" variant="outline" disabled={view?.checking || !!view?.retryAt}
            onPress={() => void loadUpdates('check')}>
            {t(locale, view?.checking ? 'updates.checking' : 'updates.check')}
          </Button>
        </Row>
        {error ? <Text size="xs" tone="warning">{t(locale, error)}</Text> : null}
        {view?.retryAt ? <Text size="xs">{t(locale, 'updates.retry', { time: new Date(view.retryAt).toLocaleString(locale) })}</Text> : null}
        {view?.stale ? <Text size="xs" tone="warning">{t(locale, 'updates.stale')}</Text> : null}
        <Collapsible title={t(locale, 'updates.details')} open={read(updatesOpen)} onChange={open => {
          set(updatesOpen, open)
          set(confirmedDowngrade, '')
        }}>
          {view && selected ? (
            <Stack gap="xs">
              <Select label={t(locale, 'updates.target')} value={selected.version}
                options={view.versions.map(({ version }) => ({ label: `v${version}`, value: version }))}
                onChange={value => {
                  set(selectedVersion, value)
                  set(confirmedDowngrade, '')
                }} />
              <Link href={versionLink(selected)}>{t(locale, 'updates.github')}</Link>
              <Text size="xs">{selected.kind === 'tag' ? t(locale, 'updates.tag') : selected.summary || t(locale, 'updates.noNotes')}</Text>
              {view.source === 'github' && selected.version !== ignored && compareVersions(selected.version, current) === 1 ? (
                <Button size="xs" variant="ghost" onPress={() => void loadUpdates({ ignoredVersion: selected.version })}>
                  {t(locale, 'updates.ignore', { version: selected.version })}
                </Button>
              ) : null}
              <UpgradeGuide locale={locale} />
            </Stack>
          ) : <Text size="xs" muted>{t(locale, 'updates.needGithub')}</Text>}
        </Collapsible>
      </Stack>
    </Card>
  )
}

function UpgradeGuide({ locale, node }: { locale: Locale; node?: FleetServerNode }) {
  const view = currentUpdates()
  // Never interpolate a relay-supplied target (including the Fleet maximum).
  const target = view?.source === 'github' && !view.stale ? selectedItem(view)?.version : null
  const current = node ? node.meta?.version : view?.currentVersion
  const platform = node?.meta?.platform
  const plugin = !node || node.meta?.mode === 'plugin'
  const sessions = node?.activeSessions ?? read(activeSessions)
  const info = (key: MessageKey) => <Text size="xs">{t(locale, key)}</Text>
  function instructions() {
    const unix = platform === 'darwin' || platform === 'linux'
    const supported = plugin ? unix || platform === 'win32' : unix && node.meta?.mode === 'headless'
    if (!isStableVersion(current) || (node && !supported)) return info('updates.verify')
    if (!isStableVersion(target)) return info('updates.needGithub')
    if (plugin && compareVersions(target, PLUGIN_ID_MIN_VERSION) === -1) {
      return (
        <Stack gap="xs">
          {info('updates.copy')}
          <Input label={t(locale, 'updates.list')} value="orca plugin list --environment local --json" />
          <Text size="xs" tone="warning">{t(locale, 'updates.legacyPluginId', { version: PLUGIN_ID_MIN_VERSION })}</Text>
        </Stack>
      )
    }
    const headlessDesktopOnly =
      !plugin &&
      target === PLUGIN_ID_MIN_VERSION &&
      compareVersions(current, MIN_COMPAT_SERVER_VERSION) !== -1 &&
      compareVersions(current, target) === -1
    if (headlessDesktopOnly) {
      return <Text size="xs">{t(locale, 'updates.headlessCompat', { version: PLUGIN_ID_MIN_VERSION })}</Text>
    }
    if (!plugin && platform === 'darwin' && !(current === '0.3.0' && target === '0.3.1')) {
      return info('updates.macUnsupported')
    }
    const downgrade = compareVersions(target, current) === -1
    if (downgrade && !read(selectedVersion)) return info('updates.ahead')
    const confirmation = `${node?.serverId ?? ''}:${current}:${target}`
    if (downgrade && read(confirmedDowngrade) !== confirmation) {
      return (
        <Callout tone="warning" title={t(locale, 'updates.downgrade', { version: target })}>
          <Button size="sm" variant="outline" onPress={() => set(confirmedDowngrade, confirmation)}>
            {t(locale, 'updates.confirm')}
          </Button>
        </Callout>
      )
    }
    const mac = 'bash deploy/bridge/upgrade-macos-bridge.sh --git-repo . --git-ref v0.3.1'
    const migrateDesktop = plugin && compareVersions(current, PLUGIN_ID_MIN_VERSION) === -1
    return (
      <Stack gap="xs">
        {info('updates.copy')}
        {plugin ? (
          migrateDesktop ? (
            <>
              <Input label={t(locale, 'updates.list')} value="orca plugin list --environment local" />
              <Text size="xs" tone="warning">{t(locale, 'updates.migrate')}</Text>
              <Input label={t(locale, 'updates.disable')} value="orca plugin disable super3kl.orca-tunnel --environment local" />
              <Input label={t(locale, 'updates.install')} value={`orca plugin install ${GITHUB_REPO}@v${target} --environment local`} />
            </>
          ) : (
            <>
              <Input label={t(locale, 'updates.list')} value="orca plugin list --environment local --json" />
              {info('updates.plugin')}
              {!downgrade && compareVersions(current, PLUGIN_ID_MIN_VERSION) !== -1 ? (
                <Input label={t(locale, 'updates.follow')} value={`orca plugin update ${PLUGIN_KEY} --environment local`} />
              ) : null}
              <Input label={t(locale, 'updates.install')} value={`orca plugin install ${GITHUB_REPO}@v${target} --environment local`} />
            </>
          )
        ) : platform === 'darwin' ? (
          <>
            {info('updates.mac')}
            <Input label={t(locale, 'updates.dryRun')} value={`${mac} --dry-run`} />
            <Input label={t(locale, 'updates.apply')} value={`${mac} --confirm-oob-channel`} />
          </>
        ) : (
          <>
            {info('updates.linux')}
            <Input label={t(locale, 'updates.commit')} value={`git rev-parse --verify 'v${target}^{commit}'`} />
            <Input label={t(locale, 'updates.service')} value="systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState" />
          </>
        )}
      </Stack>
    )
  }
  return (
    <Stack gap="xs">
      {sessions > 0 ? <Text size="xs" tone="warning">{t(locale, 'updates.active', { count: sessions })}</Text> : null}
      {instructions()}
    </Stack>
  )
}

function platformLabel(locale: Locale, platform?: string): string {
  switch (platform) {
    case 'darwin':
      return t(locale, 'fleet.platformDarwin')
    case 'linux':
      return t(locale, 'fleet.platformLinux')
    case 'win32':
      return t(locale, 'fleet.platformWin32')
    case 'other':
      return t(locale, 'fleet.platformOther')
    default:
      return ''
  }
}

function FleetCard({ locale }: { locale: Locale }) {
  const tokenSet = read(hasToken)
  const host = read(savedRelayHost)
  const localServerId = read(savedServerId)
  const rawSnapshot = read(fleet)
  const snapshot = rawSnapshot ? localizeFleetResult(rawSnapshot, locale) : null
  const isLoading = read(fleetLoading)
  const copyTarget = read(selectedEndpoint)
  const configured = tokenSet && Boolean(host)
  const auto = read(fleetAutoRefresh)
  const pages = snapshot?.ok ? Math.ceil(snapshot.servers.length / FLEET_PAGE_SIZE) : 0
  const page = Math.min(read(fleetPage), Math.max(0, pages - 1))
  const changePage = (next: number) => {
    set(fleetPage, next)
    set(managedNode, '')
    set(confirmedDowngrade, '')
    set(selectedEndpoint, '')
  }
  const view = currentUpdates()
  const target = view?.source === 'github' ? selectedItem(view)?.version : view?.latestVersion

  return (
    <Card title={t(locale, 'card.fleet.title')} description={t(locale, 'card.fleet.desc')}>
      <Stack gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          {snapshot?.ok ? (
            <Row gap="sm" wrap align="center">
              <Text size="xs">
                {t(locale, 'fleet.summaryNodes')}{' '}
                <Text weight="semibold">{String(snapshot.servers.length)}</Text>
              </Text>
              <Text size="xs">
                {t(locale, 'fleet.summaryUptime')}{' '}
                <Text weight="semibold">{formatDuration(snapshot.uptimeMs, locale)}</Text>
              </Text>
              <Row gap="xs" align="center">
                <Text size="xs" muted>
                  {t(locale, 'fleet.summaryUpdated')}
                </Text>
                <RelativeTime at={snapshot.fetchedAt} format="short" muted />
              </Row>
            </Row>
          ) : (
            <Text size="xs" muted>
              {configured ? (isLoading ? t(locale, 'fleet.refreshing') : '') : t(locale, 'fleet.needConfig')}
            </Text>
          )}
          <Button
            size="sm"
            variant="outline"
            icon="refresh"
            disabled={!configured || isLoading}
            onPress={() => void refreshFleet()}
          >
            {isLoading ? t(locale, 'fleet.refreshing') : t(locale, 'fleet.refresh')}
          </Button>
        </Row>

        <Switch
          label={t(locale, 'fleet.autoRefresh')}
          checked={auto}
          disabled={!configured}
          onChange={(v) => {
            set(fleetAutoRefresh, v)
            syncFleetAutoRefresh(v)
          }}
        />

        {!configured ? null : isLoading && !snapshot ? (
          <Spinner label={t(locale, 'fleet.loading')} />
        ) : snapshot && !snapshot.ok && snapshot.serverUpgradeRequired ? (
          <Callout tone="warning" title={t(locale, 'fleet.upgradeTitle')} icon="info">
            <Text size="xs">{t(locale, 'fleet.upgradeBody')}</Text>
          </Callout>
        ) : snapshot && !snapshot.ok ? (
          <Callout tone="danger" title={t(locale, 'fleet.errorTitle')} icon="warning">
            <Text size="xs">{snapshot.error}</Text>
          </Callout>
        ) : snapshot && snapshot.ok && snapshot.servers.length === 0 ? (
          <EmptyState
            title={t(locale, 'fleet.emptyTitle')}
            description={t(locale, 'fleet.emptyDesc')}
            icon="cloud"
          />
        ) : snapshot && snapshot.ok ? (
          <Stack gap="xs">
            {pages > 1 ? (
              <Row justify="between" align="center" wrap gap="xs">
                <Button size="xs" variant="outline" disabled={page === 0} onPress={() => changePage(page - 1)}>
                  {t(locale, 'fleet.previous')}
                </Button>
                <Text size="xs" muted>{t(locale, 'fleet.page', { page: page + 1, pages })}</Text>
                <Button size="xs" variant="outline" disabled={page + 1 === pages} onPress={() => changePage(page + 1)}>
                  {t(locale, 'fleet.next')}
                </Button>
              </Row>
            ) : null}
            {snapshot.servers.slice(page * FLEET_PAGE_SIZE, (page + 1) * FLEET_PAGE_SIZE).map((node) => {
              const isLocal = Boolean(localServerId) && node.serverId === localServerId
              const ep =
                node.endpoint ?? clientEndpointFor({ relayHost: host, serverId: node.serverId })
              const connectedMs = Math.max(0, snapshot.serverTime - node.connectedAt)
              const plat = platformLabel(locale, node.meta?.platform)
              const version = node.meta?.version
              const desktopOnlyHeadless =
                node.meta?.mode === 'headless' &&
                isStableVersion(version) &&
                target === PLUGIN_ID_MIN_VERSION &&
                compareVersions(version, MIN_COMPAT_SERVER_VERSION) !== -1
              const behind = isStableVersion(version) && isStableVersion(target) && compareVersions(version, target) === -1 && !desktopOnlyHeadless
              const open = read(managedNode) === node.serverId
              return (
                <Box
                  key={node.serverId}
                  border={isLocal ? 'accent' : true}
                  radius="md"
                  padding="sm"
                  gap="xs"
                >
                  <Row justify="between" align="center" wrap gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Text size="sm" weight="semibold">
                        {node.serverId}
                      </Text>
                      {isLocal ? (
                        <Badge tone="accent">{t(locale, 'fleet.thisMachine')}</Badge>
                      ) : null}
                      {plat ? <Badge tone="neutral">{plat}</Badge> : null}
                      <Badge tone={behind ? 'warning' : 'neutral'}>
                        {behind ? `${version} → ${target}` : isStableVersion(version) ? `v${version}` : t(locale, 'updates.unknown')}
                      </Badge>
                      {node.meta?.mode === 'headless' ? (
                        <Badge tone="warning">{t(locale, 'fleet.modeHeadless')}</Badge>
                      ) : node.meta?.mode === 'plugin' ? (
                        <Badge tone="accent">{t(locale, 'fleet.modePlugin')}</Badge>
                      ) : null}
                    </Row>
                    <Badge tone={node.activeSessions > 0 ? 'success' : 'neutral'}>
                      {formatSessionCount(node.activeSessions, locale)}
                    </Badge>
                  </Row>
                  <Text size="xs" muted>
                    {t(locale, 'fleet.connectedFor', {
                      duration: formatDuration(connectedMs, locale)
                    })}
                  </Text>
                  <Row gap="xs" align="center" wrap>
                    <Text size="xs" muted>
                      {t(locale, 'fleet.lastSeen')}
                    </Text>
                    <RelativeTime at={node.lastSeenAt} format="short" muted />
                  </Row>
                  {ep ? (
                    <Row justify="between" align="center" wrap gap="xs">
                      <Code>{ep}</Code>
                      <Button
                        size="xs"
                        variant="ghost"
                        icon="copy"
                        onPress={() => {
                          set(selectedEndpoint, ep)
                          set(notice, t(currentLocale(), 'fleet.endpointReady', { endpoint: ep }))
                        }}
                      >
                        {t(locale, 'fleet.copyEndpoint')}
                      </Button>
                    </Row>
                  ) : null}
                  <Collapsible title={t(locale, 'updates.manage')} open={open} onChange={expanded => {
                    set(managedNode, expanded ? node.serverId : '')
                    set(confirmedDowngrade, '')
                  }}>
                    {open ? <UpgradeGuide locale={locale} node={node} /> : null}
                  </Collapsible>
                </Box>
              )
            })}
          </Stack>
        ) : null}

        {copyTarget ? (
          <Stack gap="xs">
            <Input label={t(locale, 'fleet.selectedEndpointLabel')} value={copyTarget} />
            <Row justify="end">
              <Button size="xs" variant="ghost" onPress={() => set(selectedEndpoint, '')}>
                {t(locale, 'fleet.dismiss')}
              </Button>
            </Row>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

function ToolbarConnect({ locale }: { locale: Locale }) {
  const st = read(status)
  const busy = st === 'starting' || st === 'reconnecting'
  return (
    <Row gap="xs" wrap>
      <Button
        size="sm"
        disabled={busy || st === 'connected'}
        onPress={() => {
          void plugin.request('orcaTunnel.connect').then((state) => {
            if (panelSignal?.aborted) return
            applyStatus(state)
            if (state.status === 'connected' && state.hasToken && state.config.relayHost) {
              void refreshFleet({ force: true })
            }
          })
        }}
      >
        {t(locale, 'action.connect')}
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={st === 'stopped'}
        onPress={() => {
          void plugin.request('orcaTunnel.disconnect').then(applyStatus)
        }}
      >
        {t(locale, 'action.disconnect')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onPress={() => {
          void plugin.request('orcaTunnel.reconnect').then((state) => {
            if (panelSignal?.aborted) return
            applyStatus(state)
            if (state.status === 'connected' && state.hasToken && state.config.relayHost) {
              void refreshFleet({ force: true })
            }
          })
        }}
      >
        {t(locale, 'action.reconnect')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={st !== 'connected'}
        onPress={() => {
          void plugin.request('orcaTunnel.ping').then(applyStatus)
        }}
      >
        {t(locale, 'action.testLatency')}
      </Button>
    </Row>
  )
}
