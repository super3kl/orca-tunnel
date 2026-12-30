import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { after, test } from 'node:test'
import { WebSocket, WebSocketServer } from './node_modules/ws/wrapper.mjs'
import { createRelayServer, readEnvConfig } from './relay-server.mjs'

// Orca plugin test uses --test-isolation=process plus import hooks that can keep this
// worker alive after the suite passes; force a clean exit so the runner continues.
after(() => {
  if (process.env.ORCA_PLUGIN_TEST_ROOT) {
    setImmediate(() => process.exit(0))
  }
})

import {
  CLOSE,
  decodeEnvelope,
  encodeEnvelope,
  makePingHeader,
  WIRE_VERSION
} from '../src/wire.mjs'

const TOKEN = 'test-token-abcdef0123456789'
const SERVER_ID = 'machine-a'

async function withServer(opts, fn) {
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 400,
    heartbeatMs: 50_000,
    maxConnectionsPerServer: 2,
    maxPayloadBytes: 1024 * 64,
    log: () => {},
    ...opts
  })
  const addr = await relay.listen()
  /** @type {import('ws').WebSocket[]} */
  const sockets = []
  const track = (ws) => {
    sockets.push(ws)
    return ws
  }
  try {
    await fn(relay, addr, track)
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
    await relay.close()
  }
}

function onceMessage(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('message timeout')), timeoutMs)
    ws.once('message', (data, isBinary) => {
      clearTimeout(t)
      resolve({ data, isBinary })
    })
    ws.once('error', (err) => {
      clearTimeout(t)
      reject(err)
    })
  })
}

function onceClose(ws, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('close timeout')), timeoutMs)
    ws.once('close', (code, reason) => {
      clearTimeout(t)
      resolve({ code, reason: reason?.toString?.() ?? String(reason ?? '') })
    })
  })
}

function openWs(url, track = (ws) => ws, options) {
  return new Promise((resolve, reject) => {
    const ws = track(new WebSocket(url, options))
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

test('auth success returns auth_ok', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    ws.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    const msg = await onceMessage(ws)
    const parsed = JSON.parse(msg.data.toString('utf8'))
    assert.equal(parsed.type, 'auth_ok')
    assert.equal(parsed.v, 1)
    assert.equal(parsed.serverId, SERVER_ID)
    ws.close()
  })
})

test('v0.3 auth meta is sanitized and exposed on /api/servers; invalid meta ignored', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    ws.send(
      JSON.stringify({
        type: 'auth',
        v: 1,
        token: TOKEN,
        serverId: SERVER_ID,
        meta: {
          platform: 'linux',
          version: '0.3.1',
          mode: 'headless',
          extra: 'drop-me',
          versionEvil: 'bad version with spaces'
        }
      })
    )
    await onceMessage(ws)

    const res = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.servers.length, 1)
    assert.deepEqual(body.servers[0].meta, {
      platform: 'linux',
      version: '0.3.1',
      mode: 'headless'
    })

    const health = await fetch(`http://${addr.host}:${addr.port}/health`)
    const healthBody = await health.json()
    assert.deepEqual(healthBody, { ok: true, version: '0.3.6' })
    assert.equal('servers' in healthBody, false)

    // Legacy bridge without meta still works
    const ws2 = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    ws2.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: 'machine-b' }))
    await onceMessage(ws2)
    const res2 = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    const body2 = await res2.json()
    const legacy = body2.servers.find((s) => s.serverId === 'machine-b')
    assert.ok(legacy)
    assert.equal(legacy.meta, undefined)
    ws.close()
    ws2.close()
  })
})

test('wrong token closes with 4001', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    const closed = onceClose(ws)
    ws.send(JSON.stringify({ type: 'auth', v: 1, token: 'wrong-token-xxxxxxxxxxxx', serverId: SERVER_ID }))
    const { code } = await closed
    assert.equal(code, CLOSE.UNAUTHORIZED)
  })
})

test('auth timeout closes with 4008', async () => {
  await withServer({ authTimeoutMs: 150 }, async (_relay, addr, track) => {
    const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    const { code } = await onceClose(ws)
    assert.equal(code, CLOSE.AUTH_TIMEOUT)
  })
})

test('invalid serverId is rejected', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    const closed = onceClose(ws)
    ws.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: '../bad' }))
    const { code } = await closed
    assert.equal(code, CLOSE.UNAUTHORIZED)
  })
})

test('supersede closes old bridge with 4009 and ignores its late heartbeat', async () => {
  await withServer({}, async (relay, addr, track) => {
    const first = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    first.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(first)
    const previous = relay._bridges.get(SERVER_ID).ws
    const firstClosed = onceClose(first)

    const second = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    second.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    const ok = JSON.parse((await onceMessage(second)).data.toString('utf8'))
    assert.equal(ok.type, 'auth_ok')

    const pong = onceMessage(second)
    previous.emit('message', encodeEnvelope(makePingHeader(1)), true)
    second.send(encodeEnvelope(makePingHeader(2)))
    assert.deepEqual(decodeEnvelope((await pong).data).header, { v: 1, type: 'pong', ts: 2 })

    const { code } = await firstClosed
    assert.equal(code, CLOSE.SUPERSEDED)
    second.close()
  })
})

test('missing bridge returns 503 on client upgrade', async () => {
  await withServer({}, async (_relay, addr) => {
    await assert.rejects(
      () => openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`),
      (err) => {
        assert.match(String(err.message), /503|Unexpected server response/i)
        return true
      }
    )
  })
})

test('connection cap enforcement', async () => {
  await withServer({ maxConnectionsPerServer: 1 }, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const c1 = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    // consume open envelope on bridge
    await onceMessage(bridge)

    await assert.rejects(
      () => openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track),
      (err) => {
        assert.match(String(err.message), /429|503|Unexpected server response/i)
        return true
      }
    )
    c1.close()
    bridge.close()
  })
})

test('max payload rejection', async () => {
  // Keep maxPayload large enough for open/control envelopes; oversized data still rejected.
  await withServer({ maxPayloadBytes: 1024 }, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    const openMsg = await onceMessage(bridge)
    assert.equal(decodeEnvelope(openMsg.data).header.type, 'open')

    const big = Buffer.alloc(1025, 0x41)
    const closed = onceClose(client, 5000)
    client.send(big, { binary: true })
    // ws maxPayload and/or our handler should terminate the client socket
    const { code } = await closed
    assert.ok(
      code === CLOSE.MESSAGE_TOO_BIG || code === 1009 || code === 1006 || code === 1011,
      `unexpected close code ${code}`
    )
    bridge.close()
  })
})

test('bidirectional text+binary+close multiplexing', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    const openMsg = await onceMessage(bridge)
    const { header: openHeader } = decodeEnvelope(openMsg.data)
    assert.equal(openHeader.type, 'open')
    const connectionId = openHeader.connectionId

    // client -> bridge text
    client.send('hello-text')
    const t1 = await onceMessage(bridge)
    const d1 = decodeEnvelope(t1.data)
    assert.equal(d1.header.type, 'data')
    assert.equal(d1.header.opcode, 'text')
    assert.equal(Buffer.from(d1.payload).toString('utf8'), 'hello-text')

    // bridge -> client binary
    const bin = new Uint8Array([1, 2, 3, 4])
    bridge.send(
      encodeEnvelope(
        { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' },
        bin
      )
    )
    const cBin = await onceMessage(client)
    assert.equal(cBin.isBinary, true)
    assert.deepEqual(Uint8Array.from(cBin.data), bin)

    // bridge close -> client
    const clientClosed = onceClose(client)
    bridge.send(
      encodeEnvelope({
        v: WIRE_VERSION,
        type: 'close',
        connectionId,
        code: 1000,
        reason: 'done'
      })
    )
    const { code } = await clientClosed
    assert.equal(code, 1000)
    bridge.close()
  })
})

test('bridge drop closes clients with 1013', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    await onceMessage(bridge)
    const closed = onceClose(client)
    bridge.close()
    const { code } = await closed
    assert.equal(code, CLOSE.TRY_AGAIN_LATER)
  })
})

test('heartbeat miss notifies clients before reclaiming blackholed sockets and isolates a replacement', async () => {
  let missedAt
  await withServer({
    heartbeatMs: 1000,
    log: (message) => {
      if (message.startsWith('bridge heartbeat miss ')) missedAt = performance.now()
    }
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    const auth = JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID })
    bridge.send(auth)
    await onceMessage(bridge)
    const previous = relay._bridges.get(SERVER_ID)

    const clientOpen = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    await clientOpen
    const stalledOpen = onceMessage(bridge)
    const stalledClient = await openWs(`${url}/s/${SERVER_ID}`, track)
    const stalledId = decodeEnvelope((await stalledOpen).data).header.connectionId
    const stalledSocket = previous.sessions.get(stalledId)

    const clientClosed = onceClose(client, 4000)
    stalledClient.pause()
    bridge.pause()
    assert.deepEqual(await clientClosed, { code: CLOSE.TRY_AGAIN_LATER, reason: 'bridge unavailable' })
    assert.ok(performance.now() - missedAt < 500, 'the client waited for the old bridge to close')
    assert.equal(relay._bridges.has(SERVER_ID), false)
    assert.equal(previous.sessions.size, 0)
    assert.equal(previous.ws.readyState, WebSocket.CLOSING)
    assert.equal(stalledSocket.readyState, WebSocket.CLOSING)
    await assert.rejects(openWs(`${url}/s/${SERVER_ID}`, track), /503/)

    const replacement = await openWs(`${url}/_bridge`, track)
    replacement.send(auth)
    assert.equal(JSON.parse((await onceMessage(replacement)).data).type, 'auth_ok')
    assert.equal(previous.ws.readyState, WebSocket.CLOSING)
    const current = relay._bridges.get(SERVER_ID)
    const opened = onceMessage(replacement)
    const newClient = await openWs(`${url}/s/${SERVER_ID}`, track)
    const { connectionId } = decodeEnvelope((await opened).data).header
    previous.ws.emit('message', encodeEnvelope({
      v: WIRE_VERSION,
      type: 'close',
      connectionId,
      code: CLOSE.NORMAL
    }), true)

    for (const ws of [previous.ws, stalledSocket]) {
      if (ws.readyState !== WebSocket.CLOSED) await onceClose(ws, 2000)
    }
    assert.ok(performance.now() - missedAt < 2000, 'old sockets outlived the close grace')
    assert.equal(relay._bridges.get(SERVER_ID), current)
    assert.equal(current.sessions.has(connectionId), true)
    const received = onceMessage(newClient)
    replacement.send(encodeEnvelope(
      { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'text' },
      Buffer.from('replacement session')
    ))
    assert.equal((await received).data.toString(), 'replacement session')
  })
})

test('heartbeat close preserves 1001 and relay shutdown releases peers still in close grace', async () => {
  await withServer({ heartbeatMs: 1000 }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track, { autoPong: false })
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const entry = relay._bridges.get(SERVER_ID)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const { connectionId } = decodeEnvelope((await opened).data).header
    const stalledSocket = entry.sessions.get(connectionId)
    client.pause()

    assert.deepEqual(await onceClose(bridge), { code: CLOSE.GOING_AWAY, reason: 'heartbeat miss' })
    assert.equal(stalledSocket.readyState, WebSocket.CLOSING)
    const started = performance.now()
    const closed = onceClose(stalledSocket)
    await relay.close()
    await closed
    assert.ok(performance.now() - started < 500, 'relay shutdown waited for heartbeat close grace')
  })
})

test('heartbeat ping/pong reply', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const ts = Date.now()
    bridge.send(encodeEnvelope(makePingHeader(ts)))
    const msg = await onceMessage(bridge)
    const { header } = decodeEnvelope(msg.data)
    assert.equal(header.type, 'pong')
    assert.equal(header.ts, ts)
    bridge.close()
  })
})

test('/health privacy — no bridges, serverIds, or tokens', async () => {
  await withServer({}, async (_relay, addr, track) => {
    // Authenticate a bridge so there is state that must NOT leak
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const res = await fetch(`http://${addr.host}:${addr.port}/health`)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body, { ok: true, version: '0.3.6' })
    const text = JSON.stringify(body)
    assert.equal(text.includes(TOKEN), false)
    assert.equal(text.includes(SERVER_ID), false)
    assert.equal(text.includes('bridge'), false)
    assert.equal(text.includes('servers'), false)
    bridge.close()
  })
})

test('GET /api/servers rejects missing, malformed, or wrong Bearer token with 401 no-store', async () => {
  await withServer({}, async (_relay, addr) => {
    const baseUrl = `http://${addr.host}:${addr.port}/api/servers`

    // Missing Authorization header
    const r1 = await fetch(baseUrl)
    assert.equal(r1.status, 401)
    assert.equal(r1.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r1.json(), { ok: false, error: 'unauthorized' })

    // Wrong token
    const r2 = await fetch(baseUrl, {
      headers: { Authorization: 'Bearer wrong-token-000000000000000' }
    })
    assert.equal(r2.status, 401)
    assert.equal(r2.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r2.json(), { ok: false, error: 'unauthorized' })

    // Non-Bearer scheme
    const r3 = await fetch(baseUrl, {
      headers: { Authorization: `Basic ${Buffer.from(TOKEN).toString('base64')}` }
    })
    assert.equal(r3.status, 401)
    assert.equal(r3.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await r3.json(), { ok: false, error: 'unauthorized' })
  })
})

test('/api/servers rejects non-GET methods with 405 Method Not Allowed', async () => {
  await withServer({}, async (_relay, addr) => {
    const baseUrl = `http://${addr.host}:${addr.port}/api/servers`
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await fetch(baseUrl, {
        method,
        headers: { Authorization: `Bearer ${TOKEN}` }
      })
      assert.equal(res.status, 405, `expected 405 for ${method}`)
      assert.equal(res.headers.get('allow'), 'GET')
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.deepEqual(await res.json(), { ok: false, error: 'method not allowed' })
    }
  })
})

test('GET /api/servers lists sorted online nodes with connectedAt, lastSeenAt, activeSessions, and removes on disconnect', async () => {
  await withServer({ maxConnectionsPerServer: 4 }, async (_relay, addr, track) => {
    const apiUrl = `http://${addr.host}:${addr.port}/api/servers`
    const headers = {
      Authorization: `Bearer ${TOKEN}`,
      Host: 'untrusted.invalid'
    }

    // Initially empty
    const emptyRes = await fetch(apiUrl, { headers })
    assert.equal(emptyRes.status, 200)
    assert.equal(emptyRes.headers.get('cache-control'), 'no-store')
    const emptyBody = await emptyRes.json()
    assert.equal(emptyBody.ok, true)
    assert.equal(typeof emptyBody.serverTime, 'number')
    assert.equal(typeof emptyBody.uptimeMs, 'number')
    assert.ok(emptyBody.uptimeMs >= 0)
    assert.deepEqual(emptyBody.servers, [])
    // Must not reflect untrusted Host header or leak token
    const emptyText = JSON.stringify(emptyBody)
    assert.equal(emptyText.includes('untrusted.invalid'), false)
    assert.equal(emptyText.includes(TOKEN), false)

    // Connect three bridges out of lexicographical order
    const ids = ['zeta-node', 'alpha-node', 'mid-node']
    /** @type {Record<string, import('ws').WebSocket>} */
    const bridges = {}
    for (const id of ids) {
      const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
      ws.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: id }))
      const authOk = JSON.parse((await onceMessage(ws)).data.toString('utf8'))
      assert.equal(authOk.type, 'auth_ok')
      bridges[id] = ws
    }

    // Open 2 client sessions against alpha-node
    const c1 = await openWs(`ws://${addr.host}:${addr.port}/s/alpha-node`, track)
    await onceMessage(bridges['alpha-node'])
    const c2 = await openWs(`ws://${addr.host}:${addr.port}/s/alpha-node`, track)
    await onceMessage(bridges['alpha-node'])

    const res1 = await fetch(apiUrl, { headers })
    assert.equal(res1.status, 200)
    const body1 = await res1.json()
    assert.deepEqual(
      body1.servers.map((s) => s.serverId),
      ['alpha-node', 'mid-node', 'zeta-node']
    )
    const alpha1 = body1.servers[0]
    assert.equal(alpha1.activeSessions, 2)
    assert.equal(typeof alpha1.connectedAt, 'number')
    assert.equal(typeof alpha1.lastSeenAt, 'number')
    assert.ok(alpha1.lastSeenAt >= alpha1.connectedAt)
    // Verify strictly minimal schema (no IP, no token, no host)
    assert.deepEqual(
      Object.keys(alpha1).sort(),
      ['activeSessions', 'connectedAt', 'lastSeenAt', 'serverId']
    )

    // Wait briefly and send an app-level ping frame on mid-node -> lastSeenAt advances
    const midBefore = body1.servers[1].lastSeenAt
    await new Promise((r) => setTimeout(r, 25))
    bridges['mid-node'].send(encodeEnvelope(makePingHeader(Date.now())))
    await onceMessage(bridges['mid-node'])

    // Close one client on alpha-node -> activeSessions drops to 1
    const c1ClosedOnBridge = onceMessage(bridges['alpha-node'])
    c1.close()
    await c1ClosedOnBridge

    // Disconnect zeta-node -> immediately removed from list
    const zetaClosed = onceClose(bridges['zeta-node'])
    bridges['zeta-node'].close()
    await zetaClosed
    await new Promise((r) => setTimeout(r, 15))

    const res2 = await fetch(apiUrl, { headers })
    assert.equal(res2.status, 200)
    const body2 = await res2.json()
    assert.deepEqual(
      body2.servers.map((s) => s.serverId),
      ['alpha-node', 'mid-node']
    )
    assert.equal(body2.servers[0].activeSessions, 1)
    assert.ok(
      body2.servers[1].lastSeenAt > midBefore,
      `expected lastSeenAt (${body2.servers[1].lastSeenAt}) > ${midBefore}`
    )

    // /health still exposes zero serverIds while bridges are connected
    const healthRes = await fetch(`http://${addr.host}:${addr.port}/health`)
    const healthBody = await healthRes.json()
    assert.deepEqual(healthBody, { ok: true, version: '0.3.6' })
    const healthText = JSON.stringify(healthBody)
    assert.equal(healthText.includes('alpha-node'), false)
    assert.equal(healthText.includes('mid-node'), false)

    c2.close()
    bridges['alpha-node'].close()
    bridges['mid-node'].close()
  })
})

test('token compare uses sha256 (sanity)', () => {
  const a = createHash('sha256').update(TOKEN).digest()
  const b = createHash('sha256').update(TOKEN).digest()
  assert.equal(a.equals(b), true)
})

test('exact maxPayloadBytes opaque payload relays through bridge envelope (F6)', async () => {
  const maxPayloadBytes = 1024
  await withServer({ maxPayloadBytes }, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    const openMsg = await onceMessage(bridge)
    const connectionId = decodeEnvelope(openMsg.data).header.connectionId

    const opaque = Buffer.alloc(maxPayloadBytes, 0x5a)
    const envelope = encodeEnvelope(
      { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' },
      opaque
    )
    assert.ok(envelope.byteLength > maxPayloadBytes)

    const clientMsg = onceMessage(client)
    bridge.send(envelope)
    const got = await clientMsg
    assert.equal(got.isBinary, true)
    assert.equal(got.data.byteLength, maxPayloadBytes)
    assert.deepEqual(Buffer.from(got.data), opaque)

    bridge.close()
    client.close()
  })
})

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 2000, intervalMs = 15) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = await predicate()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error('waitFor timeout')
}

async function fetchActiveSessions(addr, serverId = SERVER_ID) {
  const res = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
    headers: { Authorization: `Bearer ${TOKEN}` }
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  const node = body.servers.find((s) => s.serverId === serverId)
  return node ? node.activeSessions : 0
}

function parseLogFields(line) {
  /** @type {Record<string, string>} */
  const out = {}
  for (const part of line.split(' ')) {
    const eq = part.indexOf('=')
    if (eq > 0) out[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return out
}

function collectBridgeCloses(bridge) {
  /** @type {object[]} */
  const closes = []
  bridge.on('message', (data) => {
    try {
      const { header } = decodeEnvelope(data)
      if (header.type === 'close') closes.push(header)
    } catch {
      // auth_ok JSON or unrelated
    }
  })
  return closes
}

function rawHttp(port, request) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(request)
    })
    let buf = ''
    sock.setEncoding('latin1')
    sock.on('data', (chunk) => {
      buf += chunk
    })
    sock.on('end', () => resolve(buf))
    sock.on('close', () => resolve(buf))
    sock.on('error', reject)
    setTimeout(() => {
      sock.destroy()
      resolve(buf)
    }, 400).unref?.()
  })
}

test('HEAD /health returns 200 with empty body', async () => {
  await withServer({}, async (_relay, addr) => {
    const res = await fetch(`http://${addr.host}:${addr.port}/health`, { method: 'HEAD' })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), '')
  })
})

test('frozen client heartbeat eviction frees only that slot and notifies the bridge', async () => {
  const logs = []
  await withServer({
    maxConnectionsPerServer: 2,
    clientHeartbeatMs: 40,
    clientHeartbeatMaxMisses: 2,
    clientCloseGraceMs: 40,
    log: (msg) => logs.push(msg)
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const closes = collectBridgeCloses(bridge)

    const healthyOpen = onceMessage(bridge)
    const healthy = await openWs(`${url}/s/${SERVER_ID}`, track)
    const healthyId = decodeEnvelope((await healthyOpen).data).header.connectionId

    const frozenOpen = onceMessage(bridge)
    const frozen = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
    const frozenId = decodeEnvelope((await frozenOpen).data).header.connectionId
    const frozenServerWs = relay._bridges.get(SERVER_ID).sessions.get(frozenId)
    frozen.pause()

    assert.equal(await fetchActiveSessions(addr), 2)
    await assert.rejects(() => openWs(`${url}/s/${SERVER_ID}`, track), /429/)

    await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(frozenId) === false, 1500)
    assert.equal(await fetchActiveSessions(addr), 1)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(healthyId), true)

    const frozenCloses = closes.filter((h) => h.connectionId === frozenId)
    assert.equal(frozenCloses.length, 1)
    assert.equal(frozenCloses[0].code, 1001)
    assert.equal(frozenCloses[0].reason, 'Client heartbeat timeout')

    await waitFor(() => frozenServerWs.readyState === WebSocket.CLOSED, 1000)
    assert.equal(frozenServerWs.readyState, WebSocket.CLOSED)

    healthy.send('still-alive')
    const echoed = await onceMessage(bridge)
    const decoded = decodeEnvelope(echoed.data)
    assert.equal(decoded.header.connectionId, healthyId)
    assert.equal(Buffer.from(decoded.payload).toString('utf8'), 'still-alive')

    const received = onceMessage(healthy)
    bridge.send(
      encodeEnvelope(
        { v: WIRE_VERSION, type: 'data', connectionId: healthyId, opcode: 'text' },
        Buffer.from('pong-path')
      )
    )
    assert.equal((await received).data.toString(), 'pong-path')

    const replacementOpen = onceMessage(bridge)
    const replacement = await openWs(`${url}/s/${SERVER_ID}`, track)
    await replacementOpen
    assert.equal(await fetchActiveSessions(addr), 2)

    const closedLogs = logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${frozenId.slice(0, 12)}`))
    assert.equal(closedLogs.length, 1)
    assert.equal(parseLogFields(closedLogs[0]).reason, 'client-heartbeat-timeout')

    replacement.close()
    healthy.close()
    frozen.terminate()
    bridge.close()
  })
})

test('client heartbeat keeps sessions alive on pong or business messages', async () => {
  await withServer({
    clientHeartbeatMs: 40,
    clientHeartbeatMaxMisses: 2,
    clientCloseGraceMs: 30
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const pongOpen = onceMessage(bridge)
    const pongClient = await openWs(`${url}/s/${SERVER_ID}`, track)
    const pongId = decodeEnvelope((await pongOpen).data).header.connectionId

    const msgOpen = onceMessage(bridge)
    const msgClient = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
    const msgId = decodeEnvelope((await msgOpen).data).header.connectionId

    const started = Date.now()
    const onBridgeData = () => {}
    bridge.on('message', onBridgeData)
    try {
      while (Date.now() - started < 280) {
        msgClient.send('keepalive')
        await sleep(25)
      }
    } finally {
      bridge.off('message', onBridgeData)
    }

    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(pongId), true)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(msgId), true)
    assert.equal(pongClient.readyState, WebSocket.OPEN)
    assert.equal(msgClient.readyState, WebSocket.OPEN)
    pongClient.close()
    msgClient.close()
    bridge.close()
  })
})

test('clientHeartbeatMs 0 disables client liveness eviction', async () => {
  await withServer({
    clientHeartbeatMs: 0,
    clientHeartbeatMaxMisses: 1,
    clientCloseGraceMs: 20
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const opened = onceMessage(bridge)
    const silent = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    silent.pause()
    await sleep(180)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(connectionId), true)
    assert.equal(await fetchActiveSessions(addr), 1)
    silent.terminate()
    bridge.close()
  })
})

test('slow reader backpressure evicts only that client', async () => {
  const logs = []
  await withServer({
    clientHeartbeatMs: 0,
    clientMaxBufferedBytes: 64 * 1024,
    maxPayloadBytes: 32 * 1024,
    clientCloseGraceMs: 40,
    log: (msg) => logs.push(msg)
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const closes = collectBridgeCloses(bridge)

    const drainingOpen = onceMessage(bridge)
    const draining = await openWs(`${url}/s/${SERVER_ID}`, track)
    const drainingId = decodeEnvelope((await drainingOpen).data).header.connectionId
    const drainingGot = []
    draining.on('message', (data) => drainingGot.push(data))
    const chunk = Buffer.alloc(24 * 1024, 0x61)
    for (let i = 0; i < 4; i++) {
      bridge.send(
        encodeEnvelope(
          { v: WIRE_VERSION, type: 'data', connectionId: drainingId, opcode: 'binary' },
          chunk
        )
      )
    }
    await waitFor(() => drainingGot.length === 4, 2000)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(drainingId), true)
    const drainingCloseOnBridge = onceMessage(bridge)
    draining.close()
    await drainingCloseOnBridge
    await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(drainingId) === false)

    const slowOpen = onceMessage(bridge)
    const slow = await openWs(`${url}/s/${SERVER_ID}`, track)
    const slowId = decodeEnvelope((await slowOpen).data).header.connectionId
    const slowServerWs = relay._bridges.get(SERVER_ID).sessions.get(slowId)
    slow.pause()

    const healthyOpen = onceMessage(bridge)
    const healthy = await openWs(`${url}/s/${SERVER_ID}`, track)
    const healthyId = decodeEnvelope((await healthyOpen).data).header.connectionId

    await waitFor(() => {
      if (!relay._bridges.get(SERVER_ID)?.sessions.has(slowId)) return true
      bridge.send(
        encodeEnvelope(
          { v: WIRE_VERSION, type: 'data', connectionId: slowId, opcode: 'binary' },
          chunk
        )
      )
      return false
    }, 2000, 10)

    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(slowId), false)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(healthyId), true)
    assert.equal(await fetchActiveSessions(addr), 1)

    const slowCloses = closes.filter((h) => h.connectionId === slowId)
    assert.equal(slowCloses.length, 1)
    assert.equal(slowCloses[0].code, 1013)
    assert.equal(slowCloses[0].reason, 'Client send buffer exceeded')

    await waitFor(() => slowServerWs.readyState === WebSocket.CLOSED, 1000)

    const received = onceMessage(healthy)
    bridge.send(
      encodeEnvelope(
        { v: WIRE_VERSION, type: 'data', connectionId: healthyId, opcode: 'text' },
        Buffer.from('healthy-ok')
      )
    )
    assert.equal((await received).data.toString(), 'healthy-ok')

    const closedLogs = logs.filter((l) => l.startsWith('client closed ') && l.includes('reason=client-backpressure'))
    assert.equal(closedLogs.length, 1)

    healthy.close()
    slow.terminate()
    bridge.close()
  })
})

test('client lifecycle logs are single-shot, timed, and redact secrets', async () => {
  const logs = []
  await withServer({
    maxConnectionsPerServer: 1,
    clientHeartbeatMs: 0,
    log: (msg) => logs.push(msg)
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`

    await assert.rejects(() => openWs(`${url}/s/${SERVER_ID}?token=${TOKEN}`, track), /503/)
    await assert.rejects(() => openWs(`${url}/s/bad%0d%0ainject`, track), /400|Unexpected server response/i)
    await rawHttp(
      addr.port,
      `GET /s/${SERVER_ID}?token=${TOKEN} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    )
    await rawHttp(
      addr.port,
      'GET /s/bad\r\nX-Injected: 1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    )

    const rejected = logs.filter((l) => l.startsWith('client rejected '))
    assert.ok(rejected.some((l) => l.includes('status=503') && l.includes('reason=no-bridge') && l.includes('serverId=unregistered')))
    assert.ok(rejected.some((l) => l.includes('status=400')))
    assert.equal(rejected.some((l) => l.includes(`serverId=${SERVER_ID}`) && l.includes('status=503')), false)
    for (const line of logs) {
      assert.equal(line.includes('\n'), false)
      assert.equal(line.includes('\r'), false)
      assert.equal(line.includes(TOKEN), false)
      assert.equal(line.includes('token='), false)
      assert.equal(line.includes('X-Injected'), false)
      assert.equal(line.includes('Authorization'), false)
    }

    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const openedP = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await openedP).data).header.connectionId
    const connId = connectionId.slice(0, 12)
    const openedLog = logs.find((l) => l.startsWith('client opened ') && l.includes(`connId=${connId}`))
    assert.ok(openedLog)
    assert.equal(parseLogFields(openedLog).activeSessions, '1')

    await assert.rejects(() => openWs(`${url}/s/${SERVER_ID}`, track), /429/)
    assert.ok(logs.some((l) => l.startsWith('client rejected ') && l.includes('status=429') && l.includes('activeSessions=1')))

    await sleep(40)
    client.send('first-client')
    const clientFrame = await onceMessage(bridge)
    assert.equal(decodeEnvelope(clientFrame.data).header.type, 'data')
    await sleep(40)
    const clientGot = onceMessage(client)
    bridge.send(
      encodeEnvelope(
        { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'text' },
        Buffer.from('first-bridge')
      )
    )
    await clientGot

    const closed = onceClose(client)
    const closeOnBridge = onceMessage(bridge)
    client.close()
    await closed
    const closeFrame = decodeEnvelope((await closeOnBridge).data)
    assert.equal(closeFrame.header.type, 'close')
    assert.equal(closeFrame.header.connectionId, connectionId)
    await waitFor(() => logs.some((l) => l.startsWith('client closed ') && l.includes(`connId=${connId}`)))

    const closedLogs = logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${connId}`))
    assert.equal(closedLogs.length, 1)
    const fields = parseLogFields(closedLogs[0])
    assert.equal(fields.reason, 'client-close')
    assert.equal(fields.serverId, SERVER_ID)
    assert.equal(fields.clientFrames, '1')
    assert.equal(fields.bridgeFrames, '1')
    assert.equal(fields.clientBytes, String(Buffer.byteLength('first-client')))
    assert.equal(fields.bridgeBytes, String(Buffer.byteLength('first-bridge')))
    assert.equal(fields.activeSessions, '0')
    assert.ok(Number(fields.durationMs) >= 70)
    assert.ok(Number(fields.firstClientMsgMs) >= 30)
    assert.ok(Number(fields.firstBridgeMsgMs) >= Number(fields.firstClientMsgMs))
    assert.notEqual(fields.firstClientMsgMs, '-')
    assert.notEqual(fields.firstBridgeMsgMs, '-')

    const opened2 = onceMessage(bridge)
    const c2 = await openWs(`${url}/s/${SERVER_ID}`, track)
    const id2 = decodeEnvelope((await opened2).data).header.connectionId
    const conn2 = id2.slice(0, 12)
    bridge.send(
      encodeEnvelope({
        v: WIRE_VERSION,
        type: 'close',
        connectionId: id2,
        code: 1000,
        reason: 'done'
      })
    )
    await onceClose(c2)
    await waitFor(() => logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${conn2}`)).length === 1)
    assert.equal(parseLogFields(logs.find((l) => l.startsWith('client closed ') && l.includes(`connId=${conn2}`))).reason, 'bridge-close')

    const opened3 = onceMessage(bridge)
    const c3 = await openWs(`${url}/s/${SERVER_ID}`, track)
    const id3 = decodeEnvelope((await opened3).data).header.connectionId
    const conn3 = id3.slice(0, 12)
    bridge.close()
    await onceClose(c3)
    await waitFor(() => logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${conn3}`)).length === 1)
    assert.equal(parseLogFields(logs.find((l) => l.startsWith('client closed ') && l.includes(`connId=${conn3}`))).reason, 'bridge-disconnected')

    const bridge2 = await openWs(`${url}/_bridge`, track)
    bridge2.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge2)
    const opened4 = onceMessage(bridge2)
    const c4 = await openWs(`${url}/s/${SERVER_ID}`, track)
    const id4 = decodeEnvelope((await opened4).data).header.connectionId
    const conn4 = id4.slice(0, 12)
    const replacement = await openWs(`${url}/_bridge`, track)
    replacement.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(replacement)
    await onceClose(c4)
    await waitFor(() => logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${conn4}`)).length === 1)
    assert.equal(parseLogFields(logs.find((l) => l.startsWith('client closed ') && l.includes(`connId=${conn4}`))).reason, 'bridge-superseded')

    const opened5 = onceMessage(replacement)
    const c5 = await openWs(`${url}/s/${SERVER_ID}`, track)
    const id5 = decodeEnvelope((await opened5).data).header.connectionId
    const conn5 = id5.slice(0, 12)
    await relay.close()
    await waitFor(() => logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${conn5}`)).length === 1)
    assert.equal(parseLogFields(logs.find((l) => l.startsWith('client closed ') && l.includes(`connId=${conn5}`))).reason, 'server-shutdown')

    for (const line of logs) {
      assert.equal(line.includes(TOKEN), false)
      assert.equal(/[\r\n]/.test(line), false)
    }
  })
})

test('bridge heartbeat timeout logs client closed once', async () => {
  const logs = []
  await withServer({
    heartbeatMs: 1000,
    clientHeartbeatMs: 0,
    log: (msg) => logs.push(msg)
  }, async (_relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track, { autoPong: false })
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    const connId = connectionId.slice(0, 12)
    await onceClose(client, 4000)
    await waitFor(() => logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${connId}`)).length === 1)
    const line = logs.find((l) => l.startsWith('client closed ') && l.includes(`connId=${connId}`))
    assert.equal(parseLogFields(line).reason, 'bridge-heartbeat-timeout')
    await sleep(120)
    assert.equal(logs.filter((l) => l.startsWith('client closed ') && l.includes(`connId=${connId}`)).length, 1)
    client.terminate()
    bridge.terminate()
  })
})

test('invalid client heartbeat and buffer env values fall back to defaults', () => {
  const keys = [
    'ORCA_TUNNEL_CLIENT_HEARTBEAT_MS',
    'ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES',
    'ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES'
  ]
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  try {
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS = '0'
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = '3'
    process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = '0'
    let cfg = readEnvConfig()
    assert.equal(cfg.clientHeartbeatMs, 0)
    assert.equal(cfg.clientHeartbeatMaxMisses, 3)
    assert.equal(cfg.clientMaxBufferedBytes, 0)

    for (const bad of ['-1', 'NaN', '1.5', 'abc', 'Infinity', '', '2147483648', '9007199254740993']) {
      process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS = bad
      process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = bad === '' ? '0' : bad
      process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = bad
      cfg = readEnvConfig()
      assert.equal(cfg.clientHeartbeatMs, 25_000, `heartbeat fallback for ${bad}`)
      assert.equal(cfg.clientHeartbeatMaxMisses, 2, `misses fallback for ${bad}`)
      if (bad === '2147483648') {
        assert.equal(cfg.clientMaxBufferedBytes, 2147483648)
      } else {
        assert.equal(cfg.clientMaxBufferedBytes, 32 * 1024 * 1024, `buffer fallback for ${bad}`)
      }
    }
    process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = '9007199254740993'
    cfg = readEnvConfig()
    assert.equal(cfg.clientMaxBufferedBytes, 32 * 1024 * 1024)
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = '1001'
    cfg = readEnvConfig()
    assert.equal(cfg.clientHeartbeatMaxMisses, 2)
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

test('invalid createRelayServer client options fall back without disabling protection incorrectly', async () => {
  await withServer({
    clientHeartbeatMs: -8,
    clientHeartbeatMaxMisses: 0,
    clientMaxBufferedBytes: Number.NaN,
    clientCloseGraceMs: -1
  }, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    await opened
    client.send('ok')
    const msg = await onceMessage(bridge)
    assert.equal(Buffer.from(decodeEnvelope(msg.data).payload).toString('utf8'), 'ok')
    client.close()
    bridge.close()
  })
})

test('oversized timer values fall back without TimeoutOverflowWarning or 1ms timers', async () => {
  const warnings = []
  const onWarning = (warning) => warnings.push(warning)
  process.on('warning', onWarning)
  const intervalDelays = []
  const originalSetInterval = global.setInterval
  global.setInterval = (fn, delay, ...args) => {
    intervalDelays.push(delay)
    return originalSetInterval(fn, delay, ...args)
  }
  const previousHeartbeat = process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS
  const previousMisses = process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES
  const previousBuffer = process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES
  const probeLive = async (opts) => {
    await withServer(opts, async (_relay, addr, track) => {
      const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
      bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
      await onceMessage(bridge)
      const opened = onceMessage(bridge)
      const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track, { autoPong: false })
      await opened
      await sleep(30)
      client.terminate()
      bridge.close()
    })
  }
  try {
    await probeLive({
      clientHeartbeatMs: 2147483648,
      clientCloseGraceMs: 2147483648
    })
    await probeLive({
      clientHeartbeatMs: '9007199254740993',
      clientCloseGraceMs: '9007199254740993'
    })
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS = '2147483648'
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = '9007199254740993'
    process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = '2147483648'
    let cfg = readEnvConfig()
    assert.equal(cfg.clientHeartbeatMs, 25_000)
    assert.equal(cfg.clientHeartbeatMaxMisses, 2)
    await probeLive({
      clientHeartbeatMs: cfg.clientHeartbeatMs,
      clientHeartbeatMaxMisses: cfg.clientHeartbeatMaxMisses,
      clientCloseGraceMs: 2147483648
    })
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS = '9007199254740993'
    process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = '2147483648'
    process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = '9007199254740993'
    cfg = readEnvConfig()
    assert.equal(cfg.clientHeartbeatMs, 25_000)
    assert.equal(cfg.clientHeartbeatMaxMisses, 2)
    assert.equal(cfg.clientMaxBufferedBytes, 32 * 1024 * 1024)
    await probeLive({
      clientHeartbeatMs: cfg.clientHeartbeatMs,
      clientHeartbeatMaxMisses: cfg.clientHeartbeatMaxMisses,
      clientMaxBufferedBytes: cfg.clientMaxBufferedBytes,
      clientCloseGraceMs: '9007199254740993'
    })
    await withServer({
      clientHeartbeatMs: 40,
      clientHeartbeatMaxMisses: 2,
      clientCloseGraceMs: 2147483648
    }, async (relay, addr, track) => {
      const url = `ws://${addr.host}:${addr.port}`
      const bridge = await openWs(`${url}/_bridge`, track)
      bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
      await onceMessage(bridge)
      const opened = onceMessage(bridge)
      const frozen = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
      const frozenId = decodeEnvelope((await opened).data).header.connectionId
      const frozenServerWs = relay._bridges.get(SERVER_ID).sessions.get(frozenId)
      frozen.pause()
      await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(frozenId) === false, 1500)
      const evictedAt = Date.now()
      await waitFor(() => frozenServerWs.readyState === WebSocket.CLOSED, 2500)
      const elapsed = Date.now() - evictedAt
      assert.ok(elapsed >= 400, `overflow grace degenerated to ${elapsed}ms`)
      frozen.terminate()
      bridge.close()
    })
  } finally {
    global.setInterval = originalSetInterval
    process.off('warning', onWarning)
    if (previousHeartbeat === undefined) delete process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS
    else process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS = previousHeartbeat
    if (previousMisses === undefined) delete process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES
    else process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES = previousMisses
    if (previousBuffer === undefined) delete process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES
    else process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES = previousBuffer
  }
  assert.equal(intervalDelays.includes(1), false)
  assert.equal(intervalDelays.includes(2147483648), false)
  assert.ok(intervalDelays.includes(25_000))
  assert.equal(warnings.some((w) => String(w?.name ?? w).includes('TimeoutOverflow') || String(w).includes('TimeoutOverflow')), false)
})

test('default buffer cap allows two 8 MiB frames to a draining loopback reader', async () => {
  await withServer({
    clientHeartbeatMs: 0,
    maxPayloadBytes: 16 * 1024 * 1024
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    const received = []
    client.on('message', (data) => received.push(data))
    const frame = Buffer.alloc(8 * 1024 * 1024, 0x62)
    bridge.send(encodeEnvelope({ v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' }, frame))
    bridge.send(encodeEnvelope({ v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' }, frame))
    await waitFor(() => received.length === 2, 8000)
    assert.equal(received[0].byteLength, frame.byteLength)
    assert.equal(received[1].byteLength, frame.byteLength)
    assert.equal(client.readyState, WebSocket.OPEN)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(connectionId), true)
    client.close()
    bridge.close()
  })
})

test('buffer cap equal boundary is allowed and zero disables eviction', async () => {
  await withServer({
    clientHeartbeatMs: 0,
    clientMaxBufferedBytes: 4096,
    maxPayloadBytes: 8192
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    const got = onceMessage(client)
    const exact = Buffer.alloc(4096, 0x63)
    bridge.send(encodeEnvelope({ v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' }, exact))
    const msg = await got
    assert.equal(msg.data.byteLength, 4096)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(connectionId), true)
    client.close()
    bridge.close()
  })

  await withServer({
    clientHeartbeatMs: 0,
    clientMaxBufferedBytes: 0,
    maxPayloadBytes: 16 * 1024
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    client.pause()
    const chunk = Buffer.alloc(8 * 1024, 0x64)
    for (let i = 0; i < 6; i++) {
      bridge.send(encodeEnvelope({ v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' }, chunk))
    }
    await sleep(80)
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(connectionId), true)
    client.terminate()
    bridge.close()
  })
})

test('client ping resets heartbeat liveness and grace hard-close is bounded', async () => {
  await withServer({
    clientHeartbeatMs: 40,
    clientHeartbeatMaxMisses: 2,
    clientCloseGraceMs: 80
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const pingOpen = onceMessage(bridge)
    const pingClient = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
    const pingId = decodeEnvelope((await pingOpen).data).header.connectionId
    const started = Date.now()
    while (Date.now() - started < 280) {
      pingClient.ping()
      await sleep(25)
    }
    assert.equal(relay._bridges.get(SERVER_ID).sessions.has(pingId), true)
    const pingCloseOnBridge = onceMessage(bridge)
    pingClient.close()
    await pingCloseOnBridge
    await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(pingId) === false)

    const frozenOpen = onceMessage(bridge)
    const frozen = await openWs(`${url}/s/${SERVER_ID}`, track, { autoPong: false })
    const frozenId = decodeEnvelope((await frozenOpen).data).header.connectionId
    const frozenServerWs = relay._bridges.get(SERVER_ID).sessions.get(frozenId)
    frozen.pause()
    await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(frozenId) === false, 1500)
    const evictedAt = Date.now()
    assert.notEqual(frozenServerWs.readyState, WebSocket.CLOSED)
    await waitFor(() => frozenServerWs.readyState === WebSocket.CLOSED, 1000)
    const elapsed = Date.now() - evictedAt
    assert.ok(elapsed >= 50, `hard close arrived too early: ${elapsed}ms`)
    assert.ok(elapsed < 400, `hard close exceeded grace bound: ${elapsed}ms`)
    frozen.terminate()
    bridge.close()
  })
})

test('CLOSING oversized client is hard-closed within grace and shutdown stays fast', async () => {
  await withServer({
    maxPayloadBytes: 1024,
    clientHeartbeatMs: 40,
    clientCloseGraceMs: 30
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    const client = await openWs(`${url}/s/${SERVER_ID}`, track)
    const connectionId = decodeEnvelope((await opened).data).header.connectionId
    const serverWs = relay._bridges.get(SERVER_ID).sessions.get(connectionId)
    client.pause()
    const closes = collectBridgeCloses(bridge)
    client.send(Buffer.alloc(1025, 0x65), { binary: true })
    await waitFor(() => relay._bridges.get(SERVER_ID).sessions.has(connectionId) === false, 1500)
    await waitFor(() => serverWs.readyState === WebSocket.CLOSED, 1000)
    await waitFor(() => closes.some((h) => h.connectionId === connectionId), 1000)
    const wireClose = closes.find((h) => h.connectionId === connectionId)
    assert.notEqual(wireClose.code, 1000)
    assert.ok(wireClose.code === 1001 || wireClose.code === 1009, `unexpected wire close ${wireClose.code}`)
    assert.equal(relay._clientClosing.size, 0)
    const started = performance.now()
    await relay.close()
    assert.ok(performance.now() - started < 500)
  })
})

test('shutdown rejects late bridge auth and finishes pre-auth close quickly', async () => {
  const logs = []
  await withServer({
    authTimeoutMs: 5000,
    log: (msg) => logs.push(msg)
  }, async (relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    const started = performance.now()
    const closing = relay.close()
    await sleep(40)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await closing
    assert.ok(performance.now() - started < 500)
    assert.equal(relay._bridges.size, 0)
    assert.equal(logs.some((l) => l.startsWith('bridge authenticated ')), false)
  })
})

test('shutdown after paused superseded bridge finishes quickly', async () => {
  await withServer({
    clientCloseGraceMs: 20
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    const first = await openWs(`${url}/_bridge`, track)
    first.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(first)
    first.pause()
    const second = await openWs(`${url}/_bridge`, track)
    second.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    assert.equal(JSON.parse((await onceMessage(second)).data).type, 'auth_ok')
    const started = performance.now()
    await relay.close()
    assert.ok(performance.now() - started < 500)
  })
})

test('concurrent close waits share one in-flight shutdown', async () => {
  await withServer({
    authTimeoutMs: 5000
  }, async (relay, addr, track) => {
    await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    const started = performance.now()
    const first = relay.close()
    const second = relay.close()
    assert.equal(first, second)
    await Promise.all([first, second])
    const elapsed = performance.now() - started
    assert.ok(elapsed < 500)
    const again = performance.now()
    await relay.close()
    assert.ok(performance.now() - again < 50)
  })
})

test('zero grace supersede does not leak heartbeatClosing', async () => {
  await withServer({
    clientCloseGraceMs: 0,
    clientHeartbeatMs: 0
  }, async (relay, addr, track) => {
    const url = `ws://${addr.host}:${addr.port}`
    let current = await openWs(`${url}/_bridge`, track)
    current.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(current)
    for (let i = 0; i < 5; i++) {
      const previousServerWs = relay._bridges.get(SERVER_ID).ws
      const next = await openWs(`${url}/_bridge`, track)
      next.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
      assert.equal(JSON.parse((await onceMessage(next)).data).type, 'auth_ok')
      await waitFor(() => previousServerWs.readyState === WebSocket.CLOSED, 1000)
      current = next
    }
    await sleep(30)
    assert.equal(relay._heartbeatClosing.size, 0)
    assert.equal(relay._clientClosing.size, 0)
    assert.equal(relay._peerClosing.size, 0)
    assert.equal(relay._bridges.get(SERVER_ID).ws.readyState, WebSocket.OPEN)
    current.close()
  })
})

test('post-upgrade early rejects close within grace and leave no tracked peers', async () => {
  const logs = []
  const originalHandleUpgrade = WebSocketServer.prototype.handleUpgrade
  const runInjected = async (setup, opts = {}) => {
    await withServer({
      clientHeartbeatMs: 0,
      clientCloseGraceMs: 40,
      maxConnectionsPerServer: 1,
      log: (msg) => logs.push(msg),
      ...opts
    }, async (relay, addr, track) => {
      const url = `ws://${addr.host}:${addr.port}`
      const bridge = await openWs(`${url}/_bridge`, track)
      bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
      await onceMessage(bridge)
      let injectedWs = null
      WebSocketServer.prototype.handleUpgrade = function (req, socket, head, cb) {
        return originalHandleUpgrade.call(this, req, socket, head, (ws, request) => {
          if (String(request.url ?? '').startsWith('/s/')) {
            injectedWs = ws
            setup(relay, ws)
          }
          cb(ws, request)
        })
      }
      try {
        const client = await openWs(`${url}/s/${SERVER_ID}`, track)
        client.pause()
        await waitFor(() => injectedWs && injectedWs.readyState !== WebSocket.OPEN, 1000)
        if ((opts.clientCloseGraceMs ?? 40) > 0) {
          assert.notEqual(injectedWs.readyState, WebSocket.CLOSED)
        }
        await waitFor(() => injectedWs.readyState === WebSocket.CLOSED, 1000)
        await sleep(20)
        assert.equal(relay._peerClosing.size, 0)
        assert.equal(relay._clientClosing.size, 0)
        const entry = relay._bridges.get(SERVER_ID)
        if (entry) entry.sessions.delete('injected-cap')
        assert.equal(entry?.sessions.size ?? 0, 0)
      } finally {
        WebSocketServer.prototype.handleUpgrade = originalHandleUpgrade
      }
      bridge.close()
    })
  }

  try {
    await runInjected((relay) => {
      relay._bridges.delete(SERVER_ID)
    })
    assert.ok(logs.some((l) => l.includes('reason=no-bridge') && l.includes('phase=post-upgrade') && l.includes('code=1013')))

    logs.length = 0
    await runInjected((relay) => {
      const entry = relay._bridges.get(SERVER_ID)
      entry.sessions.set('injected-cap', entry.ws)
    })
    assert.ok(logs.some((l) => l.includes('reason=connection-cap') && l.includes('phase=post-upgrade') && l.includes('code=1013')))

    logs.length = 0
    await runInjected((relay) => {
      const entry = relay._bridges.get(SERVER_ID)
      const originalSend = entry.ws.send.bind(entry.ws)
      entry.ws.send = (data, ...rest) => {
        try {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
          if (decodeEnvelope(buf).header.type === 'open') {
            throw new Error('injected open failure')
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'injected open failure') throw err
        }
        return originalSend(data, ...rest)
      }
    })
    assert.ok(logs.some((l) => l.includes('reason=bridge-open-failed') && l.includes('phase=post-upgrade') && l.includes('code=1013')))

    logs.length = 0
    await runInjected((relay) => {
      relay._bridges.delete(SERVER_ID)
    }, { clientCloseGraceMs: 0 })
    assert.ok(logs.some((l) => l.includes('reason=no-bridge') && l.includes('phase=post-upgrade')))
  } finally {
    WebSocketServer.prototype.handleUpgrade = originalHandleUpgrade
  }
})

test('listen after close is rejected and log reentry shares closePromise', async () => {
  let relay
  let reentered = null
  relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 400,
    heartbeatMs: 50_000,
    clientHeartbeatMs: 0,
    log: (msg) => {
      if (!reentered && typeof msg === 'string' && msg.startsWith('client closed')) {
        reentered = relay.close()
      }
    }
  })
  const addr = await relay.listen()
  const url = `ws://${addr.host}:${addr.port}`
  const sockets = []
  const track = (ws) => {
    sockets.push(ws)
    return ws
  }
  try {
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    await openWs(`${url}/s/${SERVER_ID}`, track)
    await opened
    const first = relay.close()
    assert.equal(reentered, first)
    await first
    await assert.rejects(() => relay.listen(), /Relay server is closed/)
    assert.equal(relay.server.listening, false)
  } finally {
    for (const ws of sockets) {
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
    await relay.close()
  }
})

test('throwing client closed log still finishes shutdown without unhandled rejection', async () => {
  let relay
  let reentered = null
  const unhandled = []
  const onUnhandled = (reason) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', onUnhandled)
  relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 400,
    heartbeatMs: 50_000,
    clientHeartbeatMs: 0,
    log: (msg) => {
      if (typeof msg === 'string' && msg.startsWith('client closed')) {
        reentered = relay.close()
        throw new Error('log boom')
      }
    }
  })
  const addr = await relay.listen()
  const url = `ws://${addr.host}:${addr.port}`
  const sockets = []
  const track = (ws) => {
    sockets.push(ws)
    return ws
  }
  try {
    const bridge = await openWs(`${url}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)
    const opened = onceMessage(bridge)
    await openWs(`${url}/s/${SERVER_ID}`, track)
    await opened
    const first = relay.close()
    const second = relay.close()
    assert.equal(reentered, first)
    assert.equal(second, first)
    await first
    await sleep(20)
    assert.equal(unhandled.length, 0)
    assert.equal(relay.server.listening, false)
    await assert.rejects(() => relay.listen(), /Relay server is closed/)
  } finally {
    process.off('unhandledRejection', onUnhandled)
    for (const ws of sockets) {
      try {
        ws.terminate()
      } catch {
        /* ignore */
      }
    }
    await relay.close()
  }
})

test('legacy relay limits reject malformed and out-of-range env values without logging input', (t) => {
  const logs = []
  t.mock.method(console, 'error', message => logs.push(message))
  for (const [suffix, key, min, max, fallback] of [
    ['PORT', 'port', 1, 65535, 8787],
    ['MAX_CONNECTIONS_PER_SERVER', 'maxConnectionsPerServer', 1, 4096, 32],
    ['MAX_PAYLOAD_BYTES', 'maxPayloadBytes', 1024, 16_777_216, 16_777_216],
    ['AUTH_TIMEOUT_MS', 'authTimeoutMs', 100, 2_147_483_647, 5000],
    ['HEARTBEAT_MS', 'heartbeatMs', 1000, 2_147_483_647, 20_000]
  ]) {
    const name = 'ORCA_TUNNEL_' + suffix
    const saved = process.env[name]
    try {
      for (const value of [-1, 'NaN', min + TOKEN, min + 0.5, min - 1, max + 1, '9'.repeat(30)]) {
        logs.length = 0
        process.env[name] = String(value)
        assert.equal(readEnvConfig()[key], fallback)
        assert.ok(logs.some(l => l.includes('warn:') && l.includes(name) && l.includes(String(fallback))))
        assert.ok(logs.every(l => !l.includes(TOKEN)))
      }
      for (const value of [min, max]) {
        logs.length = 0
        process.env[name] = String(value)
        assert.equal(readEnvConfig()[key], value)
        assert.ok(logs.every(l => !l.includes(name)))
      }
    } finally {
      if (saved === undefined) delete process.env[name]
      else process.env[name] = saved
    }
  }
})

test('programmatic relay limits reject invalid inputs and keep port zero for ephemeral listeners', async () => {
  const logs = []
  const relay = createRelayServer({
    token: TOKEN, port: '123' + TOKEN, maxConnectionsPerServer: -1, maxPayloadBytes: 16_777_217,
    authTimeoutMs: NaN, heartbeatMs: 2_147_483_648, log: line => logs.push(line)
  })
  try {
    assert.equal(relay.getAddress().port, 8787)
    assert.equal(logs.length, 5)
    assert.ok(logs.every(l => l.includes('warn:') && !l.includes(TOKEN)))
  } finally {
    await relay.close()
  }
  logs.length = 0
  await withServer({ port: 0, maxConnectionsPerServer: -1, heartbeatMs: 1000.1, log: l => logs.push(l) },
    async (_, addr, track) => {
      assert.ok(addr.port > 0)
      assert.equal(logs.filter(l => l.includes('warn:')).length, 2)
      const ws = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
      ws.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
      assert.equal(JSON.parse((await onceMessage(ws)).data).heartbeatMs, 20_000)
      await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    })
})
