/**
 * Orca Components sidebar panel.
 * Pure atoms — no React hooks/DOM, no direct network, no polling timers for time.
 * Live status pushes update status atoms ONLY and NEVER overwrite unsaved form drafts.
 */
import {
  atom,
  Badge,
  Button,
  Card,
  Code,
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
import type { BridgeState, BridgeStatus, RelayConfig } from './protocol.ts'

const loading = atom(true)
const status = atom<BridgeStatus>('stopped')
const latencyMs = atom<number | null>(null)
const connectedAt = atom<number | null>(null)
const activeSessions = atom(0)
const hasToken = atom(false)
const lastError = atom<string | null>(null)
const clientEndpoint = atom<string | null>(null)
const logsText = atom('')
const notice = atom<string | null>(null)

// Draft form — only synced on initial load, after successful saveConfig, or explicit reset
const draftRelayHost = atom('')
const draftServerId = atom('')
const draftLocalOrcaPort = atom('6768')
const draftAutoConnect = atom(false)
const draftToken = atom('')
const pairingInput = atom('')
const pairingOutput = atom('')

function applyStatus(state: BridgeState): void {
  set(status, state.status)
  set(latencyMs, state.latencyMs)
  set(connectedAt, state.connectedAt)
  set(activeSessions, state.activeSessions)
  set(hasToken, state.hasToken)
  set(lastError, state.lastError)
  set(clientEndpoint, state.clientEndpoint)
  set(
    logsText,
    state.logs
      .slice()
      .reverse()
      .map((e) => {
        const t = new Date(e.at).toISOString().slice(11, 19)
        return `[${t}] ${e.level}: ${e.message}`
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

function statusLabel(s: BridgeStatus): string {
  switch (s) {
    case 'starting':
      return 'Starting'
    case 'connected':
      return 'Connected'
    case 'reconnecting':
      return 'Reconnecting'
    case 'error':
      return 'Error'
    default:
      return 'Disconnected'
  }
}

async function refreshState(): Promise<void> {
  const state = await plugin.request('orcaTunnel.getState')
  applyStatus(state)
  syncDraftsFromConfig(state.config)
  set(loading, false)
}

async function saveConfig(): Promise<void> {
  const port = Number.parseInt(read(draftLocalOrcaPort), 10)
  const state = await plugin.request('orcaTunnel.saveConfig', {
    relayHost: read(draftRelayHost).trim(),
    serverId: read(draftServerId).trim(),
    localOrcaPort: Number.isFinite(port) ? port : 6768,
    autoConnect: read(draftAutoConnect)
  })
  applyStatus(state)
  syncDraftsFromConfig(state.config)
  set(notice, 'Settings saved')
}

function resetDrafts(): void {
  void plugin.request('orcaTunnel.getState').then((state) => {
    applyStatus(state)
    syncDraftsFromConfig(state.config)
    set(draftToken, '')
    set(notice, 'Drafts reset')
  })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('orcaTunnel.state', (payload) => {
      // Status/log/latency ONLY — never overwrite unsaved drafts
      applyStatus(payload)
    })
  )
  void refreshState().catch((err) => {
    set(loading, false)
    set(notice, err instanceof Error ? err.message : String(err))
  })
}

export default function Panel() {
  if (read(loading)) {
    return (
      <Stack gap="md">
        <Spinner label="Loading Orca Tunnel" />
      </Stack>
    )
  }

  const st = read(status)
  const lat = read(latencyMs)
  const endpoint = read(clientEndpoint)
  const err = read(lastError)
  const msg = read(notice)
  const tokenSet = read(hasToken)
  const connected = read(connectedAt)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Orca Tunnel</Heading>
        <Badge tone={statusTone(st)}>{statusLabel(st)}</Badge>
      </Row>
      <Text muted size="xs">
        自托管 WebSocket 中继 · Self-hosted WebSocket relay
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

      <Card title="Status" description="Connection state and live RTT">
        <Stack gap="sm">
          <Row gap="sm" wrap>
            <Text size="sm">
              Latency:{' '}
              <Text weight="semibold">{lat == null ? '—' : `${Math.round(lat)}ms`}</Text>
            </Text>
            <Text size="sm">
              Sessions: <Text weight="semibold">{String(read(activeSessions))}</Text>
            </Text>
          </Row>
          {connected != null ? (
            <Row gap="xs" align="center">
              <Text size="sm" muted>
                Connected
              </Text>
              <RelativeTime at={connected} />
            </Row>
          ) : null}
          {endpoint ? (
            <Text size="xs">
              Client endpoint: <Code>{endpoint}</Code>
            </Text>
          ) : (
            <Text size="xs" muted>
              Client endpoint: configure relayHost + serverId
            </Text>
          )}
          <ToolbarConnect />
        </Stack>
      </Card>

      <Card title="Relay settings" description="Non-secret config stored locally">
        <Stack gap="sm">
          <Input
            label="Relay host"
            placeholder="orca.example.com or orca.example.com:8443"
            value={read(draftRelayHost)}
            onChange={(v) => set(draftRelayHost, v)}
          />
          <Input
            label="Server ID"
            placeholder="unique-per-machine"
            value={read(draftServerId)}
            onChange={(v) => set(draftServerId, v)}
          />
          <Input
            label="Local Orca port"
            value={read(draftLocalOrcaPort)}
            onChange={(v) => set(draftLocalOrcaPort, v)}
          />
          <Switch
            label="Auto-connect on start"
            checked={read(draftAutoConnect)}
            onChange={(v) => set(draftAutoConnect, v)}
          />
          <Row gap="xs">
            <Button onPress={() => void saveConfig()}>Save settings</Button>
            <Button variant="ghost" onPress={resetDrafts}>
              Reset drafts
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Encrypted token" description="Stored in orca.secrets — never echoed back">
        <Stack gap="sm">
          <Text size="sm">
            Token: <Badge tone={tokenSet ? 'success' : 'neutral'}>{tokenSet ? 'Set' : 'Not set'}</Badge>
          </Text>
          <Input
            label="Auth token"
            type="password"
            placeholder={tokenSet ? '•••••••• (enter to replace)' : '16–256 chars'}
            value={read(draftToken)}
            onChange={(v) => set(draftToken, v)}
          />
          <Row gap="xs">
            <Button
              onPress={() => {
                const t = read(draftToken).trim()
                if (!t) {
                  set(notice, 'Enter a token first')
                  return
                }
                void plugin
                  .request('orcaTunnel.setToken', { token: t })
                  .then((state) => {
                    applyStatus(state)
                    set(draftToken, '')
                    set(notice, 'Token saved')
                  })
                  .catch((e) => set(notice, e instanceof Error ? e.message : String(e)))
              }}
            >
              Save token
            </Button>
            <Button
              variant="ghost"
              tone="danger"
              onPress={() => {
                void plugin.request('orcaTunnel.clearToken').then((state) => {
                  applyStatus(state)
                  set(draftToken, '')
                  set(notice, 'Token cleared')
                })
              }}
            >
              Clear token
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title="Pairing helper" description="Rewrite Orca v:2 pairing links through the relay">
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              size="sm"
              onPress={() => {
                void plugin
                  .request('orcaTunnel.generatePairing', { platform: 'desktop' })
                  .then((r) => {
                    if (r.ok) {
                      set(pairingOutput, r.pairingUrl)
                      set(notice, 'Desktop pairing link ready')
                    } else set(notice, r.error)
                  })
              }}
            >
              Generate Desktop
            </Button>
            <Button
              size="sm"
              variant="outline"
              onPress={() => {
                void plugin
                  .request('orcaTunnel.generatePairing', { platform: 'mobile' })
                  .then((r) => {
                    if (r.ok) {
                      set(pairingOutput, r.pairingUrl)
                      set(notice, 'Mobile pairing link ready')
                    } else set(notice, r.error)
                  })
              }}
            >
              Generate Mobile
            </Button>
          </Row>
          <Textarea
            label="Paste pairing link or code"
            rows={3}
            value={read(pairingInput)}
            onChange={(v) => set(pairingInput, v)}
          />
          <Button
            onPress={() => {
              void plugin
                .request('orcaTunnel.rewritePairing', { pairing: read(pairingInput) })
                .then((r) => {
                  if (r.ok) {
                    set(pairingOutput, r.pairingUrl)
                    set(notice, `Rewrote endpoint → ${r.endpoint}`)
                  } else set(notice, r.error)
                })
            }}
          >
            Rewrite pairing
          </Button>
          {read(pairingOutput) ? (
            <Textarea
              label="Rewritten pairing URL"
              rows={3}
              value={read(pairingOutput)}
              onChange={(v) => set(pairingOutput, v)}
            />
          ) : null}
        </Stack>
      </Card>

      <Card title="Redacted logs" description="Secrets are stripped before display">
        <Stack gap="sm">
          <Row gap="xs">
            <Button
              size="sm"
              variant="ghost"
              onPress={() => {
                void plugin.request('orcaTunnel.clearLogs').then((state) => applyStatus(state))
              }}
            >
              Clear logs
            </Button>
          </Row>
          <Textarea
            label="Logs"
            labelHidden
            rows={8}
            value={read(logsText) || '(empty)'}
            onChange={() => {
              /* read-only display */
            }}
          />
        </Stack>
      </Card>
    </Stack>
  )
}

function ToolbarConnect() {
  const st = read(status)
  const busy = st === 'starting' || st === 'reconnecting'
  return (
    <Row gap="xs" wrap>
      <Button
        size="sm"
        disabled={busy || st === 'connected'}
        onPress={() => {
          void plugin.request('orcaTunnel.connect').then(applyStatus)
        }}
      >
        Connect
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={st === 'stopped'}
        onPress={() => {
          void plugin.request('orcaTunnel.disconnect').then(applyStatus)
        }}
      >
        Disconnect
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={busy}
        onPress={() => {
          void plugin.request('orcaTunnel.reconnect').then(applyStatus)
        }}
      >
        Reconnect
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={st !== 'connected'}
        onPress={() => {
          void plugin.request('orcaTunnel.ping').then(applyStatus)
        }}
      >
        Test latency
      </Button>
    </Row>
  )
}
