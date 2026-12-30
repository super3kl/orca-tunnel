/**
 * Compact persistent Hero Status Bar + conditional single-line alert banners.
 */
import { Badge, Box, Button, Heading, IconButton, Row, Stack, Text, read, set } from 'orca'
import { formatLocalizedError, t, type Locale } from '../i18n.ts'
import { statusLabel } from '../protocol.ts'
import {
  actionableLatestUpdate,
  activeSessions,
  activeTab,
  authenticated,
  connectBridge,
  currentUpdates,
  disconnectBridge,
  hasToken,
  lastError,
  lastErrorCode,
  lastErrorDetail,
  lastErrorParams,
  latencyMs,
  notice,
  openLatestUpdate,
  pingBridge,
  pinging,
  reconnectBridge,
  savedRelayHost,
  savedServerId,
  selectTab,
  status,
  statusTone,
  switchLocale
} from './state.ts'

function MetricPill({
  label,
  value,
  tone
}: {
  label: string
  value: string
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
}) {
  return (
    <Box
      direction="row"
      gap="xs"
      align="center"
      background="muted"
      radius="md"
      paddingX="sm"
      paddingY="xs"
    >
      <Text size="xs" muted>
        {label}
      </Text>
      <Text size="xs" weight="semibold" tone={tone} truncate>
        {value}
      </Text>
    </Box>
  )
}

export function HeroBar({ locale }: { locale: Locale }) {
  const st = read(status)
  const busy = st === 'starting' || st === 'reconnecting'
  const lat = read(latencyMs)
  const sessions = read(activeSessions)
  const auth = read(authenticated)
  const displayHost = auth?.relayHost || read(savedRelayHost) || '—'
  const displayNode = auth?.serverId || read(savedServerId)
  const heroBorder =
    st === 'connected'
      ? 'success'
      : st === 'error'
        ? 'danger'
        : st === 'reconnecting'
          ? 'warning'
          : true
  const latTone =
    lat == null ? undefined : lat >= 250 ? 'warning' : st === 'connected' ? 'success' : undefined

  return (
    <Box background="card" border={heroBorder} radius="lg" padding="sm" gap="xs">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <Heading level={2}>Orca Tunnel</Heading>
          <Badge tone={statusTone(st)}>{statusLabel(st, locale)}</Badge>
          {displayNode ? (
            <Text size="xs" muted truncate>
              {displayNode}
            </Text>
          ) : null}
        </Row>
        <Row gap="xs" align="center">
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

      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" align="center" wrap>
          <MetricPill label={t(locale, 'hero.relay')} value={displayHost} />
          <MetricPill
            label={t(locale, 'hero.rtt')}
            value={lat == null ? '—' : `${Math.round(lat)}ms`}
            tone={latTone}
          />
          <MetricPill
            label={t(locale, 'hero.sessions')}
            value={String(sessions)}
            tone={sessions > 0 ? 'accent' : undefined}
          />
        </Row>

        <Row gap="xs" align="center" wrap>
          {st !== 'connected' ? (
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="play"
              disabled={busy}
              onPress={connectBridge}
            >
              {t(locale, 'action.connect')}
            </Button>
          ) : null}
          {st !== 'stopped' ? (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="stop"
              onPress={disconnectBridge}
            >
              {t(locale, 'action.disconnect')}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={busy}
            onPress={reconnectBridge}
          >
            {t(locale, 'action.reconnect')}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            icon="zap"
            disabled={st !== 'connected' || read(pinging)}
            onPress={pingBridge}
          >
            {t(locale, 'action.testLatency')}
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

export function StatusBanners({ locale }: { locale: Locale }) {
  const tab = read(activeTab)
  const msg = read(notice)
  const err = formatLocalizedError(
    locale,
    read(lastErrorCode),
    read(lastErrorParams),
    read(lastError),
    read(lastErrorDetail)
  )
  const configured = read(hasToken) && Boolean(read(savedRelayHost))
  const latest = actionableLatestUpdate(currentUpdates())
  const actionableUpdate = Boolean(latest) && tab !== 'settings'

  const showSetupPrompt = !configured && tab !== 'settings'

  if (!err && !msg && !showSetupPrompt && !actionableUpdate) return null

  return (
    <Stack gap="xs">
      {err ? (
        <Box
          direction="row"
          justify="between"
          align="center"
          wrap
          gap="xs"
          background="danger"
          border="danger"
          radius="md"
          paddingX="sm"
          paddingY="xs"
        >
          <Text size="xs" tone="danger">
            {err}
          </Text>
          {tab !== 'diagnostics' ? (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="activity"
              onPress={() => selectTab('diagnostics')}
            >
              {t(locale, 'banner.openDiagnose')}
            </Button>
          ) : null}
        </Box>
      ) : null}

      {showSetupPrompt ? (
        <Box
          direction="row"
          justify="between"
          align="center"
          wrap
          gap="xs"
          background="warning"
          border="warning"
          radius="md"
          paddingX="sm"
          paddingY="xs"
        >
          <Text size="xs" tone="warning">
            {t(locale, 'banner.needSetup')}
          </Text>
          <Button
            size="xs"
            variant="outline"
            tone="warning"
            icon="settings"
            onPress={() => selectTab('settings')}
          >
            {t(locale, 'banner.goSettings')}
          </Button>
        </Box>
      ) : null}

      {actionableUpdate && latest ? (
        <Box
          direction="row"
          justify="between"
          align="center"
          wrap
          gap="xs"
          background="muted"
          border="accent"
          radius="md"
          paddingX="sm"
          paddingY="xs"
        >
          <Text size="xs">{t(locale, 'banner.updateAvailable', { version: latest })}</Text>
          <Button size="xs" variant="outline" tone="accent" onPress={openLatestUpdate}>
            {t(locale, 'banner.viewUpdate')}
          </Button>
        </Box>
      ) : null}

      {msg ? (
        <Box
          direction="row"
          justify="between"
          align="center"
          wrap
          gap="xs"
          background="accent"
          border="accent"
          radius="md"
          paddingX="sm"
          paddingY="xs"
        >
          <Text size="xs" tone="accent">
            {msg}
          </Text>
          <IconButton
            icon="close"
            size="xs"
            variant="ghost"
            label={t(locale, 'action.dismiss')}
            onPress={() => set(notice, null)}
          />
        </Box>
      ) : null}
    </Stack>
  )
}
