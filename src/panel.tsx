/**
 * Orca Components sidebar panel.
 * Pure atoms — no React hooks/DOM, no direct network, no polling timers for time.
 * Live status pushes update status atoms ONLY and NEVER overwrite unsaved form drafts.
 */
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  EmptyState,
  env,
  Heading,
  Input,
  plugin,
  read,
  RelativeTime,
  Row,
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
  localizeFleetResult,
  statusLabel,
  type BridgeState,
  type BridgeStatus,
  type FleetResult,
  type RelayConfig
} from './protocol.ts'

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

// Saved config summary & locale — updated from worker state without touching drafts
const savedRelayHost = atom('')
const savedServerId = atom('')
const savedAllowInsecureLoopback = atom(false)
const configuredLocale = atom<Locale | undefined>(undefined)

// Relay fleet overview state
const fleet = atom<FleetResult | null>(null)
const fleetLoading = atom(false)
const selectedEndpoint = atom('')

// Draft form — only synced on initial load, after successful saveConfig, or explicit reset
const draftRelayHost = atom('')
const draftServerId = atom('')
const draftLocalOrcaPort = atom('6768')
const draftAutoConnect = atom(false)
const draftToken = atom('')
const pairingInput = atom('')
const pairingOutput = atom('')

let panelSignal: AbortSignal | null = null
let fleetRequestSeq = 0
let fleetContextGen = 0

function currentLocale(): Locale {
  return resolveLocale(read(configuredLocale), env.locale)
}

function invalidatePanelFleetContext(): void {
  fleetContextGen++
  fleetRequestSeq++
  set(fleetLoading, false)
  set(fleet, null)
}

function applyStatus(state: BridgeState): void {
  const prevHost = read(savedRelayHost)
  const prevHasToken = read(hasToken)
  const prevLoopback = read(savedAllowInsecureLoopback)
  const nextLoopback = Boolean(state.config.allowInsecureLoopback)
  const fleetContextChanged =
    (prevHost !== '' && state.config.relayHost !== prevHost) ||
    state.hasToken !== prevHasToken ||
    nextLoopback !== prevLoopback

  set(status, state.status)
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
  set(savedAllowInsecureLoopback, nextLoopback)
  set(configuredLocale, state.config.locale)

  if (fleetContextChanged) {
    fleetContextGen++
    fleetRequestSeq++
    set(fleetLoading, false)
  }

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
}

function syncDraftsFromConfig(config: RelayConfig): void {
  set(draftRelayHost, config.relayHost)
  set(draftServerId, config.serverId)
  set(draftLocalOrcaPort, String(config.localOrcaPort))
  set(draftAutoConnect, config.autoConnect)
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

async function saveConfig(): Promise<void> {
  const port = Number.parseInt(read(draftLocalOrcaPort), 10)
  const state = await plugin.request('orcaTunnel.saveConfig', {
    relayHost: read(draftRelayHost).trim(),
    serverId: read(draftServerId).trim(),
    localOrcaPort: Number.isFinite(port) ? port : 6768,
    autoConnect: read(draftAutoConnect)
  })
  if (panelSignal?.aborted) return
  applyStatus(state)
  syncDraftsFromConfig(state.config)
  set(notice, t(currentLocale(), 'notice.settingsSaved'))
  if (state.hasToken && state.config.relayHost) {
    void refreshFleet({ force: true })
  }
}

async function switchLocale(next: Locale): Promise<void> {
  set(configuredLocale, next)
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

export function setup(ctx: PanelContext): () => void {
  panelSignal = ctx.signal
  fleetRequestSeq = 0
  fleetContextGen = 0
  ctx.subscriptions.push(
    plugin.on('orcaTunnel.state', (payload) => {
      const prevStatus = read(status)
      // Status/log/latency/fleet ONLY — never overwrite unsaved drafts
      applyStatus(payload)
      if (
        prevStatus !== 'connected' &&
        payload.status === 'connected' &&
        payload.hasToken &&
        payload.config.relayHost
      ) {
        void refreshFleet({ force: true })
      }
    })
  )
  void refreshState().catch((err) => {
    if (panelSignal?.aborted) return
    set(loading, false)
    set(notice, err instanceof Error ? err.message : String(err))
  })
  return () => {
    if (panelSignal === ctx.signal) {
      panelSignal = null
      fleetRequestSeq++
      fleetContextGen++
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
  const tokenSet = read(hasToken)
  const connected = read(connectedAt)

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

      <FleetCard locale={locale} />

      <Card title={t(locale, 'card.settings.title')} description={t(locale, 'card.settings.desc')}>
        <Stack gap="sm">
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
          <Row gap="xs">
            <Button onPress={() => void saveConfig()}>{t(locale, 'settings.save')}</Button>
            <Button variant="ghost" onPress={resetDrafts}>
              {t(locale, 'settings.reset')}
            </Button>
          </Row>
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
          <Input
            label={t(locale, 'token.inputLabel')}
            type="password"
            placeholder={
              tokenSet ? t(locale, 'token.placeholderSet') : t(locale, 'token.placeholderUnset')
            }
            value={read(draftToken)}
            onChange={(v) => set(draftToken, v)}
          />
          <Row gap="xs">
            <Button
              onPress={() => {
                const tok = read(draftToken).trim()
                if (!tok) {
                  set(notice, t(currentLocale(), 'notice.enterTokenFirst'))
                  return
                }
                void plugin
                  .request('orcaTunnel.setToken', { token: tok })
                  .then((state) => {
                    if (panelSignal?.aborted) return
                    invalidatePanelFleetContext()
                    applyStatus(state)
                    set(draftToken, '')
                    set(notice, t(currentLocale(), 'notice.tokenSaved'))
                    if (state.config.relayHost) {
                      void refreshFleet({ force: true })
                    }
                  })
                  .catch((e) => set(notice, e instanceof Error ? e.message : String(e)))
              }}
            >
              {t(locale, 'token.save')}
            </Button>
            <Button
              variant="ghost"
              tone="danger"
              onPress={() => {
                void plugin.request('orcaTunnel.clearToken').then((state) => {
                  if (panelSignal?.aborted) return
                  invalidatePanelFleetContext()
                  applyStatus(state)
                  set(draftToken, '')
                  set(selectedEndpoint, '')
                  set(notice, t(currentLocale(), 'notice.tokenCleared'))
                })
              }}
            >
              {t(locale, 'token.clear')}
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title={t(locale, 'card.pairing.title')} description={t(locale, 'card.pairing.desc')}>
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              onPress={() => {
                void plugin
                  .request('orcaTunnel.generatePairing', { platform: 'desktop' })
                  .then((r) => {
                    if (panelSignal?.aborted) return
                    if (r.ok) {
                      set(pairingOutput, r.pairingUrl)
                      set(notice, t(currentLocale(), 'notice.desktopPairingReady'))
                    } else set(notice, r.error)
                  })
              }}
            >
              {t(locale, 'pairing.genDesktop')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                void plugin
                  .request('orcaTunnel.generatePairing', { platform: 'mobile' })
                  .then((r) => {
                    if (panelSignal?.aborted) return
                    if (r.ok) {
                      set(pairingOutput, r.pairingUrl)
                      set(notice, t(currentLocale(), 'notice.mobilePairingReady'))
                    } else set(notice, r.error)
                  })
              }}
            >
              {t(locale, 'pairing.genMobile')}
            </Button>
          </Row>
          <Textarea
            label={t(locale, 'pairing.inputLabel')}
            rows={3}
            value={read(pairingInput)}
            onChange={(v) => set(pairingInput, v)}
          />
          <Button
            onPress={() => {
              void plugin
                .request('orcaTunnel.rewritePairing', { pairing: read(pairingInput) })
                .then((r) => {
                  if (panelSignal?.aborted) return
                  if (r.ok) {
                    set(pairingOutput, r.pairingUrl)
                    set(
                      notice,
                      t(currentLocale(), 'notice.rewroteEndpoint', { endpoint: r.endpoint })
                    )
                  } else set(notice, r.error)
                })
            }}
          >
            {t(locale, 'pairing.rewrite')}
          </Button>
          {read(pairingOutput) ? (
            <Textarea
              label={t(locale, 'pairing.outputLabel')}
              rows={3}
              value={read(pairingOutput)}
              onChange={(v) => set(pairingOutput, v)}
            />
          ) : null}
        </Stack>
      </Card>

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

function FleetCard({ locale }: { locale: Locale }) {
  const tokenSet = read(hasToken)
  const host = read(savedRelayHost)
  const localServerId = read(savedServerId)
  const rawSnapshot = read(fleet)
  const snapshot = rawSnapshot ? localizeFleetResult(rawSnapshot, locale) : null
  const isLoading = read(fleetLoading)
  const copyTarget = read(selectedEndpoint)
  const configured = tokenSet && Boolean(host)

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
            {snapshot.servers.map((node) => {
              const isLocal = Boolean(localServerId) && node.serverId === localServerId
              const ep =
                node.endpoint ?? clientEndpointFor({ relayHost: host, serverId: node.serverId })
              const connectedMs = Math.max(0, snapshot.serverTime - node.connectedAt)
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
