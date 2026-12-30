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
  MAX_PAYLOAD_BYTES,
  sanitizeCloseCode,
  truncateCloseReason,
  validateServerId,
  validateToken,
  WIRE_VERSION
} from '../src/wire.mjs'

const VERSION = '0.3.7'
const HEARTBEAT_CLOSE_GRACE_MS = 1000
const MAX_TIMER_MS = 2_147_483_647
const MAX_CLIENT_HEARTBEAT_MISSES = 1000
const DEFAULT_CLIENT_HEARTBEAT_MS = 25_000
const DEFAULT_CLIENT_HEARTBEAT_MISSES = 2
// Send-time estimate: queued bufferedAmount (includes framing already in the
// ws queue) plus the candidate frame payload. 32 MiB is 2x default maxPayloadBytes
// so a legal burst such as two 8 MiB frames is not mistaken for a stuck reader.
const DEFAULT_CLIENT_MAX_BUFFERED_BYTES = 32 * 1024 * 1024
const DEFAULT_CLIENT_CLOSE_GRACE_MS = 1000

/**
 * @typedef {object} RelayServerOptions
 * @property {string} [bind]
 * @property {number} [port]
 * @property {string} token
 * @property {number} [maxConnectionsPerServer]
 * @property {number} [maxPayloadBytes]
 * @property {number} [authTimeoutMs]
 * @property {number} [heartbeatMs]
 * @property {number} [clientHeartbeatMs]
 * @property {number} [clientHeartbeatMaxMisses]
 * @property {number} [clientMaxBufferedBytes]
 * @property {number} [clientCloseGraceMs]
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
 * Parse a non-negative integer without rounding. Rejects overflow past MAX_SAFE_INTEGER.
 * @param {unknown} value
 * @returns {number | null}
 */
function parseStrictNonNegInt(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return null
    let asBig
    try {
      asBig = BigInt(trimmed)
    } catch {
      return null
    }
    if (asBig > BigInt(Number.MAX_SAFE_INTEGER)) return null
    value = Number(asBig)
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null
  return value
}

// Both entry points enforce the same v1 limits. Never log the raw input.
function relayLimits(source, fromEnv, warn) {
  function read(key, envKey, min, max, fallback) {
    const name = fromEnv ? `ORCA_TUNNEL_${envKey}` : key
    const value = source[name]
    if (value === undefined) return fallback
    const n = parseStrictNonNegInt(value)
    if (n != null && n >= min && n <= max) return n
    warn(`warn: invalid ${name} (expected ${min}..${max}), using ${fallback}`)
    return fallback
  }
  return {
    port: read('port', 'PORT', fromEnv ? 1 : 0, 65535, 8787),
    maxConnectionsPerServer: read('maxConnectionsPerServer', 'MAX_CONNECTIONS_PER_SERVER', 1, 4096, 32),
    maxPayloadBytes: read('maxPayloadBytes', 'MAX_PAYLOAD_BYTES', 1024, MAX_PAYLOAD_BYTES, MAX_PAYLOAD_BYTES),
    authTimeoutMs: read('authTimeoutMs', 'AUTH_TIMEOUT_MS', 100, MAX_TIMER_MS, 5000),
    heartbeatMs: read('heartbeatMs', 'HEARTBEAT_MS', 1000, MAX_TIMER_MS, 20_000)
  }
}

/**
 * Timer milliseconds: safe integer in [0, MAX_TIMER_MS], otherwise fallback.
 * @param {unknown} value
 * @param {number} fallback
 */
function normalizeTimerMs(value, fallback) {
  const n = parseStrictNonNegInt(value)
  if (n == null || n > MAX_TIMER_MS) return fallback
  return n
}

/**
 * Heartbeat miss count: safe integer in [1, 1000], otherwise fallback.
 * @param {unknown} value
 * @param {number} fallback
 */
function normalizeHeartbeatMisses(value, fallback) {
  const n = parseStrictNonNegInt(value)
  if (n == null || n < 1 || n > MAX_CLIENT_HEARTBEAT_MISSES) return fallback
  return n
}

/**
 * Buffered-byte cap: 0 disables; otherwise a safe integer >= 1.
 * @param {unknown} value
 * @param {number} fallback
 */
function normalizeBufferedBytes(value, fallback) {
  const n = parseStrictNonNegInt(value)
  if (n == null) return fallback
  return n
}

/**
 * Safe serverId for logs: validated IDs pass through; anything else becomes `invalid`.
 * @param {unknown} serverId
 */
function logServerId(serverId) {
  return validateServerId(serverId) ? serverId : 'invalid'
}

/**
 * Short connection id for logs (prefix of the 32-hex connectionId).
 * @param {string} connectionId
 */
function logConnId(connectionId) {
  return typeof connectionId === 'string' && connectionId.length >= 8
    ? connectionId.slice(0, 12)
    : 'invalid'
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
  const clientHeartbeatMs = normalizeTimerMs(
    options.clientHeartbeatMs,
    DEFAULT_CLIENT_HEARTBEAT_MS
  )
  const clientHeartbeatMaxMisses = normalizeHeartbeatMisses(
    options.clientHeartbeatMaxMisses,
    DEFAULT_CLIENT_HEARTBEAT_MISSES
  )
  const clientMaxBufferedBytes = normalizeBufferedBytes(
    options.clientMaxBufferedBytes,
    DEFAULT_CLIENT_MAX_BUFFERED_BYTES
  )
  const clientCloseGraceMs = normalizeTimerMs(
    options.clientCloseGraceMs,
    DEFAULT_CLIENT_CLOSE_GRACE_MS
  )
  const log = options.log ?? ((msg) => console.error(`[orca-tunnel] ${msg}`))
  /**
   * Isolate external log callback failures from connection and shutdown paths.
   * @param {string} msg
   */
  function safeLog(msg) {
    try {
      log(msg)
    } catch {
      // ignore logger exceptions
    }
  }

  const { port, maxConnectionsPerServer, maxPayloadBytes, authTimeoutMs, heartbeatMs } =
    relayLimits(options, false, safeLog)

  /**
   * @typedef {{ platform?: 'darwin'|'linux'|'win32'|'other', version?: string, mode?: 'plugin'|'headless' }} BridgeMeta
   * @typedef {{
   *   ws: import('ws').WebSocket,
   *   connectionId: string,
   *   connId: string,
   *   serverId: string,
   *   entry: BridgeEntry,
   *   openedAt: number,
   *   awaitingPong: boolean,
   *   missedPongs: number,
   *   firstClientMsgAt: number | null,
   *   firstBridgeMsgAt: number | null,
   *   clientFrames: number,
   *   bridgeFrames: number,
   *   clientBytes: number,
   *   bridgeBytes: number,
   *   finalized: boolean,
   *   closeLogged: boolean,
   *   closeCode: number,
   *   closeGraceTimer: ReturnType<typeof setTimeout> | null
   * }} ClientSession
   * @typedef {{
   *   ws: import('ws').WebSocket,
   *   sessions: Map<string, import('ws').WebSocket>,
   *   clients: Map<string, ClientSession>,
   *   alive: boolean,
   *   connectedAt: number,
   *   lastSeenAt: number,
   *   meta?: BridgeMeta
   * }} BridgeEntry
   * @type {Map<string, BridgeEntry>}
   */
  const bridges = new Map()
  /** @type {Set<ClientSession>} */
  const clientClosing = new Set()
  /** @type {Map<import('ws').WebSocket, ReturnType<typeof setTimeout> | null>} */
  const peerClosing = new Map()
  /** @type {Set<import('ws').WebSocket>} */
  const heartbeatClosing = new Set()
  /** @type {Set<import('ws').WebSocket>} */
  const upgradedSockets = new Set()
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const authTimers = new Set()
  let startedAt = Date.now()
  let shuttingDown = false
  /** @type {Promise<void> | null} */
  let closePromise = null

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

  /**
   * @param {number} status
   * @param {string} reason
   * @param {unknown} serverId
   * @param {number | undefined} [activeSessions]
   */
  function logClientRejected(status, reason, serverId, activeSessions, extra) {
    const loggedId =
      reason === 'no-bridge' ? 'unregistered' : logServerId(serverId)
    let line = `client rejected status=${status} reason=${reason} serverId=${loggedId}`
    if (extra && extra.phase) line += ` phase=${extra.phase}`
    if (extra && typeof extra.code === 'number') line += ` code=${extra.code}`
    if (typeof activeSessions === 'number') line += ` activeSessions=${activeSessions}`
    safeLog(line)
  }

  /**
   * @param {import('ws').WebSocket} ws
   */
  function trackUpgraded(ws) {
    upgradedSockets.add(ws)
    ws.on('error', () => {
      // prevent unhandled error crashes; close handlers clean up
    })
    ws.once('close', () => {
      upgradedSockets.delete(ws)
    })
  }

  /**
   * @param {import('ws').WebSocket} ws
   */
  function terminatePeer(ws) {
    try {
      ws.terminate()
    } catch {
      closeWs(ws, CLOSE.GOING_AWAY, 'server shutting down')
    }
  }

  /**
   * @param {ClientSession} session
   */
  function clearClientCloseGrace(session) {
    if (session.closeGraceTimer) {
      clearTimeout(session.closeGraceTimer)
      session.closeGraceTimer = null
    }
    clientClosing.delete(session)
  }

  /**
   * @param {ClientSession} session
   */
  function markClientAlive(session) {
    session.awaitingPong = false
    session.missedPongs = 0
  }

  /**
   * @param {ClientSession} session
   * @param {number} code
   * @param {string} wsReason
   */
  function beginClientClose(session, code, wsReason) {
    closeWs(session.ws, code, wsReason)
    armClientCloseGrace(session)
  }

  /**
   * Bounded hard-close after a graceful WS close. grace 0 means terminate now.
   * @param {ClientSession} session
   */
  function armClientCloseGrace(session) {
    clearClientCloseGrace(session)
    if (session.ws.readyState === 3) return
    if (clientCloseGraceMs <= 0) {
      terminatePeer(session.ws)
      return
    }
    const timer = setTimeout(() => {
      session.closeGraceTimer = null
      clientClosing.delete(session)
      terminatePeer(session.ws)
    }, clientCloseGraceMs)
    timer.unref?.()
    session.closeGraceTimer = timer
    clientClosing.add(session)
    session.ws.once('close', () => {
      clearClientCloseGrace(session)
    })
    if (session.ws.readyState === 3) clearClientCloseGrace(session)
  }

  /**
   * Bounded close for peers that are not yet (or no longer) in a client session.
   * grace 0 terminates immediately; otherwise an unref timer hard-closes the socket.
   * @param {import('ws').WebSocket} ws
   * @param {number} code
   * @param {string} reason
   */
  function closePeerWithGrace(ws, code, reason) {
    const clearPeerGrace = () => {
      const timer = peerClosing.get(ws)
      if (timer) clearTimeout(timer)
      peerClosing.delete(ws)
    }
    if (ws.readyState === 3) {
      clearPeerGrace()
      return
    }
    closeWs(ws, code, reason)
    if (ws.readyState === 3 || clientCloseGraceMs <= 0) {
      clearPeerGrace()
      if (ws.readyState !== 3) terminatePeer(ws)
      return
    }
    const timer = setTimeout(() => {
      peerClosing.set(ws, null)
      terminatePeer(ws)
    }, clientCloseGraceMs)
    timer.unref?.()
    peerClosing.set(ws, timer)
    ws.once('close', clearPeerGrace)
    if (ws.readyState === 3) clearPeerGrace()
  }

  /**
   * @param {ClientSession} session
   * @param {string} reason
   */
  function logClientClosed(session, reason) {
    if (session.closeLogged) return
    session.closeLogged = true
    const now = Date.now()
    const remaining = session.entry.sessions.size
    const firstClient =
      session.firstClientMsgAt == null ? '-' : String(Math.max(0, session.firstClientMsgAt - session.openedAt))
    const firstBridge =
      session.firstBridgeMsgAt == null ? '-' : String(Math.max(0, session.firstBridgeMsgAt - session.openedAt))
    safeLog(
      `client closed serverId=${logServerId(session.serverId)} connId=${session.connId}` +
        ` reason=${reason} code=${session.closeCode}` +
        ` durationMs=${Math.max(0, now - session.openedAt)}` +
        ` firstClientMsgMs=${firstClient} firstBridgeMsgMs=${firstBridge}` +
        ` clientFrames=${session.clientFrames} bridgeFrames=${session.bridgeFrames}` +
        ` clientBytes=${session.clientBytes} bridgeBytes=${session.bridgeBytes}` +
        ` activeSessions=${remaining}`
    )
  }

  /**
   * Idempotent session cleanup: at most one table removal, one wire close, one diagnostic log.
   * @param {ClientSession} session
   * @param {{
   *   reason: string,
   *   code: number,
   *   notifyBridge: boolean,
   *   bridgeCloseCode?: number,
   *   bridgeCloseReason?: string,
   *   closeClient?: boolean,
   *   clientCloseCode?: number,
   *   clientCloseReason?: string,
   *   terminateClient?: boolean
   * }} opts
   */
  function finalizeClientSession(session, opts) {
    if (session.finalized) {
      clearClientCloseGrace(session)
      return
    }
    session.finalized = true
    session.closeCode = opts.code
    clearClientCloseGrace(session)

    const entry = session.entry
    const connectionId = session.connectionId
    const stillThisBridge = bridges.get(session.serverId) === entry && entry.ws === session.entry.ws
    entry.sessions.delete(connectionId)
    entry.clients.delete(connectionId)

    if (
      opts.notifyBridge &&
      stillThisBridge &&
      entry.ws.readyState === 1
    ) {
      try {
        entry.ws.send(
          encodeEnvelope({
            v: WIRE_VERSION,
            type: 'close',
            connectionId,
            code: sanitizeCloseCode(opts.bridgeCloseCode ?? opts.code),
            reason: truncateCloseReason(opts.bridgeCloseReason ?? '')
          })
        )
      } catch {
        // ignore
      }
    }

    logClientClosed(session, opts.reason)

    if (opts.terminateClient) {
      try {
        session.ws.terminate()
      } catch {
        // ignore
      }
      return
    }
    if (opts.closeClient) {
      beginClientClose(session, opts.clientCloseCode ?? opts.code, opts.clientCloseReason ?? '')
    }
  }

  /**
   * @param {ClientSession} session
   * @param {string} reason
   * @param {number} code
   * @param {string} clientCloseReason
   */
  function evictClientSession(session, reason, code, clientCloseReason) {
    finalizeClientSession(session, {
      reason,
      code,
      notifyBridge: true,
      bridgeCloseCode: code,
      bridgeCloseReason: clientCloseReason,
      closeClient: true,
      clientCloseCode: code,
      clientCloseReason
    })
  }

  const server = http.createServer((req, res) => {
    if (shuttingDown) {
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'shutting down' }))
      return
    }
    const pathname = parseRequestPathname(req.url)
    if (!pathname) {
      res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: false, error: 'bad request' }))
      return
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      // Strictly NO bridge counts, serverIds, or tokens
      if (req.method === 'HEAD') {
        res.end()
        return
      }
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
    if (shuttingDown) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      socket.destroy()
      return
    }
    const host = req.headers.host ?? 'localhost'
    let url
    try {
      url = new URL(req.url ?? '/', `http://${host}`)
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      logClientRejected(400, 'bad-url', 'invalid')
      return
    }

    const pathname = url.pathname.replace(/\/+$/, '') || '/'

    if (pathname === '/_bridge') {
      bridgeWss.handleUpgrade(req, socket, head, (ws) => {
        trackUpgraded(ws)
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
        logClientRejected(400, 'invalid-server-id', 'invalid')
        return
      }
      const bridge = bridges.get(serverId)
      if (!bridge || bridge.ws.readyState !== 1) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        socket.destroy()
        logClientRejected(503, 'no-bridge', serverId)
        return
      }
      if (bridge.sessions.size >= maxConnectionsPerServer) {
        socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n')
        socket.destroy()
        logClientRejected(429, 'connection-cap', serverId, bridge.sessions.size)
        return
      }
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        trackUpgraded(ws)
        handleClient(serverId, ws)
      })
      return
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
    socket.destroy()
    logClientRejected(404, 'not-found', 'invalid')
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
      authTimers.delete(authTimer)
      if (!authenticated) {
        closeWs(ws, CLOSE.AUTH_TIMEOUT, 'auth timeout')
      }
    }, authTimeoutMs)
    authTimer.unref?.()
    authTimers.add(authTimer)

    ws.on('message', (data, isBinary) => {
      if (!authenticated) {
        if (shuttingDown) {
          clearTimeout(authTimer)
          authTimers.delete(authTimer)
          terminatePeer(ws)
          return
        }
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
        if (shuttingDown) {
          clearTimeout(authTimer)
          authTimers.delete(authTimer)
          terminatePeer(ws)
          return
        }
        clearTimeout(authTimer)
        authTimers.delete(authTimer)
        authenticated = true
        serverId = msg.serverId
        const meta = sanitizeBridgeMeta(msg.meta)

        const previous = bridges.get(serverId)
        if (previous && previous.ws !== ws) {
          for (const session of [...previous.clients.values()]) {
            finalizeClientSession(session, {
              reason: 'bridge-superseded',
              code: CLOSE.TRY_AGAIN_LATER,
              notifyBridge: false,
              closeClient: true,
              clientCloseCode: CLOSE.TRY_AGAIN_LATER,
              clientCloseReason: 'bridge superseded'
            })
          }
          previous.sessions.clear()
          previous.clients.clear()
          closeWs(previous.ws, CLOSE.SUPERSEDED, 'superseded')
          if (previous.ws.readyState !== 3) {
            if (clientCloseGraceMs <= 0) {
              terminatePeer(previous.ws)
            } else {
              const releaseSuperseded = () => {
                clearTimeout(supersededTimer)
                heartbeatClosing.delete(previous.ws)
              }
              const supersededTimer = setTimeout(() => {
                heartbeatClosing.delete(previous.ws)
                terminatePeer(previous.ws)
              }, clientCloseGraceMs)
              supersededTimer.unref?.()
              heartbeatClosing.add(previous.ws)
              previous.ws.once('close', releaseSuperseded)
              if (previous.ws.readyState === 3) releaseSuperseded()
            }
          }
          bridges.delete(serverId)
        }

        const now = Date.now()
        bridges.set(serverId, {
          ws,
          sessions: new Map(),
          clients: new Map(),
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
        safeLog(`bridge authenticated serverId=${serverId}`)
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
        safeLog(`bridge envelope error: ${err instanceof Error ? err.message : String(err)}`)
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
      authTimers.delete(authTimer)
      if (serverId && bridges.get(serverId)?.ws === ws) {
        const entry = bridges.get(serverId)
        for (const session of [...entry.clients.values()]) {
          finalizeClientSession(session, {
            reason: shuttingDown ? 'server-shutdown' : 'bridge-disconnected',
            code: CLOSE.TRY_AGAIN_LATER,
            notifyBridge: false,
            closeClient: !shuttingDown,
            clientCloseCode: CLOSE.TRY_AGAIN_LATER,
            clientCloseReason: 'bridge unavailable',
            terminateClient: shuttingDown
          })
        }
        entry.sessions.clear()
        entry.clients.clear()
        bridges.delete(serverId)
        safeLog(`bridge closed serverId=${serverId}`)
      }
    })

    ws.on('error', () => {
      // close handler cleans up
    })
  }

  /**
   * @param {BridgeEntry} entry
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
    const session = entry.clients.get(connectionId)
    const client = entry.sessions.get(connectionId)
    if (!session || !client || session.finalized) return
    if (client.readyState !== 1) return

    if (header.type === 'data') {
      const opcode = header.opcode === 'text' ? 'text' : 'binary'
      /** @type {string | Buffer} */
      let outbound
      let frameBytes
      if (opcode === 'text') {
        outbound = Buffer.from(payload).toString('utf8')
        frameBytes = Buffer.byteLength(outbound)
      } else {
        outbound = Buffer.from(payload)
        frameBytes = outbound.byteLength
      }
      if (clientMaxBufferedBytes > 0) {
        const pending = client.bufferedAmount
        if (pending >= clientMaxBufferedBytes || pending + frameBytes > clientMaxBufferedBytes) {
          evictClientSession(session, 'client-backpressure', CLOSE.TRY_AGAIN_LATER, 'Client send buffer exceeded')
          return
        }
      }
      try {
        if (opcode === 'text') {
          client.send(outbound)
        } else {
          client.send(outbound, { binary: true })
        }
        const now = Date.now()
        if (session.firstBridgeMsgAt == null) session.firstBridgeMsgAt = now
        session.bridgeFrames += 1
        session.bridgeBytes += frameBytes
      } catch {
        // ignore backpressure / closed
      }
      return
    }

    if (header.type === 'close') {
      const code = sanitizeCloseCode(header.code ?? CLOSE.NORMAL)
      finalizeClientSession(session, {
        reason: 'bridge-close',
        code,
        notifyBridge: false,
        closeClient: true,
        clientCloseCode: header.code ?? CLOSE.NORMAL,
        clientCloseReason: header.reason ?? ''
      })
    }
  }

  /**
   * @param {string} serverId
   * @param {import('ws').WebSocket} client
   */
  function handleClient(serverId, client) {
    if (shuttingDown) {
      terminatePeer(client)
      return
    }
    const entry = bridges.get(serverId)
    if (!entry || entry.ws.readyState !== 1) {
      closePeerWithGrace(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
      logClientRejected(503, 'no-bridge', serverId, undefined, {
        phase: 'post-upgrade',
        code: CLOSE.TRY_AGAIN_LATER
      })
      return
    }
    if (entry.sessions.size >= maxConnectionsPerServer) {
      closePeerWithGrace(client, CLOSE.TRY_AGAIN_LATER, 'connection cap exceeded')
      logClientRejected(429, 'connection-cap', serverId, entry.sessions.size, {
        phase: 'post-upgrade',
        code: CLOSE.TRY_AGAIN_LATER
      })
      return
    }

    const connectionId = cryptoRandomId()
    const now = Date.now()
    /** @type {ClientSession} */
    const session = {
      ws: client,
      connectionId,
      connId: logConnId(connectionId),
      serverId,
      entry,
      openedAt: now,
      awaitingPong: false,
      missedPongs: 0,
      firstClientMsgAt: null,
      firstBridgeMsgAt: null,
      clientFrames: 0,
      bridgeFrames: 0,
      clientBytes: 0,
      bridgeBytes: 0,
      finalized: false,
      closeLogged: false,
      closeCode: CLOSE.NORMAL,
      closeGraceTimer: null
    }
    entry.sessions.set(connectionId, client)
    entry.clients.set(connectionId, session)

    try {
      entry.ws.send(
        encodeEnvelope({
          v: WIRE_VERSION,
          type: 'open',
          connectionId
        })
      )
    } catch {
      session.finalized = true
      entry.sessions.delete(connectionId)
      entry.clients.delete(connectionId)
      closePeerWithGrace(client, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable')
      logClientRejected(503, 'bridge-open-failed', serverId, entry.sessions.size, {
        phase: 'post-upgrade',
        code: CLOSE.TRY_AGAIN_LATER
      })
      return
    }

    safeLog(
      `client opened serverId=${logServerId(serverId)} connId=${session.connId} activeSessions=${entry.sessions.size}`
    )

    client.on('pong', () => {
      if (!session.finalized) markClientAlive(session)
    })
    client.on('ping', () => {
      if (!session.finalized) markClientAlive(session)
    })

    client.on('message', (data, isBinary) => {
      if (session.finalized) return
      markClientAlive(session)
      if (bridges.get(serverId) !== entry) return
      const payload = Buffer.isBuffer(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data)
      if (payload.byteLength > maxPayloadBytes) {
        closeWs(client, CLOSE.MESSAGE_TOO_BIG, 'payload too large')
        return
      }
      const msgAt = Date.now()
      if (session.firstClientMsgAt == null) session.firstClientMsgAt = msgAt
      session.clientFrames += 1
      session.clientBytes += payload.byteLength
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
      clearClientCloseGrace(session)
      if (session.finalized) return
      const reason =
        reasonBuf && reasonBuf.length
          ? Buffer.from(reasonBuf).toString('utf8')
          : ''
      const closeCode = typeof code === 'number' ? code : CLOSE.ABNORMAL
      finalizeClientSession(session, {
        reason: shuttingDown ? 'server-shutdown' : 'client-close',
        code: closeCode,
        notifyBridge: !shuttingDown,
        bridgeCloseCode: sanitizeCloseCode(closeCode),
        bridgeCloseReason: truncateCloseReason(reason)
      })
    })

    client.on('error', () => {
      // close cleans up
    })
  }

  // WS-level ping/pong liveness sweep
  function closeHeartbeatSocket(ws, code, reason) {
    if (ws.readyState === 3) return
    closeWs(ws, code, reason)
    if (ws.readyState === 3) return
    const timer = setTimeout(() => {
      heartbeatClosing.delete(ws)
      ws.terminate()
    }, HEARTBEAT_CLOSE_GRACE_MS)
    timer.unref?.()
    heartbeatClosing.add(ws)
    ws.once('close', () => {
      clearTimeout(timer)
      heartbeatClosing.delete(ws)
    })
    if (ws.readyState === 3) {
      clearTimeout(timer)
      heartbeatClosing.delete(ws)
    }
  }

  function retireBridge(id, entry, reason) {
    if (bridges.get(id) !== entry) return
    bridges.delete(id)
    for (const session of [...entry.clients.values()]) {
      finalizeClientSession(session, {
        reason: 'bridge-heartbeat-timeout',
        code: CLOSE.TRY_AGAIN_LATER,
        notifyBridge: false,
        closeClient: true,
        clientCloseCode: CLOSE.TRY_AGAIN_LATER,
        clientCloseReason: 'bridge unavailable'
      })
    }
    entry.sessions.clear()
    entry.clients.clear()
    closeHeartbeatSocket(entry.ws, CLOSE.GOING_AWAY, reason)
  }

  const sweep = setInterval(() => {
    for (const [id, entry] of bridges) {
      if (entry.ws.readyState !== 1) continue
      if (!entry.alive) {
        retireBridge(id, entry, 'heartbeat miss')
        safeLog(`bridge heartbeat miss serverId=${id}`)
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

  /** @type {ReturnType<typeof setInterval> | null} */
  let clientSweep = null
  if (clientHeartbeatMs > 0) {
    clientSweep = setInterval(() => {
      for (const [, entry] of bridges) {
        for (const session of [...entry.clients.values()]) {
          if (session.finalized) continue
          const clientWs = session.ws
          if (clientWs.readyState !== 1) {
            if (clientWs.readyState === 2 || clientWs.readyState === 3) {
              const stillClosing = clientWs.readyState === 2
              finalizeClientSession(session, {
                reason: shuttingDown ? 'server-shutdown' : 'client-close',
                code: CLOSE.GOING_AWAY,
                notifyBridge: !shuttingDown,
                bridgeCloseCode: CLOSE.GOING_AWAY,
                closeClient: stillClosing,
                clientCloseCode: CLOSE.GOING_AWAY,
                clientCloseReason: ''
              })
            }
            continue
          }
          if (session.awaitingPong) {
            session.missedPongs += 1
            if (session.missedPongs >= clientHeartbeatMaxMisses) {
              evictClientSession(
                session,
                'client-heartbeat-timeout',
                CLOSE.GOING_AWAY,
                'Client heartbeat timeout'
              )
              continue
            }
          }
          session.awaitingPong = true
          try {
            clientWs.ping()
          } catch {
            finalizeClientSession(session, {
              reason: 'client-heartbeat-timeout',
              code: CLOSE.GOING_AWAY,
              notifyBridge: true,
              bridgeCloseCode: CLOSE.GOING_AWAY,
              bridgeCloseReason: 'Client heartbeat timeout',
              terminateClient: true
            })
          }
        }
      }
    }, clientHeartbeatMs)
    if (typeof clientSweep.unref === 'function') clientSweep.unref()
  }

  let listening = false

  async function listen() {
    if (shuttingDown) throw new Error('Relay server is closed')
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

  function close() {
    if (closePromise) return closePromise
    shuttingDown = true
    /** @type {() => void} */
    let resolveClose = () => {}
    /** @type {(err: unknown) => void} */
    let rejectClose = () => {}
    closePromise = new Promise((resolve, reject) => {
      resolveClose = resolve
      rejectClose = reject
    })
    void (async () => {
      try {
        clearInterval(sweep)
        if (clientSweep) clearInterval(clientSweep)
        for (const timer of authTimers) clearTimeout(timer)
        authTimers.clear()
        for (const ws of heartbeatClosing) terminatePeer(ws)
        heartbeatClosing.clear()
        for (const session of [...clientClosing]) {
          clearClientCloseGrace(session)
          terminatePeer(session.ws)
        }
        clientClosing.clear()
        for (const [ws, timer] of [...peerClosing]) {
          if (timer) clearTimeout(timer)
          peerClosing.delete(ws)
          terminatePeer(ws)
        }
        peerClosing.clear()
        for (const [, entry] of bridges) {
          for (const session of [...entry.clients.values()]) {
            clearClientCloseGrace(session)
            finalizeClientSession(session, {
              reason: 'server-shutdown',
              code: CLOSE.GOING_AWAY,
              notifyBridge: false,
              terminateClient: true
            })
          }
          for (const [, client] of entry.sessions) {
            terminatePeer(client)
          }
          terminatePeer(entry.ws)
        }
        bridges.clear()
        for (const ws of [...upgradedSockets]) terminatePeer(ws)
        for (const ws of bridgeWss.clients) terminatePeer(ws)
        for (const ws of clientWss.clients) terminatePeer(ws)
        // Force-drop any remaining HTTP/WS sockets so wss.close() cannot hang the test runner.
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
        await new Promise((resolve) => {
          let remaining = 2
          let settled = false
          /** @type {ReturnType<typeof setTimeout> | null} */
          let fallback = null
          const done = () => {
            if (settled) return
            settled = true
            if (fallback) {
              clearTimeout(fallback)
              fallback = null
            }
            resolve(undefined)
          }
          const oneClosed = () => {
            remaining -= 1
            if (remaining <= 0) server.close(done)
          }
          bridgeWss.close(oneClosed)
          clientWss.close(oneClosed)
          // Hard deadline — never block deactivate / tests indefinitely
          fallback = setTimeout(() => {
            try {
              server.close(done)
            } catch {
              done()
            }
          }, 500)
          fallback.unref?.()
        })
        listening = false
        resolveClose()
      } catch (err) {
        rejectClose(err)
      }
    })()
    return closePromise
  }

  return {
    server,
    listen,
    close,
    getAddress,
    /** @internal test helper */
    _bridges: bridges,
    /** @internal test helper */
    _heartbeatClosing: heartbeatClosing,
    /** @internal test helper */
    _clientClosing: clientClosing,
    /** @internal test helper */
    _peerClosing: peerClosing
  }
}

function cryptoRandomId() {
  return createHash('sha256')
    .update(String(Date.now()) + Math.random())
    .digest('hex')
    .slice(0, 32)
}

export function readEnvConfig() {
  const token = process.env.ORCA_TUNNEL_TOKEN ?? ''
  return {
    bind: process.env.ORCA_TUNNEL_BIND ?? '127.0.0.1',
    token,
    ...relayLimits(process.env, true, (message) => console.error(`[orca-tunnel] ${message}`)),
    clientHeartbeatMs: normalizeTimerMs(
      process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MS,
      DEFAULT_CLIENT_HEARTBEAT_MS
    ),
    clientHeartbeatMaxMisses: normalizeHeartbeatMisses(
      process.env.ORCA_TUNNEL_CLIENT_HEARTBEAT_MISSES,
      DEFAULT_CLIENT_HEARTBEAT_MISSES
    ),
    clientMaxBufferedBytes: normalizeBufferedBytes(
      process.env.ORCA_TUNNEL_CLIENT_MAX_BUFFERED_BYTES,
      DEFAULT_CLIENT_MAX_BUFFERED_BYTES
    )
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
