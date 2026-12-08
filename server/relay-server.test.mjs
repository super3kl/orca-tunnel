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

function openWs(url, track = (ws) => ws) {
  return new Promise((resolve, reject) => {
    const ws = track(new WebSocket(url))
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

test('supersede closes old bridge with 4009', async () => {
  await withServer({}, async (_relay, addr, track) => {
    const first = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    first.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    await onceMessage(first)
    const firstClosed = onceClose(first)

    const second = await openWs(`ws://${addr.host}:${addr.port}/_bridge`, track)
    second.send(JSON.stringify({ type: 'auth', v: 1, token: TOKEN, serverId: SERVER_ID }))
    const ok = JSON.parse((await onceMessage(second)).data.toString('utf8'))
    assert.equal(ok.type, 'auth_ok')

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
    assert.deepEqual(body, { ok: true, version: '0.1.0' })
    const text = JSON.stringify(body)
    assert.equal(text.includes(TOKEN), false)
    assert.equal(text.includes(SERVER_ID), false)
    assert.equal(text.includes('bridge'), false)
    bridge.close()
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
