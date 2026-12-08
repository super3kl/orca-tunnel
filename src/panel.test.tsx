import { assert, mockHost, mount, test } from 'orca/testing'
import type { BridgeState, FleetResult, RelayConfig } from './protocol.ts'
import * as panel from './panel'

const NOW = 1_765_000_000_000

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
    fleet: null,
    ...rest,
    config
  }
}

function sampleFleet(overrides?: Partial<Extract<FleetResult, { ok: true }>>): FleetResult {
  return {
    ok: true,
    serverTime: NOW,
    uptimeMs: 7_500_000,
    fetchedAt: NOW,
    servers: [
      {
        serverId: 'desk-1',
        connectedAt: NOW - 600_000,
        lastSeenAt: NOW - 5_000,
        activeSessions: 2,
        endpoint: 'wss://orca.example.com/s/desk-1'
      },
      {
        serverId: 'workstation-2',
        connectedAt: NOW - 3_600_000,
        lastSeenAt: NOW - 2_000,
        activeSessions: 0,
        endpoint: 'wss://orca.example.com/s/workstation-2'
      }
    ],
    ...overrides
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
          ...state,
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
      'orcaTunnel.fetchFleet': () => sampleFleet(),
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

test('connect button updates status badge and refreshes fleet', async () => {
  let fleetCalls = 0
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
      'orcaTunnel.fetchFleet': () => {
        fleetCalls += 1
        return sampleFleet()
      },
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'x' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'x' })
    }
  })
  const view = await mount(panel, { host })
  await view.settled()
  assert.ok(fleetCalls >= 1)
  await view.press({ text: 'Connect' })
  await view.settled()
  assert.equal(view.find({ role: 'status' })?.text, 'Connected')
  assert.ok(fleetCalls >= 2)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('v0.2 bilingual toggle switches UI between EN and zh-CN without clobbering drafts', async () => {
  const savedPatches: Partial<RelayConfig>[] = []
  let state = baseState({ hasToken: true })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': (input) => {
        savedPatches.push(input)
        state = baseState({
          ...state,
          config: { ...state.config, ...input }
        })
        return state
      },
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.connect': () => state,
      'orcaTunnel.disconnect': () => state,
      'orcaTunnel.reconnect': () => state,
      'orcaTunnel.ping': () => state,
      'orcaTunnel.setToken': () => state,
      'orcaTunnel.clearToken': () => state,
      'orcaTunnel.clearLogs': () => state,
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'x' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'x' })
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.settled()

  assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
  assert.ok(view.find({ label: 'Relay host' }))

  // Edit draft before switching language
  await view.type({ label: 'Relay host' }, 'unsaved.example.com', { replace: true })

  // Switch to Simplified Chinese
  await view.press({ text: '中文' })
  await view.settled()

  assert.deepEqual(savedPatches[0], { locale: 'zh-CN' })
  assert.equal(view.find({ role: 'status' })?.text, '已断开')
  assert.ok(view.find({ label: '中继主机' }))
  assert.equal(view.find({ label: '中继主机' })?.props.value, 'unsaved.example.com')
  assert.ok(view.find({ text: '本机' }))
  assert.ok(view.find({ text: '保存配置' }))

  // Switch back to English
  await view.press({ text: 'EN' })
  await view.settled()

  assert.deepEqual(savedPatches[1], { locale: 'en' })
  assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
  assert.ok(view.find({ label: 'Relay host' }))
  assert.ok(view.find({ text: 'This machine' }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('v0.2 fleet overview displays nodes, highlights this machine, supports copy field and refresh', async () => {
  let fetchCount = 0
  let state = baseState({ hasToken: true })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({ ...state, config: { ...state.config, ...input } })
        return state
      },
      'orcaTunnel.fetchFleet': () => {
        fetchCount += 1
        if (fetchCount === 1) return sampleFleet()
        return sampleFleet({
          servers: [
            {
              serverId: 'desk-1',
              connectedAt: NOW - 600_000,
              lastSeenAt: NOW - 1_000,
              activeSessions: 3,
              endpoint: 'wss://orca.example.com/s/desk-1'
            }
          ]
        })
      },
      'orcaTunnel.connect': () => state,
      'orcaTunnel.disconnect': () => state,
      'orcaTunnel.reconnect': () => state,
      'orcaTunnel.ping': () => state,
      'orcaTunnel.setToken': () => state,
      'orcaTunnel.clearToken': () => state,
      'orcaTunnel.clearLogs': () => state,
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'x' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'x' })
    }
  })

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.settled()

  assert.ok(view.find({ text: 'desk-1' }))
  assert.ok(view.find({ text: 'workstation-2' }))
  assert.ok(view.find({ text: 'This machine' }))
  assert.ok(view.find({ text: '2 sessions' }))
  assert.ok(view.find({ text: 'wss://orca.example.com/s/desk-1' }))
  assert.ok(view.find({ text: '2h 5m' }))

  // Copy button populates selectable read-only endpoint input
  const copyButtons = view.findAll({ text: 'Copy address' })
  assert.equal(copyButtons.length, 2)
  await view.press(copyButtons[1]!)
  await view.settled()
  const copyInput = view.find({ label: /Client endpoint \(select/i })
  assert.ok(copyInput)
  assert.equal(copyInput?.props.value, 'wss://orca.example.com/s/workstation-2')

  // Refresh button fetches updated fleet
  await view.press({ text: 'Refresh' })
  await view.settled()
  assert.equal(fetchCount, 2)
  assert.ok(view.find({ text: '3 sessions' }))
  assert.equal(view.find({ text: 'workstation-2' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('v0.2 fleet overview shows friendly upgrade callout for v0.1 server 404', async () => {
  const state = baseState({ hasToken: true })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': () => state,
      'orcaTunnel.fetchFleet': () => ({
        ok: false as const,
        error: 'legacy v0.1',
        fetchedAt: NOW,
        serverUpgradeRequired: true,
        statusCode: 404
      }),
      'orcaTunnel.connect': () => state,
      'orcaTunnel.disconnect': () => state,
      'orcaTunnel.reconnect': () => state,
      'orcaTunnel.ping': () => state,
      'orcaTunnel.setToken': () => state,
      'orcaTunnel.clearToken': () => state,
      'orcaTunnel.clearLogs': () => state,
      'orcaTunnel.generatePairing': () => ({ ok: false as const, error: 'x' }),
      'orcaTunnel.rewritePairing': () => ({ ok: false as const, error: 'x' })
    }
  })

  // Auto-detects zh-CN when Orca env.locale is zh-CN and config.locale is unset
  const view = await mount(panel, { host, locale: 'zh-CN' })
  await view.settled()

  assert.ok(view.find({ text: /服务端版本较旧（v0\.1）/ }))
  assert.ok(view.find({ text: /v0\.2\+/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
