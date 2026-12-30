/**
 * Tab 1: Overview & Online Fleet Nodes.
 * Compact local connection summary + high-density paginated Fleet list.
 */
import {
  Badge,
  Box,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  IconButton,
  Input,
  RelativeTime,
  Row,
  Spinner,
  Stack,
  Switch,
  Text,
  read,
  set
} from 'orca'
import { formatDuration, formatSessionCount, t, type Locale } from '../i18n.ts'
import {
  clientEndpointFor,
  compareVersions,
  isStableVersion,
  localizeFleetResult,
  MIN_COMPAT_SERVER_VERSION,
  PLUGIN_ID_MIN_VERSION,
  PLUGIN_VERSION
} from '../protocol.ts'
import {
  actionableLatestUpdate,
  authenticated,
  clientEndpoint,
  confirmedDowngrade,
  connectedAt,
  currentLocale,
  currentUpdates,
  fleet,
  fleetAutoRefresh,
  fleetLoading,
  fleetPage,
  FLEET_PAGE_SIZE,
  hasToken,
  lastErrorCode,
  managedNode,
  notice,
  openLatestUpdate,
  refreshFleet,
  savedLocalOrcaPort,
  savedRelayHost,
  savedServerId,
  selectedEndpoint,
  selectedUpdateItem,
  syncFleetAutoRefresh
} from './state.ts'
import { UpgradeGuide } from './settings-tab.tsx'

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

function LocalConnectionSummary({ locale }: { locale: Locale }) {
  const endpoint = read(clientEndpoint)
  const connected = read(connectedAt)
  const localPort = read(savedLocalOrcaPort)
  const auth = read(authenticated)
  const activeHost = auth?.relayHost || read(savedRelayHost)
  const activeNode = auth?.serverId || read(savedServerId)
  const view = currentUpdates()
  const current = view?.currentVersion ?? PLUGIN_VERSION
  const latest = actionableLatestUpdate(view)
  const showPmtuHint = read(lastErrorCode) === 'bridge.hintPmtuBlackhole'

  return (
    <Box background="card" border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Text size="sm" weight="semibold">
            {t(locale, 'overview.connectionTitle')}
          </Text>
          {activeHost && activeNode ? (
            <Text size="xs" muted>
              {activeNode}@{activeHost}
            </Text>
          ) : null}
        </Row>
        <Row gap="xs" align="center" wrap>
          <Text size="xs" muted>
            {t(locale, 'hero.localTarget')} 127.0.0.1:{localPort}
          </Text>
          {connected != null ? (
            <Row gap="xs" align="center">
              <Text size="xs" muted>
                {t(locale, 'status.connectedSince')}
              </Text>
              <RelativeTime at={connected} format="short" muted />
            </Row>
          ) : null}
          <Badge tone="neutral">{`v${current}`}</Badge>
          {latest ? (
            <Button size="xs" variant="ghost" tone="accent" onPress={openLatestUpdate}>
              {`→ v${latest}`}
            </Button>
          ) : null}
        </Row>
      </Row>

      {endpoint ? (
        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" align="center" wrap>
            <Text size="xs" muted>
              {t(locale, 'status.clientEndpoint')}
            </Text>
            <Code>{endpoint}</Code>
          </Row>
          <IconButton
            icon="copy"
            size="xs"
            variant="ghost"
            label={t(locale, 'status.clientEndpoint')}
            tooltip={t(locale, 'fleet.copyEndpoint')}
            onPress={() => {
              set(selectedEndpoint, endpoint)
              set(notice, t(currentLocale(), 'fleet.endpointReady', { endpoint }))
            }}
          />
        </Row>
      ) : (
        <Text size="xs" muted>
          {t(locale, 'status.clientEndpointUnset')}
        </Text>
      )}

      {showPmtuHint ? (
        <Callout tone="warning" title={t(locale, 'diagnose.pmtuTitle')} icon="warning">
          <Text size="xs">{t(locale, 'diagnose.pmtuHint')}</Text>
        </Callout>
      ) : null}
    </Box>
  )
}

export function OverviewTab({ locale }: { locale: Locale }) {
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
  const target =
    view?.source === 'github' ? selectedUpdateItem(view)?.version : view?.latestVersion

  return (
    <Stack gap="sm">
      <LocalConnectionSummary locale={locale} />

      <Box background="card" border radius="md" padding="sm" gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" align="center" wrap>
            <Text size="sm" weight="semibold">
              {t(locale, 'card.fleet.title')}
            </Text>
            {snapshot?.ok ? (
              <Row gap="sm" wrap align="center">
                <Badge tone="accent">{String(snapshot.servers.length)}</Badge>
                <Text size="xs" muted>
                  {t(locale, 'fleet.summaryUptime')}{' '}
                  <Text size="xs" weight="semibold">
                    {formatDuration(snapshot.uptimeMs, locale)}
                  </Text>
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
                {configured
                  ? isLoading
                    ? t(locale, 'fleet.refreshing')
                    : ''
                  : t(locale, 'fleet.needConfig')}
              </Text>
            )}
          </Row>

          <Row gap="xs" align="center" wrap>
            <Switch
              label={t(locale, 'fleet.autoRefresh')}
              checked={auto}
              disabled={!configured}
              onChange={(v) => {
                set(fleetAutoRefresh, v)
                syncFleetAutoRefresh(v)
              }}
            />
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={!configured || isLoading}
              onPress={() => void refreshFleet()}
            >
              {isLoading ? t(locale, 'fleet.refreshing') : t(locale, 'fleet.refresh')}
            </Button>
          </Row>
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
            {pages > 1 ? (
              <Row justify="between" align="center" wrap gap="xs">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={page === 0}
                  onPress={() => changePage(page - 1)}
                >
                  {t(locale, 'fleet.previous')}
                </Button>
                <Text size="xs" muted>
                  {t(locale, 'fleet.page', { page: page + 1, pages })}
                </Text>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={page + 1 === pages}
                  onPress={() => changePage(page + 1)}
                >
                  {t(locale, 'fleet.next')}
                </Button>
              </Row>
            ) : null}

            {snapshot.servers
              .slice(page * FLEET_PAGE_SIZE, (page + 1) * FLEET_PAGE_SIZE)
              .map((node) => {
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
                const behind =
                  isStableVersion(version) &&
                  isStableVersion(target) &&
                  compareVersions(version, target) === -1 &&
                  !desktopOnlyHeadless
                const open = read(managedNode) === node.serverId
                return (
                  <Box
                    key={node.serverId}
                    border={isLocal ? 'accent' : true}
                    background={isLocal ? 'muted' : 'none'}
                    radius="md"
                    padding="xs"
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
                          {behind
                            ? `${version} → ${target}`
                            : isStableVersion(version)
                              ? `v${version}`
                              : t(locale, 'updates.unknown')}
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

                    <Row justify="between" align="center" wrap gap="xs">
                      <Row gap="sm" align="center" wrap>
                        <Text size="xs" muted>
                          {t(locale, 'fleet.connectedFor', {
                            duration: formatDuration(connectedMs, locale)
                          })}
                        </Text>
                        <Row gap="xs" align="center">
                          <Text size="xs" muted>
                            {t(locale, 'fleet.lastSeen')}
                          </Text>
                          <RelativeTime at={node.lastSeenAt} format="short" muted />
                        </Row>
                        {ep ? <Code>{ep}</Code> : null}
                      </Row>
                      {ep ? (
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
                      ) : null}
                    </Row>

                    <Collapsible
                      title={t(locale, 'updates.manage')}
                      open={open}
                      onChange={(expanded) => {
                        set(managedNode, expanded ? node.serverId : '')
                        set(confirmedDowngrade, '')
                      }}
                    >
                      {open ? (
                        <Box background="muted" radius="sm" padding="xs">
                          <UpgradeGuide locale={locale} node={node} />
                        </Box>
                      ) : null}
                    </Collapsible>
                  </Box>
                )
              })}
          </Stack>
        ) : null}

        {copyTarget ? (
          <Box background="muted" border="accent" radius="md" padding="xs" gap="xs">
            <Input label={t(locale, 'fleet.selectedEndpointLabel')} value={copyTarget} />
            <Row justify="end">
              <Button size="xs" variant="ghost" onPress={() => set(selectedEndpoint, '')}>
                {t(locale, 'fleet.dismiss')}
              </Button>
            </Row>
          </Box>
        ) : null}
      </Box>
    </Stack>
  )
}
