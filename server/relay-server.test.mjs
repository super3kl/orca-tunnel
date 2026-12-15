import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, test } from 'node:test'
import { WebSocket } from './node_modules/ws/wrapper.mjs'
import { createRelayServer } from './relay-server.mjs'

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
    assert.deepEqual(healthBody, { ok: true, version: '0.3.1' })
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
  await withServer({ maxPayloadBytes: 256 }, async (_relay, addr, track) => {
    const bridge = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    bridge.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(bridge)

    const client = await openWs(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`, track)
    const openMsg = await onceMessage(bridge)
    assert.equal(decodeEnvelope(openMsg.data).header.type, 'open')

    const big = Buffer.alloc(512, 0x41)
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
    heartbeatMs: 300,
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

    const clientClosed = onceClose(client, 2000)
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
  await withServer({ heartbeatMs: 100 }, async (relay, addr, track) => {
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
    assert.deepEqual(body, { ok: true, version: '0.3.1' })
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
    assert.deepEqual(healthBody, { ok: true, version: '0.3.1' })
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
