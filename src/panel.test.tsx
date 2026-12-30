import { mock } from 'node:test'
import { assert, mockHost, mount, mountWorker, test, type TestPanel, type TreeSnapshot } from 'orca/testing'
import type { BridgeNodeMeta, BridgeState, DiagnoseResult, FleetResult, RelayConfig, UpdateView } from './protocol.ts'
import scenarios, { github } from './panel.check.ts'
import * as panel from './panel'
import { encodeQrRuns } from './qr.ts'
import { encodeBase64Url } from './pairing.ts'
import * as workerMain from './worker.ts'
import { setWorkerOptions } from './worker.ts'

const NOW = 1_765_000_000_000

async function openTab(
  view: TestPanel,
  tab: 'overview' | 'pairing' | 'settings' | 'diagnostics'
): Promise<void> {
  await view.select({ type: 'Tabs' }, tab)
  await view.settled()
}

function countTreeNodes(node: TreeSnapshot | string | null): number {
  if (!node || typeof node === 'string') return 0
  let count = 1
  if (Array.isArray(node.children)) {
    for (const child of node.children) count += countTreeNodes(child)
  }
  return count
}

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
    pairingEpoch: 0,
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

for (const [name, scenario] of Object.entries(scenarios)) {
  for (const theme of ['light', 'dark'] as const) {
    test(`panel.check.ts ${name} mounts in ${theme} without warnings or unsupported elements`, async () => {
      let wsAttempts = 0
      const host = mockHost(scenario)
      // Give non-stubbed requests the real worker, with all outbound network calls forbidden.
      setWorkerOptions({
        fetchImpl: async () => {
          throw new Error('offline')
        },
        webSocketFactory: () => {
          wsAttempts++
          throw new Error('outbound WebSocket forbidden in panel.check.ts tests')
        }
      })
      const worker = await mountWorker(workerMain, { host })
      try {
        const view = await mount(panel, { host, theme, persisted: scenario.persisted })
        try {
          await view.settled()
          assert.ok(view.find({ text: 'Orca Tunnel' }))
          assert.deepEqual(view.warnings, [])
          assert.deepEqual(view.errors, [])
          assert.equal(wsAttempts, 0, `${name} (${theme}) attempted outbound WebSocket connection`)
          const tree = view.tree()
          assert.equal(JSON.stringify(tree).includes('Unsupported'), false)
          assert.ok(countTreeNodes(tree) < 5000, `${name} (${theme}) exceeded 5000 node budget`)
          if (name === 'mobileQr') {
            assert.equal(view.valueOf({ type: 'Tabs' }), 'pairing')
            assert.ok(view.find({ text: 'Mobile pairing QR code' }))
          }
        } finally {
          await view.unmount()
        }
      } finally {
        await worker.deactivate()
        setWorkerOptions()
      }
    })
  }
}

test('both save buttons apply the displayed host and credential together regardless of edit order', async () => {
  for (const button of ['Save settings', 'Save token']) {
    const requests: [string, string | null][] = []
    setWorkerOptions({ fetchImpl: async (url, init) => {
      requests.push([String(url), new Headers(init?.headers).get('authorization')])
      return Response.json({ ok: true, serverTime: 1, uptimeMs: 1, servers: [] })
    } })
    const host = mockHost()
    const worker = await mountWorker(workerMain, { host })
    try {
      await worker.request('orcaTunnel.saveConfig', {
        relayHost: 'old.example.com', serverId: 'desktop', token: 'fixture-old-credential', locale: 'en'
      })
      const view = await mount(panel, { host })
      try {
        await view.settled()
        assert.equal(requests.length, 1)
        requests.length = 0
        await openTab(view, 'settings')
        const changeHost = () => view.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
        const changeToken = () => view.type({ label: 'Auth token' }, 'fixture-new-credential', { replace: true })
        if (button === 'Save token') { await changeToken(); await changeHost() }
        else { await changeHost(); await changeToken() }
        assert.equal(requests.length, 0)
        await view.press({ text: button })
        await view.settled()
        assert.deepEqual(requests, [['https://new.example.com/api/servers', 'Bearer fixture-new-credential']])
        assert.equal(view.valueOf({ label: 'Auth token' }), '')
        assert.equal(JSON.stringify(view.tree()).includes('fixture-new-credential'), false)
        assert.deepEqual(view.errors, [])
      } finally {
        await view.unmount()
      }
    } finally {
      await worker.deactivate()
    }
  }
})

test('switching without a credential pauses Fleet and prompts for the new relay in both languages', async () => {
  let calls = 0
  setWorkerOptions({ fetchImpl: async () => {
    calls++
    return Response.json({ ok: true, serverTime: 1, uptimeMs: 1, servers: [] })
  } })
  const host = mockHost()
  const worker = await mountWorker(workerMain, { host })
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      relayHost: 'a.example.com', serverId: 'desktop', token: 'fixture-old-credential', locale: 'en'
    })
    const view = await mount(panel, { host })
    try {
      await view.settled()
      assert.equal(calls, 1)
      await openTab(view, 'settings')
      await view.type({ label: 'Auth token' }, 'rotated-credential-test', { replace: true })
      assert.ok(view.find({ text: /This replaces the token for a\.example\.com/ }))
      await view.press({ text: 'Save token' })
      assert.equal(calls, 1)
      await openTab(view, 'overview')
      await view.toggle({ label: 'Auto-refresh while panel is open' })
      await openTab(view, 'settings')
      await view.type({ label: 'Relay host' }, 'b.example.com', { replace: true })
      await view.press({ text: 'Save settings' })
      mock.timers.tick(31_000)
      await view.settled()
      assert.equal(calls, 1)
      assert.ok(view.find({ text: /Enter a token for b\.example\.com/ }))
      await openTab(view, 'overview')
      assert.equal(view.find({ text: 'Refresh' })?.disabled, true)
      await openTab(view, 'settings')
      await view.press({ text: '中文' })
      assert.ok(view.find({ text: /请为 b\.example\.com 输入认证令牌/ }))
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    mock.timers.reset()
    await worker.deactivate()
  }
})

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
    assert.equal(view.find({ type: 'Link' })?.props.href, 'https://github.com/super3kl/orca-tunnel/releases/tag/v0.3.7')
    await view.press({ text: 'Ignore v0.3.7' })
    await view.press({ text: 'Check for updates' })
    assert.equal(checks, 1)
    assert.ok(view.find({ text: 'Ignored v0.3.7' }))
    await view.press({ text: '中文' })
    assert.ok(view.find({ label: '自动检查更新' }))
    assert.equal(view.valueOf({ label: '节点 ID' }), 'draft')
    await view.press({ text: '恢复提醒' })
    assert.equal(data.ignoredVersion, null)
    assert.ok(view.find({ text: '忽略此版本 v0.3.7' }))
    await view.select({ label: '目标版本' }, '0.3.1')
    assert.ok(view.find({ text: '仅标签（无发布说明）' }))
    assert.equal(view.find({ type: 'Link' })?.props.href, 'https://github.com/super3kl/orca-tunnel/tree/v0.3.1')
    await view.select({ label: '目标版本' }, '0.3.0')
    assert.equal(view.find({ type: 'Callout', text: /降级到 v0\.3\.0/ }), null)
    assert.equal(view.find({ text: '已了解风险，显示降级命令' }), null)
    assert.equal(view.valueOf({ label: '核对本机插件' }), 'orca plugin list --environment local --json')
    assert.equal(view.find({ label: /按 Git 标签切版/ }), null)
    assert.equal(view.find({ label: /跟随安装来源/ }), null)
    assert.ok(view.find({ text: /低于 v0\.3\.4 的历史版本使用旧插件 ID/ }))
    assert.ok(view.find({ text: /⌘C \/ Ctrl\+C/ }))
    await view.select({ label: '目标版本' }, '0.3.7')
    await view.select({ label: '目标版本' }, '0.3.0')
    assert.equal(view.find({ text: '已了解风险，显示降级命令' }), null)
    assert.ok(view.find({ text: /低于 v0\.3\.4 的历史版本使用旧插件 ID/ }))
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
    assert.equal(view.find({ text: '0.3.0 → 0.3.7' })?.props.tone, 'warning')
    assert.equal(view.findAll({ type: 'Badge', text: 'Unknown version' }).length, 2)
    assert.equal(view.find({ text: 'v0.4.0' })?.props.tone, 'neutral')
    await manage(4)
    assert.ok(view.find({ text: /No upgrade is needed/ }))
    await manage(0)
    assert.ok(view.find({ text: /disconnect active sessions/ }))
    assert.ok(view.find({ text: /do not substitute/ }))
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.1')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await openTab(view, 'overview')
    assert.equal(view.find({ type: 'Badge', text: 'v0.3.1' })?.props.tone, 'neutral')
    assert.ok(view.find({ text: '0.3.0 → 0.3.1' }))
    const mac = 'bash deploy/bridge/upgrade-macos-bridge.sh --git-repo . --git-ref v0.3.1'
    assert.equal(view.valueOf({ label: 'Preflight' }), `${mac} --dry-run`)
    assert.equal(view.valueOf({ label: /Apply only/ }), `${mac} --confirm-oob-channel`)
    await manage(1)
    assert.equal(view.valueOf({ label: 'Verify tag commit' }), "git rev-parse --verify 'v0.3.1^{commit}'")
    assert.equal(view.valueOf({ label: 'Inspect service' }), 'systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState')
    assert.ok(view.find({ text: /preserve \.env/ }))
    await manage(2)
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local --json')
    assert.equal(view.find({ label: /Follow installed/ }), null)
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.ok(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }))
    await manage(3)
    assert.ok(view.find({ text: /Verify the node version/ }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    await manage(4)
    assert.equal(view.find({ text: /show downgrade commands/ }), null)
    assert.ok(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('desktop upgrade guide blocks in-place switches to pre-0.3.4 tags and keeps headless instructions', async () => {
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet: sampleFleet({ servers: [
      { serverId: 'mac-headless', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
        meta: { platform: 'darwin', mode: 'headless', version: '0.3.0' } },
      { serverId: 'linux-headless', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
        meta: { platform: 'linux', mode: 'headless', version: '0.3.0' } },
      { serverId: 'desk-plugin', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
        meta: { platform: 'linux', mode: 'plugin', version: '0.3.3' } }
    ] }) }),
    'orcaTunnel.getUpdates': github,
    'orcaTunnel.fetchFleet': sampleFleet()
  } })
  const view = await mount(panel, { host, locale: 'en' })
  const manage = (i: number) => view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[i]!)
  try {
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.3')
    assert.equal(view.find({ type: 'Callout', text: /Downgrade to v0\.3\.3/ }), null)
    assert.equal(view.find({ text: 'I understand — show downgrade commands' }), null)
    assert.equal(view.find({ label: /Follow installed/ }), null)
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.ok(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }))
    await view.select({ label: 'Target version' }, '0.3.1')
    assert.equal(view.find({ text: 'I understand — show downgrade commands' }), null)
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.ok(view.find({ text: /cannot switch or downgrade in place from super3kl\.ws-tunnel/ }))
    await view.select({ label: 'Target version' }, '0.3.3')
    await openTab(view, 'overview')
    await manage(0)
    assert.ok(view.find({ text: /do not substitute/ }))
    assert.equal(view.find({ label: 'Preflight' }), null)
    await manage(1)
    assert.equal(view.valueOf({ label: 'Verify tag commit' }), "git rev-parse --verify 'v0.3.3^{commit}'")
    assert.equal(view.valueOf({ label: 'Inspect service' }), 'systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState')
    await manage(2)
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.ok(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('desktop upgrade guide renders super3kl.ws-tunnel commands for targets at or above 0.3.4', async () => {
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet: sampleFleet() }),
    'orcaTunnel.getUpdates': github,
    'orcaTunnel.fetchFleet': sampleFleet()
  } })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.7')
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local --json')
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local')
    assert.equal(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }), null)
    await view.select({ label: 'Target version' }, '0.3.6')
    assert.equal(view.find({ type: 'Callout', text: /Downgrade to v0\.3\.6/ }), null)
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.6 --environment local')
    await view.select({ label: 'Target version' }, '0.3.4')
    assert.ok(view.find({ type: 'Callout', text: /Downgrade to v0\.3\.4/ }))
    await view.press({ text: 'I understand — show downgrade commands' })
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.4 --environment local')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('Fleet plugin nodes below 0.3.4 migrate instead of updating across plugin IDs', async () => {
  const fleet = sampleFleet({ servers: [
    { serverId: 'old-desk', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
      meta: { platform: 'linux', mode: 'plugin', version: '0.3.3' } },
    { serverId: 'new-desk', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
      meta: { platform: 'linux', mode: 'plugin', version: '0.3.4' } }
  ] })
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet }),
    'orcaTunnel.getUpdates': github,
    'orcaTunnel.fetchFleet': fleet
  } })
  const view = await mount(panel, { host, locale: 'en' })
  const manage = (i: number) => view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[i]!)
  try {
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.4')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await openTab(view, 'overview')
    await manage(0)
    assert.equal(view.find({ label: /Follow installed/ }), null)
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local')
    assert.equal(view.valueOf({ label: 'Disable the old desktop plugin' }), 'orca plugin disable super3kl.orca-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.4 --environment local')
    assert.ok(view.find({ text: /Do not run update/ }))
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.6')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await openTab(view, 'overview')
    await manage(1)
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.6 --environment local')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('compatible headless 0.3.3 nodes are not asked to upgrade to desktop-only 0.3.4', async () => {
  const fleet = sampleFleet({ servers: [
    { serverId: 'linux-compat', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
      meta: { platform: 'linux', mode: 'headless', version: '0.3.3' } },
    { serverId: 'linux-old', connectedAt: NOW, lastSeenAt: NOW, activeSessions: 0, endpoint: null,
      meta: { platform: 'linux', mode: 'headless', version: '0.3.1' } }
  ] })
  const host = mockHost({ requests: {
    'orcaTunnel.getState': baseState({ hasToken: true, fleet }),
    'orcaTunnel.getUpdates': github,
    'orcaTunnel.fetchFleet': fleet
  } })
  const view = await mount(panel, { host, locale: 'en' })
  const manage = (i: number) => view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[i]!)
  try {
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.4')
    await openTab(view, 'overview')
    assert.equal(view.find({ text: '0.3.3 → 0.3.4' }), null)
    assert.equal(view.find({ text: 'v0.3.3' })?.props.tone, 'neutral')
    assert.equal(view.find({ text: '0.3.1 → 0.3.4' })?.props.tone, 'warning')
    await manage(0)
    assert.ok(view.find({ text: /Compatible — no upgrade needed/ }))
    assert.equal(view.find({ label: 'Verify tag commit' }), null)
    assert.equal(view.find({ label: 'Inspect service' }), null)
    await manage(1)
    assert.equal(view.valueOf({ label: 'Verify tag commit' }), "git rev-parse --verify 'v0.3.4^{commit}'")
    assert.equal(view.valueOf({ label: 'Inspect service' }), 'systemctl show orca-tunnel-bridge -p FragmentPath -p WorkingDirectory -p ActiveState')
    assert.deepEqual(view.errors, [])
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
    assert.ok(view.find({ text: '0.3.0 → 0.3.7' }))
    await view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[0]!)
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    await openTab(view, 'settings')
    assert.ok(view.find({ text: /Fleet highest: v0.3.7/ }))
    assert.ok(view.find({ text: /Expired GitHub cache/ }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    assert.ok(view.find({ text: 'Sample release notes' }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.equal(view.find({ text: 'Ignore v0.3.7' }), null)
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
      await view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[0]!)
      assert.equal(view.findAll(command).length, 1)
      await openTab(view, 'settings')
      await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
      assert.equal(view.find(check)?.disabled, true)
      assert.equal(view.findAll(command).length, 1)
      mock.timers.tick(2000)
      await view.settled()
      assert.equal(reads, 2)
      assert.equal(view.find(check)?.disabled, false)
      assert.equal(view.find({ text: /Retry after/ }), null)
      assert.equal(view.findAll(command).length, 1)
      mock.timers.tick(3000)
      await view.settled()
      assert.equal(reads, 3)
      assert.equal(view.find(check)?.disabled, false)
      assert.equal(view.find(command), null)
      assert.ok(view.find({ text: /Expired GitHub cache/ }))
      await openTab(view, 'overview')
      assert.equal(view.find(command), null)
      assert.equal(view.find({ text: /0.3.0 → 0.3.7/ }), null)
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
    await openTab(en, 'diagnostics')
    assert.ok(en.find({ text: /TCP MSS clamp/ }))
    // Switching relay host clears the PMTU tip from overview and diagnose.
    await openTab(en, 'settings')
    await en.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
    await en.press({ text: 'Save settings' })
    await en.settled()
    await openTab(en, 'diagnostics')
    assert.equal(en.find({ text: /TCP MSS clamp/ }), null)
    await openTab(en, 'overview')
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
  assert.ok(view.find({ text: 'This machine' }))
  await openTab(view, 'settings')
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
  assert.ok(view.find({ text: '保存配置' }))
  await openTab(view, 'overview')
  assert.ok(view.find({ text: '本机' }))

  // Switch back to English
  await view.press({ text: 'EN' })
  await view.settled()

  assert.deepEqual(savedPatches[1], { locale: 'en' })
  assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
  assert.ok(view.find({ text: 'This machine' }))
  await openTab(view, 'settings')
  assert.ok(view.find({ label: 'Relay host' }))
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

test('panel: saving relayHost with a replacement token fetches fresh Fleet and ignores stale responses', async () => {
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
          hasToken: Boolean(input.token),
          config: { ...state.config, relayHost: input.relayHost ?? '' }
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
  await openTab(view, 'settings')
  await view.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
  await view.type({ label: 'Auth token' }, 'new-credential-1234', { replace: true })
  await openTab(view, 'overview')
  const refreshP = view.press({ text: 'Refresh' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(resolvers.length, 1)

  // A credential submitted with the host allows a fresh request.
  // Do not await tab switch before resolvers settle: select() waits for pending RPCs to settle.
  const switchToSettingsP = view.select({ type: 'Tabs' }, 'settings')
  await new Promise((r) => setTimeout(r, 15))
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
  await Promise.all([refreshP, switchToSettingsP, saveP])
  await view.settled()
  await openTab(view, 'overview')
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

const PANEL_PAIRING_URL = `orca://pair?code=${'B'.repeat(364 - 'orca://pair?code='.length)}`
const PANEL_QR = (() => {
  const rendered = encodeQrRuns(PANEL_PAIRING_URL, { ecc: 'L' })
  if (!rendered.ok) throw new Error('panel pairing fixture failed to encode')
  return rendered
})()

function pairingSuccess(overrides: Record<string, unknown> = {}) {
  return {
    ok: true as const,
    pairingUrl: PANEL_PAIRING_URL,
    endpoint: 'wss://orca.example.com/s/desk-1',
    expiresAt: Date.now() + 300_000,
    qrRows: PANEL_QR.rows,
    qrDim: PANEL_QR.dim,
    qrVersion: PANEL_QR.version,
    ...overrides
  }
}

function pairingState(overrides: Partial<BridgeState> = {}) {
  return baseState({
    hasToken: true,
    config: {
      relayHost: 'orca.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 20_000
    },
    ...overrides
  })
}

function pairingHost(overrides: Record<string, unknown> = {}) {
  return mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => pairingState(),
      'orcaTunnel.getUpdates': () => github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.getLatestPairing': () => ({ ok: true as const, pairing: null }),
      'orcaTunnel.clearLatestPairing': () => ({ ok: true as const, pairing: null }),
      'orcaTunnel.generatePairing': () => pairingSuccess(),
      'orcaTunnel.rewritePairing': (input: { pairing: string }) => {
        if (typeof input.pairing === 'string' && input.pairing.length > 16_384) {
          return {
            ok: false as const,
            error: `Pairing link is too long to display (${input.pairing.length} > 16384 characters)`,
            errorCode: 'pairing.errTooLong' as const
          }
        }
        return { ok: false as const, error: 'not in test' }
      },
      ...overrides
    }
  })
}

function assertPairingQr(view: {
  find: (q: { type?: string; text?: string; label?: string }) => unknown
  tree: () => unknown
}) {
  assert.ok(view.find({ text: 'Mobile pairing QR code' }))
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.equal(view.find({ type: 'Image' }), null)
  const tree = JSON.stringify(view.tree())
  const totalPx = PANEL_QR.dim * 4
  assert.equal(tree.includes(`"width":${totalPx}`), true)
  assert.equal(tree.includes(`"height":${totalPx}`), true)
}

test('mobile pairing success shows the relay URL and Box QR without Image warnings', async () => {
  const host = pairingHost()
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await view.settled()
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    assertPairingQr(view)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.equal(JSON.stringify(view.warnings).includes('ignored invalid src'), false)
    assert.equal(JSON.stringify(view.tree()).includes('Unsupported'), false)
  } finally {
    await view.unmount()
  }

  const dark = await mount(panel, { host, locale: 'en', theme: 'dark' })
  try {
    await dark.settled()
    await openTab(dark, 'pairing')
    await dark.press({ text: 'Generate mobile pairing code (with QR)' })
    await dark.settled()
    assertPairingQr(dark)
    assert.deepEqual(dark.errors, [])
    assert.deepEqual(dark.warnings, [])
  } finally {
    await dark.unmount()
  }
})

test('panel remount restores the latest pairing from worker memory', async () => {
  let cached: {
    mode: 'mobile'
    pairingUrl: string
    endpoint: string
    qrRows: typeof PANEL_QR.rows
    qrDim: number
    qrVersion: number
    createdAt: number
    expiresAt: number
  } | null = null
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      cached = {
        mode: 'mobile',
        pairingUrl: PANEL_PAIRING_URL,
        endpoint: 'wss://orca.example.com/s/desk-1',
        qrRows: PANEL_QR.rows,
        qrDim: PANEL_QR.dim,
        qrVersion: PANEL_QR.version,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300_000
      }
      return pairingSuccess({ expiresAt: cached.expiresAt })
    },
    'orcaTunnel.getLatestPairing': () => ({ ok: true as const, pairing: cached })
  })
  const first = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(first, 'pairing')
    await first.press({ text: 'Generate mobile pairing code (with QR)' })
    await first.settled()
    assert.ok(first.find({ text: PANEL_PAIRING_URL }))
  } finally {
    await first.unmount()
  }

  const second = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await second.settled()
    await openTab(second, 'pairing')
    assert.ok(second.find({ text: PANEL_PAIRING_URL }))
    assertPairingQr(second)
    assert.deepEqual(second.errors, [])
    assert.deepEqual(second.warnings, [])
  } finally {
    await second.unmount()
  }
})

test('panel remount restores cached pairing after a delayed nonzero pairingEpoch', async () => {
  const cached = {
    mode: 'mobile' as const,
    pairingUrl: PANEL_PAIRING_URL,
    endpoint: 'wss://orca.example.com/s/desk-1',
    qrRows: PANEL_QR.rows,
    qrDim: PANEL_QR.dim,
    qrVersion: PANEL_QR.version,
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000
  }
  let stateAt = 0
  let latestAt = 0
  const host = pairingHost({
    'orcaTunnel.getState': async () => {
      await new Promise((r) => setTimeout(r, 30))
      stateAt = Date.now()
      return pairingState({ pairingEpoch: 2 })
    },
    'orcaTunnel.getLatestPairing': () => {
      latestAt = Date.now()
      return { ok: true as const, pairing: cached }
    }
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await view.settled()
    await openTab(view, 'pairing')
    assert.ok(stateAt > 0)
    assert.ok(latestAt >= stateAt)
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    assertPairingQr(view)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('clear then regenerate survives a later same-config stateChanged', async () => {
  let cached: {
    mode: 'mobile'
    pairingUrl: string
    endpoint: string
    qrRows: typeof PANEL_QR.rows
    qrDim: number
    qrVersion: number
    createdAt: number
    expiresAt: number
  } | null = null
  let state = pairingState({ pairingEpoch: 2 })
  const host = pairingHost({
    'orcaTunnel.getState': () => state,
    'orcaTunnel.generatePairing': () => {
      cached = {
        mode: 'mobile',
        pairingUrl: PANEL_PAIRING_URL,
        endpoint: 'wss://orca.example.com/s/desk-1',
        qrRows: PANEL_QR.rows,
        qrDim: PANEL_QR.dim,
        qrVersion: PANEL_QR.version,
        createdAt: Date.now(),
        expiresAt: Date.now() + 300_000
      }
      return pairingSuccess()
    },
    'orcaTunnel.clearLatestPairing': () => {
      cached = null
      return { ok: true as const, pairing: null }
    },
    'orcaTunnel.getLatestPairing': () => ({ ok: true as const, pairing: cached })
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    await view.press({ text: 'Clear pairing code' })
    await view.settled()
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    await view.post('orcaTunnel.state', pairingState({ pairingEpoch: 2 }))
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    assertPairingQr(view)
  } finally {
    await view.unmount()
  }
})

test('expired pairing display does not cancel an in-flight regenerate', async () => {
  let calls = 0
  let release: ((value: ReturnType<typeof pairingSuccess>) => void) | undefined
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      calls++
      if (calls === 1) return pairingSuccess({ expiresAt: Date.now() + 40 })
      return new Promise((resolve) => {
        release = resolve
      })
    }
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    const pending = view.press({ text: 'Generate mobile pairing code (with QR)' })
    await new Promise((r) => setTimeout(r, 80))
    release?.(pairingSuccess())
    await pending
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    assertPairingQr(view)
  } finally {
    await view.unmount()
  }
})

test('clear RPC rejection unlocks busy after a hung generate', async () => {
  let release: ((value: ReturnType<typeof pairingSuccess>) => void) | undefined
  let calls = 0
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      calls++
      if (calls === 1) return pairingSuccess()
      return new Promise((resolve) => {
        release = resolve
      })
    },
    'orcaTunnel.clearLatestPairing': () => {
      throw new Error('clear failed')
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    const pending = view.press({ text: 'Generate mobile pairing code (with QR)' })
    await new Promise((r) => setTimeout(r, 15))
    const clearing = view.press({ text: 'Clear pairing code' })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, false)
    assert.ok(view.find({ text: 'Pairing request failed: clear failed' }))
    release?.(pairingSuccess())
    await Promise.all([pending, clearing])
  } finally {
    await view.unmount()
  }
})

test('pairing button RPC rejection shows a bilingual error and clears loading', async () => {
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      throw new Error('cli unavailable')
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: 'Pairing request failed: cli unavailable' }))
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, false)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }

  const zh = await mount(panel, { host, locale: 'zh-CN' })
  try {
    await openTab(zh, 'pairing')
    await zh.press({ text: '生成移动端配对码（含二维码）' })
    await zh.settled()
    assert.ok(zh.find({ text: '配对请求失败: cli unavailable' }))
    assert.deepEqual(zh.errors, [])
  } finally {
    await zh.unmount()
  }
})

test('pairing request errors redact Authorization Bearer details', async () => {
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      throw new Error('cli unavailable Authorization: Bearer FAKE_BEARER')
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.equal(JSON.stringify(view.tree()).includes('FAKE_BEARER'), false)
    assert.ok(view.find({ text: /Pairing request failed:.*Bearer \[REDACTED\]/ }))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('late pairing result after host change is discarded', async () => {
  let release: ((value: ReturnType<typeof pairingSuccess>) => void) | undefined
  let state = pairingState()
  const host = pairingHost({
    'orcaTunnel.getState': () => state,
    'orcaTunnel.generatePairing': () =>
      new Promise((resolve) => {
        release = resolve
      })
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await view.settled()
    await openTab(view, 'pairing')
    const pending = view.press({ text: 'Generate mobile pairing code (with QR)' })
    await new Promise((r) => setTimeout(r, 15))
    state = pairingState({
      pairingEpoch: 1,
      config: {
        relayHost: 'other.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000
      }
    })
    const posted = view.post('orcaTunnel.state', state)
    await new Promise((r) => setTimeout(r, 15))
    release?.(pairingSuccess())
    await Promise.all([posted, pending])
    await view.settled()
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    assert.equal(view.find({ text: 'Mobile pairing QR code' }), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('replacing the token while hasToken stays true clears the pairing view', async () => {
  let state = pairingState({ pairingEpoch: 0 })
  const host = pairingHost({
    'orcaTunnel.getState': () => state
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    state = pairingState({ hasToken: true, pairingEpoch: 1 })
    await view.post('orcaTunnel.state', state)
    await view.settled()
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    assert.equal(view.find({ text: 'Mobile pairing QR code' }), null)
  } finally {
    await view.unmount()
  }
})

test('stale pairing finally does not unlock a newer in-flight request', async () => {
  const resolvers: Array<(value: ReturnType<typeof pairingSuccess>) => void> = []
  let state = pairingState()
  const host = pairingHost({
    'orcaTunnel.getState': () => state,
    'orcaTunnel.generatePairing': () =>
      new Promise((resolve) => {
        resolvers.push(resolve)
      })
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'pairing')
    const first = view.press({ text: 'Generate mobile pairing code (with QR)' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, true)
    state = pairingState({ pairingEpoch: 1 })
    const posted = view.post('orcaTunnel.state', state)
    await new Promise((r) => setTimeout(r, 15))
    const second = view.press({ text: 'Generate mobile pairing code (with QR)' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(resolvers.length, 2)
    resolvers[0]?.(pairingSuccess())
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, true)
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    resolvers[1]?.(pairingSuccess())
    await Promise.all([posted, first, second])
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, false)
  } finally {
    await view.unmount()
  }
})

test('pairing expiry and config change also clear the manual pairing input', async () => {
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => pairingSuccess({ expiresAt: Date.now() + 400 })
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    await view.toggle({ type: 'Collapsible', label: 'Have a pairing code? Convert manually' })
    await view.settled()
    await view.type({ label: 'Paste pairing link or code' }, 'manual-secret-input', { replace: true })
    await view.settled()
    assert.equal(view.valueOf({ label: 'Paste pairing link or code' }), 'manual-secret-input')
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    await new Promise((r) => setTimeout(r, 450))
    await view.settled()
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    assert.equal(view.valueOf({ label: 'Paste pairing link or code' }), '')
  } finally {
    await view.unmount()
  }

  let state = pairingState({ pairingEpoch: 2 })
  const configHost = pairingHost({
    'orcaTunnel.getState': () => state
  })
  const configView = await mount(panel, { host: configHost, locale: 'en' })
  try {
    await openTab(configView, 'pairing')
    await configView.press({ text: 'Generate mobile pairing code (with QR)' })
    await configView.settled()
    await configView.toggle({ type: 'Collapsible', label: 'Have a pairing code? Convert manually' })
    await configView.settled()
    await configView.type({ label: 'Paste pairing link or code' }, 'manual-secret-input', { replace: true })
    await configView.settled()
    assert.equal(configView.valueOf({ label: 'Paste pairing link or code' }), 'manual-secret-input')
    state = pairingState({ pairingEpoch: 3, hasToken: true })
    await configView.post('orcaTunnel.state', state)
    await configView.settled()
    assert.equal(configView.find({ text: PANEL_PAIRING_URL }), null)
    assert.equal(configView.valueOf({ label: 'Paste pairing link or code' }), '')
  } finally {
    await configView.unmount()
  }
})

test('pairing view expires and restore rejects an already expired snapshot', async () => {
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => pairingSuccess({ expiresAt: Date.now() + 40 })
  })
  const view = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await openTab(view, 'pairing')
    await view.press({ text: 'Generate mobile pairing code (with QR)' })
    await view.settled()
    assert.ok(view.find({ text: PANEL_PAIRING_URL }))
    await new Promise((r) => setTimeout(r, 80))
    await view.settled()
    assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
    assert.ok(view.find({ text: 'Pairing code expired' }))
  } finally {
    await view.unmount()
  }

  const expiredHost = pairingHost({
    'orcaTunnel.getLatestPairing': () => ({
      ok: true as const,
      pairing: {
        mode: 'mobile' as const,
        pairingUrl: PANEL_PAIRING_URL,
        endpoint: 'wss://orca.example.com/s/desk-1',
        qrRows: PANEL_QR.rows,
        qrDim: PANEL_QR.dim,
        qrVersion: PANEL_QR.version,
        createdAt: Date.now() - 1000,
        expiresAt: Date.now() - 1
      }
    })
  })
  const restored = await mount(panel, { host: expiredHost, locale: 'en' })
  try {
    await restored.settled()
    await openTab(restored, 'pairing')
    assert.equal(restored.find({ text: PANEL_PAIRING_URL }), null)
    assert.ok(restored.find({ text: 'Pairing code expired' }))
  } finally {
    await restored.unmount()
  }
})

test('manual rewrite rejects an oversized pairing result without caching it on screen', async () => {
  const host = pairingHost({
    'orcaTunnel.rewritePairing': () => ({
      ok: true as const,
      pairingUrl: 'x'.repeat(16396),
      endpoint: 'wss://orca.example.com/s/desk-1',
      expiresAt: Date.now() + 300_000
    })
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await openTab(view, 'pairing')
    await view.toggle({ type: 'Collapsible', label: 'Have a pairing code? Convert manually' })
    await view.settled()
    await view.type({ label: 'Paste pairing link or code' }, 'orca://pair?code=short', { replace: true })
    await view.press({ text: 'Convert to relay pairing link' })
    await view.settled()
    assert.ok(view.find({ text: /Pairing link is too long to display \(16396 > 16384 characters\)/ }))
    assert.equal(view.find({ text: 'x'.repeat(32) }), null)
    assert.equal(JSON.stringify(view.warnings).includes('ignored invalid value'), false)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

const WORKER_PANEL_TOKEN = 'panel-worker-token-0123456789'
const WORKER_PANEL_SENTINEL = 'WORKERPANELPAIRTOKEN99'

function workerCliPairingUrl(): string {
  return `orca://pair?code=${encodeBase64Url(
    JSON.stringify({
      v: 2,
      endpoint: 'ws://127.0.0.1:6768',
      deviceToken: WORKER_PANEL_SENTINEL,
      publicKeyB64: 'pk',
      scope: 'mobile'
    })
  )}`
}

async function mountPairingWorker() {
  setWorkerOptions({
    runOrcaCli: async (args) => {
      if (args[0] === 'pair') {
        return {
          stdout: JSON.stringify({ ok: true, result: { pairingUrl: workerCliPairingUrl() } }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(workerMain, { host })
  await worker.request('orcaTunnel.saveConfig', {
    relayHost: 'orca.example.com',
    serverId: 'desk-1',
    autoConnect: false
  })
  await worker.request('orcaTunnel.setToken', { token: WORKER_PANEL_TOKEN })
  return worker
}

function panelHostFromWorker(worker: Awaited<ReturnType<typeof mountPairingWorker>>) {
  return mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    requests: {
      'orcaTunnel.getState': () => worker.request('orcaTunnel.getState'),
      'orcaTunnel.getUpdates': () => github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.getLatestPairing': () => worker.request('orcaTunnel.getLatestPairing'),
      'orcaTunnel.clearLatestPairing': () => worker.request('orcaTunnel.clearLatestPairing'),
      'orcaTunnel.generatePairing': (input) => worker.request('orcaTunnel.generatePairing', input),
      'orcaTunnel.rewritePairing': (input) => worker.request('orcaTunnel.rewritePairing', input)
    }
  })
}

function assertLivePairingQr(view: {
  find: (q: { type?: string; text?: string | RegExp; label?: string }) => unknown
}) {
  assert.ok(view.find({ text: 'Mobile pairing QR code' }))
  assert.equal(view.find({ type: 'CodeView' }), null)
  assert.equal(view.find({ type: 'Image' }), null)
}

test('real worker remount restores cached pairing after a nonzero pairingEpoch', async () => {
  const worker = await mountPairingWorker()
  try {
    const state = await worker.request('orcaTunnel.getState') as BridgeState
    assert.ok(state.pairingEpoch >= 2)
    const generated = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' }) as {
      ok: boolean
      pairingUrl?: string
    }
    assert.equal(generated.ok, true)
    const host = panelHostFromWorker(worker)
    const view = await mount(panel, { host, locale: 'en', theme: 'light' })
    try {
      await view.settled()
      await openTab(view, 'pairing')
      assert.ok(view.find({ text: /orca:\/\/pair\?code=/ }))
      assertLivePairingQr(view)
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('real worker clear then regenerate survives a later same-config stateChanged', async () => {
  const worker = await mountPairingWorker()
  try {
    const host = panelHostFromWorker(worker)
    const view = await mount(panel, { host, locale: 'en', theme: 'light' })
    try {
      await view.settled()
      await openTab(view, 'pairing')
      await view.press({ text: 'Generate mobile pairing code (with QR)' })
      await view.settled()
      assert.ok(view.find({ text: /orca:\/\/pair\?code=/ }))
      const beforeClear = await worker.request('orcaTunnel.getState') as BridgeState
      await view.press({ text: 'Clear pairing code' })
      await view.settled()
      assert.equal(view.find({ text: /orca:\/\/pair\?code=/ }), null)
      await view.press({ text: 'Generate mobile pairing code (with QR)' })
      await view.settled()
      assert.ok(view.find({ text: /orca:\/\/pair\?code=/ }))
      assertLivePairingQr(view)
      const after = await worker.request('orcaTunnel.getState') as BridgeState
      assert.equal(after.pairingEpoch, beforeClear.pairingEpoch)
      await view.post('orcaTunnel.state', after)
      await view.settled()
      assert.ok(view.find({ text: /orca:\/\/pair\?code=/ }))
      assertLivePairingQr(view)
      const blob = JSON.stringify(worker.host.data().storage)
      assert.equal(blob.includes(WORKER_PANEL_SENTINEL), false)
      assert.equal(blob.includes('orca://pair'), false)
    } finally {
      await view.unmount()
    }
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('tabbed single-screen layout: default routing, lazy tab rendering, and banner quick-jumps', async () => {
  // 1. Fresh/unconfigured mounts directly on Settings tab
  const freshHost = mockHost({
    requests: {
      'orcaTunnel.getState': baseState({
        hasToken: false,
        config: {
          relayHost: '',
          serverId: 'desk-1',
          localOrcaPort: 6768,
          localOrcaPath: '/',
          autoConnect: false,
          heartbeatIntervalMs: 20_000
        }
      }),
      'orcaTunnel.getUpdates': github
    }
  })
  const freshView = await mount(panel, { host: freshHost, locale: 'en' })
  try {
    await freshView.settled()
    assert.equal(freshView.valueOf({ type: 'Tabs' }), 'settings')
    assert.ok(freshView.find({ label: 'Relay host' }))
    assert.equal(freshView.find({ text: 'Run diagnose' }), null)
    // Switching away while unconfigured shows setup banner with quick jump back to Settings
    await openTab(freshView, 'overview')
    assert.ok(freshView.find({ text: /Configure your relay host and auth token/ }))
    await freshView.press({ text: 'Configure' })
    await freshView.settled()
    assert.equal(freshView.valueOf({ type: 'Tabs' }), 'settings')
    assert.deepEqual(freshView.errors, [])
    assert.deepEqual(freshView.warnings, [])
  } finally {
    await freshView.unmount()
  }

  // 2. Configured mounts directly on Overview tab, hides other tabs lazily, and banners jump cleanly
  let state = baseState({
    hasToken: true,
    status: 'error',
    lastError: 'Bridge connection failed',
    lastErrorCode: 'bridge.errConnectFailed',
    fleet: sampleFleet()
  })
  const configuredHost = mockHost({
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({ ...state, config: { ...state.config, ...input } })
        return state
      },
      'orcaTunnel.diagnose': (): DiagnoseResult => ({
        ok: true,
        checkedAt: NOW,
        pluginVersion: '0.3.6',
        items: [
          { id: 'config', status: 'ok', messageCode: 'diagnose.configOk' },
          {
            id: 'health',
            status: 'ok',
            messageCode: 'diagnose.healthOk',
            messageParams: { remote: '0.3.6', local: '0.3.6' },
            latencyMs: 14
          },
          { id: 'auth', status: 'warn', messageCode: 'diagnose.authLegacy' },
          {
            id: 'localOrca',
            status: 'fail',
            messageCode: 'diagnose.localUnreachable',
            messageParams: { port: 6768 }
          }
        ]
      })
    }
  })
  const view = await mount(panel, { host: configuredHost, locale: 'en' })
  try {
    await view.settled()
    assert.equal(view.valueOf({ type: 'Tabs' }), 'overview')
    assert.ok(view.find({ text: 'desk-1' }))
    assert.equal(view.find({ label: 'Relay host' }), null)
    assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' }), null)
    assert.equal(view.find({ text: 'Run diagnose' }), null)

    // Error banner quick-jump opens Diagnostics tab
    await view.press({ text: 'Diagnose' })
    await view.settled()
    assert.equal(view.valueOf({ type: 'Tabs' }), 'diagnostics')
    await view.press({ text: 'Run diagnose' })
    await view.settled()
    assert.ok(view.find({ text: '14ms' }))
    assert.ok(view.find({ text: /Legacy v0\.1 server/ }))
    assert.ok(view.find({ text: /not accepting connections/ }))

    // Update banner quick-jump opens Settings tab and expands Versions and instructions
    await view.press({ text: 'View update' })
    await view.settled()
    assert.equal(view.valueOf({ type: 'Tabs' }), 'settings')
    assert.ok(view.find({ label: 'Target version' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
  }
})

test('hero bar actions: connect, ping latency update, reconnect, disconnect, and notice dismiss', async () => {
  let state = baseState({ hasToken: true, fleet: sampleFleet() })
  let pings = 0
  let reconnects = 0
  let disconnects = 0
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({ ...state, config: { ...state.config, ...input } })
        return state
      },
      'orcaTunnel.connect': () => {
        state = { ...state, status: 'connected', latencyMs: 32, connectedAt: NOW, activeSessions: 2 }
        return state
      },
      'orcaTunnel.ping': () => {
        pings++
        state = { ...state, latencyMs: 11 }
        return { ...state, latencyMs: 11 }
      },
      'orcaTunnel.reconnect': () => {
        reconnects++
        state = { ...state, status: 'connected', latencyMs: 19, connectedAt: NOW }
        return state
      },
      'orcaTunnel.disconnect': () => {
        disconnects++
        state = { ...state, status: 'stopped', latencyMs: null, connectedAt: null, activeSessions: 0 }
        return state
      }
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    assert.equal(view.find({ text: 'Test latency' })?.disabled, true)
    assert.equal(view.find({ text: 'Disconnect' }), null)
    await view.press({ text: 'Connect' })
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')
    assert.ok(view.find({ text: '32ms' }))
    assert.equal(view.find({ text: 'Connect' }), null)
    assert.equal(view.find({ text: 'Test latency' })?.disabled, false)

    await view.press({ text: 'Test latency' })
    await view.settled()
    assert.equal(pings, 1)
    assert.ok(view.find({ text: '11ms' }))

    await view.press({ text: 'Reconnect' })
    await view.settled()
    assert.equal(reconnects, 1)
    assert.ok(view.find({ text: '19ms' }))

    await view.press({ text: 'Disconnect' })
    await view.settled()
    assert.equal(disconnects, 1)
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Connect' }))

    // Switch locale produces a transient notice that can be dismissed via the close icon button
    await view.press({ text: '中文' })
    await view.settled()
    assert.ok(view.find({ text: '已切换为简体中文' }))
    await view.press({ type: 'IconButton', label: '关闭' })
    await view.settled()
    assert.equal(view.find({ text: '已切换为简体中文' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('settings tab: allowInsecureLoopback target guard, clearToken error recovery, and logs refresh preserves drafts', async () => {
  let failClear = true
  let state = baseState({
    hasToken: true,
    config: {
      relayHost: '127.0.0.1:8787',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 20_000,
      allowInsecureLoopback: false,
      locale: 'en'
    },
    logs: [{ at: NOW, level: 'info', message: 'initial-log-line' }]
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => state,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.saveConfig': (input) => {
        state = baseState({
          ...state,
          hasToken: Boolean(input.token ?? state.hasToken),
          config: { ...state.config, ...input }
        })
        return state
      },
      'orcaTunnel.clearToken': () => {
        if (failClear) {
          state = { ...state, status: 'stopped' }
          throw new Error('keyring locked')
        }
        state = { ...state, status: 'stopped', hasToken: false }
        return state
      },
      'orcaTunnel.clearLogs': () => {
        state = { ...state, logs: [] }
        return state
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    await openTab(view, 'settings')

    // Toggling allowInsecureLoopback on a loopback host changes relayTarget origin (https -> http)
    await view.toggle({ label: 'Allow plaintext ws:// on loopback only' })
    await view.settled()
    assert.ok(view.find({ text: /Enter a token for 127\.0\.0\.1:8787/ }))

    // Unsaved draft in Settings survives Logs refresh in Diagnostics
    await view.type({ label: 'Server ID' }, 'unsaved-node-draft', { replace: true })
    state = { ...state, logs: [...state.logs, { at: NOW + 1000, level: 'warn', message: 'fresh-log-line' }] }
    await openTab(view, 'diagnostics')
    assert.ok(view.find({ type: 'CodeView' }))
    await view.press({ text: 'Refresh' })
    await view.settled()
    assert.equal((view.find({ type: 'CodeView' })?.props.code as string).includes('fresh-log-line'), true)

    await view.press({ text: 'Clear logs' })
    await view.settled()
    assert.equal(view.find({ type: 'CodeView' })?.props.code, '(empty)')

    await openTab(view, 'settings')
    assert.equal(view.valueOf({ label: 'Server ID' }), 'unsaved-node-draft')

    // Clear token failure reports clearFailed and still syncs stopped state; retry succeeds
    await view.press({ text: 'Clear token' })
    await view.settled()
    assert.ok(view.find({ text: /Bridge stopped\. Could not delete the saved token/ }))
    failClear = false
    await view.press({ text: 'Clear token' })
    await view.settled()
    assert.ok(view.find({ text: 'Token cleared' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('unmount clears draftToken and stops fleet auto-refresh timer without leaks', async () => {
  let fleetCalls = 0
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => baseState({ hasToken: true, fleet: sampleFleet() }),
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => {
        fleetCalls++
        return sampleFleet()
      }
    }
  })
  mock.timers.enable({ apis: ['setInterval'] })
  try {
    const view = await mount(panel, { host, locale: 'en' })
    await view.settled()
    await view.toggle({ label: 'Auto-refresh while panel is open' })
    await openTab(view, 'settings')
    await view.type({ label: 'Auth token' }, 'ephemeral-draft-secret', { replace: true })
    assert.equal(view.valueOf({ label: 'Auth token' }), 'ephemeral-draft-secret')
    await view.unmount()

    const beforeTick = fleetCalls
    mock.timers.tick(60_000)
    assert.equal(fleetCalls, beforeTick)

    // Remounting starts with an empty draftToken
    const second = await mount(panel, { host, locale: 'en' })
    try {
      await second.settled()
      await openTab(second, 'settings')
      assert.equal(second.valueOf({ label: 'Auth token' }), '')
    } finally {
      await second.unmount()
    }
  } finally {
    mock.timers.reset()
  }
})

test('P1-1: late saveConfig after unmount neither starts Fleet timer nor pollutes a subsequent mount', async () => {
  let fleetCalls = 0
  const saveResolvers: Array<(s: BridgeState) => void> = []
  const firstState = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 1,
    fleet: sampleFleet(),
    config: {
      relayHost: 'old-relay.example.com',
      serverId: 'desk-1',
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 20_000,
      locale: 'en'
    }
  })
  const firstHost = mockHost({
    requests: {
      'orcaTunnel.getState': () => firstState,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => {
        fleetCalls++
        return sampleFleet()
      },
      'orcaTunnel.saveConfig': () =>
        new Promise<BridgeState>((resolve) => {
          saveResolvers.push(resolve)
        })
    }
  })

  mock.timers.enable({ apis: ['setInterval'] })
  try {
    // Case A: unmount while saveConfig is pending -> releasing must not trigger fetchFleet or arm an interval
    const first = await mount(panel, { host: firstHost, locale: 'en' })
    await first.settled()
    await first.toggle({ label: 'Auto-refresh while panel is open' })
    await openTab(first, 'settings')
    await first.type({ label: 'Local Orca port' }, '6769', { replace: true })
    const saveP = first.press({ text: 'Save settings' })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(saveResolvers.length, 1, 'expected saveConfig RPC to be in flight')
    const callsBeforeUnmount = fleetCalls
    await first.unmount()

    saveResolvers[0]?.(
      baseState({
        ...firstState,
        configGen: 2,
        config: { ...firstState.config, localOrcaPort: 6769 }
      })
    )
    await saveP
    await Promise.resolve()
    mock.timers.tick(45_000)
    assert.equal(fleetCalls, callsBeforeUnmount)

    // Case B: mount a second panel before a late save from an earlier mount resolves
    const mount1 = await mount(panel, { host: firstHost, locale: 'en' })
    await mount1.settled()
    await openTab(mount1, 'settings')
    await mount1.type({ label: 'Local Orca port' }, '6770', { replace: true })
    const staleSaveP = mount1.press({ text: 'Save settings' })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(saveResolvers.length, 2)
    await mount1.unmount()

    const secondHost = mockHost({
      requests: {
        'orcaTunnel.getState': () =>
          baseState({
            status: 'stopped',
            hasToken: false,
            configGen: 0,
            config: {
              relayHost: 'fresh-relay.example.com',
              serverId: 'desk-2',
              localOrcaPort: 6768,
              localOrcaPath: '/',
              autoConnect: false,
              heartbeatIntervalMs: 20_000,
              locale: 'en'
            }
          }),
        'orcaTunnel.getUpdates': github
      }
    })
    const mount2 = await mount(panel, { host: secondHost, locale: 'en' })
    try {
      await mount2.settled()
      assert.equal(mount2.find({ role: 'status' })?.text, 'Disconnected')
      assert.ok(mount2.find({ text: 'fresh-relay.example.com' }))

      // Release mount #1's late saveConfig reply while mount #2 is active
      saveResolvers[1]?.(
        baseState({
          ...firstState,
          status: 'connected',
          hasToken: true,
          configGen: 5,
          config: { ...firstState.config, localOrcaPort: 6770 }
        })
      )
      await staleSaveP
      await mount2.settled()

      assert.equal(mount2.find({ role: 'status' })?.text, 'Disconnected')
      assert.ok(mount2.find({ text: 'fresh-relay.example.com' }))
      assert.equal(mount2.find({ text: 'old-relay.example.com' }), null)
      assert.equal(mount2.find({ text: 'Settings saved' }), null)
      assert.deepEqual(mount2.errors, [])
    } finally {
      await mount2.unmount()
    }
  } finally {
    mock.timers.reset()
  }
})

test('P1-2: stale Diagnostics refresh cannot regress cleared token, stopped bridge, or cleared logs', async () => {
  let getStateCalls = 0
  const refreshResolvers: Array<(s: BridgeState) => void> = []
  let state = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 2,
    pairingEpoch: 2,
    fleet: sampleFleet(),
    logs: [{ at: NOW, level: 'info', message: 'before-clear-log' }]
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        getStateCalls++
        if (getStateCalls === 1) return state
        return new Promise<BridgeState>((resolve) => {
          refreshResolvers.push(resolve)
        })
      },
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.clearToken': () => {
        state = baseState({
          ...state,
          status: 'stopped',
          hasToken: false,
          configGen: 3,
          pairingEpoch: 3,
          fleet: null,
          logs: [{ at: NOW + 1000, level: 'info', message: 'token-cleared-log' }]
        })
        return state
      },
      'orcaTunnel.clearLogs': () => {
        state = { ...state, logs: [] }
        return state
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')

    await openTab(view, 'diagnostics')
    const refreshP = view.press({ text: 'Refresh' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(refreshResolvers.length, 1, 'expected Diagnostics Refresh getState to be pending')

    // Switch to Settings and clear token while Refresh is still pending
    const switchSettingsP = view.select({ type: 'Tabs' }, 'settings')
    await new Promise((r) => setTimeout(r, 15))
    const clearP = view.press({ text: 'Clear token' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))

    // Deliver the stale pre-clear snapshot (configGen=2, Connected, hasToken=true)
    refreshResolvers[0]?.(
      baseState({
        status: 'connected',
        hasToken: true,
        configGen: 2,
        pairingEpoch: 2,
        fleet: sampleFleet(),
        logs: [{ at: NOW, level: 'info', message: 'stale-log-line' }]
      })
    )
    await Promise.all([refreshP, switchSettingsP, clearP])
    await view.settled()

    // Status, token badge, and logs must remain on the post-clear state
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))
    assert.equal(view.find({ text: 'Set' }), null)
    await openTab(view, 'diagnostics')
    const code = view.find({ type: 'CodeView' })?.props.code as string
    assert.equal(code.includes('stale-log-line'), false)
    assert.equal(code.includes('token-cleared-log'), true)

    // Out-of-order Refresh vs Clear logs also discards the stale Refresh
    const refresh2P = view.press({ text: 'Refresh' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(refreshResolvers.length, 2)
    const clearLogsP = view.press({ text: 'Clear logs' })
    await new Promise((r) => setTimeout(r, 15))
    refreshResolvers[1]?.(
      baseState({
        ...state,
        logs: [{ at: NOW + 2000, level: 'info', message: 'stale-before-clear-logs' }]
      })
    )
    await Promise.all([refresh2P, clearLogsP])
    await view.settled()
    assert.equal(view.find({ type: 'CodeView' })?.props.code, '(empty)')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('P1-3 & P2-5: update shortcuts reset downgrade confirmation to latest and hide when ignored', async () => {
  let updateData: UpdateView = { ...github }
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => baseState({ hasToken: true, fleet: sampleFleet() }),
      'orcaTunnel.getUpdates': () => updateData,
      'orcaTunnel.setUpdatePrefs': (input) => {
        updateData = { ...updateData, ...input }
        return updateData
      },
      'orcaTunnel.fetchFleet': () => sampleFleet()
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    assert.ok(view.find({ text: 'View update' }))
    assert.ok(view.find({ text: '→ v0.3.7' }))

    // Confirm a downgrade to 0.3.4 in Settings
    await openTab(view, 'settings')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.4')
    await view.press({ text: 'I understand — show downgrade commands' })
    assert.equal(
      view.valueOf({ label: /Install this Git tag/ }),
      'orca plugin install super3kl/orca-tunnel@v0.3.4 --environment local'
    )

    // Entry 1: Hero "View update" switches back to 0.3.7 and clears downgrade confirmation
    await openTab(view, 'overview')
    await view.press({ text: 'View update' })
    await view.settled()
    assert.equal(view.valueOf({ type: 'Tabs' }), 'settings')
    assert.equal(view.valueOf({ label: 'Target version' }), '0.3.7')
    assert.equal(
      view.valueOf({ label: /Install this Git tag/ }),
      'orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local'
    )

    // Re-selecting 0.3.4 must require fresh downgrade confirmation again
    await view.select({ label: 'Target version' }, '0.3.4')
    assert.ok(view.find({ text: 'I understand — show downgrade commands' }))
    await view.press({ text: 'I understand — show downgrade commands' })

    // Entry 2: Overview "→ v0.3.7" shortcut also switches to 0.3.7 and clears downgrade confirmation
    await openTab(view, 'overview')
    await view.press({ text: '→ v0.3.7' })
    await view.settled()
    assert.equal(view.valueOf({ type: 'Tabs' }), 'settings')
    assert.equal(view.valueOf({ label: 'Target version' }), '0.3.7')
    assert.equal(
      view.valueOf({ label: /Install this Git tag/ }),
      'orca plugin install super3kl/orca-tunnel@v0.3.7 --environment local'
    )

    // P2-5: Ignoring 0.3.7 hides both Hero banner and Overview shortcut while keeping Restore in Settings
    await view.press({ text: 'Ignore v0.3.7' })
    await view.settled()
    assert.ok(view.find({ text: 'Restore reminders' }))
    await openTab(view, 'overview')
    assert.equal(view.find({ text: 'View update' }), null)
    assert.equal(view.find({ text: '→ v0.3.7' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('P2-2: clock jump hides expired pairing immediately on tab return while preserving in-flight regenerate', async () => {
  let calls = 0
  let releaseRegen: ((v: ReturnType<typeof pairingSuccess>) => void) | undefined
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => {
      calls++
      if (calls === 1) return pairingSuccess({ expiresAt: Date.now() + 2000 })
      return new Promise((resolve) => {
        releaseRegen = resolve
      })
    }
  })

  mock.timers.enable({ apis: ['Date'], now: NOW })
  try {
    const view = await mount(panel, { host, locale: 'en', theme: 'light' })
    try {
      await view.settled()
      await openTab(view, 'pairing')
      await view.press({ text: 'Generate mobile pairing code (with QR)' })
      await view.settled()
      assert.ok(view.find({ text: PANEL_PAIRING_URL }))
      await view.toggle({ type: 'Collapsible', label: 'Have a pairing code? Convert manually' })
      await view.type({ label: 'Paste pairing link or code' }, 'secret-manual', { replace: true })

      // Switch to Overview, then jump wall clock past TTL before the 2s setTimeout fires
      await openTab(view, 'overview')
      mock.timers.setTime(NOW + 5000)

      // Returning to Pairing prunes & hides expired URL, QR, and manual input immediately
      await openTab(view, 'pairing')
      assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
      assert.equal(view.find({ text: 'Mobile pairing QR code' }), null)
      assert.equal(view.valueOf({ label: 'Paste pairing link or code' }), '')
      assert.ok(view.find({ text: 'Pairing code expired' }))

      // Start an in-flight regenerate, jump time again -> busy remains intact until regenerate resolves
      const regenP = view.press({ text: 'Generate mobile pairing code (with QR)' })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, true)
      mock.timers.setTime(NOW + 10_000)
      const visP = view.setVisible(true)
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, true)
      releaseRegen?.(pairingSuccess({ expiresAt: NOW + 310_000 }))
      await Promise.all([regenP, visP])
      await view.settled()
      assert.ok(view.find({ text: PANEL_PAIRING_URL }))
      assert.equal(view.find({ text: 'Generate mobile pairing code (with QR)' })?.disabled, false)
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    mock.timers.reset()
  }
})

test('P2-3: oversized logs (65537+ chars and single huge entry) truncate cleanly within CodeView limit with 0 Unsupported', async () => {
  const manyLogs = Array.from({ length: 130 }, (_, i) => ({
    at: NOW + i * 1000,
    level: 'info' as const,
    message: `entry-${i}-${'X'.repeat(560)}`
  }))
  const hostMany = mockHost({
    requests: {
      'orcaTunnel.getState': () => baseState({ hasToken: true, logs: manyLogs }),
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet()
    }
  })
  const viewMany = await mount(panel, { host: hostMany, locale: 'en' })
  try {
    await viewMany.settled()
    await openTab(viewMany, 'diagnostics')
    const code = viewMany.find({ type: 'CodeView' })?.props.code as string
    assert.ok(code.length <= 65_536)
    assert.ok(code.includes('entry-129-'))
    assert.ok(code.includes('truncated to fit display limit'))
    assert.deepEqual(viewMany.warnings, [])
    assert.deepEqual(viewMany.errors, [])
    assert.equal(JSON.stringify(viewMany.tree()).includes('Unsupported'), false)
  } finally {
    await viewMany.unmount()
  }

  const singleHugeLog = [{ at: NOW, level: 'warn' as const, message: 'Y'.repeat(70_000) }]
  const hostHuge = mockHost({
    requests: {
      'orcaTunnel.getState': () => baseState({ hasToken: true, logs: singleHugeLog }),
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet()
    }
  })
  const viewHuge = await mount(panel, { host: hostHuge, locale: 'zh-CN' })
  try {
    await viewHuge.settled()
    await openTab(viewHuge, 'diagnostics')
    const code = viewHuge.find({ type: 'CodeView' })?.props.code as string
    assert.ok(code.length <= 65_536)
    assert.ok(code.includes('更早的日志已截断'))
    assert.deepEqual(viewHuge.warnings, [])
    assert.deepEqual(viewHuge.errors, [])
    assert.equal(JSON.stringify(viewHuge.tree()).includes('Unsupported'), false)
  } finally {
    await viewHuge.unmount()
  }
})

test('P2-4: Hero ping single-flight debounce and RPC rejection handling across Hero actions', async () => {
  let pingCalls = 0
  let rejectNextPing = false
  let releasePing: ((v: BridgeState & { latencyMs: number | null }) => void) | undefined
  const connectedState = baseState({
    status: 'connected',
    hasToken: true,
    latencyMs: 25,
    connectedAt: NOW,
    fleet: sampleFleet()
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => connectedState,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.ping': () => {
        pingCalls++
        if (rejectNextPing) return Promise.reject(new Error('unavailable Authorization: Bearer TOPSECRET1234567890'))
        return new Promise((resolve) => {
          releasePing = resolve
        })
      },
      'orcaTunnel.reconnect': () => Promise.reject(new Error('reconnect failed'))
    }
  })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    const p1 = view.press({ text: 'Test latency' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(pingCalls, 1)
    assert.equal(view.find({ text: 'Test latency' })?.disabled, true)
    releasePing?.({ ...connectedState, latencyMs: 17 })
    await p1
    await view.settled()
    assert.equal(view.find({ text: 'Test latency' })?.disabled, false)
    assert.ok(view.find({ text: '17ms' }))

    // Rejected Ping surfaces redacted error notice without unhandled rejection and re-enables button
    rejectNextPing = true
    await view.press({ text: 'Test latency' })
    await view.settled()
    assert.equal(pingCalls, 2)
    assert.equal(view.find({ text: 'Test latency' })?.disabled, false)
    assert.equal(JSON.stringify(view.tree()).includes('TOPSECRET1234567890'), false)
    assert.ok(view.find({ text: /unavailable.*Bearer \[REDACTED\]/ }))

    // Rejected Reconnect also surfaces error cleanly
    await view.press({ text: 'Reconnect' })
    await view.settled()
    assert.ok(view.find({ text: 'reconnect failed' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('P2-6: dark-theme QR budget degradation uses copy-link notice and non-duplicated Callout', async () => {
  const borderUrl = 'orca://pair?code='.padEnd(437, 'A')
  const encoded = encodeQrRuns(borderUrl, { ecc: 'L' })
  assert.equal(encoded.ok, true)
  if (!encoded.ok) return
  const host = pairingHost({
    'orcaTunnel.generatePairing': () => ({
      ok: true as const,
      pairingUrl: borderUrl,
      endpoint: 'wss://orca.example.com/s/desk-1',
      expiresAt: Date.now() + 300_000,
      qrRows: encoded.rows,
      qrDim: encoded.dim,
      qrVersion: encoded.version
    })
  })
  const dark = await mount(panel, { host, locale: 'en', theme: 'dark' })
  try {
    await dark.settled()
    await openTab(dark, 'pairing')
    await dark.press({ text: 'Generate mobile pairing code (with QR)' })
    await dark.settled()
    // Should NOT claim "(scan the QR)" when dark-theme QR degrades
    assert.equal(dark.find({ text: /scan the QR/ }), null)
    assert.ok(dark.find({ text: 'Mobile pairing link ready — copy the link below' }))
    // Callout title and body must be distinct (no duplicate warning string)
    const callout = dark.find({ type: 'Callout' })
    assert.ok(callout)
    assert.equal(callout?.props.title, 'QR code omitted')
    assert.equal(
      dark.findAll({ text: 'QR is too large to render in this panel — copy the pairing link instead' }).length,
      1
    )
    assert.ok(dark.find({ text: borderUrl }))
    assert.deepEqual(dark.errors, [])
    assert.deepEqual(dark.warnings, [])
  } finally {
    await dark.unmount()
  }
})

test('R2 P0-1: failed initial getState blocks blind saves until Retry load, and both save buttons always send explicit allowInsecureLoopback', async () => {
  for (const button of ['Save settings', 'Save token']) {
    const fetchCalls: [string, string | null][] = []
    setWorkerOptions({
      fetchImpl: async (url, init) => {
        fetchCalls.push([String(url), new Headers(init?.headers).get('authorization')])
        return Response.json({ ok: true, serverTime: NOW, uptimeMs: 1, servers: [] })
      }
    })
    const host = mockHost({
      storage: {
        'orcaTunnel.config': {
          relayHost: 'localhost:8181',
          serverId: 'desk-1',
          localOrcaPort: 6768,
          localOrcaPath: '/',
          autoConnect: false,
          heartbeatIntervalMs: 20_000,
          allowInsecureLoopback: true,
          locale: 'en'
        }
      }
    })
    const worker = await mountWorker(workerMain, { host })
    let failGetStateOnce = true
    const panelHost = mockHost({
      requests: {
        'orcaTunnel.getState': () => {
          if (failGetStateOnce) {
            failGetStateOnce = false
            throw new Error('temporary boot error')
          }
          return worker.request('orcaTunnel.getState')
        },
        'orcaTunnel.getUpdates': () => github,
        'orcaTunnel.fetchFleet': () => worker.request('orcaTunnel.fetchFleet'),
        'orcaTunnel.saveConfig': (input) => worker.request('orcaTunnel.saveConfig', input),
        'orcaTunnel.clearToken': () => worker.request('orcaTunnel.clearToken')
      }
    })
    try {
      const view = await mount(panel, { host: panelHost, locale: 'en' })
      try {
        await view.settled()
        assert.equal(view.valueOf({ type: 'Tabs' }), 'settings')
        assert.ok(view.find({ type: 'Callout', text: /Configuration not loaded/ }))
        assert.equal(view.find({ text: 'Save settings' })?.disabled, true)
        assert.equal(view.find({ text: 'Save token' })?.disabled, true)

        // Retry load restores the real persisted allowInsecureLoopback=true state
        await view.press({ text: 'Retry load' })
        await view.settled()
        assert.equal(view.find({ type: 'Callout', text: /Configuration not loaded/ }), null)
        assert.equal(view.valueOf({ label: 'Allow plaintext ws:// on loopback only' }), true)

        // Turn OFF plaintext loopback so UI shows HTTPS, enter a new credential, and save via button
        await view.toggle({ label: 'Allow plaintext ws:// on loopback only' })
        assert.equal(view.valueOf({ label: 'Allow plaintext ws:// on loopback only' }), false)
        await view.type({ label: 'Auth token' }, 'r2-explicit-https-token', { replace: true })
        await view.press({ text: button })
        await view.settled()

        // Credential MUST be bound to https://localhost:8181 — NEVER http://localhost:8181
        const storedCred = JSON.parse(String(worker.host.data().secrets['orcaTunnel.relayCredential.v1']))
        assert.equal(storedCred.target, 'https://localhost:8181')
        assert.deepEqual(fetchCalls, [
          ['https://localhost:8181/api/servers', 'Bearer r2-explicit-https-token']
        ])
        assert.deepEqual(view.errors, [])
      } finally {
        await view.unmount()
      }
    } finally {
      await worker.deactivate()
      setWorkerOptions()
    }
  }
})

test('R2 P1-1: worker restart resyncs missed (0,0) and discards pre-restart high-gen replies without false notices', async () => {
  let authoritativeState = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 9,
    pairingEpoch: 7,
    fleet: sampleFleet()
  })
  const pendingPing: Array<(s: BridgeState & { latencyMs: number | null }) => void> = []
  let getStateCount = 0

  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        getStateCount++
        return authoritativeState
      },
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.clearToken': () => authoritativeState,
      'orcaTunnel.ping': () =>
        new Promise((resolve) => {
          pendingPing.push(resolve)
        })
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')

    // Case A: missed (0,0) broadcast -> worker restarted and is now at (2,2) stopped/no token
    authoritativeState = baseState({
      status: 'stopped',
      hasToken: false,
      configGen: 2,
      pairingEpoch: 2,
      fleet: null
    })
    const callsBeforeClear = getStateCount
    await openTab(view, 'settings')
    await view.press({ text: 'Clear token' })
    await view.settled()
    // Authoritative resync ran and converged panel to Disconnected / Not set, without sticking on Connected
    assert.ok(getStateCount > callsBeforeClear)
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))
    assert.equal(view.find({ text: 'Token cleared' }), null)

    // Case B: reconnect to (9,7), start Ping, receive (0,0) restart push, then release stale (9,7) Ping, then new (1,1) push
    await view.post(
      'orcaTunnel.state',
      baseState({ status: 'connected', hasToken: true, configGen: 9, pairingEpoch: 7 })
    )
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')

    const pingP = view.press({ text: 'Test latency' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(pendingPing.length, 1)

    // Worker restarts and pushes (0,0)
    authoritativeState = baseState({ status: 'stopped', hasToken: false, configGen: 0, pairingEpoch: 0 })
    const restartP = view.post('orcaTunnel.state', authoritativeState)
    await new Promise((r) => setTimeout(r, 15))

    // Late old-worker Ping reply returns (9,7) Connected -> must be discarded!
    pendingPing[0]?.({
      ...baseState({ status: 'connected', hasToken: true, configGen: 9, pairingEpoch: 7, latencyMs: 15 }),
      latencyMs: 15
    })
    await Promise.all([pingP, restartP])
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')

    // Subsequent new-worker (1,1) push commits cleanly
    authoritativeState = baseState({ status: 'connected', hasToken: true, configGen: 1, pairingEpoch: 1 })
    await view.post('orcaTunnel.state', authoritativeState)
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('R2 P1-2: delayed Reset drafts snapshot cannot roll back clearToken state or show Drafts reset', async () => {
  let getStateCalls = 0
  const resetResolvers: Array<(s: BridgeState) => void> = []
  let state = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 2,
    pairingEpoch: 2,
    fleet: sampleFleet()
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        getStateCalls++
        if (getStateCalls === 1) return state
        return new Promise<BridgeState>((resolve) => {
          resetResolvers.push(resolve)
        })
      },
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.clearToken': () => {
        state = baseState({
          ...state,
          status: 'stopped',
          hasToken: false,
          configGen: 3,
          pairingEpoch: 3,
          fleet: null
        })
        return state
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    await openTab(view, 'settings')
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')

    const resetP = view.press({ text: 'Reset drafts' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(resetResolvers.length, 1)

    const clearP = view.press({ text: 'Clear token' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))

    // Deliver the delayed pre-clear Reset drafts snapshot (configGen=2, Connected, hasToken=true)
    resetResolvers[0]?.(
      baseState({ status: 'connected', hasToken: true, configGen: 2, pairingEpoch: 2, fleet: sampleFleet() })
    )
    await Promise.all([resetP, clearP])
    await view.settled()

    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))
    assert.equal(view.find({ text: 'Set' }), null)
    assert.equal(view.find({ text: 'Drafts reset' }), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('R2 P1-3: same-tab sleep/visibility restore clears expired manual input and blocks blank resubmit', async () => {
  let rewriteCalls = 0
  const host = pairingHost({
    'orcaTunnel.rewritePairing': () => {
      rewriteCalls++
      return pairingSuccess({ expiresAt: Date.now() + 2000 })
    },
    'orcaTunnel.generatePairing': () => pairingSuccess({ expiresAt: Date.now() + 300_000 })
  })

  mock.timers.enable({ apis: ['Date'], now: NOW })
  try {
    const view = await mount(panel, { host, locale: 'en', theme: 'light' })
    try {
      await view.settled()
      await openTab(view, 'pairing')
      await view.toggle({ type: 'Collapsible', label: 'Have a pairing code? Convert manually' })
      await view.type({ label: 'Paste pairing link or code' }, workerCliPairingUrl(), { replace: true })
      await view.press({ text: 'Convert to relay pairing link' })
      await view.settled()
      assert.equal(rewriteCalls, 1)
      assert.ok(view.find({ text: PANEL_PAIRING_URL }))

      // Stay on Pairing tab: hide, jump clock past 2s TTL without firing setTimeout, restore visibility
      await view.setVisible(false)
      mock.timers.setTime(NOW + 5000)
      await view.setVisible(true)
      await view.settled()

      assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)
      assert.equal(view.valueOf({ label: 'Paste pairing link or code' }), '')

      // Clicking Convert without re-entering MUST NOT send a 2nd rewritePairing RPC
      await view.press({ text: 'Convert to relay pairing link' })
      await view.settled()
      assert.equal(rewriteCalls, 1)
      assert.equal(view.find({ text: PANEL_PAIRING_URL }), null)

      // Generating a new pairing code MUST NOT resurrect the expired manual input
      await view.press({ text: 'Generate mobile pairing code (with QR)' })
      await view.settled()
      assert.ok(view.find({ text: PANEL_PAIRING_URL }))
      assert.equal(view.valueOf({ label: 'Paste pairing link or code' }), '')
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    mock.timers.reset()
  }
})

test('R2 P2-1: late clearLogs empty reply does not wipe newer logs pushed while clearLogs was pending', async () => {
  const clearResolvers: Array<(s: BridgeState) => void> = []
  const initialState = baseState({
    hasToken: true,
    fleet: sampleFleet(),
    logs: [{ at: NOW, level: 'info', message: 'old-log-before-clear' }]
  })
  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => initialState,
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.clearLogs': () =>
        new Promise<BridgeState>((resolve) => {
          clearResolvers.push(resolve)
        })
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    await openTab(view, 'diagnostics')
    assert.equal((view.find({ type: 'CodeView' })?.props.code as string).includes('old-log-before-clear'), true)

    const clearP = view.press({ text: 'Clear logs' })
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(clearResolvers.length, 1)

    // Newer state push arrives with fresh log lines while clearLogs is still pending
    const pushP = view.post(
      'orcaTunnel.state',
      baseState({
        hasToken: true,
        fleet: sampleFleet(),
        logs: [{ at: NOW + 1000, level: 'info', message: 'post-clear-fresh-log' }]
      })
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.equal((view.find({ type: 'CodeView' })?.props.code as string).includes('post-clear-fresh-log'), true)

    // Delayed empty clearLogs reply resolves -> must NOT wipe post-clear-fresh-log back to (empty)
    clearResolvers[0]?.(baseState({ hasToken: true, fleet: sampleFleet(), logs: [] }))
    await Promise.all([clearP, pushP])
    await view.settled()

    const finalCode = view.find({ type: 'CodeView' })?.props.code as string
    assert.equal(finalCode.includes('post-clear-fresh-log'), true)
    assert.notEqual(finalCode, '(empty)')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('R3 P1-1: uninitialized Settings locks all form inputs/buttons and Retry load restores config with empty draftToken', async () => {
  const host = mockHost({
    storage: {
      'orcaTunnel.config': {
        relayHost: '127.0.0.1:8787',
        serverId: 'node-a',
        localOrcaPort: 8989,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000,
        allowInsecureLoopback: true,
        locale: 'en'
      }
    }
  })
  const worker = await mountWorker(workerMain, { host })
  let failGetStateOnce = true
  const panelHost = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        if (failGetStateOnce) {
          failGetStateOnce = false
          throw new Error('boot read failed')
        }
        return worker.request('orcaTunnel.getState')
      },
      'orcaTunnel.getUpdates': () => github,
      'orcaTunnel.fetchFleet': () => worker.request('orcaTunnel.fetchFleet'),
      'orcaTunnel.saveConfig': (input) => worker.request('orcaTunnel.saveConfig', input)
    }
  })
  try {
    const view = await mount(panel, { host: panelHost, locale: 'en' })
    try {
      await view.settled()
      assert.equal(view.valueOf({ type: 'Tabs' }), 'settings')
      // All editable form controls and Save/Reset buttons are disabled until authoritative load completes
      assert.equal(view.find({ label: 'Relay host' })?.disabled, true)
      assert.equal(view.find({ label: 'Auth token' })?.disabled, true)
      assert.equal(view.find({ label: 'Server ID' })?.disabled, true)
      assert.equal(view.find({ label: 'Local Orca port' })?.disabled, true)
      assert.equal(view.find({ label: 'Auto-connect on start' })?.disabled, true)
      assert.equal(view.find({ label: 'Allow plaintext ws:// on loopback only' })?.disabled, true)
      assert.equal(view.find({ text: 'Save settings' })?.disabled, true)
      assert.equal(view.find({ text: 'Save token' })?.disabled, true)
      assert.equal(view.find({ text: 'Reset drafts' })?.disabled, true)
      assert.equal(view.find({ text: 'Clear token' })?.disabled, true)
      assert.equal(view.find({ text: 'Retry load' })?.disabled, false)

      await view.press({ text: 'Retry load' })
      await view.settled()

      assert.equal(view.find({ label: 'Relay host' })?.disabled, false)
      assert.equal(view.valueOf({ label: 'Relay host' }), '127.0.0.1:8787')
      assert.equal(view.valueOf({ label: 'Server ID' }), 'node-a')
      assert.equal(view.valueOf({ label: 'Local Orca port' }), '8989')
      assert.equal(view.valueOf({ label: 'Allow plaintext ws:// on loopback only' }), true)
      assert.equal(view.valueOf({ label: 'Auth token' }), '')
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  } finally {
    await worker.deactivate()
  }
})

test('R3 P1-2: recovery via state push or Hero locale switch initializes drafts before unlocking save, preserving host, loopback, and token', async () => {
  for (const recovery of ['push', 'locale'] as const) {
    setWorkerOptions({
      fetchImpl: async () => Response.json({ ok: true, serverTime: NOW, uptimeMs: 1, servers: [] })
    })
    const host = mockHost({
      storage: {
        'orcaTunnel.config': {
          relayHost: '127.0.0.1:8787',
          serverId: 'node-a',
          localOrcaPort: 8989,
          localOrcaPath: '/',
          autoConnect: false,
          heartbeatIntervalMs: 20_000,
          allowInsecureLoopback: true,
          locale: 'en'
        }
      }
    })
    const worker = await mountWorker(workerMain, { host })
    await worker.request('orcaTunnel.saveConfig', {
      relayHost: '127.0.0.1:8787',
      serverId: 'node-a',
      localOrcaPort: 8989,
      allowInsecureLoopback: true,
      token: 'r3-existing-loopback-token',
      locale: 'en'
    })
    const panelHost = mockHost({
      requests: {
        'orcaTunnel.getState': () => {
          throw new Error('initial getState failed')
        },
        'orcaTunnel.getUpdates': () => github,
        'orcaTunnel.fetchFleet': () => worker.request('orcaTunnel.fetchFleet'),
        'orcaTunnel.saveConfig': (input) => worker.request('orcaTunnel.saveConfig', input)
      }
    })
    try {
      const view = await mount(panel, { host: panelHost, locale: 'en' })
      try {
        await view.settled()
        assert.equal(view.find({ text: 'Save settings' })?.disabled, true)

        if (recovery === 'push') {
          const liveState = (await worker.request('orcaTunnel.getState')) as BridgeState
          await view.post('orcaTunnel.state', liveState)
        } else {
          await view.press({ text: 'EN' })
        }
        await view.settled()

        // Form is unlocked AND populated with authoritative host A, loopback=true, port=8989, token Set
        assert.equal(view.find({ text: 'Save settings' })?.disabled, false)
        assert.equal(view.valueOf({ label: 'Relay host' }), '127.0.0.1:8787')
        assert.equal(view.valueOf({ label: 'Allow plaintext ws:// on loopback only' }), true)
        assert.equal(view.valueOf({ label: 'Local Orca port' }), '8989')
        assert.ok(view.find({ text: 'Set' }))

        // Change ONLY local port to 9090 and click Save settings
        await view.type({ label: 'Local Orca port' }, '9090', { replace: true })
        await view.press({ text: 'Save settings' })
        await view.settled()

        const after = (await worker.request('orcaTunnel.getState')) as BridgeState
        assert.equal(after.config.relayHost, '127.0.0.1:8787')
        assert.equal(after.config.allowInsecureLoopback, true)
        assert.equal(after.config.localOrcaPort, 9090)
        assert.equal(after.hasToken, true)
        const storedCred = JSON.parse(String(worker.host.data().secrets['orcaTunnel.relayCredential.v1']))
        assert.equal(storedCred.target, 'http://127.0.0.1:8787')
        assert.deepEqual(view.errors, [])
      } finally {
        await view.unmount()
      }
    } finally {
      await worker.deactivate()
      setWorkerOptions()
    }
  }
})

test('R3 P1-3A: concurrent clearToken during in-flight resync discards stale (1,1) resync and coalesces follow-up to Disconnected/Not set', async () => {
  let getStateCalls = 0
  const resyncResolvers: Array<(s: BridgeState) => void> = []
  let workerState = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 9,
    pairingEpoch: 7,
    fleet: sampleFleet()
  })

  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        getStateCalls++
        if (getStateCalls === 1) return workerState
        if (getStateCalls === 2) {
          return new Promise<BridgeState>((resolve) => {
            resyncResolvers.push(resolve)
          })
        }
        return workerState
      },
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet(),
      'orcaTunnel.clearToken': () => {
        workerState = baseState({
          status: 'stopped',
          hasToken: false,
          configGen: 2,
          pairingEpoch: 2,
          fleet: null
        })
        return workerState
      }
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')
    await openTab(view, 'settings')

    // New worker (1,1) arrives after missed (0,0) -> starts pending resync #2
    const staleResyncSnapshot = baseState({
      status: 'connected',
      hasToken: true,
      configGen: 1,
      pairingEpoch: 1,
      fleet: sampleFleet()
    })
    workerState = staleResyncSnapshot
    const push1P = view.post('orcaTunnel.state', staleResyncSnapshot)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(resyncResolvers.length, 1)

    // While resync #2 is pending, user clears token -> worker advances to (2,2) stopped/false
    const clearP = view.press({ text: 'Clear token' })
    await new Promise((r) => setTimeout(r, 15))
    const push2P = view.post('orcaTunnel.state', workerState)
    await new Promise((r) => setTimeout(r, 15))
    // Discarded clearToken reply must not show premature Token cleared while still on Connected
    assert.equal(view.find({ text: 'Token cleared' }), null)

    // Release stale (1,1) resync #2 -> must be discarded and trigger 1 coalesced follow-up read (#3)
    resyncResolvers[0]?.(staleResyncSnapshot)
    await Promise.all([push1P, clearP, push2P])
    await view.settled()

    assert.equal(getStateCalls, 3)
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))
    assert.equal(view.find({ text: 'Set' }), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('R3 P1-3B: explicit (0,0) restart push invalidates an in-flight resync so stale (1,1) cannot revert Disconnected/Not set', async () => {
  let getStateCalls = 0
  const resyncResolvers: Array<(s: BridgeState) => void> = []
  const initialState = baseState({
    status: 'connected',
    hasToken: true,
    configGen: 9,
    pairingEpoch: 7,
    fleet: sampleFleet()
  })

  const host = mockHost({
    requests: {
      'orcaTunnel.getState': () => {
        getStateCalls++
        if (getStateCalls === 1) return initialState
        return new Promise<BridgeState>((resolve) => {
          resyncResolvers.push(resolve)
        })
      },
      'orcaTunnel.getUpdates': github,
      'orcaTunnel.fetchFleet': () => sampleFleet()
    }
  })

  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.settled()
    await openTab(view, 'settings')
    assert.equal(view.find({ role: 'status' })?.text, 'Connected')

    // Trigger pending resync #2 via regressed (1,1) push
    const oldResyncSnapshot = baseState({
      status: 'connected',
      hasToken: true,
      configGen: 1,
      pairingEpoch: 1,
      fleet: sampleFleet()
    })
    const pushRegressP = view.post('orcaTunnel.state', oldResyncSnapshot)
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(resyncResolvers.length, 1)

    // While resync #2 is pending, explicit (0,0) restart push and new (1,1) stopped/false arrive
    const restartP = view.post(
      'orcaTunnel.state',
      baseState({ status: 'stopped', hasToken: false, configGen: 0, pairingEpoch: 0, fleet: null })
    )
    await new Promise((r) => setTimeout(r, 15))
    const newPostRestartP = view.post(
      'orcaTunnel.state',
      baseState({ status: 'stopped', hasToken: false, configGen: 1, pairingEpoch: 1, fleet: null })
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))

    // Release old pre-restart (1,1) resync -> must be discarded without reverting to Connected/Set
    resyncResolvers[0]?.(oldResyncSnapshot)
    await Promise.all([pushRegressP, restartP, newPostRestartP])
    await view.settled()

    assert.equal(getStateCalls, 2)
    assert.equal(view.find({ role: 'status' })?.text, 'Disconnected')
    assert.ok(view.find({ text: 'Not set' }))
    assert.equal(view.find({ text: 'Set' }), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('R4 P1: late Save/Clear/Locale reply from unmounted mount A never blocks mount B initial getState', async () => {
  for (const op of ['save', 'clear', 'locale'] as const) {
    for (const outcome of ['resolve', 'reject'] as const) {
      const mountAResolvers: Array<{ resolve: (s: BridgeState) => void; reject: (e: Error) => void }> = []
      const mountBGetStateResolvers: Array<(s: BridgeState) => void> = []

      const stateA = baseState({
        status: 'connected',
        hasToken: true,
        configGen: 3,
        pairingEpoch: 3,
        fleet: sampleFleet(),
        config: {
          relayHost: 'mount-a.example.com',
          serverId: 'node-a',
          localOrcaPort: 6768,
          localOrcaPath: '/',
          autoConnect: false,
          heartbeatIntervalMs: 20_000,
          locale: 'en'
        }
      })
      const stateB = baseState({
        status: 'connected',
        hasToken: true,
        configGen: 1,
        pairingEpoch: 1,
        fleet: sampleFleet(),
        config: {
          relayHost: 'mount-b.example.com',
          serverId: 'node-b',
          localOrcaPort: 7777,
          localOrcaPath: '/',
          autoConnect: true,
          heartbeatIntervalMs: 20_000,
          locale: 'en'
        }
      })

      const hostA = mockHost({
        requests: {
          'orcaTunnel.getState': () => stateA,
          'orcaTunnel.getUpdates': github,
          'orcaTunnel.fetchFleet': () => sampleFleet(),
          'orcaTunnel.saveConfig': () =>
            new Promise<BridgeState>((resolve, reject) => {
              mountAResolvers.push({ resolve, reject })
            }),
          'orcaTunnel.clearToken': () =>
            new Promise<BridgeState>((resolve, reject) => {
              mountAResolvers.push({ resolve, reject })
            })
        }
      })
      const hostB = mockHost({
        requests: {
          'orcaTunnel.getState': () =>
            new Promise<BridgeState>((resolve) => {
              mountBGetStateResolvers.push(resolve)
            }),
          'orcaTunnel.getUpdates': github,
          'orcaTunnel.fetchFleet': () => sampleFleet()
        }
      })

      const viewA = await mount(panel, { host: hostA, locale: 'en' })
      await viewA.settled()
      await openTab(viewA, 'settings')
      const pendingA =
        op === 'save'
          ? viewA.press({ text: 'Save settings' })
          : op === 'clear'
            ? viewA.press({ text: 'Clear token' })
            : viewA.press({ text: '中文' })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(mountAResolvers.length, 1, `expected mount A ${op} to be in flight`)
      await viewA.unmount()

      // Immediately mount B whose initial getState is pending
      const mountBP = mount(panel, { host: hostB, locale: 'en' })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(mountBGetStateResolvers.length, 1, 'expected mount B initial getState to be in flight')

      // Release mount A's late reply BEFORE mount B's initial getState resolves
      if (outcome === 'resolve') {
        mountAResolvers[0]!.resolve(stateA)
      } else {
        mountAResolvers[0]!.reject(new Error(`late ${op} failure`))
      }
      await pendingA
      await new Promise((r) => setTimeout(r, 15))

      // Now deliver mount B's valid initial snapshot
      mountBGetStateResolvers[0]!(stateB)
      const viewB = await mountBP
      try {
        await viewB.settled()
        assert.equal(viewB.valueOf({ type: 'Tabs' }), 'overview', `${op}/${outcome}: expected overview tab`)
        await openTab(viewB, 'settings')
        assert.equal(viewB.find({ label: 'Relay host' })?.disabled, false, `${op}/${outcome}: form must be unlocked`)
        assert.equal(viewB.valueOf({ label: 'Relay host' }), 'mount-b.example.com')
        assert.equal(viewB.valueOf({ label: 'Server ID' }), 'node-b')
        assert.equal(viewB.valueOf({ label: 'Local Orca port' }), '7777')
        assert.equal(viewB.find({ text: 'Save settings' })?.disabled, false)
        assert.equal(viewB.find({ text: 'Clear token' })?.disabled, false)
        assert.deepEqual(viewB.errors, [])
      } finally {
        await viewB.unmount()
      }
    }
  }
})
