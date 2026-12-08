import { assert, mockHost, mount, test } from 'orca/testing'
import type { BridgeState, RelayConfig } from './protocol.ts'
import * as panel from './panel'

function baseState(overrides: Partial<BridgeState> = {}): BridgeState {
  const config: RelayConfig = {
    relayHost: 'orca.example.com',
    serverId: 'desk-1',
    localOrcaPort: 6768,
    localOrcaPath: '/',
    autoConnect: false,
    heartbeatIntervalMs: 20_000,
    ...(overrides.config ?? {})
  }
  const { config: _ignored, ...rest } = overrides
  return {
    status: 'stopped',
    hasToken: false,
    latencyMs: null,
    connectedAt: null,
    activeSessions: 0,
    lastError: null,
    clientEndpoint: `wss://${config.relayHost}/s/${config.serverId}`,
    logs: [],
    ...rest,
    config
  }
}

test('shows status after getState; draft isolation on live pushes', async () => {
  let state = baseState()
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({
          config: { ...state.config, ...input }
        })
        return state
      },
      'orcaTunnel.connect': () => {
        state = { ...state, status: 'connected', latencyMs: 24, connectedAt: Date.now() }
        return state
      },
      'orcaTunnel.disconnect': () => {
        state = { ...state, status: 'stopped', latencyMs: null, connectedAt: null }
        return state
      },
      'orcaTunnel.reconnect': () => state,
      'orcaTunnel.ping': () => ({ ...state, latencyMs: 12 }),
      'orcaTunnel.setToken': () => {
        state = { ...state, hasToken: true }
        return state
      },
      'orcaTunnel.clearToken': () => {
        state = { ...state, hasToken: false }
        return state
      },
      'orcaTunnel.clearLogs': () => {
        state = { ...state, logs: [] }
        return state
      },
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'not in test' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'not in test' })
    }
  })

  const view = await mount(panel, { host })
  await view.settled()

  assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
  assert.ok(view.find({ label: 'Relay host' }))

  // Edit drafts
  await view.type({ label: 'Relay host' }, 'draft.example.com', { replace: true })
  await view.type({ label: 'Server ID' }, 'draft-id', { replace: true })

  // Live status push must NOT overwrite unsaved drafts
  await view.post(
    'orcaTunnel.state',
    baseState({
      status: 'connected',
      latencyMs: 42,
      connectedAt: Date.now(),
      activeSessions: 2,
      config: {
        relayHost: 'live.example.com',
        serverId: 'live-id',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: true,
        heartbeatIntervalMs: 20_000
      }
    })
  )
  await view.settled()

  assert.equal(view.find({ role: 'status' })?.text, 'Connected')
  assert.equal(view.find({ label: 'Relay host' })?.props.value, 'draft.example.com')
  assert.equal(view.find({ label: 'Server ID' })?.props.value, 'draft-id')

  await view.press({ text: 'Save settings' })
  await view.settled()
  assert.equal(view.find({ label: 'Relay host' })?.props.value, 'draft.example.com')
  assert.equal(view.find({ label: 'Server ID' })?.props.value, 'draft-id')

  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('connect button updates status badge', async () => {
  let state = baseState({ hasToken: true })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.connect': () => {
        state = {
          ...state,
          status: 'connected',
          latencyMs: 24,
          connectedAt: Date.now()
        }
        return state
      },
      'orcaTunnel.disconnect': () => state,
      'orcaTunnel.reconnect': () => state,
      'orcaTunnel.ping': () => state,
      'orcaTunnel.saveConfig': () => state,
      'orcaTunnel.setToken': () => state,
      'orcaTunnel.clearToken': () => state,
      'orcaTunnel.clearLogs': () => state,
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'x' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'x' })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  await view.press({ text: 'Connect' })
  await view.settled()
  assert.equal(view.find({ role: 'status' })?.text, 'Connected')
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
