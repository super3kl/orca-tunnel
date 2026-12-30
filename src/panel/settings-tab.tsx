/**
 * Tab 3: Connection Settings, Encrypted Token, and Updates / Version Management.
 * Preserves all v0.3.6 P0-1 target-binding, combined host+token submission,
 * draft isolation, and version/upgrade safety gates.
 */
import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  Grid,
  Input,
  Link,
  RelativeTime,
  Row,
  Select,
  Stack,
  Switch,
  Text,
  read,
  set
} from 'orca'
import { t, type Locale, type MessageKey } from '../i18n.ts'
import {
  compareVersions,
  GITHUB_REPO,
  isStableVersion,
  MIN_COMPAT_SERVER_VERSION,
  PLUGIN_ID_MIN_VERSION,
  PLUGIN_KEY,
  PLUGIN_VERSION,
  versionLink,
  type FleetServerNode
} from '../protocol.ts'
import {
  activeSessions,
  authenticated,
  clearToken,
  confirmedDowngrade,
  currentLocale,
  currentUpdates,
  draftAllowInsecureLoopback,
  draftAutoConnect,
  draftLocalOrcaPort,
  draftRelayChanged,
  draftRelayHost,
  draftServerId,
  draftsInitialized,
  draftToken,
  hasToken,
  initialLoadFailed,
  loadUpdates,
  notice,
  resetDrafts,
  retryingLoad,
  retryInitialLoad,
  saveConfig,
  savedRelayHost,
  savedServerId,
  saving,
  selectedUpdateItem,
  selectedVersion,
  status,
  updateError,
  updates,
  updatesOpen
} from './state.ts'

export function UpgradeGuide({ locale, node }: { locale: Locale; node?: FleetServerNode }) {
  const view = currentUpdates()
  // Never interpolate a relay-supplied target (including the Fleet maximum).
  const target = view?.source === 'github' && !view.stale ? selectedUpdateItem(view)?.version : null
  const current = node ? node.meta?.version : view?.currentVersion
  const platform = node?.meta?.platform
  const isPlugin = !node || node.meta?.mode === 'plugin'
  const sessions = node?.activeSessions ?? read(activeSessions)
  const info = (key: MessageKey) => <Text size="xs">{t(locale, key)}</Text>

  function instructions() {
    const unix = platform === 'darwin' || platform === 'linux'
    const supported = isPlugin ? unix || platform === 'win32' : unix && node.meta?.mode === 'headless'
    if (!isStableVersion(current) || (node && !supported)) return info('updates.verify')
    if (!isStableVersion(target)) return info('updates.needGithub')
    if (isPlugin && compareVersions(target, PLUGIN_ID_MIN_VERSION) === -1) {
      return (
        <Stack gap="xs">
          {info('updates.copy')}
          <Input
            label={t(locale, 'updates.list')}
            value="orca plugin list --environment local --json"
          />
          <Text size="xs" tone="warning">
            {t(locale, 'updates.legacyPluginId', { version: PLUGIN_ID_MIN_VERSION })}
          </Text>
        </Stack>
      )
    }
    const headlessDesktopOnly =
      !isPlugin &&
      target === PLUGIN_ID_MIN_VERSION &&
      compareVersions(current, MIN_COMPAT_SERVER_VERSION) !== -1 &&
      compareVersions(current, target) === -1
    if (headlessDesktopOnly) {
      return (
        <Text size="xs">{t(locale, 'updates.headlessCompat', { version: PLUGIN_ID_MIN_VERSION })}</Text>
      )
    }
    if (!isPlugin && platform === 'darwin' && !(current === '0.3.0' && target === '0.3.1')) {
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
    const migrateDesktop = isPlugin && compareVersions(current, PLUGIN_ID_MIN_VERSION) === -1
    return (
      <Stack gap="xs">
        {info('updates.copy')}
        {isPlugin ? (
          migrateDesktop ? (
            <>
              <Input label={t(locale, 'updates.list')} value="orca plugin list --environment local" />
              <Text size="xs" tone="warning">
                {t(locale, 'updates.migrate')}
              </Text>
              <Input
                label={t(locale, 'updates.disable')}
                value="orca plugin disable super3kl.orca-tunnel --environment local"
              />
              <Input
                label={t(locale, 'updates.install')}
                value={`orca plugin install ${GITHUB_REPO}@v${target} --environment local`}
              />
            </>
          ) : (
            <>
              <Input
                label={t(locale, 'updates.list')}
                value="orca plugin list --environment local --json"
              />
              {info('updates.plugin')}
              {!downgrade && compareVersions(current, PLUGIN_ID_MIN_VERSION) !== -1 ? (
                <Input
                  label={t(locale, 'updates.follow')}
                  value={`orca plugin update ${PLUGIN_KEY} --environment local`}
                />
              ) : null}
              <Input
                label={t(locale, 'updates.install')}
                value={`orca plugin install ${GITHUB_REPO}@v${target} --environment local`}
              />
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
            <Input
              label={t(locale, 'updates.commit')}
              value={`git rev-parse --verify 'v${target}^{commit}'`}
            />
            <Input
              label={t(locale, 'updates.service')}
              value="systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState"
            />
          </>
        )}
      </Stack>
    )
  }

  return (
    <Stack gap="xs">
      {sessions > 0 ? (
        <Text size="xs" tone="warning">
          {t(locale, 'updates.active', { count: sessions })}
        </Text>
      ) : null}
      {instructions()}
    </Stack>
  )
}

function UpdatesSection({ locale }: { locale: Locale }) {
  const view = currentUpdates()
  const current = view?.currentVersion ?? PLUGIN_VERSION
  const latest = view?.latestVersion
  const ignored = view?.ignoredVersion
  const selected = selectedUpdateItem(view)
  const error = read(updateError) ?? view?.errorCode
  const newer = latest && compareVersions(latest, current) === 1 && latest !== ignored

  return (
    <Box background="card" border radius="md" padding="sm" gap="xs">
      <Row justify="between" align="center" wrap gap="xs">
        <Row gap="xs" wrap align="center">
          <Text size="sm" weight="semibold">
            {t(locale, 'updates.title')}
          </Text>
          <Badge tone="neutral">{t(locale, 'updates.current', { version: current })}</Badge>
          {latest && view?.source === 'github' ? (
            <Badge tone={newer ? 'accent' : 'neutral'}>
              {t(locale, 'updates.latest', { version: latest })}
            </Badge>
          ) : (
            <Text size="xs" muted>
              {latest ? t(locale, 'updates.fleet', { version: latest }) : t(locale, 'updates.unavailable')}
            </Text>
          )}
          {ignored ? (
            <>
              <Text size="xs" muted>
                {t(locale, 'updates.ignored', { version: ignored })}
              </Text>
              <Button
                size="xs"
                variant="ghost"
                onPress={() => void loadUpdates({ ignoredVersion: null })}
              >
                {t(locale, 'updates.restore')}
              </Button>
            </>
          ) : null}
        </Row>

        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={view?.checking || !!view?.retryAt}
          onPress={() => void loadUpdates('check')}
        >
          {t(locale, view?.checking ? 'updates.checking' : 'updates.check')}
        </Button>
      </Row>

      <Row justify="between" align="center" wrap gap="xs">
        <Switch
          label={t(locale, 'settings.checkUpdates')}
          checked={read(updates)?.checkUpdates ?? false}
          onChange={(checkUpdates) => void loadUpdates({ checkUpdates })}
        />
        <Row gap="xs" align="center">
          <Text size="xs" muted>
            {t(locale, view?.checkedAt != null ? 'updates.checked' : 'updates.never')}
          </Text>
          {view?.checkedAt != null ? <RelativeTime at={view.checkedAt} format="short" muted /> : null}
        </Row>
      </Row>

      <Text size="xs" muted>
        {t(locale, 'settings.updatePrivacy')}
      </Text>

      {error ? (
        <Text size="xs" tone="warning">
          {t(locale, error)}
        </Text>
      ) : null}
      {view?.retryAt ? (
        <Text size="xs">
          {t(locale, 'updates.retry', { time: new Date(view.retryAt).toLocaleString(locale) })}
        </Text>
      ) : null}
      {view?.stale ? (
        <Text size="xs" tone="warning">
          {t(locale, 'updates.stale')}
        </Text>
      ) : null}

      <Collapsible
        title={t(locale, 'updates.details')}
        open={read(updatesOpen)}
        onChange={(open) => {
          set(updatesOpen, open)
          set(confirmedDowngrade, '')
        }}
      >
        {view && selected ? (
          <Stack gap="xs">
            <Row justify="between" align="end" wrap gap="xs">
              <Box grow minWidth={180}>
                <Select
                  label={t(locale, 'updates.target')}
                  value={selected.version}
                  options={view.versions.map(({ version }) => ({
                    label: `v${version}`,
                    value: version
                  }))}
                  onChange={(value) => {
                    set(selectedVersion, value)
                    set(confirmedDowngrade, '')
                  }}
                />
              </Box>
              <Link href={versionLink(selected)}>{t(locale, 'updates.github')}</Link>
              {view.source === 'github' &&
              selected.version !== ignored &&
              compareVersions(selected.version, current) === 1 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onPress={() => void loadUpdates({ ignoredVersion: selected.version })}
                >
                  {t(locale, 'updates.ignore', { version: selected.version })}
                </Button>
              ) : null}
            </Row>
            <Text size="xs">
              {selected.kind === 'tag'
                ? t(locale, 'updates.tag')
                : selected.summary || t(locale, 'updates.noNotes')}
            </Text>
            <UpgradeGuide locale={locale} />
          </Stack>
        ) : (
          <Text size="xs" muted>
            {t(locale, 'updates.needGithub')}
          </Text>
        )}
      </Collapsible>
    </Box>
  )
}

export function SettingsTab({ locale }: { locale: Locale }) {
  const st = read(status)
  const ready = read(draftsInitialized)
  const loadFailed = read(initialLoadFailed)
  const retrying = read(retryingLoad)
  const tokenSet = read(hasToken) && !draftRelayChanged()
  const relay = read(draftRelayHost).trim()
  const auth = read(authenticated)

  return (
    <Stack gap="sm">
      {!ready && loadFailed ? (
        <Callout tone="warning" title={t(locale, 'settings.loadFailedTitle')} icon="warning">
          <Stack gap="xs">
            <Text size="xs">{t(locale, 'settings.loadFailedBody')}</Text>
            <Row justify="start">
              <Button
                size="xs"
                variant="outline"
                icon="refresh"
                disabled={retrying}
                onPress={() => void retryInitialLoad()}
              >
                {t(locale, 'settings.retryLoad')}
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Box background="card" border radius="md" padding="sm" gap="sm">
        <Row justify="between" align="center" wrap gap="xs">
          <Stack gap="none">
            <Text size="sm" weight="semibold">
              {t(locale, 'card.settings.title')}
            </Text>
            <Text size="xs" muted>
              {t(locale, 'settings.tokenHint')}
            </Text>
          </Stack>
          <Row gap="xs" align="center">
            <Text size="xs" muted>
              {t(locale, 'token.status')}
            </Text>
            <Badge tone={tokenSet ? 'success' : 'neutral'}>
              {tokenSet ? t(locale, 'token.set') : t(locale, 'token.notSet')}
            </Badge>
          </Row>
        </Row>

        {st === 'connected' ? (
          <Box background="muted" radius="sm" paddingX="sm" paddingY="xs">
            <Text size="xs" muted>
              {t(locale, 'settings.connectedSummary', {
                host: auth?.relayHost || read(savedRelayHost) || '—',
                serverId: auth?.serverId || read(savedServerId) || '—'
              })}
            </Text>
          </Box>
        ) : null}

        <Grid minItemWidth="sm" gap="sm">
          <Input
            label={t(locale, 'settings.relayHost')}
            placeholder={t(locale, 'settings.relayHostPlaceholder')}
            value={read(draftRelayHost)}
            disabled={!ready}
            onChange={(v) => set(draftRelayHost, v)}
          />
          <Input
            label={t(locale, 'token.inputLabel')}
            type="password"
            placeholder={
              tokenSet ? t(locale, 'token.placeholderSet') : t(locale, 'token.placeholderUnset')
            }
            value={read(draftToken)}
            disabled={!ready}
            onChange={(v) => set(draftToken, v)}
          />
          <Input
            label={t(locale, 'settings.serverId')}
            placeholder={t(locale, 'settings.serverIdPlaceholder')}
            value={read(draftServerId)}
            disabled={!ready}
            onChange={(v) => set(draftServerId, v)}
          />
          <Input
            label={t(locale, 'settings.localPort')}
            value={read(draftLocalOrcaPort)}
            disabled={!ready}
            onChange={(v) => set(draftLocalOrcaPort, v)}
          />
        </Grid>

        {ready && relay && (!tokenSet || read(draftToken).trim()) ? (
          <Box background="warning" border="warning" radius="sm" paddingX="sm" paddingY="xs">
            <Text size="xs" tone="warning">
              {t(locale, tokenSet ? 'token.replacing' : 'token.relayRequired', { host: relay })}
            </Text>
          </Box>
        ) : null}

        <Row gap="md" wrap align="center">
          <Switch
            label={t(locale, 'settings.autoConnect')}
            checked={read(draftAutoConnect)}
            disabled={!ready}
            onChange={(v) => set(draftAutoConnect, v)}
          />
          <Switch
            label={t(locale, 'settings.allowInsecureLoopback')}
            checked={read(draftAllowInsecureLoopback)}
            disabled={!ready}
            onChange={(v) => set(draftAllowInsecureLoopback, v)}
          />
        </Row>

        <Row justify="between" align="center" wrap gap="xs">
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              variant="solid"
              icon="check"
              disabled={read(saving) || !ready}
              onPress={() => void saveConfig()}
            >
              {t(locale, 'settings.save')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={read(saving) || !ready}
              onPress={() => {
                if (read(draftToken).trim()) void saveConfig()
                else set(notice, t(currentLocale(), 'notice.enterTokenFirst'))
              }}
            >
              {t(locale, 'token.save')}
            </Button>
            <Button size="sm" variant="ghost" disabled={!ready} onPress={resetDrafts}>
              {t(locale, 'settings.reset')}
            </Button>
          </Row>
          <Button
            size="sm"
            variant="ghost"
            tone="danger"
            icon="delete"
            disabled={!ready}
            onPress={() => void clearToken()}
          >
            {t(locale, 'token.clear')}
          </Button>
        </Row>
      </Box>

      <UpdatesSection locale={locale} />
    </Stack>
  )
}
