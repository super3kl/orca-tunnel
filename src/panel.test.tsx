import { mock } from 'node:test'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { BridgeNodeMeta, BridgeState, FleetResult, RelayConfig, UpdateView } from './protocol.ts'
import scenarios, { github } from './panel.check.ts'
import * as panel from './panel'
import { encodeQrRuns } from './qr.ts'
import { encodeBase64Url } from './pairing.ts'
import * as workerMain from './worker.ts'
import { setWorkerOptions } from './worker.ts'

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
      const host = mockHost(scenario)
      // Give non-stubbed requests the real worker, with network calls disabled.
      setWorkerOptions({ fetchImpl: async () => { throw new Error('offline') } })
      const worker = await mountWorker(workerMain, { host })
      try {
        const view = await mount(panel, { host, theme })
        try {
          await view.settled()
          assert.ok(view.find({ text: 'Orca Tunnel' }))
          assert.deepEqual(view.warnings, [])
          assert.deepEqual(view.errors, [])
          assert.equal(JSON.stringify(view.tree()).includes('Unsupported'), false)
        } finally {
          await view.unmount()
        }
      } finally {
        await worker.deactivate()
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
      await view.type({ label: 'Auth token' }, 'rotated-credential-test', { replace: true })
      assert.ok(view.find({ text: /This replaces the token for a\.example\.com/ }))
      await view.press({ text: 'Save token' })
      assert.equal(calls, 1)
      await view.toggle({ label: 'Auto-refresh while panel is open' })
      await view.type({ label: 'Relay host' }, 'b.example.com', { replace: true })
      await view.press({ text: 'Save settings' })
      mock.timers.tick(31_000)
      await view.settled()
      assert.equal(calls, 1)
      assert.ok(view.find({ text: /Enter a token for b\.example\.com/ }))
      assert.equal(view.find({ text: 'Refresh' })?.disabled, true)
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
    assert.equal(view.find({ type: 'Link' })?.props.href, 'https://github.com/super3kl/orca-tunnel/releases/tag/v0.3.6')
    await view.press({ text: 'Ignore v0.3.6' })
    await view.press({ text: 'Check for updates' })
    assert.equal(checks, 1)
    assert.ok(view.find({ text: 'Ignored v0.3.6' }))
    await view.press({ text: '中文' })
    assert.ok(view.find({ label: '自动检查更新' }))
    assert.equal(view.valueOf({ label: '节点 ID' }), 'draft')
    await view.press({ text: '恢复提醒' })
    assert.equal(data.ignoredVersion, null)
    assert.ok(view.find({ text: '忽略此版本 v0.3.6' }))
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
    await view.select({ label: '目标版本' }, '0.3.6')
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
    assert.equal(view.find({ text: '0.3.0 → 0.3.6' })?.props.tone, 'warning')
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
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.6')
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local --json')
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.6 --environment local')
    assert.equal(view.find({ text: /Versions below v0\.3\.4 use the previous plugin ID/ }), null)
    await view.select({ label: 'Target version' }, '0.3.5')
    assert.equal(view.find({ type: 'Callout', text: /Downgrade to v0\.3\.5/ }), null)
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.5 --environment local')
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
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.4')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await manage(0)
    assert.equal(view.find({ label: /Follow installed/ }), null)
    assert.equal(view.valueOf({ label: 'Check the local installation' }), 'orca plugin list --environment local')
    assert.equal(view.valueOf({ label: 'Disable the old desktop plugin' }), 'orca plugin disable super3kl.orca-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.4 --environment local')
    assert.ok(view.find({ text: /Do not run update/ }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.5')
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await manage(1)
    assert.equal(view.valueOf({ label: /Follow installed/ }), 'orca plugin update super3kl.ws-tunnel --environment local')
    assert.equal(view.valueOf({ label: /Install this Git tag/ }), 'orca plugin install super3kl/orca-tunnel@v0.3.5 --environment local')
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
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.select({ label: 'Target version' }, '0.3.4')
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
    assert.ok(view.find({ text: /Fleet highest: v0.3.6/ }))
    assert.ok(view.find({ text: /Expired GitHub cache/ }))
    assert.ok(view.find({ text: '0.3.0 → 0.3.6' }))
    await view.toggle({ type: 'Collapsible', label: 'Versions and instructions' })
    await view.toggle(view.findAll({ type: 'Collapsible', label: 'Manage / upgrade guide' })[0]!)
    assert.ok(view.find({ text: 'Sample release notes' }))
    assert.equal(view.find({ label: /Install this Git tag/ }), null)
    assert.equal(view.find({ text: 'Ignore v0.3.6' }), null)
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
      assert.equal(view.find({ text: /0.3.0 → 0.3.6/ }), null)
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
  await view.type({ label: 'Relay host' }, 'new.example.com', { replace: true })
  await view.type({ label: 'Auth token' }, 'new-credential-1234', { replace: true })
  const refreshP = view.press({ text: 'Refresh' })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(resolvers.length, 1)

  // A credential submitted with the host allows a fresh request.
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
    await first.press({ text: 'Generate mobile pairing code (with QR)' })
    await first.settled()
    assert.ok(first.find({ text: PANEL_PAIRING_URL }))
  } finally {
    await first.unmount()
  }

  const second = await mount(panel, { host, locale: 'en', theme: 'light' })
  try {
    await second.settled()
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
