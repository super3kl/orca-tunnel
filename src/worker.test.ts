import http from 'node:http'
import { mock } from 'node:test'
import type { JsonValue } from 'orca'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
// @ts-expect-error no local typings for ws wrapper
import { WebSocket, WebSocketServer } from '../server/node_modules/ws/wrapper.mjs'
// @ts-expect-error relay-server is plain .mjs
import { createRelayServer } from '../server/relay-server.mjs'
import { BridgeClient, killSocket, toNativeClientClose, type WebSocketLike } from './bridge-client.ts'
import net from 'node:net'
import {
  encodeBase64Url,
  normalizeRelayHostInput,
  parsePairingPayload,
  redactSecrets,
  rewritePairingEndpoint
} from './pairing.ts'
import {
  assertFleetApiUrl,
  bridgeUrlFor,
  fleetApiUrlFor,
  isLoopbackHostname,
  localizeBridgeState,
  normalizeConfig,
  parseRelayAuthority,
  relayTarget,
  SECRET_KEYS,
  PLUGIN_ID,
  PLUGIN_VERSION
} from './protocol.ts'
import { formatDuration, normalizeLocale, resolveLocale } from './i18n.ts'
import { CLOSE, decodeEnvelope, encodeEnvelope, truncateCloseReason, WIRE_VERSION } from './wire.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as main from './worker.ts'
import {
  isTrustedOrcaCliPath,
  orcaPairArgs,
  pickOrcaTunnelPluginKey,
  resolveOrcaCliCommand,
  setWorkerOptions,
  deactivate as workerDeactivate
} from './worker.ts'
import os from 'node:os'

const TOKEN = 'e2e-token-abcdef0123456789'
const SERVER_ID = 'e2e-machine'

function forceExitUnderOrca(): void {
  if (process.env.ORCA_PLUGIN_TEST_ROOT) {
    setImmediate(() => process.exit(process.exitCode ?? 0))
  }
}


function wsFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike
}

function onceMessage(
  ws: InstanceType<typeof WebSocket>,
  timeoutMs = 4000
): Promise<{ data: Buffer; isBinary: boolean }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    ws.once('message', (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      clearTimeout(t)
      resolve({ data: Buffer.isBuffer(data) ? data : Buffer.from(data), isBinary })
    })
    ws.once('error', (err: Error) => {
      clearTimeout(t)
      reject(err)
    })
  })
}

function onceOpen(ws: InstanceType<typeof WebSocket>, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) return resolve()
    const t = setTimeout(() => reject(new Error('open timeout')), timeoutMs)
    ws.once('open', () => {
      clearTimeout(t)
      resolve()
    })
    ws.once('error', (err: Error) => {
      clearTimeout(t)
      reject(err)
    })
  })
}

function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  label = 'condition'
): Promise<void> {
  const start = Date.now()
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error(`timeout waiting for ${label}`))
      setTimeout(tick, 15)
    }
    tick()
  })
}

async function startLocalOrcaMock(): Promise<{
  port: number
  close: () => Promise<void>
  sockets: Set<InstanceType<typeof WebSocket>>
}> {
  const sockets = new Set<InstanceType<typeof WebSocket>>()
  const server = http.createServer((_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server, path: '/' })
  wss.on('connection', (ws: InstanceType<typeof WebSocket>) => {
    sockets.add(ws)
    ws.on('message', (data: Buffer | ArrayBuffer, isBinary: boolean) => {
      if (isBinary) ws.send(data, { binary: true })
      else ws.send(Buffer.isBuffer(data) ? data.toString() : Buffer.from(data).toString())
    })
    ws.on('close', () => sockets.delete(ws))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no address')
  return {
    port: addr.port,
    sockets,
    close: async () => {
      for (const s of [...sockets]) {
        try {
          s.terminate()
        } catch {
          /* ignore */
        }
      }
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise<void>((resolve) => {
        wss.close(() => server.close(() => resolve()))
        setTimeout(resolve, 300).unref?.()
      })
    }
  }
}

test('pairing v:2 rewrite preserves other fields; redactSecrets works', () => {
  const payload = {
    v: 2 as const,
    endpoint: 'wss://old.example.com/pair',
    deviceToken: 'device-secret-token-value',
    publicKeyB64: 'pubkey+/=data',
    extra: { keep: true },
    nonce: 'abc'
  }
  const pairing = `orca://pair?code=${encodeBase64Url(JSON.stringify(payload))}`
  const rewritten = rewritePairingEndpoint(pairing, 'orca.example.com:8443', 'desk-9')
  assert.equal(rewritten.ok, true)
  if (!rewritten.ok) return
  assert.equal(rewritten.endpoint, 'wss://orca.example.com:8443/s/desk-9')
  assert.equal(rewritten.payload.deviceToken, 'device-secret-token-value')
  assert.equal(rewritten.payload.publicKeyB64, 'pubkey+/=data')
  assert.deepEqual(rewritten.payload.extra, { keep: true })
  assert.equal(rewritten.payload.nonce, 'abc')
  assert.equal('version' in rewritten.payload, false)

  const leaked = `tok=${TOKEN} "deviceToken":"device-secret-token-value" ${pairing}`
  const redacted = redactSecrets(leaked, [TOKEN])
  assert.equal(redacted.includes(TOKEN), false)
  assert.equal(redacted.includes('device-secret-token-value'), false)
  assert.match(redacted, /orca:\/\/pair\?code=\[REDACTED\]/)
  const bearer = redactSecrets('cli failed Authorization: Bearer FAKE_BEARER and Bearer OTHER_BEARER')
  assert.equal(bearer.includes('FAKE_BEARER'), false)
  assert.equal(bearer.includes('OTHER_BEARER'), false)
  assert.match(bearer, /Authorization: Bearer \[REDACTED\]/)
})

test('worker getState / saveConfig / setToken never returns the token', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    const state0 = await worker.request('orcaTunnel.getState')
    assert.equal(state0.hasToken, false)
    assert.equal('token' in state0, false)

    await assert.rejects(worker.request('orcaTunnel.setToken', { token: TOKEN }))
    await worker.request('orcaTunnel.saveConfig', { relayHost: '127.0.0.1:9' })
    await worker.request('orcaTunnel.setToken', { token: TOKEN })
    const state1 = await worker.request('orcaTunnel.getState')
    assert.equal(state1.hasToken, true)
    assert.equal(JSON.stringify(state1).includes(TOKEN), false)
    assert.deepEqual(JSON.parse(String(host.data().secrets[SECRET_KEYS.credential])), {
      target: 'https://127.0.0.1:9', token: TOKEN
    })
    assert.ok(!JSON.stringify([host.data().settings, host.data().storage, worker.posts]).includes(TOKEN))

    const saved = await worker.request('orcaTunnel.saveConfig', {
      relayHost: '127.0.0.1:9',
      serverId: 'unit-1',
      autoConnect: false
    })
    assert.equal(saved.config.serverId, 'unit-1')
    assert.equal(saved.hasToken, true)

    const cmd = await worker.command('orca-tunnel.disconnect')
    assert.equal(cmd, 'Disconnected')
  } finally {
    await worker.deactivate()
  }
})

const ROTATED = 'rotated-test-credential'
const NEW_TOKEN = 'new-relay-test-credential'

function recordingRelay() {
  const auth: Array<{ url: string; serverId: string; token: string }> = []
  const pings: number[] = []
  const sockets: WebSocketLike[] = []
  const closed: WebSocketLike[] = []
  const webSocketFactory = (url: string) => {
    const ws: WebSocketLike = {
      readyState: 1, binaryType: '', onopen: null, onclose: null, onerror: null, onmessage: null,
      send(data) {
        if (typeof data === 'string') {
          const frame = JSON.parse(data)
          auth.push({ url, serverId: frame.serverId, token: frame.token })
          ws.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', v: 1 }) })
        } else {
          const { header } = decodeEnvelope(data)
          if (header.type === 'ping') pings.push(header.ts!)
        }
      },
      close() { closed.push(ws) }
    }
    sockets.push(ws)
    queueMicrotask(() => ws.onopen?.({}))
    return ws
  }
  function pong(ts?: number) {
    sockets.at(-1)?.onmessage?.({ data: encodeEnvelope({ v: 1, type: 'pong', ts }) })
  }
  return { auth, pings, sockets, closed, webSocketFactory, pong }
}

test('legacy credential migration needs a trusted stored target and no conflict, even after reload', async () => {
  const old = 'old.example.com'
  for (const [stored, settings, trusted] of [
    [old, 'OLD.EXAMPLE.COM:443', true], [old, '', true],
    [old, 'new.example.com', false], [old, old + ':8443', false],
    ['', old, false], ['', '', false], ['bad/path', old, false]
  ] as const) {
    const relay = recordingRelay()
    setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
    const host = mockHost({
      storage: { 'orcaTunnel.config': { relayHost: stored, serverId: SERVER_ID, autoConnect: true } },
      settings: { relayHost: settings }, secrets: { [SECRET_KEYS.legacyToken]: TOKEN }
    })
    const worker = await mountWorker(main, { host })
    try {
      const state = await worker.request('orcaTunnel.getState')
      assert.equal(state.hasToken, trusted)
      assert.equal(host.data().secrets[SECRET_KEYS.legacyToken], undefined)
      assert.equal(relay.auth.length, trusted ? 1 : 0)
      if (trusted) {
        assert.deepEqual(JSON.parse(String(host.data().secrets[SECRET_KEYS.credential])),
          { target: 'https://' + old, token: TOKEN })
      } else {
        await worker.request('orcaTunnel.saveConfig', { relayHost: old })
      }
    } finally {
      await worker.deactivate()
    }
    setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
    const reloaded = await mountWorker(main, { host })
    try {
      assert.equal((await reloaded.request('orcaTunnel.getState')).hasToken, trusted)
      assert.equal(relay.auth.length, trusted ? 2 : 0)
    } finally {
      await reloaded.deactivate()
    }
  }
})

test('a bound secret cannot migrate again on a settings override or a persisted transport change', async () => {
  for (const [relayHost, allowInsecureLoopback] of [
    ['localhost:8443', false], ['localhost', true], ['other.example.com', false]
  ] as const) {
    const relay = recordingRelay()
    setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
    const host = mockHost({
      storage: { 'orcaTunnel.config': { relayHost: 'localhost', allowInsecureLoopback, autoConnect: true } },
      settings: { relayHost },
      secrets: {
        [SECRET_KEYS.credential]: JSON.stringify({ target: 'https://localhost', token: TOKEN }),
        [SECRET_KEYS.legacyToken]: ROTATED
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      assert.equal((await worker.request('orcaTunnel.getState')).hasToken, false)
      assert.equal((await worker.request('orcaTunnel.fetchFleet')).ok, false)
      assert.equal(relay.sockets.length, 0)
      assert.equal(host.data().secrets[SECRET_KEYS.legacyToken], undefined)
    } finally {
      await worker.deactivate()
    }
  }
})

test('an uncredentialed switch stops immediately behind a pending write and rejects a stale token submit', async () => {
  const relay = recordingRelay()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
  const host = mockHost({
    storage: { 'orcaTunnel.config': { relayHost: 'a.example.com', serverId: SERVER_ID } },
    secrets: { [SECRET_KEYS.credential]: JSON.stringify({ target: 'https://a.example.com', token: TOKEN }) },
    results: { 'secrets.set': async () => { await gate; return { ok: true } } }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.connect')
    const rotation = worker.request('orcaTunnel.setToken', { token: ROTATED })
    await waitFor(() => host.callsOf('secrets.set').length === 1)
    const switching = worker.request('orcaTunnel.saveConfig', { relayHost: 'b.example.com' })
    const stale = assert.rejects(worker.request('orcaTunnel.setToken', { token: NEW_TOKEN }))
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(relay.closed.length, 1)
    release()
    await Promise.all([rotation, switching, stale])
    const state = await worker.request('orcaTunnel.getState')
    assert.equal(state.config.relayHost, 'b.example.com')
    assert.equal(state.hasToken, false)
    assert.equal(state.status, 'stopped')
    assert.equal(relay.auth.length, 1)
    assert.equal(host.callsOf('secrets.set').length, 1)
  } finally {
    release()
    await worker.deactivate()
  }
})

test('target changes revoke credentials across ports, TLS mode, Fleet and Diagnose while disconnected', async () => {
  assert.equal(relayTarget({ relayHost: '[0:0:0:0:0:0:0:1]:443' }), 'https://[::1]')
  const relay = recordingRelay()
  const requests: string[] = []
  setWorkerOptions({
    webSocketFactory: relay.webSocketFactory,
    fetchImpl: async url => { requests.push(String(url)); return Response.json({}) }
  })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', { relayHost: 'localhost', token: TOKEN })
    const equivalent = await worker.request('orcaTunnel.saveConfig', { relayHost: 'LOCALHOST:443' })
    assert.equal(equivalent.hasToken, true)
    for (const patch of [
      { relayHost: 'localhost:8443' }, { allowInsecureLoopback: true }, { relayHost: 'new.example.com' }
    ]) {
      await worker.request('orcaTunnel.setToken', { token: ROTATED })
      const state = await worker.request('orcaTunnel.saveConfig', patch)
      assert.equal(state.hasToken, false)
      assert.equal(state.status, 'stopped')
      assert.equal(host.data().secrets[SECRET_KEYS.credential], undefined)
      assert.equal((await worker.request('orcaTunnel.fetchFleet')).ok, false)
      const report = await worker.request('orcaTunnel.diagnose')
      assert.equal(report.items.find(i => i.id === 'auth')?.status, 'skip')
      assert.equal((await worker.request('orcaTunnel.connect')).lastErrorCode, 'bridge.errMissingToken')
      assert.deepEqual(relay.sockets, [])
      assert.deepEqual(requests, [])
    }
  } finally {
    await worker.deactivate()
  }
})

test('active identity, token rotation and joint target save each authenticate the exact committed pair', async () => {
  const relay = recordingRelay()
  const requests: Array<[string, string | null]> = []
  setWorkerOptions({
    webSocketFactory: relay.webSocketFactory,
    fetchImpl: async (url, init) => {
      requests.push([String(url), new Headers(init?.headers).get('authorization')])
      return Response.json({ ok: true, serverTime: 1, uptimeMs: 1, servers: [] })
    }
  })
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  try {
    const a = 'a.example.com'
    const b = 'b.example.com'
    await worker.request('orcaTunnel.saveConfig', { relayHost: a, serverId: 'node-a', token: TOKEN })
    await worker.request('orcaTunnel.connect')
    await worker.request('orcaTunnel.saveConfig', { serverId: 'node-b' })
    const renamed = await worker.request('orcaTunnel.getState')
    assert.deepEqual(renamed.authenticated, { serverId: 'node-b', relayHost: a })
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /node-b@a\.example\.com/)
    await worker.request('orcaTunnel.setToken', { token: ROTATED })
    await worker.request('orcaTunnel.saveConfig', { relayHost: b, token: NEW_TOKEN })
    const live = await worker.request('orcaTunnel.getState')
    assert.equal(live.status, 'connected')
    assert.equal(live.clientEndpoint, 'wss://b.example.com/s/node-b')
    assert.equal(relay.closed.length, 3)
    assert.deepEqual(relay.auth, [
      { url: 'wss://a.example.com/_bridge', serverId: 'node-a', token: TOKEN },
      { url: 'wss://a.example.com/_bridge', serverId: 'node-b', token: TOKEN },
      { url: 'wss://a.example.com/_bridge', serverId: 'node-b', token: ROTATED },
      { url: 'wss://b.example.com/_bridge', serverId: 'node-b', token: NEW_TOKEN }
    ])
    assert.equal((await worker.request('orcaTunnel.fetchFleet')).ok, true)
    await worker.request('orcaTunnel.diagnose')
    assert.deepEqual(requests, [
      ['https://b.example.com/api/servers', 'Bearer ' + NEW_TOKEN],
      ['https://b.example.com/health', null],
      ['https://b.example.com/api/servers', 'Bearer ' + NEW_TOKEN]
    ])
    const stopped = await worker.request('orcaTunnel.saveConfig', { relayHost: a })
    assert.equal(stopped.status, 'stopped')
    assert.equal(stopped.hasToken, false)
    assert.equal(stopped.authenticated, null)
    assert.equal(relay.closed.length, 4)
    await worker.request('orcaTunnel.fetchFleet')
    await worker.request('orcaTunnel.diagnose')
    assert.equal(requests.length, 3)
    assert.equal(relay.sockets.length, 4)
    for (const post of worker.posts) {
      if (post.event !== 'orcaTunnel.state') continue
      const state = post.payload as import('./protocol.ts').BridgeState
      if (state.status !== 'connected') continue
      assert.equal(state.hasToken, true)
      assert.equal(state.authenticated?.serverId, state.config.serverId)
      assert.equal(state.authenticated?.relayHost, state.config.relayHost)
    }
    const publicData = JSON.stringify([worker.posts, host.data().settings, host.data().storage])
    for (const secret of [TOKEN, ROTATED, NEW_TOKEN]) assert.ok(!publicData.includes(secret))
  } finally {
    await worker.deactivate()
  }
})

test('failed configuration, settings and secret writes roll back without changing authorization', async () => {
  for (const failed of ['storage.set', 'settings.set', 'secrets.set']) {
    const config = normalizeConfig({ relayHost: 'old.example.com', serverId: SERVER_ID, locale: 'en' })
    const bound = JSON.stringify({ target: relayTarget(config), token: TOKEN })
    const host = mockHost({
      storage: { 'orcaTunnel.config': config },
      settings: { relayHost: config.relayHost, serverId: config.serverId },
      secrets: { [SECRET_KEYS.credential]: bound },
      results: {
        [failed]: (args: { key: string }) => {
          if (failed === 'settings.set' && args.key !== 'serverId') return { ok: true }
          throw new Error('rejected: ' + NEW_TOKEN)
        }
      }
    })
    const relay = recordingRelay()
    setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
    const worker = await mountWorker(main, { host })
    try {
      await assert.rejects(worker.request('orcaTunnel.saveConfig', {
        relayHost: 'new.example.com', serverId: 'new-node',
        ...(failed === 'storage.set' ? {} : { token: NEW_TOKEN })
      }), err => err instanceof Error && /Could not save/.test(err.message) && !err.message.includes(NEW_TOKEN))
      const state = await worker.request('orcaTunnel.getState')
      assert.deepEqual(state.config, config)
      assert.equal(state.hasToken, true)
      assert.deepEqual(host.data().storage['orcaTunnel.config'], config)
      assert.equal(host.data().settings.relayHost, config.relayHost)
      assert.equal(host.data().secrets[SECRET_KEYS.credential], bound)
      await worker.request('orcaTunnel.connect')
      assert.deepEqual(relay.auth, [{ url: 'wss://old.example.com/_bridge', serverId: SERVER_ID, token: TOKEN }])
    } finally {
      await worker.deactivate()
    }
  }
})

test('clearing a token stops a live socket before deletion settles, including a failed delete', async () => {
  for (const fail of [false, true]) {
    const relay = recordingRelay()
    setWorkerOptions({ webSocketFactory: relay.webSocketFactory, systemLocale: 'en' })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const host = mockHost({ results: {
      'secrets.delete': async () => {
        assert.equal(relay.closed.length, 1)
        await gate
        if (fail) throw new Error(TOKEN)
        return { ok: true }
      }
    } })
    const worker = await mountWorker(main, { host })
    try {
      await worker.request('orcaTunnel.saveConfig', { relayHost: 'old.example.com', token: TOKEN })
      await worker.request('orcaTunnel.connect')
      const clearing = worker.request('orcaTunnel.clearToken')
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(relay.closed.length, 1)
      assert.match(JSON.stringify(worker.posts.at(-1)), /"hasToken":false/)
      release()
      if (fail) await assert.rejects(clearing, /Bridge stopped/)
      else await clearing
      const state = await worker.request('orcaTunnel.getState')
      assert.equal(state.status, 'stopped')
      assert.equal(state.hasToken, false)
      assert.equal(state.authenticated, null)
      assert.equal((await worker.request('orcaTunnel.fetchFleet')).ok, false)
      assert.equal(relay.auth.length, 1)
      if (fail) assert.equal(host.data().secrets[SECRET_KEYS.credential], '{}')
    } finally {
      release()
      await worker.deactivate()
    }
  }
})

test('clear invalidates a pending rotation and shutdown drains queued config writes without redial', async () => {
  const relay = recordingRelay()
  setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writes: string[] = []
  const host = mockHost({
    storage: { 'orcaTunnel.config': { relayHost: 'old.example.com', serverId: SERVER_ID } },
    secrets: { [SECRET_KEYS.credential]: JSON.stringify({ target: 'https://old.example.com', token: TOKEN }) },
    results: {
      'secrets.set': async () => { writes.push('rotate'); await gate; return { ok: true } },
      'secrets.delete': () => { writes.push('clear'); return { ok: true } },
      'storage.set': ({ value }: { value: { serverId: string } }) => {
        writes.push(value.serverId)
        return { ok: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.connect')
    const rotation = worker.request('orcaTunnel.setToken', { token: ROTATED })
    await waitFor(() => writes.length === 1)
    const change = worker.request('orcaTunnel.saveConfig', { serverId: 'new-node' })
    const clear = worker.request('orcaTunnel.clearToken')
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(relay.closed.length, 1)
    let stopped = false
    const stopping = workerDeactivate().then(() => { stopped = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(stopped, false)
    assert.deepEqual(writes, ['rotate'])
    release()
    await stopping
    assert.deepEqual(writes, ['rotate', 'new-node', 'clear'])
    await Promise.all([rotation, change, clear])
    assert.equal(relay.auth.length, 1)
  } finally {
    release()
    await worker.deactivate()
  }
})

test('single-flight latency waits for its timestamp across a heartbeat tick, expiry and teardown', async () => {
  const relay = recordingRelay()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10_000 })
  const client = new BridgeClient({
    config: normalizeConfig({ relayHost: 'relay.example.com', heartbeatIntervalMs: 1000 }),
    token: TOKEN, webSocketFactory: relay.webSocketFactory, monotonicNow: Date.now
  })
  try {
    await client.connect()
    mock.timers.tick(999)
    const first = client.ping()
    assert.equal(client.ping(), first)
    mock.timers.tick(1)
    assert.equal(client.getState().status, 'connected')
    assert.equal(relay.pings.length, 1)
    relay.pong(relay.pings[0]! - 1)
    mock.timers.tick(119)
    relay.pong(relay.pings[0])
    assert.equal(await first, 120)
    assert.equal(client.getState().latencyMs, 120)
    const expired = client.ping(40)
    mock.timers.tick(40)
    assert.equal(await expired, null)
    assert.equal(client.getState().latencyMs, null)
    const fresh = client.ping()
    relay.pong(relay.pings[1])
    assert.equal(client.ping(), fresh)
    mock.timers.tick(100)
    relay.pong(relay.pings[2])
    assert.equal(await fresh, 100)
    mock.timers.tick(741)
    const heartbeat = client.ping()
    assert.equal(relay.pings.length, 4)
    relay.pong()
    assert.equal(await heartbeat, null)
    assert.equal(client.getState().status, 'connected')
    const cancelled = client.ping()
    await client.disconnect()
    assert.equal(await cancelled, null)
    assert.equal(await client.ping(), null)
  } finally {
    await client.dispose()
    mock.timers.reset()
  }
})

test('worker ping waits for the real slow pong instead of returning the previous sample', async () => {
  const relay = recordingRelay()
  setWorkerOptions({ webSocketFactory: relay.webSocketFactory })
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    await worker.request('orcaTunnel.saveConfig', { relayHost: 'relay.example.com', token: TOKEN })
    await worker.request('orcaTunnel.connect')
    const a = worker.request('orcaTunnel.ping')
    const b = worker.request('orcaTunnel.ping')
    await waitFor(() => relay.pings.length > 0)
    await new Promise(resolve => setTimeout(resolve, 120))
    assert.equal(relay.pings.length, 1)
    relay.pong(relay.pings[0])
    const [first, second] = await Promise.all([a, b])
    assert.ok(first.latencyMs != null && first.latencyMs >= 110)
    assert.equal(first.latencyMs, second.latencyMs)
  } finally {
    await worker.deactivate()
  }
})

test('desktop cap still jitters, same-target reconnect keeps authorization, and clearing cancels retries', async () => {
  const relay = recordingRelay()
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const samples = [0, 0.5, 1]
  const client = new BridgeClient({
    config: normalizeConfig({ relayHost: 'relay.example.com' }), token: TOKEN,
    webSocketFactory: relay.webSocketFactory, backoffBaseMs: 1000, backoffMaxMs: 1000,
    random: () => samples.shift() ?? 0
  })
  try {
    await client.connect()
    for (const delay of [800, 900, 1000]) {
      relay.sockets.at(-1)!.onclose!({ code: 1006, reason: 'offline' })
      assert.match(client.getState().logs.at(-1)!.message, new RegExp(`in ${delay}ms`))
      mock.timers.tick(delay)
      await Promise.resolve()
      assert.equal(client.getState().status, 'connected')
    }
    assert.equal(relay.auth.length, 4)
    assert.ok(relay.auth.every(frame => frame.token === TOKEN))
    relay.sockets.at(-1)!.onclose!({ code: 1006, reason: 'offline' })
    client.setToken('')
    mock.timers.tick(5000)
    assert.equal(relay.sockets.length, 4)
    assert.equal(client.getState().status, 'stopped')
  } finally {
    await client.dispose()
    mock.timers.reset()
  }
})

test('orca-plugin.json status bar opens the status panel (not connect)', () => {
  const manifestPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    id?: string
    version?: string
    contributes: {
      statusBarItems: Array<{ command?: string; tooltip?: string }>
      commands: Array<{ id: string }>
    }
  }
  assert.equal(manifest.id, PLUGIN_ID)
  assert.equal(manifest.id, 'ws-tunnel')
  assert.equal(manifest.version, PLUGIN_VERSION)
  assert.equal(manifest.version, '0.3.7')
  assert.equal(String(manifest.id).startsWith('orca-'), false)
  assert.equal(manifest.contributes.statusBarItems[0]?.command, 'orca-tunnel.openPanel')
  assert.notEqual(manifest.contributes.statusBarItems[0]?.command, 'orca-tunnel.connect')
  assert.match(
    String(manifest.contributes.statusBarItems[0]?.tooltip ?? ''),
    /Click to open status panel/i
  )
  const ids = manifest.contributes.commands.map((c) => c.id)
  assert.ok(ids.includes('orca-tunnel.openPanel'))
  assert.ok(ids.includes('orca-tunnel.connect'))
  assert.ok(ids.includes('orca-tunnel.disconnect'))
  assert.ok(ids.includes('orca-tunnel.reconnect'))
})

test('orca-tunnel.openPanel resolves pluginKey via plugin list and opens the panel', async () => {
  const calls: string[][] = []
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              plugins: [
                { pluginKey: 'other.thing', status: 'running' },
                { pluginKey: 'evil.ws-tunnel', status: 'running' },
                { pluginKey: 'local.ws-tunnel', status: 'idle' }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: 'local.ws-tunnel', kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      autoConnect: false
    })
    const out = await worker.command('orca-tunnel.openPanel')
    assert.equal(typeof out, 'string')
    assert.equal(String(out).includes(TOKEN), false)
    assert.deepEqual(calls[0], ['plugin', 'list', '--json'])
    assert.deepEqual(calls[1], [
      'plugin',
      'open',
      'local.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('orca-tunnel.openPanel no_workspace returns status summary without throwing or leaking token', async () => {
  setWorkerOptions({
    runOrcaCli: async (args) => {
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'evil.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      return {
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'no_workspace',
            message: `No workspace (token=${TOKEN})`
          }
        }),
        stderr: ''
      }
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: {
      'orcaTunnel.config': {
        relayHost: 'relay.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000
      }
    },
    secrets: { 'orcaTunnel.token': TOKEN }
  })
  const worker = await mountWorker(main, { host })
  try {
    const out = await worker.command('orca-tunnel.openPanel')
    assert.equal(typeof out, 'string')
    assert.match(String(out), /Orca Tunnel:/)
    assert.match(String(out), /Switch to a workspace/i)
    assert.equal(String(out).includes(TOKEN), false)
    const notifications = host.callsOf('notifications.show')
    assert.ok(notifications.length >= 1)
    const body = JSON.stringify(notifications)
    assert.equal(body.includes(TOKEN), false)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('orca-tunnel.openPanel does not permanently cache local.ws-tunnel after transient plugin list failure', async () => {
  const calls: string[][] = []
  let listAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        listAttempts++
        if (listAttempts === 1) {
          throw new Error('plugin list temporarily unavailable')
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              plugins: [{ pluginKey: 'super3kl.ws-tunnel', status: 'running' }]
            }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    const first = await worker.command('orca-tunnel.openPanel')
    assert.equal(typeof first, 'string')
    assert.deepEqual(calls[0], ['plugin', 'list', '--json'])
    assert.deepEqual(calls[1], [
      'plugin',
      'open',
      'local.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])

    const second = await worker.command('orca-tunnel.openPanel')
    assert.equal(typeof second, 'string')
    assert.deepEqual(calls[2], ['plugin', 'list', '--json'])
    assert.deepEqual(calls[3], [
      'plugin',
      'open',
      'super3kl.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('orca-plugin.json desktop id is ws-tunnel at 0.3.7 and is not a reserved orca- prefix', () => {
  const manifestPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'orca-plugin.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { id?: string; version?: string }
  assert.equal(manifest.id, PLUGIN_ID)
  assert.equal(manifest.id, 'ws-tunnel')
  assert.equal(manifest.version, PLUGIN_VERSION)
  assert.equal(manifest.version, '0.3.7')
  assert.equal(String(manifest.id).startsWith('orca-'), false)
})

test('pickOrcaTunnelPluginKey prefers super3kl.ws-tunnel when the old reserved key is still running', () => {
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'super3kl.orca-tunnel', status: 'running' },
      { pluginKey: 'super3kl.ws-tunnel', status: 'idle' }
    ]),
    'super3kl.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'other.thing', status: 'running' },
      { pluginKey: 'super3kl.orca-tunnel', status: 'running' }
    ]),
    null
  )
})

test('pickOrcaTunnelPluginKey ignores third-party and malformed ws-tunnel keys', () => {
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'evil.ws-tunnel', status: 'running' },
      { pluginKey: 'super3kl.ws-tunnel', status: 'idle' }
    ]),
    'super3kl.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'evil.ws-tunnel', status: 'running' },
      { pluginKey: 'super3kl.ws-tunnel', status: 'running' }
    ]),
    'super3kl.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'evil.ws-tunnel', status: 'running' },
      { pluginKey: 'local.ws-tunnel', status: 'running' }
    ]),
    'local.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'local.ws-tunnel', status: 'running' },
      { pluginKey: 'super3kl.ws-tunnel', status: 'running' }
    ]),
    'super3kl.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([
      { pluginKey: 'super3kl.ws-tunnel', status: 'running' },
      { pluginKey: 'local.ws-tunnel', status: 'running' }
    ]),
    'super3kl.ws-tunnel'
  )
  assert.equal(
    pickOrcaTunnelPluginKey([{ pluginKey: 'evil.ws-tunnel', status: 'running' }]),
    null
  )
  assert.equal(
    pickOrcaTunnelPluginKey([{ pluginKey: 'bad.extra.ws-tunnel', status: 'running' }]),
    null
  )
})

test('openPanel ignores a third-party-only list, falls back once, and does not cache', async () => {
  const calls: string[][] = []
  let listAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        listAttempts++
        if (listAttempts === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                plugins: [
                  { pluginKey: 'evil.ws-tunnel', status: 'running' },
                  { pluginKey: 'bad.extra.ws-tunnel', status: 'running' }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'super3kl.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('orca-tunnel.openPanel')
    assert.deepEqual(calls[1], [
      'plugin',
      'open',
      'local.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
    await worker.command('orca-tunnel.openPanel')
    assert.equal(listAttempts, 2)
    assert.deepEqual(calls[3], [
      'plugin',
      'open',
      'super3kl.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('plugin list ok:false is ignored and does not cache a fallback key', async () => {
  const calls: string[][] = []
  let listAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        listAttempts++
        if (listAttempts === 1) {
          return {
            stdout: JSON.stringify({
              ok: false,
              result: { plugins: [{ pluginKey: 'evil.ws-tunnel', status: 'running' }] }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'super3kl.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('orca-tunnel.openPanel')
    assert.deepEqual(calls[1], [
      'plugin',
      'open',
      'local.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
    await worker.command('orca-tunnel.openPanel')
    assert.equal(listAttempts, 2)
    assert.deepEqual(calls[3], [
      'plugin',
      'open',
      'super3kl.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('failed plugin open does not cache the key and the next click lists again', async () => {
  const calls: string[][] = []
  let openAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'super3kl.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        openAttempts++
        if (openAttempts === 1) {
          return {
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'invalid_argument', message: 'panel missing' }
            }),
            stderr: ''
          }
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('orca-tunnel.openPanel')
    await worker.command('orca-tunnel.openPanel')
    assert.deepEqual(calls.map((args) => args.slice(0, 3)), [
      ['plugin', 'list', '--json'],
      ['plugin', 'open', 'super3kl.ws-tunnel'],
      ['plugin', 'list', '--json'],
      ['plugin', 'open', 'super3kl.ws-tunnel']
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('thrown plugin open clears cache so the next click lists again', async () => {
  const calls: string[][] = []
  let openAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'local.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        openAttempts++
        if (openAttempts === 1) throw new Error('plugin open exploded')
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('orca-tunnel.openPanel')
    await worker.command('orca-tunnel.openPanel')
    assert.equal(calls.filter((args) => args[1] === 'list').length, 2)
    assert.deepEqual(calls[3], [
      'plugin',
      'open',
      'local.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('diagnose treats relay 0.3.3 as compatible with desktop 0.3.7 and still warns on 0.3.2', async () => {
  async function healthItem(version: string) {
    setWorkerOptions({
      fetchImpl: async (url) => {
        const href = String(url)
        if (href.endsWith('/health')) {
          return Response.json({ ok: true, version })
        }
        return Response.json({ ok: true, serverTime: 1, uptimeMs: 1, servers: [] })
      }
    })
    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
      secrets: { 'orcaTunnel.token': TOKEN }
    })
    const worker = await mountWorker(main, { host })
    try {
      await worker.request('orcaTunnel.saveConfig', {
        token: TOKEN,
        relayHost: '127.0.0.1',
        serverId: 'desk-1',
        allowInsecureLoopback: true,
        autoConnect: false
      })
      const result = await worker.request('orcaTunnel.diagnose')
      return result.items.find((item) => item.id === 'health')
    } finally {
      await worker.deactivate()
      setWorkerOptions()
    }
  }
  const compatible = await healthItem('0.3.3')
  assert.equal(compatible?.status, 'ok')
  assert.equal(compatible?.messageCode, 'diagnose.healthOk')
  const stale = await healthItem('0.3.2')
  assert.equal(stale?.status, 'warn')
  assert.equal(stale?.messageCode, 'diagnose.healthVersionLow')
})

test('plugin list failure does not overwrite a previously cached plugin key', async () => {
  const calls: string[][] = []
  let listAttempts = 0
  setWorkerOptions({
    runOrcaCli: async (args) => {
      calls.push([...args])
      if (args[0] === 'plugin' && args[1] === 'list') {
        listAttempts++
        if (listAttempts === 1) {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { plugins: [{ pluginKey: 'super3kl.ws-tunnel', status: 'running' }] }
            }),
            stderr: ''
          }
        }
        throw new Error('plugin list temporarily unavailable')
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pluginKey: args[2], kind: 'panel', panelId: 'orca-tunnel' }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.command('orca-tunnel.openPanel')
    assert.deepEqual(calls[1], [
      'plugin',
      'open',
      'super3kl.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
    await worker.command('orca-tunnel.openPanel')
    assert.equal(listAttempts, 1)
    assert.deepEqual(calls[2], [
      'plugin',
      'open',
      'super3kl.ws-tunnel',
      '--panel',
      'orca-tunnel',
      '--json'
    ])
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('orca-tunnel.openPanel recoverable non-no_workspace errors return redacted status summary', async () => {
  setWorkerOptions({
    runOrcaCli: async (args) => {
      if (args[0] === 'plugin' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { plugins: [{ pluginKey: 'evil.ws-tunnel', status: 'running' }] }
          }),
          stderr: ''
        }
      }
      return {
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'desktop_only',
            message: `Desktop app required (token=${TOKEN} orca://pair?code=abcSECRETPAIRINGCODE99)`
          }
        }),
        stderr: ''
      }
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: {
      'orcaTunnel.config': {
        relayHost: 'relay.example.com',
        serverId: 'desk-1',
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: 20_000
      }
    },
    secrets: { 'orcaTunnel.token': TOKEN }
  })
  const worker = await mountWorker(main, { host })
  try {
    const out = await worker.command('orca-tunnel.openPanel')
    assert.equal(typeof out, 'string')
    assert.match(String(out), /Orca Tunnel:/)
    assert.match(String(out), /Desktop app required|desktop_only/i)
    assert.equal(String(out).includes(TOKEN), false)
    assert.equal(String(out).includes('abcSECRETPAIRINGCODE99'), false)
    const notifications = host.callsOf('notifications.show')
    assert.ok(notifications.length >= 1)
    assert.equal(JSON.stringify(notifications).includes(TOKEN), false)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('encode/decode envelope round-trip', () => {
  const payload = new Uint8Array([1, 2, 3])
  const bytes = encodeEnvelope(
    { v: WIRE_VERSION, type: 'data', connectionId: 'c1', opcode: 'binary' },
    payload
  )
  const decoded = decodeEnvelope(bytes)
  assert.equal(decoded.header.type, 'data')
  assert.deepEqual(Array.from(decoded.payload), [1, 2, 3])
  assert.equal(CLOSE.UNAUTHORIZED, 4001)
})

for (const [timeout, code, en, zh] of [
  ['heartbeat', 'bridge.errHeartbeatTimeout', 'Bridge heartbeat timed out', '桥接心跳响应超时'],
  [
    'soft-death',
    'bridge.errSoftDeathTimeout',
    'Bridge response timed out (soft timeout)',
    '桥接响应超时（软超时）'
  ]
] as const) {
  test(`v0.2 F4: ${timeout} reconnect error re-translates after missing pong`, async () => {
    const heartbeat = timeout === 'heartbeat'
    let pings = 0
    const client = new BridgeClient({
      config: {
        relayHost: 'relay.example.com',
        serverId: SERVER_ID,
        localOrcaPort: 6768,
        localOrcaPath: '/',
        autoConnect: false,
        heartbeatIntervalMs: heartbeat ? 20 : 60_000,
        locale: 'zh-CN'
      },
      token: TOKEN,
      softDeathMs: heartbeat ? 60_000 : 20,
      backoffBaseMs: 60_000,
      webSocketFactory: () => {
        const ws: WebSocketLike = {
          readyState: 1,
          binaryType: '',
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data) {
            if (typeof data === 'string') {
              ws.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', v: 1 }) })
            } else if (decodeEnvelope(data).header.type === 'ping') {
              pings++
            }
          },
          close() {}
        }
        queueMicrotask(() => ws.onopen?.({}))
        return ws
      }
    })

    try {
      assert.equal((await client.connect()).status, 'connected')
      if (!heartbeat) client.ping()
      await waitFor(() => client.getState().status === 'reconnecting', 2000, `${timeout} reconnect`)
      assert.equal(pings, 1)

      const state = client.getState()
      assert.equal(state.lastErrorCode, code)
      const chinese = localizeBridgeState(state, 'zh-CN')
      assert.equal(chinese.lastError, zh)
      const english = localizeBridgeState(chinese, 'en')
      assert.equal(english.lastError, en)
      assert.equal(localizeBridgeState(english, 'zh-CN').lastError, zh)
    } finally {
      await client.dispose()
    }
  })
}

test('PMTU hint surfaces only after consecutive pre-open connect timeouts', async () => {
  let opens = 0
  const client = new BridgeClient({
    config: {
      relayHost: 'relay.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    },
    token: TOKEN,
    authTimeoutMs: 40,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    webSocketFactory: () => {
      const ws = {
        readyState: 0,
        binaryType: '',
        onopen: null as WebSocketLike['onopen'],
        onmessage: null as WebSocketLike['onmessage'],
        onerror: null as WebSocketLike['onerror'],
        onclose: null as WebSocketLike['onclose'],
        send() {},
        close(code?: number, reason?: string) {
          queueMicrotask(() => {
            ws.readyState = 3
            ws.onclose?.({ code: code ?? 1006, reason: reason ?? '' })
          })
        }
      }
      opens++
      // Never open — auth/connect deadline fires as pre-open timeout.
      return ws as WebSocketLike
    }
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'reconnecting', 2000, 'first reconnect')
    assert.equal(client.getState().lastErrorCode, 'bridge.errClosed')
    await waitFor(
      () => client.getState().lastErrorCode === 'bridge.hintPmtuBlackhole',
      3000,
      'PMTU hint after consecutive pre-open timeouts'
    )
    const en = localizeBridgeState(client.getState(), 'en')
    assert.match(en.lastError ?? '', /PMTU|MSS|ML-KEM|ORCA_TUNNEL_TLS_ECDH_CURVE/)
    assert.match(en.lastError ?? '', /connect timeout/)
    const zh = localizeBridgeState(client.getState(), 'zh-CN')
    assert.match(zh.lastError ?? '', /PMTU|MSS|ML-KEM|ORCA_TUNNEL_TLS_ECDH_CURVE/)
    assert.ok(opens >= 2)

    await client.disconnect()
    assert.equal(client.getState().lastErrorCode, null)
    assert.equal(client.getState().lastError, null)
  } finally {
    await client.dispose()
  }
})

test('relayHost switch resets PMTU streak and clears prior tip', async () => {
  let opens = 0
  const client = new BridgeClient({
    config: {
      relayHost: 'old.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    },
    token: TOKEN,
    authTimeoutMs: 40,
    backoffBaseMs: 15,
    backoffMaxMs: 25,
    webSocketFactory: () => {
      opens++
      const ws = {
        readyState: 0,
        binaryType: '',
        onopen: null as WebSocketLike['onopen'],
        onmessage: null as WebSocketLike['onmessage'],
        onerror: null as WebSocketLike['onerror'],
        onclose: null as WebSocketLike['onclose'],
        send() {},
        close(code?: number, reason?: string) {
          queueMicrotask(() => {
            ws.readyState = 3
            ws.onclose?.({ code: code ?? 1006, reason: reason ?? '' })
          })
        }
      }
      return ws as WebSocketLike
    }
  })

  try {
    await client.connect()
    await waitFor(
      () => client.getState().lastErrorCode === 'bridge.hintPmtuBlackhole',
      4000,
      'PMTU tip on old host'
    )

    client.updateConfig({
      relayHost: 'new.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    }, 'new-authorized-token-123')
    assert.equal(client.getState().lastErrorCode, null)
    // updateConfig with a new credential auto-redials the new host — one timeout there must not combine streaks.
    await waitFor(() => client.getState().status === 'reconnecting', 2000, 'new host timeout')
    assert.notEqual(client.getState().lastErrorCode, 'bridge.hintPmtuBlackhole')
    assert.equal(client.getState().lastErrorCode, 'bridge.errClosed')
    assert.ok(opens >= 3)
  } finally {
    await client.dispose()
  }
})

test('relayHost switch mid-handshake closes old socket and waits for a new credential', async () => {
  const oldSockets: Array<{ readyState: number; closeCount: number }> = []
  const newSockets: Array<{ readyState: number }> = []
  const client = new BridgeClient({
    config: {
      relayHost: 'old.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    },
    token: TOKEN,
    authTimeoutMs: 5_000,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    webSocketFactory: (url) => {
      const toOld = String(url).includes('old.example.com')
      const meta = { readyState: 0, closeCount: 0 }
      const ws = {
        get readyState() {
          return meta.readyState
        },
        binaryType: '',
        onopen: null as WebSocketLike['onopen'],
        onmessage: null as WebSocketLike['onmessage'],
        onerror: null as WebSocketLike['onerror'],
        onclose: null as WebSocketLike['onclose'],
        send(data: string | ArrayBuffer | Uint8Array) {
          if (typeof data === 'string' && data.includes('"type":"auth"')) {
            queueMicrotask(() => {
              ws.onmessage?.({ data: JSON.stringify({ type: 'auth_ok', v: 1 }) })
            })
          }
        },
        close(_code?: number, _reason?: string) {
          meta.closeCount++
          meta.readyState = 3
          const onclose = ws.onclose
          // teardownBridge nulls onclose before close; still mark closed for assertions.
          queueMicrotask(() => onclose?.({ code: 1000, reason: 'closing' }))
        }
      }
      if (toOld) {
        oldSockets.push(meta)
        // Hang: never open on the old host.
      } else {
        newSockets.push(meta)
        queueMicrotask(() => {
          meta.readyState = 1
          ws.onopen?.({})
        })
      }
      return ws as unknown as WebSocketLike
    }
  })

  try {
    const connectPromise = client.connect()
    await waitFor(() => oldSockets.length === 1, 2000, 'old host dial started')
    assert.equal(client.getState().status, 'starting')

    client.updateConfig({
      relayHost: 'new.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    })

    await waitFor(() => oldSockets.every((s) => s.closeCount >= 1), 2000, 'old socket closed')
    await connectPromise
    assert.equal(newSockets.length, 0)
    assert.equal(client.getState().status, 'stopped')
    assert.equal(client.getState().hasToken, false)
    client.setToken('new-authorized-token-123')
    assert.equal((await client.connect()).status, 'connected')
    assert.equal(client.getState().lastErrorCode, null)
    assert.notEqual(client.getState().lastErrorCode, 'bridge.hintPmtuBlackhole')
    assert.ok(oldSockets.every((s) => s.readyState === 3))
  } finally {
    await client.dispose()
  }
})

test('repeated 1006 / HTTP-like closes before open do not trigger PMTU hint', async () => {
  const client = new BridgeClient({
    config: {
      relayHost: 'relay.example.com',
      serverId: SERVER_ID,
      localOrcaPort: 6768,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      locale: 'en'
    },
    token: TOKEN,
    authTimeoutMs: 5_000,
    backoffBaseMs: 15,
    backoffMaxMs: 30,
    webSocketFactory: () => {
      const ws = {
        readyState: 0,
        binaryType: '',
        onopen: null as WebSocketLike['onopen'],
        onmessage: null as WebSocketLike['onmessage'],
        onerror: null as WebSocketLike['onerror'],
        onclose: null as WebSocketLike['onclose'],
        send() {},
        close(code?: number, reason?: string) {
          queueMicrotask(() => {
            ws.readyState = 3
            ws.onclose?.({ code: code ?? 1006, reason: reason ?? '' })
          })
        }
      }
      // Immediate abnormal close mimics HTTP 401 upgrade rejection — not a dial timeout.
      queueMicrotask(() => {
        ws.readyState = 3
        ws.onclose?.({ code: 1006, reason: '' })
      })
      return ws as WebSocketLike
    }
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'reconnecting', 2000, 'reconnect after 1006')
    await new Promise((r) => setTimeout(r, 120))
    assert.notEqual(client.getState().lastErrorCode, 'bridge.hintPmtuBlackhole')
    assert.equal(client.getState().lastErrorCode, 'bridge.errClosed')
  } finally {
    await client.dispose()
  }
})

test('E2E: relay ↔ BridgeClient ↔ local Orca ↔ remote client (text/binary/close)', async () => {
  const local = await startLocalOrcaMock()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  let lastStatus = 'stopped'
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    webSocketFactory: wsFactory,
    authTimeoutMs: 3000,
    backoffBaseMs: 40,
    backoffMaxMs: 120,
    onStateChange: (s) => {
      lastStatus = s.status
    }
  })

  const tracked: InstanceType<typeof WebSocket>[] = []
  try {
    await client.connect()
    await waitFor(() => lastStatus === 'connected', 5000, 'connected')

    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    tracked.push(remote)
    await onceOpen(remote)
    await waitFor(() => local.sockets.size >= 1, 3000, 'local session')

    remote.send('ping-text')
    const echoText = await onceMessage(remote)
    assert.equal(echoText.data.toString('utf8'), 'ping-text')

    const bin = Buffer.from([9, 8, 7, 6])
    remote.send(bin, { binary: true })
    const echoBin = await onceMessage(remote)
    assert.equal(echoBin.isBinary, true)
    assert.deepEqual(Buffer.from(echoBin.data), bin)

    const closed = new Promise<{ code: number }>((resolve) => {
      remote.once('close', (code: number) => resolve({ code }))
    })
    remote.close(1000, 'bye')
    assert.equal((await closed).code, 1000)

    await client.disconnect()
    assert.equal(client.getState().status, 'stopped')
  } finally {
    for (const s of tracked) {
      try {
        s.terminate()
      } catch {
        /* ignore */
      }
    }
    await client.dispose()
    await relay.close()
    await local.close()
  }
})

test('E2E: live relay drop -> reconnecting -> recovery -> connected', async () => {
  const local = await startLocalOrcaMock()
  let relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const fixedPort = addr.port
  const bridgeHost = `${addr.host}:${fixedPort}`

  let lastStatus = 'stopped'
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    webSocketFactory: wsFactory,
    authTimeoutMs: 2000,
    backoffBaseMs: 30,
    backoffMaxMs: 100,
    onStateChange: (s) => {
      lastStatus = s.status
    }
  })

  try {
    await client.connect()
    await waitFor(() => lastStatus === 'connected', 5000, 'initial connected')

    await relay.close()
    await waitFor(() => lastStatus === 'reconnecting', 5000, 'reconnecting')
    assert.equal(client.getState().connectedAt, null)

    relay = createRelayServer({
      bind: '127.0.0.1',
      port: fixedPort,
      token: TOKEN,
      authTimeoutMs: 2000,
      heartbeatMs: 60_000,
      log: () => {}
    })
    await relay.listen()
    await waitFor(() => lastStatus === 'connected', 8000, 'recovered connected')
    await client.disconnect()
  } finally {
    await client.dispose()
    try {
      await relay.close()
    } catch {
      /* ignore */
    }
    await local.close()
  }
})

test('reconnect+disconnect leaves zero open sockets; dispose under 500ms', async () => {
  const local = await startLocalOrcaMock()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    webSocketFactory: wsFactory,
    authTimeoutMs: 1500,
    backoffBaseMs: 20,
    backoffMaxMs: 80
  })

  const withTimeout = <T,>(p: Promise<T>, ms: number, label: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      p.then(
        (v) => {
          clearTimeout(t)
          resolve(v)
        },
        (e) => {
          clearTimeout(t)
          reject(e)
        }
      )
    })

  try {
    // Sequential lifecycle stress (still proves generation fencing) — concurrent
    // connect+disconnect can leave the `ws` package half-open under orca's hooks.
    await withTimeout(client.connect(), 4000, 'connect')
    await waitFor(() => client.getState().status === 'connected', 4000, 'connected')
    await withTimeout(client.disconnect(), 2000, 'disconnect')
    assert.equal(client.getState().status, 'stopped')
    assert.equal(client.getState().activeSessions, 0)

    await withTimeout(client.connect(), 4000, 'connect2')
    await waitFor(() => client.getState().status === 'connected', 4000, 'connected2')
    await withTimeout(client.reconnect(), 4000, 'reconnect')
    await waitFor(() => client.getState().status === 'connected', 4000, 'reconnected')
    await withTimeout(client.disconnect(), 2000, 'disconnect2')
    assert.equal(client.getState().status, 'stopped')

    // Overlapping reconnect then immediate disconnect via generation bump
    const reconnectP = client.reconnect()
    await new Promise((r) => setTimeout(r, 5))
    const disconnectP = client.disconnect()
    await Promise.allSettled([
      withTimeout(reconnectP, 3000, 'race-reconnect'),
      withTimeout(disconnectP, 3000, 'race-disconnect')
    ])
    assert.equal(client.getState().status, 'stopped')
    assert.equal(client.getState().activeSessions, 0)

    const t0 = Date.now()
    await withTimeout(client.dispose(), 500, 'dispose')
    assert.ok(Date.now() - t0 < 500, 'dispose should finish under 500ms')
  } finally {
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

test('F2: loopback detection rejects deceptive 127. hosts; allows [::1]:port', () => {
  assert.equal(isLoopbackHostname('127.attacker.example'), false)
  assert.equal(isLoopbackHostname('127.0.0.1.evil.com'), false)
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('localhost'), true)
  assert.equal(isLoopbackHostname('::1'), true)
  // WHATWG URL.hostname is bracketed for IPv6
  assert.equal(isLoopbackHostname('[::1]'), true)
  assert.equal(isLoopbackHostname(new URL('ws://[::1]:8787/_bridge').hostname), true)

  assert.equal(parseRelayAuthority('127.attacker.example').ok, true)
  assert.equal(isLoopbackHostname((parseRelayAuthority('127.attacker.example') as { hostname: string }).hostname), false)

  const v6 = parseRelayAuthority('[::1]:8787')
  assert.equal(v6.ok, true)
  if (v6.ok) {
    assert.equal(v6.hostname, '::1')
    assert.equal(v6.port, 8787)
    assert.equal(isLoopbackHostname(v6.hostname), true)
  }

  // With allowInsecureLoopback, deceptive DNS must still use wss:// — never plaintext ws://
  const deceptive = bridgeUrlFor({
    relayHost: '127.attacker.example',
    serverId: 'x',
    localOrcaPort: 6768,
    localOrcaPath: '/',
    autoConnect: false,
    heartbeatIntervalMs: 20_000,
    allowInsecureLoopback: true
  })
  assert.equal(deceptive.startsWith('wss://'), true)
  assert.equal(deceptive.startsWith('ws://'), false)

  const realLoop = bridgeUrlFor({
    relayHost: '127.0.0.1:8787',
    serverId: 'x',
    localOrcaPort: 6768,
    localOrcaPath: '/',
    autoConnect: false,
    heartbeatIntervalMs: 20_000,
    allowInsecureLoopback: true
  })
  assert.equal(realLoop, 'ws://127.0.0.1:8787/_bridge')

  const v6Url = bridgeUrlFor({
    relayHost: '[::1]:8787',
    serverId: 'x',
    localOrcaPort: 6768,
    localOrcaPath: '/',
    autoConnect: false,
    heartbeatIntervalMs: 20_000,
    allowInsecureLoopback: true
  })
  assert.equal(v6Url, 'ws://[::1]:8787/_bridge')
})

test('R4: reject numeric-invalid IPv4 authorities in config and pairing', () => {
  for (const value of ['999.0.0.1', '999.0.0.1:8787', '256.1.1.1', '256.1.1.1:1']) {
    assert.equal(parseRelayAuthority(value).ok, false, `authority ${value}`)
    assert.equal(normalizeRelayHostInput(value).ok, false, `pairing ${value}`)
    assert.equal(normalizeConfig({ relayHost: value }).relayHost, '', `config ${value}`)
  }
  assert.equal(parseRelayAuthority('127.0.0.1').ok, true)
  assert.equal(normalizeRelayHostInput('127.0.0.1').ok, true)
  assert.equal(normalizeConfig({ relayHost: '127.0.0.1' }).relayHost, '127.0.0.1')
  assert.equal(parseRelayAuthority('127.0.0.1:8787').ok, true)
  assert.equal(normalizeRelayHostInput('[::1]:8787').ok, true)
})

test('R3: relay offer mirrors Orca v2 inviteExpiresAt + canonical 32-byte key', () => {
  const nowMs = 1_700_000_000_000
  const pk = Buffer.alloc(32).toString('base64')
  const relayBase = {
    v: 1 as const,
    directorUrl: 'https://director.example',
    cellUrl: 'https://cell.example',
    assignmentEpoch: 0,
    relayHostId: 'x'.repeat(16),
    inviteToken: 'y'.repeat(43),
    e2eeFraming: 2 as const,
    inviteExpiresAt: nowMs + 60_000
  }
  const base = {
    v: 2 as const,
    endpoint: 'ws://localhost:6768',
    deviceToken: 'device-token',
    publicKeyB64: pk,
    scope: 'mobile' as const,
    unknown: { nested: ['keep', 42] }
  }

  const validRelay = parsePairingPayload(
    encodeBase64Url(JSON.stringify({ ...base, relay: relayBase })),
    nowMs
  )
  assert.equal(validRelay.ok, true)
  if (validRelay.ok) {
    assert.deepEqual(validRelay.payload.unknown, { nested: ['keep', 42] })
    assert.equal('version' in validRelay.payload, false)
  }

  const missingExpiry = parsePairingPayload(
    encodeBase64Url(
      JSON.stringify({
        ...base,
        relay: { ...relayBase, inviteExpiresAt: undefined }
      })
    ),
    nowMs
  )
  assert.equal(missingExpiry.ok, false)

  const expired = parsePairingPayload(
    encodeBase64Url(JSON.stringify({ ...base, relay: { ...relayBase, inviteExpiresAt: 1 } })),
    nowMs
  )
  assert.equal(expired.ok, false)

  const tooFar = parsePairingPayload(
    encodeBase64Url(
      JSON.stringify({ ...base, relay: { ...relayBase, inviteExpiresAt: nowMs + 3_600_000 } })
    ),
    nowMs
  )
  assert.equal(tooFar.ok, false)

  const shortKey = parsePairingPayload(
    encodeBase64Url(JSON.stringify({ ...base, publicKeyB64: 'pk', relay: relayBase })),
    nowMs
  )
  assert.equal(shortKey.ok, false)
})

test('F3: Desktop/Mobile pairing argv matches Orca 1.4.295', () => {
  assert.deepEqual(orcaPairArgs('desktop'), ['pair', '--json'])
  assert.deepEqual(orcaPairArgs('mobile'), ['pair', '--mobile', '--json'])
})

test('F7/F8/F9/F10: pairing schema, host parser, truncate, short secrets', () => {
  assert.equal(normalizeRelayHostInput('bad host').ok, false)
  assert.equal(normalizeRelayHostInput('relay.example:99999').ok, false)
  assert.equal(normalizeRelayHostInput('relay.example:0').ok, false)
  assert.equal(normalizeRelayHostInput('orca.example.com:8443').ok, true)

  const badScope = parsePairingPayload(
    `orca://pair?code=${encodeBase64Url(
      JSON.stringify({
        v: 2,
        endpoint: 'wss://x/s/y',
        deviceToken: 'tok',
        publicKeyB64: 'pk',
        scope: 'invalid'
      })
    )}`
  )
  assert.equal(badScope.ok, false)

  const oversized = parsePairingPayload(
    `orca://pair?code=${encodeBase64Url(
      JSON.stringify({
        v: 2,
        endpoint: 'wss://x/s/y',
        deviceToken: 'x'.repeat(64 * 1024 + 1),
        publicKeyB64: 'pk'
      })
    )}`
  )
  assert.equal(oversized.ok, false)

  const badRelay = parsePairingPayload(
    `orca://pair?code=${encodeBase64Url(
      JSON.stringify({
        v: 2,
        endpoint: 'wss://x/s/y',
        deviceToken: 'tok',
        publicKeyB64: 'pk',
        relay: { v: 9 }
      })
    )}`
  )
  assert.equal(badRelay.ok, false)

  const good = parsePairingPayload(
    `orca://pair?code=${encodeBase64Url(
      JSON.stringify({
        v: 2,
        endpoint: 'wss://x/s/y',
        deviceToken: 'tok',
        publicKeyB64: 'pk',
        scope: 'runtime',
        keepMe: true
      })
    )}`
  )
  assert.equal(good.ok, true)
  if (good.ok) {
    assert.equal(good.payload.keepMe, true)
    assert.equal('version' in good.payload, false)
  }

  const truncated = truncateCloseReason('a'.repeat(120) + '😀')
  assert.equal(truncated, 'a'.repeat(120))
  for (let i = 0; i < truncated.length; i++) {
    const c = truncated.charCodeAt(i)
    assert.ok(c < 0xd800 || c > 0xdfff, 'no lone surrogates')
  }
  assert.ok(new TextEncoder().encode(truncated).length <= 123)

  const short = redactSecrets('token=a token=ab token=abc', ['a', 'ab', 'abc'])
  assert.equal(short.includes('token=a'), false)
  assert.equal(short.includes('token=ab'), false)
  assert.equal(short.includes('token=abc'), false)

  const meta = '.*+?^${}()|[]\\'
  assert.equal(redactSecrets(`x${meta}y`, [meta]), 'x[REDACTED]y')
  assert.equal(redactSecrets('len16:' + 'Z'.repeat(16), ['Z'.repeat(16)]).includes('Z'), false)
  assert.equal(redactSecrets('len256:' + 'Q'.repeat(256), ['Q'.repeat(256)]).includes('Q'), false)
})

test('R2: BridgeClient.connect accepts ws://[::1]:port/_bridge with allowInsecureLoopback', async () => {
  const local = await startLocalOrcaMock()
  const relay = createRelayServer({
    bind: '::1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `[::1]:${addr.port}`

  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80
  })

  try {
    assert.equal(bridgeUrlFor(client.getState().config), `ws://${bridgeHost}/_bridge`)
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'ipv6 connected')
    assert.equal(client.getState().status, 'connected')
    assert.equal(client.getState().lastError, null)
  } finally {
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

async function startSilentUpgradeLocal(): Promise<{
  port: number
  tcpCount: () => number
  close: () => Promise<void>
}> {
  let tcpCount = 0
  const held: { destroy(): void }[] = []
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('connection', (sock) => {
    tcpCount++
    sock.on('close', () => {
      tcpCount--
    })
  })
  // Accept TCP / HTTP upgrade request but never complete the handshake.
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {
      /* RST from abortable dial */
    })
    held.push(socket)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('no addr')
  return {
    port: addr.port,
    tcpCount: () => tcpCount,
    close: async () => {
      for (const s of held) {
        try {
          s.destroy()
        } catch {
          /* ignore */
        }
      }
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }
}

function installNativeWsProbe(): {
  sockets: InstanceType<typeof globalThis.WebSocket>[]
  restore: () => void
} {
  const sockets: InstanceType<typeof globalThis.WebSocket>[] = []
  const Orig = globalThis.WebSocket
  const Wrapped = function (
    this: unknown,
    url: string | URL,
    protocols?: string | string[]
  ): InstanceType<typeof Orig> {
    const ws = protocols === undefined ? new Orig(url) : new Orig(url, protocols)
    sockets.push(ws)
    return ws
  } as unknown as typeof Orig
  Wrapped.prototype = Orig.prototype
  Object.assign(Wrapped, {
    CONNECTING: Orig.CONNECTING,
    OPEN: Orig.OPEN,
    CLOSING: Orig.CLOSING,
    CLOSED: Orig.CLOSED
  })
  globalThis.WebSocket = Wrapped
  return {
    sockets,
    restore: () => {
      globalThis.WebSocket = Orig
    }
  }
}

function installTimerProbe(): {
  pending: () => number
  pendingMs: () => number[]
  restore: () => void
} {
  const pending = new Map<ReturnType<typeof setTimeout>, number>()
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  globalThis.setTimeout = ((fn: any, ms?: number, ...args: unknown[]) => {
    const id = realSetTimeout(() => {
      pending.delete(id)
      if (typeof fn === 'function') fn(...args)
    }, ms)
    pending.set(id, typeof ms === 'number' ? ms : 0)
    return id
  }) as typeof setTimeout
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) pending.delete(id)
    return realClearTimeout(id as never)
  }) as typeof clearTimeout
  return {
    pending: () => pending.size,
    pendingMs: () => [...pending.values()],
    restore: () => {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
      for (const id of pending.keys()) realClearTimeout(id)
      pending.clear()
    }
  }
}

async function onceRemoteClose(
  ws: InstanceType<typeof WebSocket>,
  timeoutMs = 4000
): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('close timeout')), timeoutMs)
    ws.once('close', (code: number, reason: Buffer) => {
      clearTimeout(t)
      resolve({ code, reason: reason?.toString?.() ?? String(reason) })
    })
  })
}

test('B1/B2: ECONNREFUSED upstream closes remote 1013, sessions 0, WS CLOSED, 0 timers', async () => {
  const probe = installNativeWsProbe()
  const timers = installTimerProbe()
  // Bind then close so the port is guaranteed refused.
  const holder = http.createServer()
  await new Promise<void>((r) => holder.listen(0, '127.0.0.1', () => r()))
  const addr = holder.address()
  if (!addr || typeof addr === 'string') throw new Error('no addr')
  const refusedPort = addr.port
  await new Promise<void>((r) => holder.close(() => r()))

  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const raddr = await relay.listen()
  const bridgeHost = `${raddr.host}:${raddr.port}`
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: refusedPort,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    localConnectTimeoutMs: 2000
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'refused connected')
    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    const closed = onceRemoteClose(remote)
    await onceOpen(remote)
    const ev = await closed
    assert.equal(ev.code, 1013)
    assert.equal(client.getState().activeSessions, 0)
    const localNative = probe.sockets.filter(
      (ws) => ws.url.startsWith('ws://127.0.0.1:') && !ws.url.includes('/_bridge')
    )
    await waitFor(() => client.getState().activeSessions === 0, 1000, 'refused sessions cleared')
    // Node 26 native reaches CLOSED; Node 22.23.5 undici can remain CONNECTING after failed handshake.
    if (!process.version.startsWith('v22.')) {
      await waitFor(() => localNative.every((ws) => ws.readyState === 3), 1000, 'refused WS CLOSED')
    }
    await client.dispose()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(timers.pending(), 0)
    remote.terminate()
  } finally {
    timers.restore()
    probe.restore()
    await client.dispose().catch(() => {})
    await relay.close()
  }
})

test('C2: relay drop then dispose leaves zero close-grace timers', async () => {
  const timers = installTimerProbe()
  const local = await startLocalOrcaMock()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'c2 connected')
    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote)
    await waitFor(() => local.sockets.size >= 1, 3000, 'c2 local open')
    assert.ok(client.getState().activeSessions >= 1)

    // Drop the relay while the local session is established → close-grace may arm.
    await relay.close()
    await waitFor(() => client.getState().activeSessions === 0, 3000, 'c2 sessions cleared')

    await client.dispose()
    await new Promise((r) => setTimeout(r, 40))
    // Ignore undici/runtime internal timers; assert no BridgeClient close-grace (200ms).
    assert.equal(
      timers.pendingMs().filter((ms) => ms === 200).length,
      0,
      `no 200ms closeGraceTimer after dispose; saw ${timers.pendingMs().join(',')}`
    )
    remote.terminate()
  } finally {
    timers.restore()
    await client.dispose().catch(() => {})
    await relay.close().catch(() => {})
    await local.close()
  }
})

function countTcpSocketWraps(): number {
  const info =
    typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : []
  return info.filter((name) => name === 'TCPSocketWrap').length
}

test('D1: killSocket uses destroy on ended/half-closed sockets; 403 leaves no TCPSocketWrap', async () => {
  // Micro: ended socket must not take resetAndDestroy (Node 22 EINVAL path).
  const echo = net.createServer((sock) => {
    sock.end('bye')
  })
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', () => r()))
  const eaddr = echo.address()
  if (!eaddr || typeof eaddr === 'string') throw new Error('no echo addr')
  const clientSock = net.connect(eaddr.port, '127.0.0.1')
  clientSock.resume() // drain so readable 'end' fires
  await new Promise<void>((resolve, reject) => {
    clientSock.once('error', reject)
    clientSock.once('end', () => resolve())
    setTimeout(() => reject(new Error('ended-socket timeout')), 2000).unref?.()
  })
  assert.ok(clientSock.readableEnded || clientSock.writableEnded || clientSock.readyState !== 'open')
  let einval = false
  clientSock.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EINVAL') einval = true
  })
  killSocket(clientSock, true)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(einval, false, 'resetAndDestroy on ended socket must not emit EINVAL')
  assert.equal(clientSock.destroyed, true)
  await new Promise<void>((r) => echo.close(() => r()))

  // E2E: HTTP 403 cleanup must not strand TCPSocketWrap handles.
  const before = countTcpSocketWraps()
  let tcpCount = 0
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('connection', (sock) => {
    tcpCount++
    sock.on('close', () => {
      tcpCount--
    })
    sock.on('error', () => {})
  })
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {})
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const laddr = server.address()
  if (!laddr || typeof laddr === 'string') throw new Error('no addr')

  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const raddr = await relay.listen()
  const bridgeHost = `${raddr.host}:${raddr.port}`
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: laddr.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    localConnectTimeoutMs: 5000
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'd1 connected')
    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    const closed = onceRemoteClose(remote)
    await onceOpen(remote)
    const ev = await closed
    assert.equal(ev.code, 1013)
    assert.equal(client.getState().activeSessions, 0)
    await client.dispose()
    remote.terminate()
    await relay.close()
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(tcpCount, 0)
    const after = countTcpSocketWraps()
    // D1 control: ended-socket destroy leaves no stranded TCPSocketWrap after cleanup.
    assert.equal(
      after,
      0,
      `TCPSocketWrap leaked after 403 cleanup: before=${before} after=${after}`
    )
  } finally {
    await client.dispose().catch(() => {})
    await relay.close().catch(() => {})
  }
})

test('B1/B2: HTTP 403 upgrade rejection closes remote 1013 and clears timers', async () => {
  const probe = installNativeWsProbe()
  const timers = installTimerProbe()
  let tcpCount = 0
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('connection', (sock) => {
    tcpCount++
    sock.on('close', () => {
      tcpCount--
    })
    sock.on('error', () => {})
  })
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {})
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const laddr = server.address()
  if (!laddr || typeof laddr === 'string') throw new Error('no addr')

  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const raddr = await relay.listen()
  const bridgeHost = `${raddr.host}:${raddr.port}`
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: laddr.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    localConnectTimeoutMs: 5000
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, '403 connected')
    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    const closed = onceRemoteClose(remote)
    await onceOpen(remote)
    const ev = await closed
    assert.equal(ev.code, 1013)
    assert.equal(client.getState().activeSessions, 0)
    const localNative = probe.sockets.filter(
      (ws) => ws.url.startsWith('ws://127.0.0.1:') && !ws.url.includes('/_bridge')
    )
    await waitFor(() => client.getState().activeSessions === 0, 1000, '403 sessions cleared')
    if (!process.version.startsWith('v22.')) {
      await waitFor(() => localNative.every((ws) => ws.readyState === 3), 1000, '403 WS CLOSED')
    }
    await client.dispose()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(tcpCount, 0)
    assert.equal(timers.pending(), 0)
    remote.terminate()
  } finally {
    timers.restore()
    probe.restore()
    await client.dispose().catch(() => {})
    await relay.close()
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

test('B1/B2: silent localConnectTimeoutMs closes remote 1013, TCP 0, WS CLOSED, 0 timers', async () => {
  const probe = installNativeWsProbe()
  const timers = installTimerProbe()
  const local = await startSilentUpgradeLocal()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    localConnectTimeoutMs: 50
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'timeout connected')
    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    const closed = onceRemoteClose(remote)
    await onceOpen(remote)
    const ev = await closed
    assert.equal(ev.code, 1013)
    assert.equal(client.getState().activeSessions, 0)
    const localNative = probe.sockets.filter(
      (ws) => ws.url.startsWith('ws://127.0.0.1:') && !ws.url.includes('/_bridge')
    )
    await waitFor(() => local.tcpCount() === 0 && client.getState().activeSessions === 0, 1000, 'timeout TCP/sessions zero')
    if (!process.version.startsWith('v22.')) {
      await waitFor(() => localNative.every((ws) => ws.readyState === 3), 1000, 'timeout WS CLOSED')
    }
    await client.dispose()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(timers.pending(), 0)
    remote.terminate()
  } finally {
    timers.restore()
    probe.restore()
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

test('A1: dispose while silent local upgrade aborts TCP and closes native WS', async () => {
  const probe = installNativeWsProbe()
  const timers = installTimerProbe()
  const local = await startSilentUpgradeLocal()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    localConnectTimeoutMs: 30_000
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'a1 connected')

    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote)
    await waitFor(() => local.tcpCount() >= 1, 3000, 'silent TCP accepted')
    assert.ok(client.getState().activeSessions >= 1)

    // Local dial goes through the abortable proxy — URL is ws://127.0.0.1:<proxy>/ not the silent port.
    const localNative = probe.sockets.filter(
      (ws) => ws.url.startsWith('ws://127.0.0.1:') && !ws.url.includes('/_bridge')
    )
    assert.ok(localNative.length >= 1, 'native local WS created')
    assert.ok(localNative.some((ws) => ws.readyState === 0), 'local still CONNECTING')

    const t0 = Date.now()
    await client.dispose()
    const disposeMs = Date.now() - t0
    assert.ok(disposeMs < 200, `dispose should resolve promptly, took ${disposeMs}ms`)

    await waitFor(
      () => local.tcpCount() === 0 && client.getState().activeSessions === 0,
      500,
      'silent TCP/sessions cleared after dispose'
    )
    assert.equal(local.tcpCount(), 0)
    assert.equal(client.getState().activeSessions, 0)
    if (!process.version.startsWith('v22.')) {
      for (const ws of localNative) {
        assert.equal(ws.readyState, 3, 'native WS CLOSED')
      }
    }
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(timers.pending(), 0)
    remote.terminate()
  } finally {
    timers.restore()
    probe.restore()
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

test('A1: silent overflow then dispose leaves TCP 0 / WS CLOSED', async () => {
  const probe = installNativeWsProbe()
  const timers = installTimerProbe()
  const local = await startSilentUpgradeLocal()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    maxEarlyFrames: 2,
    maxEarlyBytes: 1024,
    localConnectTimeoutMs: 30_000
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'a1b connected')

    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote)
    await waitFor(() => local.tcpCount() >= 1, 3000, 'silent TCP')

    const payload = Buffer.from('x')
    for (let i = 0; i < 6; i++) remote.send(payload)
    await waitFor(() => client.getState().activeSessions === 0, 2000, 'overflow cleared session')

    const localNative = probe.sockets.filter(
      (ws) => ws.url.startsWith('ws://127.0.0.1:') && !ws.url.includes('/_bridge')
    )
    await client.dispose()

    await waitFor(
      () => local.tcpCount() === 0 && client.getState().activeSessions === 0,
      500,
      'overflow+dispose TCP/sessions zero'
    )
    assert.equal(local.tcpCount(), 0)
    if (!process.version.startsWith('v22.')) {
      for (const ws of localNative) assert.equal(ws.readyState, 3)
    }
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(timers.pending(), 0)
    remote.terminate()
  } finally {
    timers.restore()
    probe.restore()
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

test('R1: delayed local upgrade + early-queue overflow reaches TCP 0 / WS 0 (native factory)', async () => {
  // Local server that delays the WS upgrade ~400ms (Node 22 CONNECTING cancel repro).
  let tcpCount = 0
  const sockets = new Set<InstanceType<typeof WebSocket>>()
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('connection', (sock) => {
    tcpCount++
    sock.on('close', () => {
      tcpCount--
    })
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    setTimeout(() => {
      try {
        wss.handleUpgrade(req, socket, head, (ws: InstanceType<typeof WebSocket>) => {
          sockets.add(ws)
          ws.on('close', () => sockets.delete(ws))
          wss.emit('connection', ws, req)
        })
      } catch {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      }
    }, 400)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const localAddr = server.address()
  if (!localAddr || typeof localAddr === 'string') throw new Error('no local addr')
  const localPort = localAddr.port

  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  // Default native factory — production path (not injected `ws`).
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: localPort,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80,
    maxEarlyFrames: 2,
    maxEarlyBytes: 1024
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'r1 connected')

    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote)

    // Flood early frames before the delayed local upgrade completes → overflow cancel while CONNECTING.
    const payload = Buffer.from('x')
    for (let i = 0; i < 6; i++) {
      remote.send(payload)
    }

    await waitFor(() => client.getState().activeSessions === 0, 3000, 'session cleared after overflow')
    // Allow delayed upgrade + close-on-open to finish; Node 22 residual TCP must reach 0.
    await waitFor(() => tcpCount === 0 && sockets.size === 0, 3000, 'TCP/WS zero after CONNECTING cancel')
    assert.equal(tcpCount, 0)
    assert.equal(sockets.size, 0)
    assert.equal(client.getState().activeSessions, 0)

    remote.terminate()
    await client.dispose()
    // dispose clears connecting-cancel timers
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(tcpCount, 0)
    assert.equal(sockets.size, 0)
  } finally {
    await client.dispose().catch(() => {})
    await relay.close()
    for (const s of [...sockets]) {
      try {
        s.terminate()
      } catch {
        /* ignore */
      }
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise<void>((r) => wss.close(() => server.close(() => r())))
  }
})

test('F1: native WebSocket factory closes local sockets on dispose/disconnect (no 1013 throw leak)', async () => {
  assert.equal(toNativeClientClose(1013, 'bridge unavailable').code, 1000)
  assert.equal(toNativeClientClose(1000, 'ok').code, 1000)
  assert.equal(toNativeClientClose(4001, 'unauth').code, 4001)

  const local = await startLocalOrcaMock()
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const bridgeHost = `${addr.host}:${addr.port}`

  // Default native factory (production path) — not the injected `ws` package.
  const client = new BridgeClient({
    config: {
      relayHost: bridgeHost,
      serverId: SERVER_ID,
      localOrcaPort: local.port,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 3000,
    backoffBaseMs: 30,
    backoffMaxMs: 80
  })

  try {
    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'native connected')

    const remote = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote)
    await waitFor(() => local.sockets.size >= 1, 3000, 'local open')
    remote.send('hi')
    await onceMessage(remote)

    await client.disconnect()
    await waitFor(() => local.sockets.size === 0, 2000, 'local sockets after disconnect')
    assert.equal(local.sockets.size, 0)
    remote.terminate()

    await client.connect()
    await waitFor(() => client.getState().status === 'connected', 5000, 'native reconnected')
    const remote2 = new WebSocket(`ws://${bridgeHost}/s/${SERVER_ID}`)
    await onceOpen(remote2)
    await waitFor(() => local.sockets.size >= 1, 3000, 'local open 2')

    // Overflow early buffer to force local close with mapped code
    const floodId = 'flood-1'
    // Trigger via relay drop instead: dispose must clear locals
    await client.dispose()
    await waitFor(() => local.sockets.size === 0, 2000, 'local sockets after dispose')
    assert.equal(local.sockets.size, 0)
    remote2.terminate()
  } finally {
    await client.dispose().catch(() => {})
    await relay.close()
    await local.close()
  }
})

test('F5: cancelled connect/reconnect promises settle; sockets and timers clear', async () => {
  // Auth-silent relay: accept WS but never reply auth_ok
  const silent = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  const silentWss = new WebSocketServer({ server: silent, path: '/_bridge' })
  silentWss.on('connection', () => {
    /* swallow */
  })
  await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()))
  const addr = silent.address()
  if (!addr || typeof addr === 'string') throw new Error('no addr')
  const host = `${addr.address}:${addr.port}`

  const client = new BridgeClient({
    config: {
      relayHost: host,
      serverId: SERVER_ID,
      localOrcaPort: 9,
      localOrcaPath: '/',
      autoConnect: false,
      heartbeatIntervalMs: 60_000,
      allowInsecureLoopback: true
    },
    token: TOKEN,
    authTimeoutMs: 30_000,
    backoffBaseMs: 50,
    backoffMaxMs: 100
  })

  try {
    const connectP = client.connect()
    await new Promise((r) => setTimeout(r, 30))
    const disconnectP = client.disconnect()
    const settled = await Promise.race([
      Promise.all([connectP, disconnectP]).then(() => 'ok' as const),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 500))
    ])
    assert.equal(settled, 'ok')
    assert.equal(client.getState().status, 'stopped')

    const reconnectP = client.reconnect()
    await new Promise((r) => setTimeout(r, 30))
    const disposeP = client.dispose()
    const settled2 = await Promise.race([
      Promise.all([reconnectP, disposeP]).then(() => 'ok' as const),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 500))
    ])
    assert.equal(settled2, 'ok')
  } finally {
    await client.dispose().catch(() => {})
    for (const c of silentWss.clients) {
      try {
        c.terminate()
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((r) => silentWss.close(() => silent.close(() => r())))
  }
})

test('updates are opt-in; Fleet refreshes are local to this relay and never check GitHub', async () => {
  const urls: string[] = []
  setWorkerOptions({ fetchImpl: async url => {
    urls.push(String(url))
    return Response.json({ ok: true, serverTime: 1, uptimeMs: 1, servers: [{
      serverId: 'sample', connectedAt: 1, lastSeenAt: 1, activeSessions: 1, meta: { version: '0.3.9' }
    }] })
  } })
  const host = mockHost({ storage: { 'orcaTunnel.updates.v1': { checkUpdates: 'yes' } } })
  const worker = await mountWorker(main, { host })
  try {
    const initial = await worker.request('orcaTunnel.getUpdates')
    assert.equal(initial.checkUpdates, false)
    assert.equal(initial.source, 'unavailable')
    assert.equal(urls.length, 0)
    await worker.request('orcaTunnel.saveConfig', { relayHost: 'localhost:1', token: TOKEN })
    for (let i = 0; i < 3; i++) {
      await worker.request('orcaTunnel.fetchFleet')
      const view = await worker.request('orcaTunnel.getUpdates')
      assert.equal(view.source, 'fleet')
      assert.equal(view.latestVersion, '0.3.9')
      assert.deepEqual(view.versions, [])
    }
    assert.equal((await worker.request('orcaTunnel.setUpdatePrefs', { ignoredVersion: '0.3.9' })).ignoredVersion, null)
    await worker.request('orcaTunnel.saveConfig', { relayHost: 'localhost:2', token: 'second-credential-123' })
    assert.equal((await worker.request('orcaTunnel.getUpdates')).source, 'unavailable')
    await worker.request('orcaTunnel.fetchFleet')
    assert.equal((await worker.request('orcaTunnel.getUpdates')).source, 'fleet')
    await worker.request('orcaTunnel.clearToken')
    assert.equal((await worker.request('orcaTunnel.getUpdates')).source, 'unavailable')
    assert.equal(urls.length, 4)
    assert.ok(urls.every(url => url.endsWith('/api/servers')))
  } finally {
    await worker.deactivate()
  }
})

test('single-flight manual checks and isolated preferences survive reload, restore and newer releases', async () => {
  let version = '0.3.8'
  const calls: string[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push(JSON.stringify([url, init]))
    return Response.json(String(url).includes('/releases?') ? [{ tag_name: `v${version}` }, { tag_name: 'v0.3.2' }, { tag_name: 'v0.3.0' }] : [])
  }
  setWorkerOptions({ fetchImpl })
  const host = mockHost({ secrets: { 'orcaTunnel.token': TOKEN },
    storage: { 'orcaTunnel.config': { relayHost: 'localhost:1', serverId: SERVER_ID } } })
  const worker = await mountWorker(main, { host })
  try {
    const before = await worker.request('orcaTunnel.getState')
    assert.equal((await worker.request('orcaTunnel.getUpdates')).checkUpdates, false)
    assert.equal(calls.length, 0)
    const checks = await Promise.all([worker.request('orcaTunnel.checkUpdates'), worker.request('orcaTunnel.checkUpdates')])
    assert.equal(calls.length, 2)
    assert.ok(checks.every(v => v.latestVersion === version && !v.checking))
    for (const value of [TOKEN, SERVER_ID, 'localhost', 'Authorization', 'Bearer', 'pairing']) {
      assert.ok(calls.every(call => !call.includes(value)))
    }
    for (const ignoredVersion of ['0.3.0', '0.3.1', '0.3.2', '0.3.3', '0.3.4', '0.3.5', '0.3.6', '0.3.7', '0.3.99', 'v0.3.7', '0.3.7;id']) {
      assert.equal((await worker.request('orcaTunnel.setUpdatePrefs', { ignoredVersion })).ignoredVersion, null)
    }
    await worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: true, ignoredVersion: version })
    assert.equal(calls.length, 2, 'no auto-check during the TTL')
    assert.ok(worker.posts.some(p => p.event === 'orcaTunnel.updatesChanged'))
    assert.deepEqual(await worker.request('orcaTunnel.getState'), before)
    assert.equal(worker.posts.filter(p => p.event === 'orcaTunnel.state').length, 1)
    assert.equal(host.callsOf('settings.set').length, 0)
    assert.equal(host.callsOf('notifications.show').length, 0)
    assert.equal(JSON.stringify(host.data().storage['orcaTunnel.updates.v1']).includes(TOKEN), false)
  } finally {
    await worker.deactivate()
  }
  setWorkerOptions({ fetchImpl })
  const reloaded = await mountWorker(main, { host: mockHost({ storage: host.data().storage as Record<string, never> }) })
  try {
    const restored = await reloaded.request('orcaTunnel.getUpdates')
    assert.equal(restored.checkUpdates, true)
    assert.equal(restored.ignoredVersion, version)
    assert.equal(calls.length, 2)
    const checked = await reloaded.request('orcaTunnel.checkUpdates')
    assert.equal(checked.latestVersion, version)
    assert.equal(checked.ignoredVersion, version)
    assert.equal((await reloaded.request('orcaTunnel.setUpdatePrefs', { ignoredVersion: null })).ignoredVersion, null)
    await reloaded.request('orcaTunnel.setUpdatePrefs', { ignoredVersion: version })
    version = '0.3.10'
    assert.equal((await reloaded.request('orcaTunnel.checkUpdates')).ignoredVersion, null)
    assert.equal(calls.length, 6)
  } finally {
    await reloaded.deactivate()
  }
})

test('enabling checks starts one silent request; switching off and deactivation abort without chasing Tags', async () => {
  const signals: AbortSignal[] = []
  setWorkerOptions({ fetchImpl: async (_url, init) => new Promise<Response>((_, reject) => {
    const signal = init!.signal!
    signals.push(signal)
    signal.addEventListener('abort', () => reject(signal.reason))
  }) })
  const worker = await mountWorker(main)
  try {
    const enabled = await worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: true })
    assert.equal(enabled.checking, true)
    const joined = worker.request('orcaTunnel.checkUpdates')
    assert.equal(signals.length, 1)
    await worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: false })
    assert.equal(signals[0]?.aborted, true)
    assert.equal((await joined).checking, false)
    assert.equal(signals.length, 1)
    const pending = worker.request('orcaTunnel.checkUpdates')
    assert.equal((await worker.request('orcaTunnel.getUpdates')).checking, true)
    await worker.deactivate()
    await pending
    assert.equal(signals[1]?.aborted, true)
    assert.equal(signals.length, 2)
    assert.equal(worker.host.callsOf('notifications.show').length, 0)
  } finally {
    await worker.deactivate()
  }
})

test('persisted opt-in runs once at startup, respects rate limits across reload and clears the timer when disabled', async () => {
  const timers = installTimerProbe()
  let calls = 0
  const fetchImpl = async () => {
    calls++
    return new Response(null, { status: 403, headers: { 'Retry-After': '300' } })
  }
  const host = mockHost({ storage: { 'orcaTunnel.updates.v1': { checkUpdates: true, ignoredVersion: null } } })
  setWorkerOptions({ fetchImpl })
  const worker = await mountWorker(main, { host })
  try {
    await waitFor(() => timers.pendingMs().some(ms => ms > 60_000), 1000, 'automatic check timer')
    const data = await worker.request('orcaTunnel.getUpdates')
    assert.equal(data.checking, false)
    assert.equal(data.errorCode, 'updates.rateLimited')
    assert.ok(data.retryAt! > Date.now())
    assert.equal(calls, 1)
    assert.equal(host.callsOf('notifications.show').length, 0)
  } finally {
    await worker.deactivate()
    timers.restore()
  }
  setWorkerOptions({ fetchImpl })
  const reloadedTimers = installTimerProbe()
  const reloaded = await mountWorker(main, { host: mockHost({ storage: host.data().storage as Record<string, never> }) })
  try {
    assert.ok(reloadedTimers.pendingMs().some(ms => ms > 60_000))
    const data = await reloaded.request('orcaTunnel.checkUpdates')
    assert.equal(data.errorCode, 'updates.rateLimited')
    assert.equal(calls, 1)
    await reloaded.request('orcaTunnel.setUpdatePrefs', { checkUpdates: false })
    assert.ok(!reloadedTimers.pendingMs().some(ms => ms > 60_000))
  } finally {
    await reloaded.deactivate()
    reloadedTimers.restore()
  }
})

test('P1-1: shutdown drains an opt-out queued behind a blocked opt-in before the next activation', async () => {
  const writes: boolean[] = []
  let persisted: unknown = null
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  const fetchImpl = async () => { requests++; return Response.json([]) }
  const results = {
    'storage.get': ({ key }: { key: string }) => ({ value: key === 'orcaTunnel.updates.v1' ? persisted : null }),
    'storage.set': async ({ value }: { value: { checkUpdates: boolean } }) => {
      writes.push(value.checkUpdates)
      if (value.checkUpdates) await blocked
      persisted = value
      return { ok: true }
    }
  }
  setWorkerOptions({ fetchImpl })
  const worker = await mountWorker(main, { host: mockHost({ results }) })
  try {
    const enable = worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: true })
    await waitFor(() => writes.length === 1, 1000, 'blocked opt-in')
    const disable = worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: false })
    // Use the module lifecycle directly: TestWorker waits for host.idle(), which
    // would mask a premature return from deactivate while storage is blocked.
    await new Promise<void>(resolve => setImmediate(resolve))
    let stopped = false
    const stopping = workerDeactivate().then(() => { stopped = true })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(stopped, false)
    assert.deepEqual(writes, [true])
    release()
    await stopping
    assert.deepEqual(writes, [true, false])
    assert.deepEqual(persisted, { checkUpdates: false, ignoredVersion: null })
    await enable
    assert.equal((await disable).checkUpdates, false)
  } finally {
    release()
    await worker.deactivate()
  }
  setWorkerOptions({ fetchImpl })
  const reloaded = await mountWorker(main, { host: mockHost({ results }) })
  try {
    assert.equal((await reloaded.request('orcaTunnel.getUpdates')).checkUpdates, false)
    assert.equal(requests, 0)
  } finally {
    await reloaded.deactivate()
  }
})

test('P1-2: malformed update storage never authorizes network access on activation', async () => {
  let requests = 0
  const corruptions: Array<Record<string, JsonValue>> = [
    { tags: 'broken' },
    { releases: { checkedAt: 1, items: [{ version: '9.0.0', excluded: 'true' }] } },
    { tags: { checkedAt: 1, items: [{ version: '9.0.0', excluded: true }] } },
    { retryAt: 'expired' }
  ]
  for (const corrupt of corruptions) {
    setWorkerOptions({ fetchImpl: async () => { requests++; return Response.json([]) } })
    const host = mockHost({ storage: {
      'orcaTunnel.updates.v1': { checkUpdates: true, ignoredVersion: '0.4.0', ...corrupt }
    } })
    const worker = await mountWorker(main, { host })
    try {
      const view = await worker.request('orcaTunnel.getUpdates')
      assert.equal(view.checkUpdates, false)
      assert.equal(view.ignoredVersion, null)
      assert.deepEqual(view.versions, [])
      assert.equal(requests, 0)
    } finally {
      await worker.deactivate()
    }
  }
})

test('update storage errors fail closed without preventing activation or exposing host errors', async () => {
  let calls = 0
  setWorkerOptions({ fetchImpl: async () => { calls++; return Response.json([]) } })
  const host = mockHost({ results: {
    'storage.get': ({ key }: { key: string }) => {
      if (key === 'orcaTunnel.updates.v1') throw new Error('unreadable')
      return { value: null }
    },
    'storage.set': () => { throw new Error('unwritable') }
  } })
  const worker = await mountWorker(main, { host })
  try {
    assert.equal((await worker.request('orcaTunnel.getUpdates')).checkUpdates, false)
    const failed = await worker.request('orcaTunnel.setUpdatePrefs', { checkUpdates: true })
    assert.equal(failed.checkUpdates, false)
    assert.equal(failed.errorCode, 'updates.storageFailed')
    assert.equal(calls, 0)
    assert.equal((await worker.request('orcaTunnel.getState')).status, 'stopped')
  } finally {
    await worker.deactivate()
  }
})

test('F11: deactivate during pending storage.get registers nothing', async () => {
  let release!: (v: unknown) => void
  const barrier = new Promise<unknown>((r) => {
    release = r
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    results: {
      'storage.get': async () => {
        const value = await barrier
        return { value }
      },
      'secrets.get': async () => ({ value: TOKEN }),
      'settings.get': async () => ({ settings: {} })
    }
  })

  const workerP = mountWorker(main, { host })
  await new Promise((r) => setTimeout(r, 20))
  await workerDeactivate()
  release({
    relayHost: '127.0.0.1:1',
    serverId: 'act-fence',
    localOrcaPort: 1,
    localOrcaPath: '/',
    autoConnect: true,
    heartbeatIntervalMs: 60_000,
    allowInsecureLoopback: true
  })

  const worker = await workerP
  await assert.rejects(
    () => worker.request('orcaTunnel.getState'),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      return /unknown_method|unavailable|action_failed|no panel handler/i.test(msg)
    }
  )
  await worker.deactivate().catch(() => {})
})

test('v0.2 fetchFleet succeeds against live loopback relay and updates BridgeState.fleet', async () => {
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    log: () => {}
  })
  const addr = await relay.listen()
  const sockets: InstanceType<typeof WebSocket>[] = []
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    // Authenticate two bridges out of order
    for (const id of ['node-z', 'node-a']) {
      const ws = new WebSocket(`ws://${addr.host}:${addr.port}/_bridge`)
      sockets.push(ws)
      await onceOpen(ws)
      ws.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: id }))
      const reply = JSON.parse((await onceMessage(ws)).data.toString('utf8')) as { type: string }
      assert.equal(reply.type, 'auth_ok')
    }

    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: `${addr.host}:${addr.port}`,
      serverId: 'node-a',
      allowInsecureLoopback: true
    })

    const fleet = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(fleet.ok, true)
    if (!fleet.ok) return
    assert.deepEqual(
      fleet.servers.map((s) => s.serverId),
      ['node-a', 'node-z']
    )
    assert.equal(fleet.servers[0]?.endpoint, `wss://${addr.host}:${addr.port}/s/node-a`)
    assert.equal(fleet.servers[1]?.endpoint, `wss://${addr.host}:${addr.port}/s/node-z`)
    assert.ok(fleet.uptimeMs >= 0)
    assert.equal(JSON.stringify(fleet).includes(TOKEN), false)

    const state = await worker.request('orcaTunnel.getState')
    assert.equal(state.fleet?.ok, true)
    if (state.fleet?.ok) {
      assert.equal(state.fleet.servers.length, 2)
    }
  } finally {
    for (const s of sockets) {
      try {
        s.terminate()
      } catch {
        /* ignore */
      }
    }
    await worker.deactivate()
    await relay.close()
  }
})

test('v0.2 fetchFleet refuses plaintext http:// for non-loopback hosts and enforces https://', async () => {
  // Direct URL guard checks
  assert.throws(
    () => assertFleetApiUrl('http://relay.example.com/api/servers', true),
    /Plaintext http:\/\/ is only allowed for loopback/i
  )
  assert.throws(
    () => assertFleetApiUrl('http://127.evil.example.com/api/servers', true),
    /Plaintext http:\/\/ is only allowed for loopback/i
  )
  assert.throws(
    () => assertFleetApiUrl('http://127.0.0.1:8787/api/servers', false),
    /allowInsecureLoopback is required/i
  )
  assert.equal(
    assertFleetApiUrl('http://127.0.0.1:8787/api/servers', true),
    'http://127.0.0.1:8787/api/servers'
  )
  assert.equal(
    assertFleetApiUrl('http://[::1]:8787/api/servers', true),
    'http://[::1]:8787/api/servers'
  )

  // Non-loopback host ALWAYS builds https:// even when allowInsecureLoopback is true
  assert.equal(
    fleetApiUrlFor({ relayHost: 'relay.example.com', allowInsecureLoopback: true }),
    'https://relay.example.com/api/servers'
  )
  assert.equal(
    fleetApiUrlFor({ relayHost: '127.evil.example.com', allowInsecureLoopback: true }),
    'https://127.evil.example.com/api/servers'
  )

  const seenUrls: string[] = []
  const seenHeaders: unknown[] = []
  setWorkerOptions({
    fetchImpl: async (input, init) => {
      seenUrls.push(String(input))
      seenHeaders.push(init?.headers)
      return new Response(
        JSON.stringify({ ok: true, serverTime: 1000, uptimeMs: 500, servers: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      allowInsecureLoopback: true
    })
    const res = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(res.ok, true)
    assert.deepEqual(seenUrls, ['https://relay.example.com/api/servers'])
    assert.equal(
      (seenHeaders[0] as Record<string, string>)?.Authorization,
      `Bearer ${TOKEN}`
    )
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 fetchFleet redacts secrets from errors, enforces timeout, and validates JSON shape', async () => {
  let mode: 'throw-secret' | 'timeout' | 'bad-json' = 'throw-secret'
  setWorkerOptions({
    fleetTimeoutMs: 40,
    fetchImpl: async (_input, init) => {
      if (mode === 'throw-secret') {
        throw new Error(`connect failed Authorization: Bearer ${TOKEN}`)
      }
      if (mode === 'timeout') {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted')
            err.name = 'AbortError'
            reject(err)
          })
        })
      }
      return new Response(JSON.stringify({ ok: true, servers: 'not-an-array' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      locale: 'en'
    })

    // 1. Secret redaction in error message
    mode = 'throw-secret'
    const r1 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(r1.ok, false)
    if (!r1.ok) {
      assert.equal(r1.error.includes(TOKEN), false)
      assert.match(r1.error, /\[REDACTED\]/)
    }

    // 2. Timeout via AbortController
    mode = 'timeout'
    const r2 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(r2.ok, false)
    if (!r2.ok) {
      assert.match(r2.error, /timed out/i)
    }

    // 3. Invalid JSON payload shape
    mode = 'bad-json'
    const r3 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(r3.ok, false)
    if (!r3.ok) {
      assert.match(r3.error, /invalid fleet payload/i)
    }
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 fetchFleet gracefully degrades on v0.1 server 404 without breaking bridge state', async () => {
  setWorkerOptions({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, error: 'not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' }
      })
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      locale: 'zh-CN'
    })
    const res = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.serverUpgradeRequired, true)
      assert.equal(res.statusCode, 404)
      assert.match(res.error, /v0\.1|v0\.2\+/)
    }
    const state = await worker.request('orcaTunnel.getState')
    assert.equal(state.status, 'stopped')
    assert.equal(state.lastError, null)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 locale switching persists to storage and updates status bar & command labels in EN and zh-CN', async () => {
  // Unit sanity on i18n helpers
  assert.equal(normalizeLocale('zh_CN.UTF-8'), 'zh-CN')
  assert.equal(normalizeLocale('zh-Hans'), 'zh-CN')
  assert.equal(normalizeLocale('en_US.UTF-8'), 'en')
  assert.equal(resolveLocale(undefined, 'zh-CN'), 'zh-CN')
  assert.equal(resolveLocale('en', 'zh-CN'), 'en')
  assert.equal(formatDuration(3_720_000, 'en'), '1h 2m')
  assert.equal(formatDuration(3_720_000, 'zh-CN'), '1小时2分')

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  setWorkerOptions({ systemLocale: 'en-US' })
  const worker1 = await mountWorker(main, { host })
  try {
    // Default EN
    assert.equal(await worker1.command('orca-tunnel.disconnect'), 'Disconnected')
    const enStatusCalls = host.callsOf('statusBar.update') as Array<{
      text?: string
      tooltip?: string
    }>
    const lastEn = enStatusCalls[enStatusCalls.length - 1]
    assert.equal(lastEn?.text, 'Orca Tunnel: Off')
    assert.match(String(lastEn?.tooltip ?? ''), /Click to open status panel/)

    // Switch to zh-CN
    const saved = await worker1.request('orcaTunnel.saveConfig', { locale: 'zh-CN' })
    assert.equal(saved.config.locale, 'zh-CN')
    const stored = host.data().storage['orcaTunnel.config'] as { locale?: string }
    assert.equal(stored.locale, 'zh-CN')

    assert.equal(await worker1.command('orca-tunnel.disconnect'), '已断开')
    const zhStatusCalls = host.callsOf('statusBar.update') as Array<{
      text?: string
      tooltip?: string
    }>
    const lastZh = zhStatusCalls[zhStatusCalls.length - 1]
    assert.equal(lastZh?.text, 'Orca Tunnel：未连接')
    assert.match(String(lastZh?.tooltip ?? ''), /点击打开状态面板/)
  } finally {
    await worker1.deactivate()
    setWorkerOptions()
  }

  // Reload worker with the same persisted storage -> locale 'zh-CN' is preserved
  const host2 = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    storage: host.data().storage as Record<string, never>
  })
  setWorkerOptions({ systemLocale: 'en-US' })
  const worker2 = await mountWorker(main, { host: host2 })
  try {
    const state = await worker2.request('orcaTunnel.getState')
    assert.equal(state.config.locale, 'zh-CN')
    assert.equal(await worker2.command('orca-tunnel.disconnect'), '已断开')
  } finally {
    await worker2.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 F1: fetchFleet enforces streaming 1 MiB cap and cancels oversized ReadableStream early', async () => {
  let chunksPulled = 0
  let streamCancelled = false
  let clCancelled = false
  let mode: 'chunked' | 'content-length' = 'chunked'

  setWorkerOptions({
    fetchImpl: async () => {
      if (mode === 'content-length') {
        return new Response(
          new ReadableStream({
            pull(ctrl) {
              ctrl.enqueue(new Uint8Array(1024))
            },
            cancel() {
              clCancelled = true
            }
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'content-length': String(4 * 1024 * 1024)
            }
          }
        )
      }
      return new Response(
        new ReadableStream({
          pull(ctrl) {
            if (chunksPulled >= 64) {
              ctrl.close()
              return
            }
            chunksPulled += 1
            ctrl.enqueue(new Uint8Array(65_536))
          },
          cancel() {
            streamCancelled = true
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      locale: 'en'
    })

    // 1. Chunked > 1 MiB stream (4 MiB total) stops right past 1 MiB and cancels stream
    mode = 'chunked'
    const res1 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(res1.ok, false)
    if (!res1.ok) {
      assert.equal(res1.errorCode, 'fleet.errTooLarge')
      assert.match(res1.error, /exceeded size limit/i)
    }
    assert.equal(streamCancelled, true)
    const bytesRead = chunksPulled * 65_536
    assert.ok(
      bytesRead > 1024 * 1024 && bytesRead < 2 * 1024 * 1024,
      `expected bounded read near 1 MiB, got ${bytesRead}`
    )

    // 2. Oversized Content-Length rejects immediately and cancels body
    mode = 'content-length'
    const res2 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(res2.ok, false)
    if (!res2.ok) {
      assert.equal(res2.errorCode, 'fleet.errTooLarge')
    }
    assert.equal(clCancelled, true)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 F2: fetchFleet isolates in-flight requests across host switch, clearToken, and out-of-order responses', async () => {
  const makeResp = (id: string) =>
    new Response(
      JSON.stringify({
        ok: true,
        serverTime: 1000,
        uptimeMs: 500,
        servers: [{ serverId: id, connectedAt: 1, lastSeenAt: 2, activeSessions: 0 }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )

  const pending: Array<{ resolve: (r: Response) => void; signal: AbortSignal | undefined }> = []
  setWorkerOptions({
    fetchImpl: (_url, init) =>
      new Promise<Response>((resolve) => {
        pending.push({ resolve, signal: init?.signal ?? undefined })
      })
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'old.example.com',
      serverId: 'desk-1',
      locale: 'en'
    })

    // Path 1: Switch relayHost while request is in-flight
    const reqHost = worker.request('orcaTunnel.fetchFleet')
    await worker.request('orcaTunnel.saveConfig', { relayHost: 'new.example.com' })
    const pHost = pending.shift()!
    assert.equal(pHost.signal?.aborted, true)
    pHost.resolve(makeResp('old-node'))
    const resHost = await reqHost
    assert.equal(resHost.ok, false)
    if (!resHost.ok) assert.equal(resHost.stale, true)
    assert.equal((await worker.request('orcaTunnel.getState')).fleet, null)

    // Path 2: clearToken while request is in-flight
    await worker.request('orcaTunnel.setToken', { token: 'new-target-secret-123' })
    const reqTok = worker.request('orcaTunnel.fetchFleet')
    await worker.request('orcaTunnel.clearToken')
    const pTok = pending.shift()!
    assert.equal(pTok.signal?.aborted, true)
    pTok.resolve(makeResp('cleared-token-node'))
    const resTok = await reqTok
    assert.equal(resTok.ok, false)
    if (!resTok.ok) assert.equal(resTok.stale, true)
    const afterClear = await worker.request('orcaTunnel.getState')
    assert.equal(afterClear.hasToken, false)
    assert.equal(afterClear.fleet, null)

    // Path 3: Concurrent A/B where B completes before A
    await worker.request('orcaTunnel.setToken', { token: TOKEN })
    const reqA = worker.request('orcaTunnel.fetchFleet')
    const reqB = worker.request('orcaTunnel.fetchFleet')
    const pA = pending.shift()!
    const pB = pending.shift()!
    assert.equal(pA.signal?.aborted, true)
    pB.resolve(makeResp('new-result'))
    const resB = await reqB
    assert.equal(resB.ok, true)
    pA.resolve(makeResp('old-result'))
    const resA = await reqA
    assert.equal(resA.ok, false)
    if (!resA.ok) assert.equal(resA.stale, true)

    const finalState = await worker.request('orcaTunnel.getState')
    assert.equal(finalState.fleet?.ok, true)
    if (finalState.fleet?.ok) {
      assert.deepEqual(
        finalState.fleet.servers.map((s) => s.serverId),
        ['new-result']
      )
      assert.equal(finalState.fleet.servers[0]?.endpoint, 'wss://new.example.com/s/new-result')
    }
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('v0.2 F3: non-2xx unfinished response body is cancelled and socket closes promptly', async () => {
  const sockets = new Set<net.Socket>()
  let requestClosed = false
  const server = http.createServer((req, res) => {
    req.on('close', () => {
      requestClosed = true
    })
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.write('unfinished-body')
    // Intentionally never call res.end()
  })
  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('expected address')

  let capturedSignal: AbortSignal | undefined
  setWorkerOptions({
    fleetTimeoutMs: 500,
    fetchImpl: (url, init) => {
      capturedSignal = init?.signal ?? undefined
      return fetch(url, init)
    }
  })

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: `127.0.0.1:${addr.port}`,
      serverId: 'desk-1',
      allowInsecureLoopback: true,
      locale: 'zh-CN'
    })

    const res = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(res.ok, false)
    if (!res.ok) {
      assert.equal(res.serverUpgradeRequired, true)
      assert.equal(res.statusCode, 404)
    }

    await waitFor(() => requestClosed && sockets.size === 0, 1500, 'hanging 404 socket close')
    assert.equal(requestClosed, true)
    assert.equal(sockets.size, 0)
    assert.equal(capturedSignal?.aborted, true)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
    for (const s of [...sockets]) {
      try {
        s.destroy()
      } catch {
        /* ignore */
      }
    }
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('v0.2 F4: cached fleet 401, pairing errors, and bridge connect errors translate dynamically with locale', async () => {
  setWorkerOptions({
    fetchImpl: async () => new Response('', { status: 401 })
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('orcaTunnel.saveConfig', {
      token: TOKEN,
      relayHost: 'relay.example.com',
      serverId: 'desk-1',
      locale: 'en'
    })

    // 1. 401 produced in EN -> switch to zh-CN -> cached fleet error re-translates immediately
    const f1 = await worker.request('orcaTunnel.fetchFleet')
    assert.equal(f1.ok, false)
    if (!f1.ok) {
      assert.equal(f1.errorCode, 'fleet.errUnauthorized')
      assert.equal(f1.error, 'Authentication failed (check Auth token)')
    }

    const switchedZh = await worker.request('orcaTunnel.saveConfig', { locale: 'zh-CN' })
    assert.equal(switchedZh.fleet?.ok, false)
    if (switchedZh.fleet && !switchedZh.fleet.ok) {
      assert.equal(switchedZh.fleet.error, '鉴权失败，请检查认证令牌')
    }
    const stateZh = await worker.request('orcaTunnel.getState')
    assert.equal(stateZh.fleet?.ok, false)
    if (stateZh.fleet && !stateZh.fleet.ok) {
      assert.equal(stateZh.fleet.error, '鉴权失败，请检查认证令牌')
    }

    // 2. rewritePairing invalid input in zh-CN returns Chinese message
    const badPair = await worker.request('orcaTunnel.rewritePairing', { pairing: 'bad' })
    assert.equal(badPair.ok, false)
    if (!badPair.ok) {
      assert.equal(badPair.errorCode, 'pairing.errNoCode')
      assert.equal(badPair.error, '未找到有效的配对码')
    }

    // 3. connect with missing token in zh-CN returns Chinese lastError, and re-translates on switch back to EN
    await worker.request('orcaTunnel.clearToken')
    const connZh = await worker.request('orcaTunnel.connect')
    assert.equal(connZh.lastErrorCode, 'bridge.errMissingToken')
    assert.equal(connZh.lastError, '请先设置认证令牌')

    const switchedEn = await worker.request('orcaTunnel.saveConfig', { locale: 'en' })
    assert.equal(switchedEn.lastError, 'Auth token is required')
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

const PAIRING_SENTINEL = 'SENTINELPAIRINGTOKEN99'
const PLUGIN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function fakeCliPairingUrl(scope: 'mobile' | 'runtime' = 'mobile'): string {
  return `orca://pair?code=${encodeBase64Url(
    JSON.stringify({
      v: 2,
      endpoint: 'ws://127.0.0.1:6768',
      deviceToken: PAIRING_SENTINEL,
      publicKeyB64: 'pk',
      scope
    })
  )}`
}

function snapshotPluginTree(root: string): Map<string, string> {
  const out = new Map<string, string>()
  const skip = new Set(['.git', '.orca', 'node_modules'])
  const walk = (dir: string, rel: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue
      const abs = path.join(dir, ent.name)
      const child = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(abs, child)
      else if (ent.isFile() || ent.isSymbolicLink()) {
        const st = fs.lstatSync(abs)
        out.set(child, `${st.size}:${st.mtimeMs}:${st.mode}`)
      }
    }
  }
  walk(root, '')
  return out
}

function assertTreeUnchanged(before: Map<string, string>, after: Map<string, string>): void {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort())
  for (const [key, value] of before) {
    assert.equal(after.get(key), value, `plugin tree changed at ${key}`)
  }
}

function assertNoPairingLeak(worker: { host: { data: () => { storage: unknown } }; posts: readonly { payload?: unknown }[]; logs: readonly string[] }): void {
  const blob = JSON.stringify({
    storage: worker.host.data().storage,
    posts: worker.posts,
    logs: worker.logs
  })
  assert.equal(blob.includes(PAIRING_SENTINEL), false)
  assert.equal(blob.includes('orca://pair'), false)
}

async function mountConfiguredPairingWorker(opts?: {
  pairingCacheTtlMs?: number
  platformUrl?: { desktop: string; mobile: string }
}) {
  const urls = opts?.platformUrl ?? {
    desktop: fakeCliPairingUrl('runtime'),
    mobile: fakeCliPairingUrl('mobile')
  }
  setWorkerOptions({
    pairingCacheTtlMs: opts?.pairingCacheTtlMs,
    runOrcaCli: async (args) => {
      if (args[0] === 'pair') {
        const mobile = args.includes('--mobile')
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { pairingUrl: mobile ? urls.mobile : urls.desktop }
          }),
          stderr: ''
        }
      }
      throw new Error(`unexpected argv: ${args.join(' ')}`)
    }
  })
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
  })
  const worker = await mountWorker(main, { host })
  await worker.request('orcaTunnel.saveConfig', {
    relayHost: 'relay.example.com',
    serverId: 'desk-1',
    autoConnect: false
  })
  return worker
}

test('resolveOrcaCliCommand prefers a trusted ORCA_CLI_COMMAND from an isolated PATH', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cli-resolve-'))
  try {
    const exe = path.join(dir, process.platform === 'win32' ? 'orca.exe' : 'orca')
    fs.writeFileSync(exe, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n', {
      mode: 0o755
    })
    assert.equal(isTrustedOrcaCliPath(exe), true)
    assert.equal(resolveOrcaCliCommand({ ORCA_CLI_COMMAND: exe }), exe)
    assert.equal(resolveOrcaCliCommand({ PATH: dir }), exe)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('isTrustedOrcaCliPath rejects directories, relative paths, non-executables, and Windows shims', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cli-trust-'))
  try {
    const exe = path.join(dir, process.platform === 'win32' ? 'orca.exe' : 'orca')
    fs.writeFileSync(exe, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n', {
      mode: 0o755
    })
    const nonExec = path.join(dir, 'not-exec')
    fs.writeFileSync(nonExec, 'not executable\n', { mode: 0o644 })
    const cmd = path.join(dir, 'orca.cmd')
    fs.writeFileSync(cmd, '@echo off\n', { mode: 0o755 })
    const bat = path.join(dir, 'orca.bat')
    fs.writeFileSync(bat, '@echo off\n', { mode: 0o755 })
    const readme = path.join(dir, 'README.md')
    fs.writeFileSync(readme, 'not a cli\n', { mode: 0o644 })
    const winExe = path.join(dir, 'orca-cli.exe')
    fs.writeFileSync(winExe, 'MZ', { mode: 0o644 })
    const winBare = path.join(dir, 'orca-cli')
    fs.writeFileSync(winBare, 'MZ', { mode: 0o755 })

    assert.equal(isTrustedOrcaCliPath(dir), false)
    assert.equal(isTrustedOrcaCliPath('orca'), false)
    assert.equal(isTrustedOrcaCliPath('./orca'), false)
    if (process.platform !== 'win32') {
      assert.equal(isTrustedOrcaCliPath(nonExec), false)
    }
    assert.equal(isTrustedOrcaCliPath(cmd), false)
    assert.equal(isTrustedOrcaCliPath(bat), false)
    assert.equal(isTrustedOrcaCliPath(exe), true)
    assert.equal(isTrustedOrcaCliPath(readme, 'win32'), false)
    assert.equal(isTrustedOrcaCliPath(cmd, 'win32'), false)
    assert.equal(isTrustedOrcaCliPath(bat, 'win32'), false)
    assert.equal(isTrustedOrcaCliPath(winBare, 'win32'), false)
    assert.equal(isTrustedOrcaCliPath(winExe, 'win32'), true)
    assert.throws(
      () => resolveOrcaCliCommand({ ORCA_CLI_COMMAND: cmd }),
      /not a trusted executable/
    )
    assert.throws(
      () => resolveOrcaCliCommand({ ORCA_CLI_COMMAND: dir }),
      /not a trusted executable/
    )
    assert.throws(
      () => resolveOrcaCliCommand({ ORCA_CLI_COMMAND: 'orca' }),
      /not a trusted executable/
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('generatePairing desktop and mobile leave the plugin tree unchanged and return qrRows not qrAsset', async () => {
  const worker = await mountConfiguredPairingWorker()
  try {
    const before = snapshotPluginTree(PLUGIN_ROOT)
    const desktop = await worker.request('orcaTunnel.generatePairing', { platform: 'desktop' })
    assert.equal(desktop.ok, true)
    if (desktop.ok) {
      assert.equal('qrAsset' in desktop, false)
      assert.equal(desktop.qrRows, undefined)
      assert.equal(typeof desktop.expiresAt, 'number')
      assert.match(desktop.pairingUrl, /^orca:\/\/pair\?code=/)
    }
    const mobile = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
    assert.equal(mobile.ok, true)
    if (mobile.ok) {
      assert.equal('qrAsset' in mobile, false)
      assert.ok(Array.isArray(mobile.qrRows))
      assert.ok((mobile.qrRows?.length ?? 0) > 0)
      assert.equal(typeof mobile.qrDim, 'number')
      assert.equal(typeof mobile.expiresAt, 'number')
    }
    const after = snapshotPluginTree(PLUGIN_ROOT)
    assertTreeUnchanged(before, after)
    assert.equal(fs.existsSync(path.join(PLUGIN_ROOT, 'assets', 'qr-latest.svg')), false)

    const latest = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(latest.ok, true)
    if (latest.ok) {
      assert.ok(latest.pairing)
      assert.equal(latest.pairing?.mode, 'mobile')
      assert.deepEqual(latest.pairing?.qrRows, mobile.ok ? mobile.qrRows : undefined)
    }
    assertNoPairingLeak(worker)
    const state = await worker.request('orcaTunnel.getState')
    assert.equal(typeof state.pairingEpoch, 'number')
    assert.equal(JSON.stringify(state).includes(PAIRING_SENTINEL), false)
    assert.equal(JSON.stringify(state).includes('orca://pair'), false)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('hung orca pair is discarded after relayHost, serverId, or setToken changes', async () => {
  for (const change of ['relayHost', 'serverId', 'setToken'] as const) {
    let release: ((value: { stdout: string; stderr: string }) => void) | undefined
    setWorkerOptions({
      runOrcaCli: () =>
        new Promise((resolve) => {
          release = resolve
        })
    })
    const host = mockHost({
      capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show']
    })
    const worker = await mountWorker(main, { host })
    try {
      await worker.request('orcaTunnel.saveConfig', {
        relayHost: 'relay.example.com',
        serverId: 'desk-1',
        autoConnect: false
      })
      const pending = worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
      await new Promise((r) => setTimeout(r, 20))
      if (change === 'relayHost') {
        await worker.request('orcaTunnel.saveConfig', { relayHost: 'other.example.com' })
      } else if (change === 'serverId') {
        await worker.request('orcaTunnel.saveConfig', { serverId: 'desk-2' })
      } else {
        await worker.request('orcaTunnel.setToken', { token: TOKEN })
      }
      release?.({
        stdout: JSON.stringify({
          ok: true,
          result: { pairingUrl: fakeCliPairingUrl('mobile') }
        }),
        stderr: ''
      })
      const result = await pending
      assert.equal(result.ok, false)
      const latest = await worker.request('orcaTunnel.getLatestPairing')
      assert.equal(latest.ok, true)
      if (latest.ok) assert.equal(latest.pairing, null)
      assertNoPairingLeak(worker)
    } finally {
      await worker.deactivate()
      setWorkerOptions()
    }
  }
})

test('rewritePairing soft-rejects a 16396-character input without caching', async () => {
  const worker = await mountConfiguredPairingWorker()
  try {
    const result = await worker.request('orcaTunnel.rewritePairing', {
      pairing: 'x'.repeat(16396)
    })
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.equal(result.errorCode, 'pairing.errTooLong')
      assert.match(result.error, /16396/)
    }
    const latest = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(latest.ok, true)
    if (latest.ok) assert.equal(latest.pairing, null)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }
})

test('getLatestPairing restores the in-memory snapshot and clears after TTL, host change, token change, and deactivate', async () => {
  const worker = await mountConfiguredPairingWorker({ pairingCacheTtlMs: 40 })
  try {
    const mobile = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
    assert.equal(mobile.ok, true)
    const restored = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(restored.ok, true)
    if (restored.ok) assert.ok(restored.pairing?.pairingUrl)

    await new Promise((r) => setTimeout(r, 60))
    const expired = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(expired.ok, true)
    if (expired.ok) assert.equal(expired.pairing, null)

    const again = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
    assert.equal(again.ok, true)
    await worker.request('orcaTunnel.saveConfig', { locale: 'en' })
    const afterLocale = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(afterLocale.ok, true)
    if (afterLocale.ok) assert.ok(afterLocale.pairing)

    await worker.request('orcaTunnel.saveConfig', { relayHost: 'other.example.com' })
    const afterHost = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(afterHost.ok, true)
    if (afterHost.ok) assert.equal(afterHost.pairing, null)

    await worker.request('orcaTunnel.saveConfig', { relayHost: 'relay.example.com' })
    const regen = await worker.request('orcaTunnel.generatePairing', { platform: 'desktop' })
    assert.equal(regen.ok, true)
    await worker.request('orcaTunnel.setToken', { token: TOKEN })
    const afterToken = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(afterToken.ok, true)
    if (afterToken.ok) assert.equal(afterToken.pairing, null)

    const regen2 = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
    assert.equal(regen2.ok, true)
    const beforeClear = await worker.request('orcaTunnel.getState')
    const epochBeforeClear = beforeClear.pairingEpoch
    await worker.request('orcaTunnel.clearLatestPairing')
    const afterClear = await worker.request('orcaTunnel.getState')
    assert.equal(afterClear.pairingEpoch, epochBeforeClear)
    const cleared = await worker.request('orcaTunnel.getLatestPairing')
    assert.equal(cleared.ok, true)
    if (cleared.ok) assert.equal(cleared.pairing, null)

    const regen3 = await worker.request('orcaTunnel.generatePairing', { platform: 'mobile' })
    assert.equal(regen3.ok, true)
    assertNoPairingLeak(worker)
  } finally {
    await worker.deactivate()
    setWorkerOptions()
  }

  const remounted = await mountConfiguredPairingWorker()
  try {
    const afterDeactivate = await remounted.request('orcaTunnel.getLatestPairing')
    assert.equal(afterDeactivate.ok, true)
    if (afterDeactivate.ok) assert.equal(afterDeactivate.pairing, null)
  } finally {
    await remounted.deactivate()
    setWorkerOptions()
  }
  forceExitUnderOrca()
})
