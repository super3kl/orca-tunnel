import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from '../../server/node_modules/ws/wrapper.mjs'
import { createRelayServer } from '../../server/relay-server.mjs'
import { decodeEnvelope, encodeEnvelope, makePingHeader, makePongHeader, WIRE_VERSION } from '../../src/wire.mjs'
import {
  CLASSIC_TLS_ECDH_CURVE,
  loadBridgeConfig,
  resolveTlsEcdhCurve,
  rewriteUpgradeHost,
  runBridgeDaemon,
  toUint8Array,
  toUint8ArraySync
} from './bridge-daemon.mjs'

const TOKEN = 'bridge-daemon-token-012345'
const SERVER_ID = 'headless-1'
const DAEMON_PATH = fileURLToPath(new URL('./bridge-daemon.mjs', import.meta.url))

async function waitFor(predicate, description) {
  const deadline = performance.now() + 5000
  while (!predicate()) {
    assert.ok(performance.now() < deadline, description)
    await delay(10)
  }
}

function bridgeConfig(port, overrides = {}) {
  return loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${port}`,
    ORCA_TUNNEL_SERVER_ID: SERVER_ID,
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1',
    ...overrides
  })
}

function launchDaemon(t, cfg, options) {
  const ac = new AbortController()
  const daemon = runBridgeDaemon(cfg, { signal: ac.signal, random: () => 0.5, ...options })
  const stop = () => {
    ac.abort()
    return daemon
  }
  t.after(stop)
  return stop
}

function captureLogs(t) {
  const logs = []
  t.mock.method(console, 'error', (msg) => logs.push(msg))
  return logs
}

function recordKeepAlive(t, transport, isUpstream) {
  const calls = []
  const connect = transport.connect
  t.mock.method(transport, 'connect', (...args) => {
    const socket = connect(...args)
    if (isUpstream(...args)) {
      const setKeepAlive = socket.setKeepAlive.bind(socket)
      socket.setKeepAlive = (enable, delayMs) => {
        calls.push([enable, delayMs])
        return setKeepAlive(enable, delayMs)
      }
    }
    return socket
  })
  return calls
}

async function listenPeer(t, server) {
  const peers = new Set()
  server.on('connection', (socket) => {
    peers.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => peers.delete(socket))
  })
  t.after(async () => {
    for (const peer of peers) peer.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { port: server.address().port, peers }
}

async function listenBridgePeer(t, onBridge, upgradeDelayMs = 0) {
  const server = createServer()
  const wss = new WebSocketServer({ noServer: true })
  const timers = new Set()
  server.on('upgrade', (req, socket, head) => {
    const upgrade = () => {
      if (socket.destroyed) return
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => {})
        onBridge(ws, socket)
      })
    }
    if (upgradeDelayMs === 0) upgrade()
    else {
      const timer = setTimeout(() => {
        timers.delete(timer)
        upgrade()
      }, upgradeDelayMs)
      timers.add(timer)
    }
  })
  t.after(() => {
    for (const timer of timers) clearTimeout(timer)
    for (const ws of wss.clients) ws.terminate()
    return new Promise((resolve) => wss.close(resolve))
  })
  return listenPeer(t, server)
}

function acceptBridge(ws, heartbeatMs = 20_000) {
  ws.send(JSON.stringify({ type: 'auth_ok', v: WIRE_VERSION, heartbeatMs }))
}

function onceMessage(ws, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    const finish = (fn) => (arg1, arg2) => {
      clearTimeout(t)
      fn(arg1, arg2)
    }
    if (typeof ws.once === 'function') {
      // ws package
      ws.once(
        'message',
        finish((data, isBinary) => resolve({ data, isBinary: Boolean(isBinary) }))
      )
      ws.once('error', finish((err) => reject(err)))
      return
    }
    // Native WebSocket / EventTarget
    const onMessage = finish((ev) => {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      const data = ev.data
      const isBinary =
        typeof ArrayBuffer !== 'undefined' &&
        (data instanceof ArrayBuffer ||
          (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(data)))
      resolve({ data, isBinary })
    })
    const onError = finish((err) => {
      ws.removeEventListener('message', onMessage)
      ws.removeEventListener('error', onError)
      reject(err instanceof Error ? err : new Error(String(err)))
    })
    ws.addEventListener('message', onMessage)
    ws.addEventListener('error', onError)
  })
}

function openWs(url) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket
    const ws = new WS(url)
    ws.binaryType = 'arraybuffer'
    ws.addEventListener('open', () => resolve(ws), { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
}

/** Local WebSocket echo server (text + binary). */
async function createLocalEcho() {
  const httpServer = createServer((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  const wss = new WebSocketServer({ server: httpServer })
  const messages = []
  wss.on('connection', (ws) => {
    ws.on('message', (data, isBinary) => {
      messages.push({ isBinary: Boolean(isBinary), data: Buffer.from(data) })
      ws.send(data, { binary: isBinary })
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const port = httpServer.address().port
  return {
    port,
    messages,
    get peerCount() {
      return wss.clients.size
    },
    async close() {
      await new Promise((resolve) => wss.close(() => httpServer.close(resolve)))
    }
  }
}

test('loadBridgeConfig validates env and refuses non-loopback plaintext', () => {
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: '127.0.0.1:18787',
    ORCA_TUNNEL_SERVER_ID: SERVER_ID,
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: '6768',
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })
  assert.equal(cfg.bridgeUrl, 'ws://127.0.0.1:18787/_bridge')
  assert.throws(() =>
    loadBridgeConfig({
      ORCA_TUNNEL_RELAY_HOST: 'relay.example.com',
      ORCA_TUNNEL_SERVER_ID: 'bad id',
      ORCA_TUNNEL_TOKEN: TOKEN
    })
  )
})

test('bridge timing environment variables accept bounded integers and default invalid input', () => {
  const valid = bridgeConfig(8787, {
    ORCA_TUNNEL_KEEPALIVE_MS: '19000',
    ORCA_TUNNEL_CONNECT_TIMEOUT_MS: '20000',
    ORCA_TUNNEL_AUTH_TIMEOUT_MS: '13000'
  })
  assert.equal(valid.keepAliveInitialDelayMs, 19_000)
  assert.equal(valid.connectTimeoutMs, 20_000)
  assert.equal(valid.authTimeoutMs, 13_000)

  const invalid = bridgeConfig(8787, {
    ORCA_TUNNEL_KEEPALIVE_MS: '-1',
    ORCA_TUNNEL_CONNECT_TIMEOUT_MS: '120001',
    ORCA_TUNNEL_AUTH_TIMEOUT_MS: '100.5'
  })
  assert.equal(invalid.keepAliveInitialDelayMs, 15_000)
  assert.equal(invalid.connectTimeoutMs, 15_000)
  assert.equal(invalid.authTimeoutMs, 10_000)
})

test('toUint8Array accepts Blob, ArrayBuffer, and Uint8Array', async () => {
  const u8 = new Uint8Array([1, 2, 3])
  assert.deepEqual(await toUint8Array(u8), u8)
  assert.deepEqual(await toUint8Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + 3)), u8)
  if (typeof Blob !== 'undefined') {
    assert.deepEqual(await toUint8Array(new Blob([u8])), u8)
  }
})

test('toUint8ArraySync is zero-microtask for ArrayBuffer views', () => {
  const u8 = new Uint8Array([0xb1, 0xb3])
  assert.deepEqual(toUint8ArraySync(u8), u8)
  assert.deepEqual(
    toUint8ArraySync(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)),
    u8
  )
  assert.equal(toUint8ArraySync(new Blob([u8])), null)
})

test('native WebSocket factory: text+binary echo through relay with early frames and clean abort', async () => {
  const NativeWS = globalThis.WebSocket
  assert.equal(typeof NativeWS, 'function')

  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()
  const echo = await createLocalEcho()

  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `${addr.host}:${addr.port}`,
    ORCA_TUNNEL_SERVER_ID: SERVER_ID,
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: String(echo.port),
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })

  const ac = new AbortController()
  const daemonPromise = runBridgeDaemon(cfg, {
    WebSocketImpl: NativeWS,
    LocalWebSocketImpl: NativeWS,
    signal: ac.signal
  })

  let meta = null
  for (let i = 0; i < 50; i++) {
    const res = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    const body = await res.json()
    const node = body.servers?.find((s) => s.serverId === SERVER_ID)
    if (node) {
      meta = node.meta
      break
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(meta)
  assert.equal(meta.mode, 'headless')
  assert.equal(meta.version, '0.3.5')

  const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`)
  // Send text immediately (may arrive as early frame before local open)
  client.send('audit-hello')
  const textReply = await onceMessage(client)
  assert.equal(textReply.isBinary, false)
  assert.equal(Buffer.from(textReply.data).toString('utf8'), 'audit-hello')

  const bin = Buffer.from([0xde, 0xad, 0xbe, 0xef])
  client.send(bin)
  const binReply = await onceMessage(client)
  assert.equal(binReply.isBinary, true)
  assert.deepEqual(Buffer.from(binReply.data), bin)

  assert.ok(echo.messages.length >= 2)
  assert.equal(echo.messages[0].isBinary, false)
  assert.equal(echo.messages[0].data.toString('utf8'), 'audit-hello')
  assert.equal(echo.messages[1].isBinary, true)
  assert.deepEqual(echo.messages[1].data, bin)

  // Close semantics
  const closed = new Promise((resolve) => {
    client.addEventListener('close', (ev) => resolve(ev.code), { once: true })
  })
  client.close(1000, 'done')
  const code = await closed
  assert.equal(code, 1000)

  ac.abort()
  await daemonPromise
  await relay.close()
  await echo.close()
})

test('mixed B1/T2/B3/T4 local→remote order is preserved', async () => {
  const NativeWS = globalThis.WebSocket
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()

  /** Local server that bursts B1,T2,B3,T4 on connect. */
  const httpServer = createServer((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws) => {
    ws.once('message', () => {
      ws.send(Buffer.from([0xb1]), { binary: true })
      ws.send('T2')
      ws.send(Buffer.from([0xb3]), { binary: true })
      ws.send('T4')
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const localPort = httpServer.address().port

  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `${addr.host}:${addr.port}`,
    ORCA_TUNNEL_SERVER_ID: 'order-1',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: String(localPort),
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })
  const ac = new AbortController()
  const daemonPromise = runBridgeDaemon(cfg, {
    WebSocketImpl: NativeWS,
    LocalWebSocketImpl: NativeWS,
    signal: ac.signal
  })

  for (let i = 0; i < 50; i++) {
    const res = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    const body = await res.json()
    if (body.servers?.some((s) => s.serverId === 'order-1')) break
    await new Promise((r) => setTimeout(r, 50))
  }

  const client = await openWs(`ws://${addr.host}:${addr.port}/s/order-1`)
  const received = []
  const gotFour = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('order burst timeout')), 5000)
    const onMessage = (ev) => {
      const data = ev.data
      const isBinary =
        data instanceof ArrayBuffer ||
        (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(data))
      received.push({
        isBinary,
        text: isBinary ? null : Buffer.from(data).toString('utf8'),
        bin0: isBinary ? Buffer.from(data)[0] : null
      })
      if (received.length >= 4) {
        clearTimeout(t)
        client.removeEventListener('message', onMessage)
        resolve(undefined)
      }
    }
    client.addEventListener('message', onMessage)
  })
  client.send('go')
  await gotFour
  assert.equal(received[0].isBinary, true)
  assert.equal(received[0].bin0, 0xb1)
  assert.equal(received[1].text, 'T2')
  assert.equal(received[2].isBinary, true)
  assert.equal(received[2].bin0, 0xb3)
  assert.equal(received[3].text, 'T4')

  ac.abort()
  await daemonPromise
  await relay.close()
  await new Promise((resolve) => wss.close(() => httpServer.close(resolve)))
})

test('negotiated wire heartbeat is bidirectional and valid inbound data counts as a reply', async (t) => {
  let authCount = 0
  let pings = 0
  let pongTs
  const peer = await listenBridgePeer(t, (ws) => {
    ws.on('message', (raw, isBinary) => {
      if (!isBinary) {
        assert.equal(JSON.parse(raw.toString()).type, 'auth')
        authCount++
        acceptBridge(ws, 1000)
        ws.send(encodeEnvelope(makePingHeader(1234)))
        return
      }
      const { header } = decodeEnvelope(raw)
      if (header.type === 'pong') pongTs = header.ts
      if (header.type !== 'ping') return
      pings++
      if (pings === 2) {
        ws.send(encodeEnvelope({ v: WIRE_VERSION, type: 'data', connectionId: 'closed', opcode: 'text' }))
      } else {
        ws.send(encodeEnvelope(makePongHeader(header.ts)))
      }
    })
  })
  const keepAlive = recordKeepAlive(t, net, (port) => port === peer.port)
  const cfg = bridgeConfig(peer.port, { ORCA_TUNNEL_KEEPALIVE_MS: '19000' })
  const stop = launchDaemon(t, cfg, { heartbeatTimeoutMs: 300 })

  await waitFor(() => pings >= 3, 'expected three heartbeats at the advertised interval')
  assert.equal(pongTs, 1234)
  assert.equal(authCount, 1)
  assert.equal(peer.peers.size, 1)
  assert.deepEqual(keepAlive, [[true, 19_000]])
  await stop()
  await waitFor(() => peer.peers.size === 0, 'upstream socket still open after abort')
})

for (const [reason, timing] of [
  ['heartbeat reply timeout', { heartbeatMs: 90, heartbeatTimeoutMs: 160, softDeathMs: 1500 }],
  ['soft-death timeout', { heartbeatMs: 90, heartbeatTimeoutMs: 1500, softDeathMs: 290 }]
]) {
  test(`${reason} destroys a blackholed connection and its local session before reauthenticating`, async (t) => {
    const logs = captureLogs(t)
    const echo = await createLocalEcho()
    let attempts = 0
    let pingCount = 0
    let firstSocket
    const peer = await listenBridgePeer(t, (ws, socket) => {
      ws.on('message', (raw, isBinary) => {
        if (!isBinary) {
          assert.equal(JSON.parse(raw.toString()).type, 'auth')
          attempts++
          acceptBridge(ws)
          if (attempts === 1) {
            firstSocket = socket
            ws.send(encodeEnvelope({ v: WIRE_VERSION, type: 'open', connectionId: 'session-1' }))
          }
          return
        }
        const { header } = decodeEnvelope(raw)
        if (header.type === 'ping') {
          pingCount++
          ws.send(encodeEnvelope(makePongHeader(header.ts)))
        }
      })
    })
    const cfg = bridgeConfig(peer.port, { ORCA_TUNNEL_LOCAL_PORT: String(echo.port) })
    const stop = launchDaemon(t, cfg, { backoffBaseMs: 450, ...timing })
    t.after(async () => {
      await stop()
      await echo.close()
    })

    await waitFor(() => pingCount > 0 && echo.peerCount === 1, 'expected a healthy bridge and local session')
    // Drain TCP bytes without parsing WS frames or answering ping or close.
    firstSocket.removeAllListeners('data')
    firstSocket.resume()
    const blackholedAt = performance.now()
    await waitFor(
      () => peer.peers.size === 0 && echo.peerCount === 0,
      'blackholed bridge or local session survived the watchdog'
    )
    assert.ok(performance.now() - blackholedAt < 1200)
    assert.ok(logs.some((entry) => entry.includes(reason)))
    assert.ok(logs.every((entry) => !entry.includes(TOKEN)))
    assert.equal(attempts, 1)
    await waitFor(() => attempts === 2, 'expected authentication on the replacement socket')
    await waitFor(() => logs.filter((entry) => entry.includes('authenticated as')).length === 2,
      'daemon did not accept the second authentication')
    assert.equal(peer.peers.size, 1)
    await stop()
    await waitFor(() => peer.peers.size === 0, 'replacement socket still open after abort')
  })
}

for (const insecureLoopback of ['1', '0']) {
  const handshake = insecureLoopback === '1' ? 'WebSocket upgrade' : 'TLS handshake'
  test(`connect timeout destroys a stalled ${handshake} before authentication`, async (t) => {
    const logs = captureLogs(t)
    let accepted = false
    const peer = await listenPeer(t, net.createServer((socket) => {
      accepted = true
      socket.resume()
    }))
    const cfg = bridgeConfig(peer.port, { ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: insecureLoopback })
    launchDaemon(t, cfg, { connectTimeoutMs: 200, authTimeoutMs: 100 })

    await waitFor(() => accepted, 'expected an upstream TCP socket')
    await waitFor(() => logs.some((entry) => entry.endsWith('connect timeout')), 'missing connect timeout')
    await waitFor(() => peer.peers.size === 0, 'stalled socket still open after connect timeout')
    assert.ok(logs.every((entry) => !entry.includes('auth timeout')))
  })
}

test('slow upgrade gets a full auth window after opening', async (t) => {
  const logs = captureLogs(t)
  let replyTimer
  t.after(() => clearTimeout(replyTimer))
  const peer = await listenBridgePeer(t, (ws) => {
    ws.once('message', () => {
      replyTimer = setTimeout(() => acceptBridge(ws), 300)
    })
  }, 650)
  launchDaemon(t, bridgeConfig(peer.port), { connectTimeoutMs: 850, authTimeoutMs: 500 })

  await waitFor(() => logs.some((entry) => entry.includes('authenticated as')), 'auth after slow upgrade failed')
  await delay(250)
  assert.equal(peer.peers.size, 1)
  assert.ok(logs.every((entry) => !entry.includes('timeout')))
})

test('authentication timeout after WebSocket open destroys the upstream socket', async (t) => {
  const logs = captureLogs(t)
  let authReceived = false
  const peer = await listenBridgePeer(t, (ws) => {
    ws.once('message', (raw) => {
      authReceived = JSON.parse(raw.toString()).type === 'auth'
    })
  })
  launchDaemon(t, bridgeConfig(peer.port), { connectTimeoutMs: 500, authTimeoutMs: 130 })

  await waitFor(() => authReceived, 'expected auth request on an open WebSocket')
  await waitFor(() => logs.some((entry) => entry.endsWith('auth timeout')), 'missing auth timeout')
  await waitFor(() => peer.peers.size === 0, 'socket still open after auth timeout')
  assert.ok(logs.every((entry) => !entry.includes('connect timeout')))
})

test('short authenticated sessions keep exponential backoff and only stable sessions reset it', async (t) => {
  const logs = captureLogs(t)
  let attempts = 0
  const peer = await listenBridgePeer(t, (ws) => {
    ws.once('message', () => {
      attempts++
      acceptBridge(ws)
      if (attempts === 5) setTimeout(() => ws.close(), 130)
      else ws.close()
    })
  })
  const samples = [0, 1, 1, 0, 0]
  const stop = launchDaemon(t, bridgeConfig(peer.port), {
    backoffBaseMs: 50,
    backoffMaxMs: 130,
    stableConnectionMs: 100,
    random: () => samples.shift() ?? 0.5
  })
  const delays = () => logs.flatMap((entry) => {
    const match = /reconnect in (\d+)ms \(attempt (\d+)\)/.exec(entry)
    return match ? [[Number(match[1]), Number(match[2])]] : []
  })

  await waitFor(() => delays().length >= 5, 'expected five reconnect delays')
  await stop()
  assert.deepEqual(delays().slice(0, 5), [[40, 1], [120, 2], [130, 3], [104, 4], [40, 1]])
  assert.equal(logs.filter((entry) => entry.includes('authenticated as')).length, 5)
})

test('two daemons with one serverId cannot start a rapid supersession loop', async (t) => {
  const logs = captureLogs(t)
  const relay = createRelayServer({ port: 0, token: TOKEN, log: () => {} })
  t.after(() => relay.close())
  const { port } = await relay.listen()
  const authCount = () => logs.filter(l => l === `[orca-tunnel-bridge] info: authenticated as ${SERVER_ID}`).length
  const opts = { backoffBaseMs: 5, backoffMaxMs: 10, random: () => 0.25 }
  const stopFirst = launchDaemon(t, bridgeConfig(port), opts)
  await waitFor(() => authCount() === 1, 'first daemon did not connect')
  const stopSecond = launchDaemon(t, bridgeConfig(port), opts)
  await waitFor(() => logs.some(l => l.includes('reconnect in 90000ms')), 'missing 4009 backoff')
  assert.ok(logs.some(l => l.includes(`warn: bridge superseded by another connection for serverId=${SERVER_ID} (4009)`)))
  assert.ok(logs.some(l => l.includes('bridge closed code=4009 reason=superseded')))
  await delay(150)
  assert.equal(authCount(), 2)
  assert.equal(relay._bridges.size, 1)
  await Promise.all([stopFirst(), stopSecond()])
})

test('4001 logs the probe warning and uses a long jittered retry, with a sanitized reason', async (t) => {
  const logs = captureLogs(t)
  const peer = await listenBridgePeer(t, ws => {
    ws.once('message', () => ws.close(4001, `rejected\n${TOKEN} https://example.com/?secret=abc ${'x'.repeat(48)}`))
  })
  const stop = launchDaemon(t, bridgeConfig(peer.port), { backoffBaseMs: 10 })
  await waitFor(() => logs.some(l => l.includes('reconnect in 180000ms')), 'missing 4001 backoff')
  assert.ok(logs.some(l => l.includes('warn: auth rejected by relay (4001 unauthorized)')))
  const line = logs.find(l => l.includes('bridge closed code=4001 reason=rejected'))
  assert.ok(line && line.split('reason=')[1].length <= 80)
  assert.ok(logs.every(l => !l.includes(TOKEN) && !/example\.com|secret=|[\r\n]/.test(l)))
  await stop()
})

test('after long-window rejection the daemon recovers automatically when auth succeeds', async (t) => {
  const logs = captureLogs(t)
  let attempts = 0
  const peer = await listenBridgePeer(t, ws => ws.once('message', () => {
    if (++attempts === 1) ws.close(4001, 'unauthorized')
    else if (attempts === 2) ws.close(4009, 'superseded')
    else acceptBridge(ws)
  }))
  const stop = launchDaemon(t, bridgeConfig(peer.port), {
    unauthorizedBackoffMs: [40, 60], supersededBackoffMs: [60, 100]
  })
  await waitFor(() => logs.some(l => l.includes('authenticated as')), 'failed to recover')
  assert.ok(logs.some(l => l.includes('reconnect in 50ms (attempt 1)')))
  assert.ok(logs.some(l => l.includes('reconnect in 80ms (attempt 2)')))
  await stop()
})

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`CLI child exits naturally with code 0 on ${signal}`, async (t) => {
    const relay = createRelayServer({
      bind: '127.0.0.1',
      port: 0,
      token: TOKEN,
      authTimeoutMs: 2000,
      heartbeatMs: 60_000,
      log: () => {}
    })
    const addr = await relay.listen()
    t.after(() => relay.server.listening ? relay.close() : undefined)

    const env = {
      ...process.env,
      ORCA_TUNNEL_RELAY_HOST: `${addr.host}:${addr.port}`,
      ORCA_TUNNEL_SERVER_ID: 'cli-headless',
      ORCA_TUNNEL_TOKEN: TOKEN,
      ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
    }

    const child = spawn(process.execPath, [DAEMON_PATH], {
      env,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    })
    let stderr = ''
    child.stderr.on('data', (c) => {
      stderr += c.toString()
    })

    await waitFor(() => stderr.includes('authenticated as cli-headless'), 'child did not authenticate')
    if (signal === 'SIGTERM') {
      await relay.close()
      await waitFor(() => stderr.includes('reconnect in'), 'child did not schedule reconnect after relay drop')
      assert.equal(child.exitCode, null)
    }
    child.kill(signal)
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'child did not exit')
    assert.deepEqual(await exited, { code: 0, signal: null })
    await waitFor(() => relay._bridges.size === 0, 'relay still has a bridge peer after shutdown')
  })
}

test('abort during reconnect wait settles without leaking signal listeners', async () => {
  const beforeSigint = process.listenerCount('SIGINT')
  const beforeSigterm = process.listenerCount('SIGTERM')
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: '127.0.0.1:1',
    ORCA_TUNNEL_SERVER_ID: SERVER_ID,
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: '6768',
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal
  })
  await new Promise((r) => setTimeout(r, 50))
  ac.abort()
  const result = await p
  assert.equal(result.stopped, true)
  assert.equal(process.listenerCount('SIGINT'), beforeSigint)
  assert.equal(process.listenerCount('SIGTERM'), beforeSigterm)
})

test('rewriteUpgradeHost replaces proxy Host with original authority', () => {
  const state = { buf: null, done: false }
  const req = Buffer.from(
    'GET /_bridge HTTP/1.1\r\nHost: 127.0.0.1:54321\r\nUpgrade: websocket\r\n\r\n',
    'latin1'
  )
  const out = rewriteUpgradeHost(req, 'relay.example.com', state)
  assert.ok(out)
  assert.match(out.toString('latin1'), /^Host: relay\.example\.com$/m)
  assert.ok(!out.toString('latin1').includes('54321'))
})

function makeTlsFixtures() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-bridge-tls-'))
  execFileSync('openssl', ['genrsa', '-out', join(dir, 'ca.key'), '2048'], { stdio: 'pipe' })
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-nodes',
      '-key',
      join(dir, 'ca.key'),
      '-sha256',
      '-days',
      '1',
      '-out',
      join(dir, 'ca.crt'),
      '-subj',
      '/CN=OrcaBridgeTestCA'
    ],
    { stdio: 'pipe' }
  )
  execFileSync('openssl', ['genrsa', '-out', join(dir, 'server.key'), '2048'], { stdio: 'pipe' })
  execFileSync(
    'openssl',
    [
      'req',
      '-new',
      '-key',
      join(dir, 'server.key'),
      '-out',
      join(dir, 'server.csr'),
      '-subj',
      '/CN=127.0.0.1'
    ],
    { stdio: 'pipe' }
  )
  writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=IP:127.0.0.1\n')
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      join(dir, 'server.csr'),
      '-CA',
      join(dir, 'ca.crt'),
      '-CAkey',
      join(dir, 'ca.key'),
      '-CAcreateserial',
      '-out',
      join(dir, 'server.crt'),
      '-days',
      '1',
      '-sha256',
      '-extfile',
      join(dir, 'ext.cnf')
    ],
    { stdio: 'pipe' }
  )
  return {
    dir,
    ca: readFileSync(join(dir, 'ca.crt')),
    key: readFileSync(join(dir, 'server.key')),
    cert: readFileSync(join(dir, 'server.crt'))
  }
}

/** Minimal TLS upstream that completes WS upgrade and records Host / SNI / auth. */
function createTlsBridgePeer(fixtures) {
  /** @type {{ host: string | null, servername: string | boolean | null, sawToken: boolean }} */
  const seen = { host: null, servername: null, sawToken: false }
  /** @type {Set<import('node:tls').TLSSocket>} */
  const sockets = new Set()
  const server = tls.createServer(
    { key: fixtures.key, cert: fixtures.cert, rejectUnauthorized: true },
    (sock) => {
      sockets.add(sock)
      sock.on('close', () => sockets.delete(sock))
      seen.servername = sock.servername ?? null
      let buf = Buffer.alloc(0)
      let upgraded = false
      sock.on('data', (chunk) => {
        if (!upgraded) {
          buf = Buffer.concat([buf, chunk])
          const text = buf.toString('latin1')
          if (!text.includes('\r\n\r\n')) return
          seen.host = /\r\nhost:\s*([^\r]+)/i.exec(text)?.[1]?.trim() ?? null
          const key = /Sec-WebSocket-Key:\s*(\S+)/i.exec(text)?.[1]
          if (!key) return
          upgraded = true
          const accept = crypto
            .createHash('sha1')
            .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
            .digest('base64')
          sock.write(
            `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
          )
          chunk = buf.subarray(Buffer.byteLength(text.slice(0, text.indexOf('\r\n\r\n') + 4), 'latin1'))
          buf = Buffer.alloc(0)
          if (chunk.length === 0) return
        }
        // Masked WS client text frames (auth JSON).
        if (chunk.length >= 6 && (chunk[0] & 0x0f) === 0x1) {
          let len = chunk[1] & 127
          let off = 2
          if (len === 126) {
            len = chunk.readUInt16BE(2)
            off = 4
          }
          const mask = chunk.subarray(off, off + 4)
          const payload = chunk.subarray(off + 4, off + 4 + len)
          const plain = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])).toString()
          if (plain.includes(TOKEN)) seen.sawToken = true
          if (plain.includes('"type":"auth"')) {
            const body = Buffer.from('{"type":"auth_ok","heartbeatMs":60000}')
            sock.write(Buffer.concat([Buffer.from([0x81, body.length]), body]))
          }
        }
      })
    }
  )
  return {
    seen,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      return server.address().port
    },
    async close() {
      for (const sock of sockets) {
        try {
          sock.destroy()
        } catch {
          /* ignore */
        }
      }
      sockets.clear()
      await new Promise((r) => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          r(undefined)
        }
        const timer = setTimeout(done, 500)
        server.close(done)
      })
    }
  }
}

test('wss dial uses TLS with trusted CA, correct Host, and upstream keepalive', async (t) => {
  const fixtures = makeTlsFixtures()
  const peer = createTlsBridgePeer(fixtures)
  const port = await peer.listen()
  const keepAlive = recordKeepAlive(t, tls, (options) => options.port === port)
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${port}`,
    ORCA_TUNNEL_SERVER_ID: 'tls-ok',
    ORCA_TUNNEL_TOKEN: TOKEN
  })
  assert.match(cfg.bridgeUrl, /^wss:/)
  assert.equal(cfg.allowInsecureLoopback, false)
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal,
    tlsCa: fixtures.ca
  })
  for (let i = 0; i < 80 && !peer.seen.sawToken; i++) {
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(peer.seen.host, `127.0.0.1:${port}`)
  assert.equal(peer.seen.sawToken, true)
  assert.deepEqual(keepAlive, [[true, 15_000]])
  ac.abort()
  await p
  await peer.close()
  rmSync(fixtures.dir, { recursive: true, force: true })
})

test('wss dial rejects untrusted self-signed cert and never sends token on plaintext peer', async () => {
  const fixtures = makeTlsFixtures()
  // Self-signed peer: use server cert as its own CA (not in trust store for client).
  const peer = createTlsBridgePeer(fixtures)
  const port = await peer.listen()
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${port}`,
    ORCA_TUNNEL_SERVER_ID: 'tls-bad',
    ORCA_TUNNEL_TOKEN: TOKEN
  })
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal
    // no tlsCa → system trust only → self-signed rejected
  })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(peer.seen.sawToken, false)
  ac.abort()
  await p
  await peer.close()

  // Plaintext masquerade must not observe the token when product uses wss.
  let plainSaw = false
  const plain = net.createServer((s) => {
    s.on('data', (b) => {
      if (b.toString('utf8').includes(TOKEN)) plainSaw = true
      s.end()
    })
  })
  await new Promise((r) => plain.listen(0, '127.0.0.1', r))
  const plainPort = plain.address().port
  const cfg2 = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${plainPort}`,
    ORCA_TUNNEL_SERVER_ID: 'tls-plain',
    ORCA_TUNNEL_TOKEN: TOKEN
  })
  const ac2 = new AbortController()
  const p2 = runBridgeDaemon(cfg2, { WebSocketImpl: globalThis.WebSocket, signal: ac2.signal })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(plainSaw, false)
  ac2.abort()
  await p2
  await new Promise((r) => plain.close(r))
  rmSync(fixtures.dir, { recursive: true, force: true })
})

test('auth_err then abort disposes bridge dial with zero leftover peers', async () => {
  const peers = new Set()
  let upgrades = 0
  const server = net.createServer((s) => {
    peers.add(s)
    s.on('error', () => {})
    s.on('close', () => peers.delete(s))
    let upgraded = false
    s.on('data', (b) => {
      if (upgraded) return
      const key = /Sec-WebSocket-Key:\s*(\S+)/i.exec(b.toString())?.[1]
      if (!key) return
      upgraded = true
      upgrades++
      const accept = crypto
        .createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64')
      s.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      )
      setTimeout(() => {
        const body = Buffer.from('{"type":"auth_err"}')
        s.write(Buffer.concat([Buffer.from([0x81, body.length]), body]))
      }, 20)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${server.address().port}`,
    ORCA_TUNNEL_SERVER_ID: 'auth-rej',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, { signal: ac.signal })
  await new Promise((r) => setTimeout(r, 2400))
  assert.ok(upgrades >= 1)
  ac.abort()
  await p
  await new Promise((r) => setTimeout(r, 450))
  assert.equal(peers.size, 0)
  await new Promise((r) => server.close(r))
})

test('resolveTlsEcdhCurve accepts auto/classic/explicit and rejects invalid input', () => {
  assert.deepEqual(resolveTlsEcdhCurve(undefined), { mode: 'auto', ecdhCurve: null, warn: null })
  assert.deepEqual(resolveTlsEcdhCurve(''), { mode: 'auto', ecdhCurve: null, warn: null })
  assert.deepEqual(resolveTlsEcdhCurve('auto'), { mode: 'auto', ecdhCurve: null, warn: null })
  assert.deepEqual(resolveTlsEcdhCurve('classic'), {
    mode: 'classic',
    ecdhCurve: CLASSIC_TLS_ECDH_CURVE,
    warn: null
  })
  assert.deepEqual(resolveTlsEcdhCurve('X25519:P-256'), {
    mode: 'explicit',
    ecdhCurve: 'X25519:P-256',
    warn: null
  })
  const bad = resolveTlsEcdhCurve('X25519;rm -rf /')
  assert.equal(bad.mode, 'auto')
  assert.equal(bad.ecdhCurve, null)
  assert.match(bad.warn, /invalid ORCA_TUNNEL_TLS_ECDH_CURVE/)
  assert.equal(resolveTlsEcdhCurve('   ').mode, 'auto')
  assert.equal(resolveTlsEcdhCurve('a'.repeat(200)).mode, 'auto')
  const unknown = resolveTlsEcdhCurve('invalidCurve')
  assert.equal(unknown.mode, 'auto')
  assert.equal(unknown.ecdhCurve, null)
  assert.match(unknown.warn, /OpenSSL rejected/)
})

test('loadBridgeConfig exposes ORCA_TUNNEL_TLS_ECDH_CURVE and warns on invalid values', () => {
  const classic = bridgeConfig(443, { ORCA_TUNNEL_TLS_ECDH_CURVE: 'classic' })
  assert.equal(classic.tlsEcdhCurveMode, 'classic')
  assert.equal(classic.tlsEcdhCurve, CLASSIC_TLS_ECDH_CURVE)
  assert.equal(classic.tlsEcdhCurveWarn, null)

  const auto = bridgeConfig(443)
  assert.equal(auto.tlsEcdhCurveMode, 'auto')
  assert.equal(auto.tlsEcdhCurve, null)

  const invalid = bridgeConfig(443, { ORCA_TUNNEL_TLS_ECDH_CURVE: 'bad curve!' })
  assert.equal(invalid.tlsEcdhCurveMode, 'auto')
  assert.match(invalid.tlsEcdhCurveWarn, /invalid ORCA_TUNNEL_TLS_ECDH_CURVE/)
})

/** Capture raw TLS ClientHello byte length from a local TCP peer. */
function captureClientHelloBytes(ecdhCurve) {
  return new Promise((resolve, reject) => {
    /** @type {net.Socket | null} */
    let client = null
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null
    const done = (err, bytes) => {
      if (timer) clearTimeout(timer)
      timer = null
      try {
        client?.destroy()
      } catch {
        /* ignore */
      }
      try {
        server.close()
      } catch {
        /* ignore */
      }
      if (err) reject(err)
      else resolve(bytes)
    }
    const server = net.createServer((sock) => {
      let buf = Buffer.alloc(0)
      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])
        if (buf.length < 5) return
        const recLen = buf.readUInt16BE(3)
        if (buf.length >= 5 + recLen) {
          sock.destroy()
          done(null, 5 + recLen)
        }
      })
      sock.on('error', () => {})
    })
    server.once('error', (err) => done(err))
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      client = tls.connect({
        host: '127.0.0.1',
        port,
        servername: 'localhost',
        rejectUnauthorized: false,
        ...(ecdhCurve ? { ecdhCurve } : {})
      })
      client.on('error', () => {})
      timer = setTimeout(() => done(new Error('ClientHello capture timeout')), 3000)
    })
  })
}

test('classic ecdhCurve shrinks ClientHello below 1000B and still negotiates TLSv1.3', async () => {
  const defaultBytes = await captureClientHelloBytes(undefined)
  const classicBytes = await captureClientHelloBytes(CLASSIC_TLS_ECDH_CURVE)
  assert.ok(classicBytes < 1000, `classic ClientHello expected <1000, got ${classicBytes}`)
  // Only assert default >> classic when this OpenSSL build ships a large (e.g. ML-KEM) hello.
  if (defaultBytes > 1400) {
    assert.ok(classicBytes < defaultBytes)
  }

  const fixtures = makeTlsFixtures()
  const server = tls.createServer({ key: fixtures.key, cert: fixtures.cert }, (sock) => {
    sock.end()
  })
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const port = server.address().port
    const clientProtocol = await new Promise((resolve, reject) => {
      const c = tls.connect({
        host: '127.0.0.1',
        port,
        servername: 'localhost',
        rejectUnauthorized: false,
        ecdhCurve: CLASSIC_TLS_ECDH_CURVE
      })
      c.once('secureConnect', () => {
        const proto = c.getProtocol()
        c.end()
        resolve(proto)
      })
      c.once('error', reject)
    })
    assert.equal(clientProtocol, 'TLSv1.3')
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(fixtures.dir, { recursive: true, force: true })
  }
})

/**
 * TCP proxy that blackholes TLS ClientHello payloads larger than maxHelloBytes
 * (simulates a PMTU blackhole) and forwards smaller hellos to a TLS relay peer.
 */
function createPmtuBlackholeProxy(t, upstreamPort, maxHelloBytes = 1400) {
  const seen = { large: 0, small: 0, forwarded: 0 }
  const server = net.createServer((client) => {
    let buf = Buffer.alloc(0)
    let decided = false
    let upstream = null
    client.on('error', () => {})
    client.on('data', (chunk) => {
      if (decided) {
        if (upstream && !upstream.destroyed) upstream.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])
      if (buf.length < 5) return
      const recLen = buf.readUInt16BE(3)
      if (buf.length < 5 + recLen) return
      decided = true
      const helloLen = 5 + recLen
      if (helloLen > maxHelloBytes) {
        seen.large++
        // Silent blackhole: keep TCP open, drop ClientHello (no forward).
        client.resume()
        return
      }
      seen.small++
      upstream = net.connect(upstreamPort, '127.0.0.1')
      upstream.on('error', () => killQuiet(client))
      client.on('error', () => killQuiet(upstream))
      upstream.on('data', (b) => {
        if (!client.destroyed) client.write(b)
      })
      client.on('close', () => killQuiet(upstream))
      upstream.on('close', () => killQuiet(client))
      upstream.write(buf)
      seen.forwarded++
    })
  })
  t.after(() => new Promise((r) => server.close(r)))
  return {
    seen,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      return server.address().port
    }
  }
}

function killQuiet(s) {
  try {
    s?.destroy?.()
  } catch {
    /* ignore */
  }
}

test('auto mode downgrades after 2 TLS handshake timeouts through a PMTU blackhole proxy', async (t) => {
  const logs = captureLogs(t)
  const defaultLen = await captureClientHelloBytes(undefined)
  const classicLen = await captureClientHelloBytes(CLASSIC_TLS_ECDH_CURVE)
  if (!(defaultLen > classicLen + 64)) {
    t.skip(`default ClientHello (${defaultLen}) not enough larger than classic (${classicLen}) to simulate PMTU`)
    return
  }
  const cutoff = Math.floor((defaultLen + classicLen) / 2)

  const fixtures = makeTlsFixtures()
  const peer = createTlsBridgePeer(fixtures)
  const tlsPort = await peer.listen()
  const proxy = createPmtuBlackholeProxy(t, tlsPort, cutoff)
  const proxyPort = await proxy.listen()

  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${proxyPort}`,
    ORCA_TUNNEL_SERVER_ID: 'pmtu-auto',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_TLS_ECDH_CURVE: 'auto',
    ORCA_TUNNEL_CONNECT_TIMEOUT_MS: '400'
  })
  assert.equal(cfg.tlsEcdhCurveMode, 'auto')
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal,
    tlsCa: fixtures.ca,
    connectTimeoutMs: 400,
    backoffBaseMs: 50,
    backoffMaxMs: 80,
    random: () => 0
  })

  try {
    await waitFor(
      () => logs.some((e) => e.includes('switching to classic curves')),
      'expected auto-downgrade after consecutive TLS timeouts'
    )
    await waitFor(() => peer.seen.sawToken, 'expected auth after classic curve ClientHello')
    await waitFor(
      () =>
        logs.some(
          (e) => e === `[orca-tunnel-bridge] info: authenticated as pmtu-auto`
        ),
      'expected exact authenticated-as log line'
    )
    assert.ok(
      logs.some((e) => e.includes('tls ecdh curve:') && e.includes('classic')),
      'expected separate tls ecdh curve info line'
    )
    assert.ok(proxy.seen.large >= 2, `expected >=2 blackholed large hellos, got ${proxy.seen.large}`)
    assert.ok(proxy.seen.small >= 1, 'expected at least one small (classic) ClientHello')
    assert.ok(logs.some((e) => e.includes('TLS handshake timeout')))
    assert.ok(logs.some((e) => e.endsWith('connect timeout')))
  } finally {
    ac.abort()
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    try {
      await Promise.race([
        p,
        new Promise((r) => {
          timer = setTimeout(r, 2000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
    await peer.close()
    rmSync(fixtures.dir, { recursive: true, force: true })
  }
})

test('TLS timeout then non-TLS failure does not auto-downgrade', async (t) => {
  const logs = captureLogs(t)
  // Attempt order: TLS stall → immediate destroy (non-TLS end, clears streak) → TLS stall.
  let accepts = 0
  const peer = await listenPeer(t, net.createServer((socket) => {
    accepts++
    if (accepts === 2) {
      socket.destroy()
      return
    }
    socket.resume()
  }))
  const cfg = bridgeConfig(peer.port, {
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '0',
    ORCA_TUNNEL_TLS_ECDH_CURVE: 'auto'
  })
  const stop = launchDaemon(t, cfg, {
    connectTimeoutMs: 180,
    backoffBaseMs: 40,
    backoffMaxMs: 60,
    random: () => 0
  })

  await waitFor(
    () => logs.filter((e) => e.includes('TLS handshake timeout')).length >= 1,
    'expected first TLS handshake timeout'
  )
  await waitFor(() => accepts >= 2, 'expected non-TLS second accept')
  await waitFor(
    () => logs.filter((e) => e.includes('TLS handshake timeout')).length >= 2,
    'expected another TLS timeout after streak reset'
  )
  assert.ok(logs.every((e) => !e.includes('switching to classic curves')))
  await stop()
})

test('invalidCurve env preflight warns and falls back to auto then authenticates', async (t) => {
  const logs = captureLogs(t)
  const fixtures = makeTlsFixtures()
  t.after(() => rmSync(fixtures.dir, { recursive: true, force: true }))
  const peer = createTlsBridgePeer(fixtures)
  const port = await peer.listen()
  t.after(() => peer.close())
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${port}`,
    ORCA_TUNNEL_SERVER_ID: 'curve-fallback',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_TLS_ECDH_CURVE: 'invalidCurve'
  })
  assert.equal(cfg.tlsEcdhCurveMode, 'auto')
  assert.equal(cfg.tlsEcdhCurve, null)
  assert.match(cfg.tlsEcdhCurveWarn, /OpenSSL rejected/)
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal,
    tlsCa: fixtures.ca,
    backoffBaseMs: 10_000
  })
  try {
    await waitFor(
      () => logs.some((e) => e.includes('OpenSSL rejected') || e.includes(cfg.tlsEcdhCurveWarn)),
      'expected OpenSSL preflight warn'
    )
    await waitFor(
      () => logs.some((e) => e === '[orca-tunnel-bridge] info: authenticated as curve-fallback'),
      'expected exact authenticated-as line after auto fallback'
    )
    assert.equal(peer.seen.sawToken, true)
  } finally {
    ac.abort()
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    try {
      await Promise.race([
        p,
        new Promise((r) => {
          timer = setTimeout(r, 2000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }
  }
})

test('TCP connect timeout does not trigger TLS curve auto-downgrade', async (t) => {
  const logs = captureLogs(t)
  // Simulate a TCP SYN blackhole: tls.connect returns a socket that never emits 'connect'.
  const { EventEmitter } = await import('node:events')
  t.mock.method(tls, 'connect', () => {
    const sock = new EventEmitter()
    sock.destroyed = false
    sock.readableEnded = false
    sock.writableEnded = false
    sock.readyState = 'opening'
    sock.setKeepAlive = () => sock
    sock.write = () => true
    sock.end = () => {
      sock.destroyed = true
    }
    sock.destroy = () => {
      sock.destroyed = true
      sock.emit('close')
    }
    sock.resume = () => sock
    sock.pause = () => sock
    sock.isPaused = () => false
    return sock
  })

  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: '192.0.2.1:443',
    ORCA_TUNNEL_SERVER_ID: 'tcp-phase',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_TLS_ECDH_CURVE: 'auto'
  })
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal,
    connectTimeoutMs: 200,
    backoffBaseMs: 10_000,
    backoffMaxMs: 10_000,
    random: () => 0
  })

  try {
    await waitFor(() => logs.some((e) => e.endsWith('connect timeout')), 'missing connect timeout')
    assert.ok(logs.some((e) => e.includes('TCP connect timeout')))
    assert.ok(logs.every((e) => !e.includes('switching to classic curves')))
    assert.ok(logs.every((e) => !e.includes('TLS handshake timeout')))
  } finally {
    ac.abort()
    await p
  }
})

test('staged timeout logs distinguish TLS vs WebSocket upgrade stalls', async (t) => {
  // TLS stall (wss, peer accepts TCP but never handshakes)
  {
    const logs = captureLogs(t)
    const peer = await listenPeer(t, net.createServer((socket) => {
      socket.resume()
    }))
    const cfg = bridgeConfig(peer.port, { ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '0' })
    launchDaemon(t, cfg, { connectTimeoutMs: 200, authTimeoutMs: 100 })
    await waitFor(() => logs.some((e) => e.endsWith('connect timeout')), 'tls stall connect timeout')
    assert.ok(logs.some((e) => e.includes('TLS handshake timeout')))
  }
  // WS upgrade stall (ws plaintext, peer accepts TCP but never upgrades)
  {
    const logs = captureLogs(t)
    const peer = await listenPeer(t, net.createServer((socket) => {
      socket.resume()
    }))
    const cfg = bridgeConfig(peer.port, { ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1' })
    launchDaemon(t, cfg, { connectTimeoutMs: 200, authTimeoutMs: 100 })
    await waitFor(() => logs.some((e) => e.endsWith('connect timeout')), 'ws stall connect timeout')
    assert.ok(logs.some((e) => e.includes('WebSocket upgrade timeout')))
    assert.ok(logs.every((e) => !e.includes('TLS handshake timeout')))
  }
})

test('classic mode keeps rejectUnauthorized and never sends token to untrusted peer', async (t) => {
  const fixtures = makeTlsFixtures()
  t.after(() => rmSync(fixtures.dir, { recursive: true, force: true }))
  const peer = createTlsBridgePeer(fixtures)
  const port = await peer.listen()
  t.after(() => peer.close())
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `127.0.0.1:${port}`,
    ORCA_TUNNEL_SERVER_ID: 'tls-classic-bad',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_TLS_ECDH_CURVE: 'classic'
  })
  assert.equal(cfg.tlsEcdhCurve, CLASSIC_TLS_ECDH_CURVE)
  const ac = new AbortController()
  const p = runBridgeDaemon(cfg, {
    WebSocketImpl: globalThis.WebSocket,
    signal: ac.signal
    // no tlsCa → untrusted
  })
  await delay(400)
  assert.equal(peer.seen.sawToken, false)
  ac.abort()
  await p
})

test('IPv6 [::1] loopback ws auth succeeds after stripping brackets for net.connect', async () => {
  let bridgeAuth = false
  const wss = new WebSocketServer({ host: '::1', port: 0 })
  await new Promise((resolve, reject) => {
    wss.once('listening', resolve)
    wss.once('error', reject)
  })
  wss.on('connection', (ws) => {
    ws.on('error', () => {})
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw))
        if (msg?.type === 'auth') {
          bridgeAuth = true
          ws.send(JSON.stringify({ type: 'auth_ok', heartbeatMs: 60_000 }))
        }
      } catch {
        /* ignore */
      }
    })
  })
  const port = wss.address().port
  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `[::1]:${port}`,
    ORCA_TUNNEL_SERVER_ID: 'ipv6-loop',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })
  assert.match(cfg.bridgeUrl, /^ws:\/\/\[::1\]:/)
  const dialErrors = []
  const originalConnect = net.connect
  net.connect = (...args) => {
    const s = originalConnect(...args)
    s.on('error', (e) => dialErrors.push({ host: args[1], code: e.code }))
    return s
  }
  try {
    const ac = new AbortController()
    const p = runBridgeDaemon(cfg, { signal: ac.signal })
    for (let i = 0; i < 40 && !bridgeAuth; i++) {
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(bridgeAuth, true)
    assert.equal(
      dialErrors.some((e) => e.code === 'ENOTFOUND' || String(e.host || '').includes('[')),
      false
    )
    ac.abort()
    await p
  } finally {
    net.connect = originalConnect
  }
  for (const ws of wss.clients) ws.terminate()
  await new Promise((r) => wss.close(r))
})
