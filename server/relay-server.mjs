/**
 * Single-process HTTP/WebSocket relay server for Orca Tunnel.
 * GET /health, GET /api/servers (auth), WS /_bridge, WS /s/<serverId>
 */
import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
// Relative import so `orca plugin test` can load this module from src/worker.test.ts
// (bare "ws" is refused by the plugin loader). `npm install` in server/ still provides it.
import { WebSocketServer } from './node_modules/ws/wrapper.mjs'
import {
  CLOSE,
  decodeEnvelope,
  encodeEnvelope,
  makePongHeader,
  MAX_HEADER_BYTES,
  sanitizeCloseCode,
  truncateCloseReason,
  validateServerId,
  validateToken,
  WIRE_VERSION
} from '../src/wire.mjs'

const VERSION = '0.3.2'
const HEARTBEAT_CLOSE_GRACE_MS = 1000

/**
 * @typedef {object} RelayServerOptions
 * @property {string} [bind]
 * @property {number} [port]
 * @property {string} token
 * @property {number} [maxConnectionsPerServer]
 * @property {number} [maxPayloadBytes]
 * @property {number} [authTimeoutMs]
 * @property {number} [heartbeatMs]
 * @property {(msg: string) => void} [log]
 */

/**
 * Constant-time SHA-256 compare of two strings.
 * @param {string} a
 * @param {string} b
 */
function tokenEqual(a, b) {
  const ha = createHash('sha256').update(a).digest()
  const hb = createHash('sha256').update(b).digest()
  return timingSafeEqual(ha, hb)
}

/**
 * Extract Bearer token from an Authorization header without leaking details.
 * @param {string | string[] | undefined} header
 * @returns {string | null}
 */
function parseBearerToken(header) {
  if (typeof header !== 'string') return null
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!m) return null
  const candidate = m[1]
  if (!candidate || candidate.length > 512) return null
  return candidate
}

/**
 * Parse request pathname without trusting req.headers.host.
 * @param {string | undefined} rawUrl
 * @returns {string | null}
 */
function parseRequestPathname(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return null
  const qIdx = rawUrl.indexOf('?')
  const pathOnly = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
  if (!pathOnly.startsWith('/')) return null
  return pathOnly.replace(/\/+$/, '') || '/'
}

/**
 * @param {import('ws').WebSocket} ws
 * @param {number} code
 * @param {string} reason
 */
function closeWs(ws, code, reason) {
  try {
    if (ws.readyState === 0 || ws.readyState === 1) {
      ws.close(sanitizeCloseCode(code), truncateCloseReason(reason))
    }
  } catch {
    // ignore
  }
}

/**
 * @param {RelayServerOptions} options
 */
export function createRelayServer(options) {
  if (!validateToken(options.token)) {
    throw new Error('ORCA_TUNNEL_TOKEN is missing or invalid')
  }
  const bind = options.bind ?? '127.0.0.1'
  const port = options.port ?? 8787
  const maxConnectionsPerServer = options.maxConnectionsPerServer ?? 32
  const maxPayloadBytes = options.maxPayloadBytes ?? 16 * 1024 * 1024
  const authTimeoutMs = options.authTimeoutMs ?? 5000
  const heartbeatMs = options.heartbeatMs ?? 20_000
  const log = options.log ?? ((msg) => console.error(`[orca-tunnel] ${msg}`))

  /**
   * @typedef {{ platform?: 'darwin'|'linux'|'win32'|'other', version?: string, mode?: 'plugin'|'headless' }} BridgeMeta
   * @type {Map<string, { ws: import('ws').WebSocket, sessions: Map<string, import('ws').WebSocket>, alive: boolean, connectedAt: number, lastSeenAt: number, meta?: BridgeMeta }>}
   */
  const bridges = new Map()
  let startedAt = Date.now()

  /**
   * Optional read-only bridge meta: whitelist + length checks; invalid values ignored.
   * @param {unknown} raw
   * @returns {BridgeMeta | undefined}
   */
  function sanitizeBridgeMeta(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const src = /** @type {Record<string, unknown>} */ (raw)
    /** @type {BridgeMeta} */
    const out = {}
    if (
      src.platform === 'darwin' ||
      src.platform === 'linux' ||
      src.platform === 'win32' ||
      src.platform === 'other'
    ) {
      out.platform = src.platform
    }
    if (typeof src.version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(src.version)) {
      out.version = src.version
    }
    if (src.mode === 'plugin' || src.mode === 'headless') {
      out.mode = src.mode
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  const server = http.createServer((req, res) => {
    const pathname = parseRequestPathname(req.url)
    if (!pathname) {
      res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'bad request' }))
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // Strictly NO bridge counts, serverIds, or tokens
      res.end(JSON.stringify({ ok: true, version: VERSION }))
      return
    }

    if (pathname === '/api/servers') {
      const baseHeaders = {
        'content-type': 'application/json',
        'cache-control': 'no-store'
      }
      if (req.method !== 'GET') {
        res.writeHead(405, { ...baseHeaders, allow: 'GET' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      const bearer = parseBearerToken(req.headers.authorization)
      if (!bearer || !tokenEqual(bearer, options.token)) {
        res.writeHead(401, { ...baseHeaders, 'www-authenticate': 'Bearer' })
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        return
      }
      const serverTime = Date.now()
      const servers = []
      for (const [id, entry] of bridges) {
        if (entry.ws.readyState !== 1) continue
        /** @type {Record<string, unknown>} */
        const node = {
          serverId: id,
          connectedAt: entry.connectedAt,
          lastSeenAt: entry.lastSeenAt,
          activeSessions: entry.sessions.size
        }
        if (entry.meta) node.meta = entry.meta
        servers.push(node)
      }
      servers.sort((a, b) => (a.serverId < b.serverId ? -1 : a.serverId > b.serverId ? 1 : 0))
      res.writeHead(200, baseHeaders)
      res.end(
        JSON.stringify({
          ok: true,
          serverTime,
          uptimeMs: Math.max(0, serverTime - startedAt),
          servers
        })
      )
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'not found' }))
  })

  // Distinct upgrade receivers: bridge must accept envelope framing overhead
  // (4 + MAX_HEADER_BYTES + opaque payload); clients keep opaque maxPayloadBytes.
  const bridgeMaxPayload = 4 + MAX_HEADER_BYTES + maxPayloadBytes
  const bridgeWss = new WebSocketServer({
    noServer: true,
    maxPayload: bridgeMaxPayload
  })
  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: maxPayloadBytes
  })

  server.on('upgrade', (req, socket, head) => {
    const host = req.headers.host ?? 'localhost'
    let url
    try {
      url = new URL(req.url ?? '/', `http://${host}`)
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (pathname === '/_bridge') {
      bridgeWss.handleUpgrade(req, socket, head, (ws) => {
        handleBridge(ws)
      })
      return
    }

    const m = pathname.match(/^\/s\/([^/]+)$/)
    if (m) {
      const serverId = m[1]
      if (!validateServerId(serverId)) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }
      const bridge = bridges.get(serverId)
      if (!bridge || bridge.ws.readyState !== 1) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        socket.destroy()
        return
      }
      if (bridge.sessions.size >= maxConnectionsPerServer) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n')
        socket.destroy()
        return
      }
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        handleClient(serverId, ws)
      })
      return
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
  })

  /**
   * @param {import('ws').WebSocket} ws
   */
  function handleBridge(ws) {
    let authenticated = false
    /** @type {string | null} */
    let serverId = null
    let alive = true

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        closeWs(ws, CLOSE.AUTH_TIMEOUT, 'auth timeout')
      }
    }, authTimeoutMs)

    ws.on('message', (data, isBinary) => {
      if (!authenticated) {
        if (isBinary) {
          closeWs(ws, CLOSE.UNAUTHORIZED, 'unauthorized')
          return
        }
        let msg
        try {
          msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
        } catch {
          closeWs(ws, CLOSE.UNAUTHORIZED, 'unauthorized')
          return
        }
        if (
          !msg ||
          msg.type !== 'auth' ||
          msg.v !== 1 ||
          typeof msg.token !== 'string' ||
          typeof msg.serverId !== 'string' ||
          !validateServerId(msg.serverId) ||
          !tokenEqual(msg.token, options.token)
        ) {
          closeWs(ws, CLOSE.UNAUTHORIZED, 'unauthorized')
          return
        }
        clearTimeout(authTimer)
        authenticated = true
        serverId = msg.serverId
        const meta = sanitizeBridgeMeta(msg.meta)

        const previous = bridges.get(serverId)
        if (previous && previous.ws !== ws) {
          for (const [, client] of previous.sessions) {
            closeWs(client, CLOSE.TRY_AGAIN_LATER, 'bridge superseded')
          }
          previous.sessions.clear()
          closeWs(previous.ws, CLOSE.SUPERSEDED, 'superseded')
          bridges.delete(serverId)
        }

        const now = Date.now()
        bridges.set(serverId, {
          ws,
          sessions: new Map(),
          alive: true,
          connectedAt: now,
          lastSeenAt: now,
          ...(meta ? { meta } : {})
        })
        try {
          ws.send(
            JSON.stringify({
              type: 'auth_ok',
              v: 1,
              serverId,
              heartbeatMs
            })
          )
        } catch {
          closeWs(ws, CLOSE.INTERNAL_ERROR, 'auth_ok failed')
        }
        log(`bridge authenticated serverId=${serverId}`)
        return
      }

      // Authenticated: binary envelopes
      try {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
        const { header, payload } = decodeEnvelope(buf, { maxPayloadBytes })
        const entry = serverId ? bridges.get(serverId) : null
        if (!entry || entry.ws !== ws) return
        entry.lastSeenAt = Date.now()
        entry.alive = true
        routeBridgeEnvelope(entry, header, payload)
      } catch (err) {
        log(`bridge envelope error: ${err instanceof Error ? err.message : String(err)}`)
        if (err instanceof RangeError && String(err.message).includes('payload')) {
          closeWs(ws, CLOSE.MESSAGE_TOO_BIG, 'payload too large')
        }
      }
    })

    ws.on('pong', () => {
      alive = true
      const entry = serverId ? bridges.get(serverId) : null
      if (entry && entry.ws === ws) {
        entry.alive = true
        entry.lastSeenAt = Date.now()
      }
    })

    ws.on('ping', () => {
      alive = true
      const entry = serverId ? bridges.get(serverId) : null
      if (entry && entry.ws === ws) {
        entry.alive = true
        entry.lastSeenAt = Date.now()
      }
    })

    ws.on('close', () => {
      clearTimeout(authTimer)
      if (serverId && bridges.get(serverId)?.ws === ws) {
        const entry = bridges.get(serverId)
        for (const [, client] of entry.sessions) {
          closeWs(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
        }
        entry.sessions.clear()
        bridges.delete(serverId)
        log(`bridge closed serverId=${serverId}`)
      }
    })

    ws.on('error', () => {
      // close handler cleans up
    })
  }

  /**
   * @param {{ ws: import('ws').WebSocket, sessions: Map<string, import('ws').WebSocket> }} entry
   * @param {object} header
   * @param {Uint8Array} payload
   */
  function routeBridgeEnvelope(entry, header, payload) {
    if (header.type === 'ping') {
      try {
        entry.ws.send(encodeEnvelope(makePongHeader(typeof header.ts === 'number' ? header.ts : Date.now())))
      } catch {
        // ignore
      }
      return
    }
    if (header.type === 'pong') return

    const connectionId = header.connectionId
    if (typeof connectionId !== 'string') return
    const client = entry.sessions.get(connectionId)
    if (!client) return

    if (header.type === 'data') {
      try {
        if (header.opcode === 'text') {
          client.send(Buffer.from(payload).toString('utf8'))
        } else {
          client.send(payload, { binary: true })
        }
      } catch {
        // ignore backpressure / closed
      }
      return
    }

    if (header.type === 'close') {
      closeWs(client, header.code ?? CLOSE.NORMAL, header.reason ?? '')
      entry.sessions.delete(connectionId)
    }
  }

  /**
   * @param {string} serverId
   * @param {import('ws').WebSocket} client
   */
  function handleClient(serverId, client) {
    const entry = bridges.get(serverId)
    if (!entry || entry.ws.readyState !== 1) {
      closeWs(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
      return
    }
    if (entry.sessions.size >= maxConnectionsPerServer) {
      closeWs(client, CLOSE.TRY_AGAIN_LATER, 'connection cap exceeded')
      return
    }

    const connectionId = cryptoRandomId()
    entry.sessions.set(connectionId, client)

    try {
      entry.ws.send(
        encodeEnvelope({
          v: WIRE_VERSION,
          type: 'open',
          connectionId
        })
      )
    } catch {
      entry.sessions.delete(connectionId)
      closeWs(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
      return
    }

    client.on('message', (data, isBinary) => {
      const payload = Buffer.isBuffer(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data)
      if (payload.byteLength > maxPayloadBytes) {
        closeWs(client, CLOSE.MESSAGE_TOO_BIG, 'payload too large')
        return
      }
      try {
        entry.ws.send(
          encodeEnvelope(
            {
              v: WIRE_VERSION,
              type: 'data',
              connectionId,
              opcode: isBinary ? 'binary' : 'text'
            },
            payload
          )
        )
      } catch {
        closeWs(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
      }
    })

    client.on('close', (code, reasonBuf) => {
      entry.sessions.delete(connectionId)
      const reason =
        reasonBuf && reasonBuf.length
          ? Buffer.from(reasonBuf).toString('utf8')
          : ''
      try {
        if (entry.ws.readyState === 1) {
          entry.ws.send(
            encodeEnvelope({
              v: WIRE_VERSION,
              type: 'close',
              connectionId,
              code: sanitizeCloseCode(code),
              reason: truncateCloseReason(reason)
            })
          )
        }
      } catch {
        // ignore
      }
    })

    client.on('error', () => {
      // close cleans up
    })
  }

  // WS-level ping/pong liveness sweep
  const heartbeatClosing = new Set()

  function closeHeartbeatSocket(ws, code, reason) {
    heartbeatClosing.add(ws)
    const timer = setTimeout(() => ws.terminate(), HEARTBEAT_CLOSE_GRACE_MS)
    timer.unref?.()
    ws.once('close', () => {
      clearTimeout(timer)
      heartbeatClosing.delete(ws)
    })
    closeWs(ws, code, reason)
  }

  function retireBridge(id, entry, reason) {
    if (bridges.get(id) !== entry) return
    bridges.delete(id)
    for (const client of entry.sessions.values()) {
      closeHeartbeatSocket(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
    }
    entry.sessions.clear()
    closeHeartbeatSocket(entry.ws, CLOSE.GOING_AWAY, reason)
  }

  const sweep = setInterval(() => {
    for (const [id, entry] of bridges) {
      if (entry.ws.readyState !== 1) continue
      if (!entry.alive) {
        retireBridge(id, entry, 'heartbeat miss')
        log(`bridge heartbeat miss serverId=${id}`)
        continue
      }
      entry.alive = false
      try {
        entry.ws.ping()
      } catch {
        retireBridge(id, entry, 'ping failed')
      }
    }
  }, heartbeatMs)
  if (typeof sweep.unref === 'function') sweep.unref()

  let listening = false

  async function listen() {
    if (listening) return getAddress()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, bind, () => {
        server.off('error', reject)
        listening = true
        resolve(undefined)
      })
    })
    return getAddress()
  }

  function getAddress() {
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      return { host: bind, port, url: `http://${bind}:${port}` }
    }
    return {
      host: addr.address,
      port: addr.port,
      url: `http://${addr.address}:${addr.port}`
    }
  }

  async function close() {
    clearInterval(sweep)
    for (const ws of heartbeatClosing) ws.terminate()
    for (const [, entry] of bridges) {
      for (const [, client] of entry.sessions) {
        try {
          client.terminate()
        } catch {
          closeWs(client, CLOSE.GOING_AWAY, 'server shutting down')
        }
      }
      try {
        entry.ws.terminate()
      } catch {
        closeWs(entry.ws, CLOSE.GOING_AWAY, 'server shutting down')
      }
    }
    bridges.clear()
    // Force-drop any remaining HTTP/WS sockets so wss.close() cannot hang the test runner.
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections()
    }
    await new Promise((resolve) => {
      let remaining = 2
      const done = () => resolve(undefined)
      const oneClosed = () => {
        remaining -= 1
        if (remaining <= 0) server.close(done)
      }
      bridgeWss.close(oneClosed)
      clientWss.close(oneClosed)
      // Hard deadline — never block deactivate / tests indefinitely
      setTimeout(() => {
        try {
          server.close(done)
        } catch {
          done()
        }
      }, 500).unref?.()
    })
    listening = false
  }

  return {
    server,
    listen,
    close,
    getAddress,
    /** @internal test helper */
    _bridges: bridges
  }
}

function cryptoRandomId() {
  return createHash('sha256')
    .update(String(Date.now()) + Math.random())
    .digest('hex')
    .slice(0, 32)
}

function readEnvConfig() {
  const token = process.env.ORCA_TUNNEL_TOKEN ?? ''
  return {
    bind: process.env.ORCA_TUNNEL_BIND ?? '127.0.0.1',
    port: Number.parseInt(process.env.ORCA_TUNNEL_PORT ?? '8787', 10) || 8787,
    token,
    maxConnectionsPerServer:
      Number.parseInt(process.env.ORCA_TUNNEL_MAX_CONNECTIONS_PER_SERVER ?? '32', 10) || 32,
    maxPayloadBytes:
      Number.parseInt(process.env.ORCA_TUNNEL_MAX_PAYLOAD_BYTES ?? String(16 * 1024 * 1024), 10) ||
      16 * 1024 * 1024,
    authTimeoutMs: Number.parseInt(process.env.ORCA_TUNNEL_AUTH_TIMEOUT_MS ?? '5000', 10) || 5000,
    heartbeatMs: Number.parseInt(process.env.ORCA_TUNNEL_HEARTBEAT_MS ?? '20000', 10) || 20_000
  }
}

async function main() {
  const cfg = readEnvConfig()
  const relay = createRelayServer(cfg)
  const addr = await relay.listen()
  console.error(`[orca-tunnel] listening on ${addr.url}`)

  const shutdown = async (signal) => {
    console.error(`[orca-tunnel] ${signal}; shutting down`)
    await relay.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
}

const isDirect =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1]

if (isDirect) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
