import { mock } from 'node:test'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { BridgeNodeMeta, BridgeState, FleetResult, RelayConfig, UpdateView } from './protocol.ts'
import scenarios, { github } from './panel.check.ts'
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
    configGen: 0,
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

test('update controls are independent, bilingual, and require confirmation to display downgrade commands', async () => {
  let state = baseState()
  let data: UpdateView = github
  let checks = 0
  const host = mockHost({ requests: {
    'orcaTunnel.getState': () => state,
    'orcaTunnel.getUpdates': () => data,
    'orcaTunnel.checkUpdates': () => { checks++; return data },
    'orcaTunnel.setUpdatePrefs': input => (data = { ...data, ...input }),
    'orcaTunnel.saveConfig': input => (state = { ...state, config: { ...state.config, ...input } })
  } })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    const toggle = { label: 'Automatically check for updates' }
    assert.equal(view.valueOf(toggle), false)
    assert.equal(checks, 0)
    await view.type({ label: 'Server ID' }, 'draft', { replace: true })
    await view.toggle(toggle)
    assert.equal(data.checkUpdates, true)
    assert.equal(view.valueOf({ label: 'Auto-connect on start' }), false)
    assert.equal(view.find({ type: 'Select' }), null)
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    assert.ok(view.find({ text: 'Sample release notes' }))
    assert.equal(view.find({ type: 'Link' })?.props.href, 'https://github.com/super3kl/orca-tunnel/releases/tag/v0.3.3')
    await view.press({ text: 'Ignore v0.3.3' })
    await view.press({ text: 'Check for updates' })
    assert.equal(checks, 1)
    assert.ok(view.find({ text: 'Ignored v0.3.3' }))
    await view.press({ text: '中文' })
    assert.ok(view.find({ label: '自动检查更新' }))
    assert.equal(view.valueOf({ label: '节点 ID' }), 'draft')
    await view.press({ text: '恢复提醒' })
    assert.equal(data.ignoredVersion, null)
    assert.ok(view.find({ text: '忽略此版本 v0.3.3' }))
    await view.select({ label: '目标版本' }, '0.3.1')
    assert.ok(view.find({ text: '仅标签（无发布说明）' }))
    assert.equal(view.find({ type: 'Link' })?.props.href, 'https://github.com/super3kl/orca-tunnel/tree/v0.3.1')
    await view.select({ label: '目标版本' }, '0.3.0')
    assert.ok(view.find({ type: 'Callout' }))
    assert.equal(view.find({ label: '核对本机插件' }), null)
    await view.press({ text: '已了解风险，显示降级命令' })
    const install = view.find({ label: /按 Git 标签切版/ })
    assert.equal(install?.props.value, 'orca plugin install super3kl/orca-tunnel@v0.3.0 --environment local')
    assert.equal(install?.props.onChange, undefined)
    assert.ok(view.find({ text: /⌘C \/ Ctrl\+C/ }))
    await view.select({ label: '目标版本' }, '0.3.3')
    await view.select({ label: '目标版本' }, '0.3.0')
    assert.equal(view.find({ label: '核对本机插件' }), null)
    data = { ...data, checking: true, errorCode: 'updates.timeout' }
    await view.post('orcaTunnel.updatesChanged', {})
    assert.ok(view.find({ text: '检查中…' })?.disabled)
    assert.ok(view.find({ text: '检查 GitHub 超时。' }))
    await view.press({ text: 'EN' })
    assert.ok(view.find({ text: 'GitHub check timed out.' }))
    assert.equal(view.find({ text: 'Connect' })?.disabled, false)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('Fleet compares the selected GitHub target and gates read-only instructions by node mode and platform', async () => {
  const nodes: BridgeNodeMeta[] = [
    { platform: 'darwin', mode: 'headless', version: '0.3.0' },
    { platform: 'linux', mode: 'headless', version: '0.3.0' },
    { platform: 'win32', mode: 'plugin', version: '0.3.1' },
    { platform: 'other', version: '1.2.3-rc' },
    { platform: 'linux', mode: 'plugin', version: '0.4.0' },
    {}
  ]
  const fleet = sampleFleet({ servers: nodes.map((meta, i) => ({
    serverId: `node-${i}`, connectedAt: NOW, lastSeenAt: NOW, activeSessions: i === 0 ? 1 : 0,
    endpoint: null, meta
  })) })
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet }),
    'orcaTunnel.getUpdates': github
  } })
  const view = await mount(panel, { host, locale: 'en' })
  const manage = (i: number) => view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[i]!)
  try {
    assert.equal(view.find({ text: '0.3.0 → 0.3.3' })?.props.tone, 'warning')
    assert.equal(view.findAll({ type: 'Badge', text: 'Unknown version' }).length, 2)
    assert.equal(view.find({ text: 'v0.4.0' })?.props.tone, 'neutral')
    await manage(4)
    assert.ok(view.find({ text: /No upgrade is needed/ }))
    await manage(0)
    assert.ok(view.find({ text: /disconnect active sessions/ }))
    assert.ok(view.find({ text: /do not substitute/ }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.1')
    assert.equal(view.find({ type: 'Badge', text: 'v0.3.1' })?.props.tone, 'neutral')
    assert.ok(view.find({ text: '0.3.0 → 0.3.1' }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    const mac = 'bash deploy/bridge/upgrade-macos-bridge.sh --git-repo . --git-ref v0.3.1'
    assert.equal(view.valueOf({ label: 'Preflight' }), `${mac} --dry-run`)
    assert.equal(view.valueOf({ label: /Apply only/ }), `${mac} --confirm-oob-channel`)
    await manage(1)
    assert.equal(view.valueOf({ label: 'Verify tag commit' }), "git rev-parse --verify 'v0.3.1^{commit}'")
    assert.equal(view.valueOf({ label: 'Inspect service' }), 'systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState')
    assert.ok(view.find({ text: /preserve \.env/ }))
    await manage(2)
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local --json')
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.orca-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.1 --environment local')
    await manage(3)
    assert.ok(view.find({ text: /Verify the node version/ }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    await manage(4)
    assert.ok(view.find({ text: /show downgrade commands/ }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('Fleet inference and stale GitHub notes never generate installation commands', async () => {
  const host = mockHost({ requests: {
    ...scenarios.configured.requests,
    'orcaTunnel.getState': baseState({ hasToken: true }),
    ...scenarios.offline.requests
  } })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    assert.ok(view.find({ text: /Fleet highest: v0.3.4/ }))
    assert.ok(view.find({ text: /Expired GitHub cache/ }))
    assert.ok(view.find({ text: '0.3.0 → 0.3.4' }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[0]!)
    assert.ok(view.find({ text: 'Sample release notes' }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.equal(view.find({ text: 'Ignore v0.3.3' }), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('P1-4: failed retry refresh neither locks the button nor keeps expired desktop or Fleet commands', async () => {
  let reads = 0
  const host = mockHost({ requests: {
    ...scenarios.configured.requests,
    'orcaTunnel.getState': baseState({ hasToken: true }),
    'orcaTunnel.getUpdates': () => {
      if (++reads > 1) throw new Error('offline')
      return { ...github, retryAt: NOW + 2000, expiresAt: NOW + 5000, errorCode: 'updates.rateLimited' }
    }
  } })
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW })
  try {
    const view = await mount(panel, { host, locale: 'en' })
    try {
      const check = { text: 'Check for updates' }
      const command = { label: /Install this Git tag/ }
      await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
      await view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[0]!)
      assert.equal(view.find(check)?.disabled, true)
      assert.equal(view.findAll(command).length, 2)
      mock.timers.tick(2000)
      await view.settled()
      assert.equal(reads, 2)
      assert.equal(view.find(check)?.disabled, false)
      assert.equal(view.find({ text: /Retry after/ }), null)
      assert.equal(view.findAll(command).length, 2)
      mock.timers.tick(3000)
      await view.settled()
      assert.equal(reads, 3)
      assert.equal(view.find(check)?.disabled, false)
      assert.equal(view.find(command), null)
      assert.equal(view.find({ text: /0.3.0 → 0.3.3/ }), null)
      assert.ok(view.find({ text: /Expired GitHub cache/ }))
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    mock.timers.reset()
  }
})

test('P2-5: 200 zh-CN nodes render within the component budget and page changes close management', async () => {
  const fleet = sampleFleet({ servers: Array.from({ length: 200 }, (_, i) => ({
    serverId: `node-${i}`, connectedAt: NOW - 1000, lastSeenAt: NOW, activeSessions: 2,
    endpoint: null, meta: { platform: 'linux', mode: 'plugin', version: '0.3.0' }
  })) })
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet }), 'orcaTunnel.getUpdates': github
  } })
  const view = await mount(panel, { host, locale: 'zh-CN' })
  const guides = () => view.findAll({ type: 'Collapsible', label: '管理 / 升级指引' })
  try {
    assert.equal(guides().length, 20)
    assert.ok(view.find({ text: '第 1 / 10 页' }))
    assert.equal(view.find({ text: '上一页' })?.disabled, true)
    assert.ok(view.find({ text: 'node-0' }))
    assert.equal(view.find({ text: 'node-20' }), null)
    await view.toggle(guides()[0]!)
    assert.ok(view.find({ label: '核对本机插件' }))
    assert.ok(view.findAll({}).length < 1000)
    await view.press({ text: '下一页' })
    assert.ok(view.find({ text: '第 2 / 10 页' }))
    assert.ok(view.find({ text: 'node-20' }))
    assert.equal(view.find({ text: 'node-0' }), null)
    assert.equal(view.find({ label: '核对本机插件' }), null)
    await view.toggle(guides()[1]!)
    await view.toggle(guides()[2]!)
    assert.equal(view.findAll({ label: '核对本机插件' }).length, 1)
    await view.press({ text: '上一页' })
    assert.ok(view.find({ text: 'node-0' }))
    assert.equal(view.find({ label: '核对本机插件' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('diagnose card shows PMTU hint only when lastErrorCode is bridge.hintPmtuBlackhole', async () => {
  const quiet = mockHost({
    requests: {
      'orcaTunnel.getState': baseState({ hasToken: true }),
      'orcaTunnel.getUpdates': github
    }
  })
  const quietView = await mount(panel, { host: quiet, locale: 'en' })
  try {
    assert.equal(quietView.find({ text: /TCP MSS clamp/ }), null)
  } finally {
    await quietView.unmount()
  }

  let state = baseState({
    hasToken: true,
    status: 'reconnecting',
    lastError: 'connect timeout',
    lastErrorCode: 'bridge.hintPmtuBlackhole',
    lastErrorDetail: 'connect timeout'
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({
          ...state,
          config: { ...state.config, ...input },
          lastError: null,
          lastErrorCode: null,
          lastErrorDetail: null,
          status: 'stopped'
        })
        return state
      },
      'orcaTunnel.getUpdates': github
    }
  })
  const en = await mount(panel, { host, locale: 'en' })
  try {
    assert.ok(en.find({ text: /TCP MSS clamp/ }))
    assert.ok(en.find({ text: /ORCA_TUNNEL_TLS_ECDH_CURVE/ }))
    assert.ok(en.find({ text: /connect timeout/ }))
    // Switching relay host clears the PMTU tip from diagnose.
    await en.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
    await en.press({ text: 'Save settings' })
    await en.settled()
    assert.equal(en.find({ text: /TCP MSS clamp/ }), null)
  } finally {
    await en.unmount()
  }
  state = baseState({
    hasToken: true,
    status: 'reconnecting',
    lastError: 'connect timeout',
    lastErrorCode: 'bridge.hintPmtuBlackhole',
    lastErrorDetail: 'connect timeout'
  })
  const zh = await mount(panel, { host, locale: 'zh-CN' })
  try {
    assert.ok(zh.find({ text: /TCP MSS/ }))
    assert.ok(zh.find({ text: /ORCA_TUNNEL_TLS_ECDH_CURVE/ }))
  } finally {
    await zh.unmount()
  }
})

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

test('v0.2 F2 panel: changing relayHost while fleet request is pending triggers fresh fetch and ignores stale response', async () => {
  const resolvers: Array<(r: FleetResult) => void> = []
  let state = baseState({
    hasToken: true,
    fleet: sampleFleet(),
    config: {
      relayHost: 'old.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 20_000,
      locale: 'en'
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({
          ...state,
          fleet: null,
          config: { ...state.config, ...input }
        })
        return state
      },
      'orcaTunnel.fetchFleet': () =>
        new Promise<FleetResult>((resolve) => {
          resolvers.push(resolve)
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

  const view = await mount(panel, { host, locale: 'en-US' })
  await view.settled()

  // Edit Relay host draft first, then trigger an in-flight Refresh on old.example.com
  await view.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
  const refreshP = view.press({ text: 'Refresh' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(resolvers.length, 1)

  // Save new.example.com while request #1 is still loading -> must force a fresh fetch #2
  const saveP = view.press({ text: 'Save settings' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(resolvers.length, 2)

  // Request #2 resolves first with new-node, then stale request #1 resolves with old-node
  resolvers[1]!({
    ok: true,
    serverTime: NOW,
    uptimeMs: 1000,
    fetchedAt: NOW,
    servers: [
      {
        serverId: 'new-node',
        connectedAt: NOW - 10_000,
        lastSeenAt: NOW,
        activeSessions: 1,
        endpoint: 'wss://new.example.com/s/new-node'
      }
    ]
  })
  await new Promise((r) => setTimeout(r, 15))

  resolvers[0]!({
    ok: true,
    serverTime: NOW,
    uptimeMs: 1000,
    fetchedAt: NOW,
    servers: [
      {
        serverId: 'old-node',
        connectedAt: NOW - 10_000,
        lastSeenAt: NOW,
        activeSessions: 0,
        endpoint: 'wss://old.example.com/s/old-node'
      }
    ]
  })
  await Promise.all([refreshP, saveP])
  await view.settled()
  assert.ok(view.find({ text: 'new-node' }), 'expected new-node after fetch #2 resolved')
  assert.equal(view.find({ text: 'old-node' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('v0.2 F4 panel: cached fleet 401 and bridge errors re-translate immediately on locale toggle', async () => {
  let state = baseState({
    hasToken: true,
    status: 'error',
    lastError: 'Auth token is required',
    lastErrorCode: 'bridge.errMissingToken',
    fleet: {
      ok: false,
      error: 'Authentication failed (check Auth token)',
      errorCode: 'fleet.errUnauthorized',
      statusCode: 401,
      fetchedAt: NOW
    }
  })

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
      'orcaTunnel.fetchFleet': () => state.fleet!,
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

  assert.ok(view.find({ text: 'Auth token is required' }))
  assert.ok(view.find({ text: 'Authentication failed (check Auth token)' }))

  // Switch to zh-CN -> both cached errors re-translate immediately
  await view.press({ text: '中文' })
  await view.settled()

  assert.ok(view.find({ text: '请先设置认证令牌' }))
  assert.ok(view.find({ text: '鉴权失败，请检查认证令牌' }))
  assert.equal(view.find({ text: 'Authentication failed (check Auth token)' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
