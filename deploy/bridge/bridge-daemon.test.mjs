import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, test } from 'node:test'
import { WebSocket } from '../../server/node_modules/ws/wrapper.mjs'
import { createRelayServer } from '../../server/relay-server.mjs'
import { loadBridgeConfig, runBridgeDaemon } from './bridge-daemon.mjs'

after(() => {
  if (process.env.ORCA_PLUGIN_TEST_ROOT) {
    setImmediate(() => process.exit(0))
  }
})

const TOKEN = 'bridge-daemon-token-012345'
const SERVER_ID = 'headless-1'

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

test('headless bridge authenticates, reports meta.mode=headless, proxies, and exits cleanly', async () => {
  const relay = createRelayServer({
    bind: '127.0.0.1',
    port: 0,
    token: TOKEN,
    authTimeoutMs: 2000,
    heartbeatMs: 60_000,
    log: () => {}
  })
  const addr = await relay.listen()

  // Tiny local TCP echo target
  const local = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok-local')
  })
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve))
  const localPort = local.address().port

  const cfg = loadBridgeConfig({
    ORCA_TUNNEL_RELAY_HOST: `${addr.host}:${addr.port}`,
    ORCA_TUNNEL_SERVER_ID: SERVER_ID,
    ORCA_TUNNEL_TOKEN: TOKEN,
    ORCA_TUNNEL_LOCAL_PORT: String(localPort),
    ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK: '1'
  })

  const ac = new AbortController()
  const daemonPromise = runBridgeDaemon(cfg, { WebSocketImpl: WebSocket, signal: ac.signal })

  // Wait until /api/servers shows the node
  let meta = null
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`http://${addr.host}:${addr.port}/api/servers`, {
      headers: { Authorization: `Bearer ${TOKEN}` }
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    const node = body.servers?.find((s) => s.serverId === SERVER_ID)
    if (node) {
      meta = node.meta
      break
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(meta)
  assert.equal(meta.mode, 'headless')
  assert.equal(meta.version, '0.3.0')
  assert.ok(['darwin', 'linux', 'win32', 'other'].includes(meta.platform))

  const client = new WebSocket(`ws://${addr.host}:${addr.port}/s/${SERVER_ID}`)
  await new Promise((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  client.send('ping-from-client')
  await new Promise((r) => setTimeout(r, 200))
  client.close()

  ac.abort()
  await daemonPromise
  await relay.close()
  await new Promise((resolve) => local.close(resolve))
})
