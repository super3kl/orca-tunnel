import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from '../../server/node_modules/ws/wrapper.mjs'
import { createRelayServer } from '../../server/relay-server.mjs'
import {
  loadBridgeConfig,
  runBridgeDaemon,
  toUint8Array,
  toUint8ArraySync
} from './bridge-daemon.mjs'

after(() => {
  // Proxied native sockets / close-grace timers can keep the event loop alive.
  setImmediate(() => process.exit(0))
})

const TOKEN = 'bridge-daemon-token-012345'
const SERVER_ID = 'headless-1'
const DAEMON_PATH = fileURLToPath(new URL('./bridge-daemon.mjs', import.meta.url))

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
  assert.equal(meta.version, '0.3.0')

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

test('CLI child: SIGTERM exits 0; relay drop triggers reconnect', async () => {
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

  const env = {
    ...process.env,
    ORCA_TUNNEL_RELAY_HOST: `${addr.host}:${addr.port}`,
    ORCA_TUNNEL_SERVER_ID: 'cli-headless',
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: String(echo.port),
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  }

  const child = spawn(process.execPath, [DAEMON_PATH], {
    env,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (c) => {
    stderr += c.toString()
  })

  // Wait until authenticated
  for (let i = 0; i < 80; i++) {
    if (stderr.includes('authenticated as cli-headless')) break
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.match(stderr, /authenticated as cli-headless/)

  // Drop relay → child should attempt reconnect (not exit 13)
  await relay.close()
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(child.exitCode, null)
  assert.match(stderr, /reconnect in/)

  // SIGTERM → exit 0
  child.kill('SIGTERM')
  const code = await new Promise((resolve) => child.once('exit', resolve))
  assert.equal(code, 0)
  await echo.close()
})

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
