#!/usr/bin/env node
/**
 * Headless Orca Tunnel bridge daemon (Node 22+, zero npm deps).
 * Reuses ../../src/wire.mjs for binary frames; reports meta.mode = headless.
 * Local side is a real WebSocket client to ws://127.0.0.1:<port>/ (not raw TCP).
 */
import net from 'node:net'
import process from 'node:process'
import tls from 'node:tls'
import { pathToFileURL } from 'node:url'
import {
  CLOSE,
  decodeEnvelope,
  encodeEnvelope,
  makePongHeader,
  sanitizeCloseCode,
  truncateCloseReason,
  validateServerId,
  validateToken,
  WIRE_VERSION
} from '../../src/wire.mjs'

const VERSION = '0.3.0'
const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3
const LOCAL_CONNECT_TIMEOUT_MS = 10_000
const LOCAL_CLOSE_GRACE_MS = 200
const MAX_EARLY_FRAMES = 32
const MAX_EARLY_BYTES = 1024 * 1024

/** Force-destroy a TCP socket (native WS has no terminate()). */
export function killSocket(s, reset = true) {
  if (!s || s.destroyed) return
  try {
    const fullyOpen =
      !s.readableEnded &&
      !s.writableEnded &&
      /** @type {net.Socket & { readyState?: string }} */ (s).readyState === 'open'
    if (reset && fullyOpen && typeof s.resetAndDestroy === 'function') {
      s.resetAndDestroy()
    } else {
      s.destroy()
    }
  } catch {
    try {
      s.destroy()
    } catch {
      /* ignore */
    }
  }
}

/**
 * Rewrite the HTTP Upgrade Host header to the original upstream authority.
 * Buffers until the header block is complete. Returns null while incomplete.
 * @param {Buffer} chunk
 * @param {string} authority
 * @param {{ buf: Buffer | null, done: boolean }} state
 * @returns {Buffer | null}
 */
export function rewriteUpgradeHost(chunk, authority, state) {
  if (state.done) return chunk
  state.buf = state.buf ? Buffer.concat([state.buf, chunk]) : Buffer.from(chunk)
  const text = state.buf.toString('latin1')
  const end = text.indexOf('\r\n\r\n')
  if (end < 0) {
    if (state.buf.length > 65536) {
      const err = new Error('HTTP upgrade headers too large')
      throw err
    }
    return null
  }
  let head = text.slice(0, end)
  const bodyStart = Buffer.byteLength(text.slice(0, end + 4), 'latin1')
  const body = state.buf.subarray(bodyStart)
  if (/^Host:/im.test(head)) {
    head = head.replace(/^Host:\s*[^\r\n]*/im, `Host: ${authority}`)
  } else {
    const nl = head.indexOf('\r\n')
    if (nl < 0) {
      head = `${head}\r\nHost: ${authority}`
    } else {
      head = `${head.slice(0, nl)}\r\nHost: ${authority}${head.slice(nl)}`
    }
  }
  state.done = true
  state.buf = null
  return Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), body])
}

function isIpHostname(hostname) {
  let h = String(hostname || '')
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  return net.isIP(h) !== 0
}

/** Sync conversion for ArrayBuffer / views — no microtask. */
export function toUint8ArraySync(data) {
  if (data == null) return null
  if (data instanceof Uint8Array) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data
      : new Uint8Array(data)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null
}

function redact(text, secrets) {
  let out = String(text)
  for (const s of secrets) {
    if (!s || s.length < 8) continue
    out = out.split(s).join('[REDACTED]')
  }
  return out
}

function isLoopbackHostname(hostname) {
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  if (h === 'localhost' || h === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  const octets = m.slice(1).map(Number)
  if (octets.some((n) => n > 255)) return false
  return h.startsWith('127.')
}

function parseRelayHost(raw) {
  const host = String(raw || '').trim()
  if (!host || /\s/.test(host) || host.includes('://') || host.includes('/') || host.includes('@')) {
    throw new Error('invalid ORCA_TUNNEL_RELAY_HOST')
  }
  let hostname = host
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    hostname = host.slice(1, end)
  } else if (host.includes(':') && host.lastIndexOf(':') > 0) {
    hostname = host.slice(0, host.lastIndexOf(':'))
  }
  return { host, hostname }
}

function platformMeta() {
  const p = process.platform
  return p === 'darwin' || p === 'linux' || p === 'win32' ? p : 'other'
}

function log(level, msg, secrets) {
  console.error(`[orca-tunnel-bridge] ${level}: ${redact(msg, secrets)}`)
}

/** Normalize WS message data to Uint8Array (Blob / ArrayBuffer / views). */
export async function toUint8Array(data) {
  if (data == null) return new Uint8Array(0)
  if (data instanceof Uint8Array) {
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data
      : new Uint8Array(data)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer())
  }
  if (typeof data === 'string') return new TextEncoder().encode(data)
  return new Uint8Array(0)
}

export function loadBridgeConfig(envMap = process.env) {
  const get = (k, fb = '') => {
    const v = envMap[k]
    return typeof v === 'string' && v.length > 0 ? v : fb
  }
  const relayHost = get('ORCA_TUNNEL_RELAY_HOST')
  const serverId = get('ORCA_TUNNEL_SERVER_ID')
  const token = get('ORCA_TUNNEL_TOKEN')
  const localPort = Number.parseInt(get('ORCA_TUNNEL_LOCAL_PORT', '6768'), 10)
  const localPathRaw = get('ORCA_TUNNEL_LOCAL_PATH', '/')
  const allowInsecure = get('ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK', '') === '1'
  if (!relayHost) throw new Error('ORCA_TUNNEL_RELAY_HOST is required')
  if (!validateServerId(serverId)) throw new Error('ORCA_TUNNEL_SERVER_ID is invalid')
  if (!validateToken(token)) throw new Error('ORCA_TUNNEL_TOKEN is invalid')
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error('ORCA_TUNNEL_LOCAL_PORT is invalid')
  }
  const localPath = localPathRaw.startsWith('/') ? localPathRaw : `/${localPathRaw}`
  const { host, hostname } = parseRelayHost(relayHost)
  const loopback = isLoopbackHostname(hostname)
  const scheme = loopback && allowInsecure ? 'ws' : 'wss'
  if (scheme === 'ws' && !loopback) {
    throw new Error('plaintext ws:// is only allowed for loopback hosts')
  }
  return {
    relayHost: host,
    serverId,
    token,
    localPort,
    localPath,
    allowInsecureLoopback: allowInsecure,
    bridgeUrl: `${scheme}://${host}/_bridge`,
    secrets: [token]
  }
}

/**
 * @param {ReturnType<typeof loadBridgeConfig>} cfg
 * @param {{ WebSocketImpl?: typeof WebSocket, LocalWebSocketImpl?: typeof WebSocket, signal?: AbortSignal, tlsCa?: string | Buffer | Array<string | Buffer> }} [opts]
 */
export async function runBridgeDaemon(cfg, opts = {}) {
  const BridgeWS = opts.WebSocketImpl ?? globalThis.WebSocket
  const LocalWS = opts.LocalWebSocketImpl ?? opts.WebSocketImpl ?? globalThis.WebSocket
  if (typeof BridgeWS !== 'function') throw new Error('WebSocket is not available')
  if (typeof LocalWS !== 'function') throw new Error('Local WebSocket is not available')

  let stopped = false
  /** @type {import('ws').WebSocket | WebSocket | null} */
  let bridge = null
  /** @type {net.Socket | null} */
  let bridgeSock = null
  /** @type {Map<string, LocalSession>} */
  const locals = new Map()
  let heartbeatTimer = null
  let reconnectAttempt = 0
  /** @type {(() => void) | null} */
  let resolveClosedWait = null
  /** @type {(() => void) | null} */
  let resolveReconnectWait = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null
  /** @type {(() => void) | null} */
  let cancelConnectOnce = null
  /** @type {{ dispose: () => void } | null} */
  let currentBridgeDial = null
  let bridgeDialGen = 0
  const secrets = cfg.secrets
  /** Optional PEM CA bundle for tests (never disables verification). */
  const tlsCa = opts.tlsCa

  const disposeBridgeDial = () => {
    if (!currentBridgeDial) return
    const d = currentBridgeDial
    currentBridgeDial = null
    try {
      d.dispose()
    } catch {
      /* ignore */
    }
  }

  /**
   * @typedef {{
   *   connectionId: string,
   *   local: any,
   *   early: Array<{ opcode: 'text'|'binary', payload: Uint8Array }>,
   *   earlyBytes: number,
   *   opened: boolean,
   *   closed: boolean,
   *   connectTimer: ReturnType<typeof setTimeout> | null,
   *   closeGraceTimer: ReturnType<typeof setTimeout> | null,
   *   sendChain: Promise<unknown>,
   *   clientSock: net.Socket | null,
   *   upstreamSock: net.Socket | null,
   *   proxyServer: net.Server | null
   * }} LocalSession
   */

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const destroyLocal = (session, code = CLOSE.NORMAL, reason = 'shutdown') => {
    if (!session || session.closed) return
    session.closed = true
    if (session.connectTimer) {
      clearTimeout(session.connectTimer)
      session.connectTimer = null
    }
    if (session.closeGraceTimer) {
      clearTimeout(session.closeGraceTimer)
      session.closeGraceTimer = null
    }
    const local = session.local
    session.local = null
    session.early = []
    session.earlyBytes = 0
    if (local) {
      try {
        const rs = local.readyState
        if (rs === WS_CONNECTING || rs === WS_OPEN) {
          const sendable = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
          local.close(sendable, truncateCloseReason(reason))
        }
      } catch {
        try {
          local.close?.()
        } catch {
          /* ignore */
        }
      }
      try {
        if (typeof local.terminate === 'function') local.terminate()
      } catch {
        /* ignore */
      }
    }
    try {
      session.proxyServer?.close()
    } catch {
      /* ignore */
    }
    session.proxyServer = null
    // Keep tracking until grace expires so we can force-kill unresponsive peers.
    session.closeGraceTimer = setTimeout(() => {
      session.closeGraceTimer = null
      killSocket(session.upstreamSock)
      killSocket(session.clientSock)
      session.upstreamSock = null
      session.clientSock = null
      locals.delete(session.connectionId)
    }, LOCAL_CLOSE_GRACE_MS)
    session.closeGraceTimer.unref?.()
  }

  const cleanupLocals = () => {
    for (const session of [...locals.values()]) {
      destroyLocal(session)
    }
  }

  const closeBridgeSocket = () => {
    clearHeartbeat()
    cleanupLocals()
    disposeBridgeDial()
    if (bridge) {
      try {
        bridge.close(CLOSE.NORMAL, 'shutdown')
      } catch {
        try {
          bridge.close?.()
        } catch {
          /* ignore */
        }
      }
      const sock = bridgeSock
      bridge = null
      bridgeSock = null
      const t = setTimeout(() => killSocket(sock), LOCAL_CLOSE_GRACE_MS)
      t.unref?.()
    }
    if (resolveClosedWait) {
      const r = resolveClosedWait
      resolveClosedWait = null
      r()
    }
  }

  const stop = () => {
    stopped = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (resolveReconnectWait) {
      const r = resolveReconnectWait
      resolveReconnectWait = null
      r()
    }
    if (cancelConnectOnce) {
      const c = cancelConnectOnce
      cancelConnectOnce = null
      c()
    }
    closeBridgeSocket()
  }

  const onSignal = () => {
    log('info', 'signal received — shutting down', secrets)
    stop()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const onAbort = () => stop()
  if (opts.signal) {
    if (opts.signal.aborted) stop()
    else opts.signal.addEventListener('abort', onAbort, { once: true })
  }

  const sendBridgeBinary = (header, payload) => {
    if (!bridge || bridge.readyState !== WS_OPEN) return
    try {
      bridge.send(encodeEnvelope(header, payload))
    } catch (err) {
      log('warn', `bridge send failed: ${err}`, secrets)
    }
  }

  const flushEarly = (session) => {
    const local = session.local
    if (!local || !session.opened) return
    for (const frame of session.early) {
      try {
        if (frame.opcode === 'text') local.send(new TextDecoder().decode(frame.payload))
        else local.send(frame.payload)
      } catch {
        /* ignore */
      }
    }
    session.early = []
    session.earlyBytes = 0
  }

  const openLocal = (connectionId) => {
    if (locals.has(connectionId) || stopped) return
    /** @type {LocalSession} */
    const session = {
      connectionId,
      local: null,
      early: [],
      earlyBytes: 0,
      opened: false,
      closed: false,
      connectTimer: null,
      closeGraceTimer: null,
      sendChain: Promise.resolve(),
      clientSock: null,
      upstreamSock: null,
      proxyServer: null
    }
    locals.set(connectionId, session)

    session.connectTimer = setTimeout(() => {
      if (session.opened || session.closed) return
      log('warn', `local connect timeout for ${connectionId}`, secrets)
      destroyLocal(session, CLOSE.TRY_AGAIN_LATER, 'local connect timeout')
      sendBridgeBinary({
        v: WIRE_VERSION,
        type: 'close',
        connectionId,
        code: CLOSE.TRY_AGAIN_LATER,
        reason: 'local runtime unavailable'
      })
    }, LOCAL_CONNECT_TIMEOUT_MS)

    const bindLocalHandlers = (local) => {
      session.local = local
      local.addEventListener('open', () => {
        if (session.closed) return
        if (session.connectTimer) {
          clearTimeout(session.connectTimer)
          session.connectTimer = null
        }
        session.opened = true
        flushEarly(session)
      })
      local.addEventListener('message', (ev) => {
        if (session.closed || stopped) return
        const data = ev.data
        session.sendChain = session.sendChain.then(async () => {
          if (session.closed || stopped) return
          try {
            if (typeof data === 'string') {
              sendBridgeBinary(
                { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'text' },
                new TextEncoder().encode(data)
              )
              return
            }
            const sync = toUint8ArraySync(data)
            const payload = sync ?? (await toUint8Array(data))
            if (session.closed || stopped) return
            sendBridgeBinary(
              { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' },
              payload
            )
          } catch (err) {
            log('warn', `local→bridge failed: ${err}`, secrets)
          }
        })
      })
      local.addEventListener('close', (ev) => {
        if (session.closed) return
        const code = sanitizeCloseCode(ev?.code)
        const reason = truncateCloseReason(ev?.reason ?? '')
        destroyLocal(session, code, reason)
        sendBridgeBinary({
          v: WIRE_VERSION,
          type: 'close',
          connectionId,
          code,
          reason: reason || (session.opened ? 'local closed' : 'local runtime unavailable')
        })
      })
      local.addEventListener('error', () => {
        if (session.closed || session.opened) return
        destroyLocal(session, CLOSE.TRY_AGAIN_LATER, 'local runtime unavailable')
        sendBridgeBinary({
          v: WIRE_VERSION,
          type: 'close',
          connectionId,
          code: CLOSE.TRY_AGAIN_LATER,
          reason: 'local runtime unavailable'
        })
      })
    }

    // Dial via 1-shot loopback proxy; attach handlers synchronously when WS is constructed.
    const proxy = net.createServer((clientSock) => {
      try {
        proxy.close()
      } catch {
        /* ignore */
      }
      session.clientSock = clientSock
      const upstream = net.connect(cfg.localPort, '127.0.0.1')
      session.upstreamSock = upstream
      clientSock.on('error', () => killSocket(upstream))
      upstream.on('error', () => killSocket(clientSock))
      upstream.on('data', (chunk) => {
        if (!clientSock.destroyed && clientSock.writable) {
          if (!clientSock.write(chunk) && !upstream.isPaused()) upstream.pause()
        }
      })
      clientSock.on('drain', () => upstream.resume())
      upstream.on('end', () => {
        if (!clientSock.destroyed && clientSock.writable) clientSock.end()
      })
      clientSock.on('data', (chunk) => {
        if (!upstream.destroyed && upstream.writable) {
          if (!upstream.write(chunk) && !clientSock.isPaused()) clientSock.pause()
        }
      })
      upstream.on('drain', () => clientSock.resume())
      clientSock.on('end', () => {
        if (!upstream.destroyed && upstream.writable) upstream.end()
      })
    })
    session.proxyServer = proxy
    proxy.once('error', (err) => {
      log('warn', `local proxy failed: ${err}`, secrets)
      if (!session.closed) {
        session.closed = true
        if (session.connectTimer) {
          clearTimeout(session.connectTimer)
          session.connectTimer = null
        }
        locals.delete(connectionId)
        sendBridgeBinary({
          v: WIRE_VERSION,
          type: 'close',
          connectionId,
          code: CLOSE.TRY_AGAIN_LATER,
          reason: 'local runtime unavailable'
        })
      }
    })
    proxy.listen(0, '127.0.0.1', () => {
      if (session.closed || stopped) {
        try {
          proxy.close()
        } catch {
          /* ignore */
        }
        return
      }
      const addr = proxy.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      let local
      try {
        local = new LocalWS(`ws://127.0.0.1:${port}${cfg.localPath}`)
      } catch (err) {
        log('warn', `local WS construct failed: ${err}`, secrets)
        try {
          proxy.close()
        } catch {
          /* ignore */
        }
        if (!session.closed) {
          session.closed = true
          if (session.connectTimer) {
            clearTimeout(session.connectTimer)
            session.connectTimer = null
          }
          locals.delete(connectionId)
          sendBridgeBinary({
            v: WIRE_VERSION,
            type: 'close',
            connectionId,
            code: CLOSE.TRY_AGAIN_LATER,
            reason: 'local runtime unavailable'
          })
        }
        return
      }
      try {
        local.binaryType = 'arraybuffer'
      } catch {
        /* ignore */
      }
      bindLocalHandlers(local)
    })
  }

  const forwardToLocal = (connectionId, opcode, payload) => {
    const session = locals.get(connectionId)
    if (!session || session.closed) return
    const local = session.local
    if (!local || !session.opened || local.readyState === WS_CONNECTING) {
      if (
        session.early.length >= MAX_EARLY_FRAMES ||
        session.earlyBytes + payload.byteLength > MAX_EARLY_BYTES
      ) {
        destroyLocal(session, CLOSE.MESSAGE_TOO_BIG, 'early buffer exceeded')
        sendBridgeBinary({
          v: WIRE_VERSION,
          type: 'close',
          connectionId,
          code: CLOSE.MESSAGE_TOO_BIG,
          reason: 'early buffer exceeded'
        })
        return
      }
      session.early.push({ opcode, payload })
      session.earlyBytes += payload.byteLength
      return
    }
    if (local.readyState !== WS_OPEN) return
    try {
      if (opcode === 'text') local.send(new TextDecoder().decode(payload))
      else local.send(payload)
    } catch (err) {
      log('warn', `bridge→local failed: ${err}`, secrets)
    }
  }

  const handleEnvelope = (header, payload) => {
    if (header.type === 'open' && typeof header.connectionId === 'string') {
      openLocal(header.connectionId)
      return
    }
    if (header.type === 'data' && typeof header.connectionId === 'string') {
      const opcode = header.opcode === 'text' ? 'text' : 'binary'
      forwardToLocal(header.connectionId, opcode, payload)
      return
    }
    if (header.type === 'close' && typeof header.connectionId === 'string') {
      const session = locals.get(header.connectionId)
      if (session) {
        destroyLocal(
          session,
          sanitizeCloseCode(header.code),
          truncateCloseReason(header.reason ?? '')
        )
      }
      return
    }
    if (header.type === 'ping') {
      sendBridgeBinary(makePongHeader(typeof header.ts === 'number' ? header.ts : Date.now()))
    }
  }

  const dialBridge = () =>
    new Promise((resolve, reject) => {
      let target
      try {
        target = new URL(cfg.bridgeUrl)
      } catch (err) {
        reject(err)
        return
      }
      const useTls = target.protocol === 'wss:'
      if (!useTls && target.protocol !== 'ws:') {
        reject(new Error(`unsupported bridge URL protocol: ${target.protocol}`))
        return
      }
      if (!useTls && !(cfg.allowInsecureLoopback && isLoopbackHostname(target.hostname))) {
        reject(new Error('plaintext ws:// bridge requires allowInsecureLoopback on loopback'))
        return
      }
      const targetPort = Number(target.port || (useTls ? 443 : 80))
      const rawHost = target.hostname
      // URL.hostname may keep IPv6 brackets (`[::1]`); strip before net/tls.connect.
      let connectHost =
        rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
      if (connectHost === 'localhost') connectHost = '127.0.0.1'
      const authority = target.host
      const servername = isIpHostname(rawHost) ? undefined : rawHost
      /** @type {net.Socket | tls.TLSSocket | null} */
      let clientSock = null
      /** @type {net.Socket | tls.TLSSocket | null} */
      let upstream = null
      let disposed = false
      const hostRewrite = { buf: null, done: false }

      const dispose = () => {
        if (disposed) return
        disposed = true
        try {
          proxy.close()
        } catch {
          /* ignore */
        }
        killSocket(upstream)
        killSocket(clientSock)
        upstream = null
        clientSock = null
      }

      const bindPipe = (sock, up) => {
        sock.on('error', () => killSocket(up))
        up.on('error', () => killSocket(sock))
        up.on('data', (chunk) => {
          if (!sock.destroyed && sock.writable) {
            if (!sock.write(chunk) && !up.isPaused()) up.pause()
          }
        })
        sock.on('drain', () => up.resume())
        up.on('end', () => {
          if (!sock.destroyed && sock.writable) sock.end()
        })
        sock.on('data', (chunk) => {
          if (up.destroyed || !up.writable) return
          try {
            const out = rewriteUpgradeHost(chunk, authority, hostRewrite)
            if (out == null) return
            if (!up.write(out) && !sock.isPaused()) sock.pause()
          } catch {
            killSocket(sock)
            killSocket(up)
          }
        })
        up.on('drain', () => sock.resume())
        sock.on('end', () => {
          if (!up.destroyed && up.writable) up.end()
        })
      }

      const proxy = net.createServer((sock) => {
        try {
          proxy.close()
        } catch {
          /* ignore */
        }
        if (disposed) {
          killSocket(sock)
          return
        }
        clientSock = sock
        bridgeSock = sock
        if (useTls) {
          /** @type {tls.ConnectionOptions} */
          const tlsOpts = {
            host: connectHost,
            port: targetPort,
            servername,
            rejectUnauthorized: true
          }
          if (tlsCa) tlsOpts.ca = tlsCa
          upstream = tls.connect(tlsOpts)
        } else {
          upstream = net.connect(targetPort, connectHost)
        }
        bindPipe(sock, upstream)
      })
      proxy.once('error', (err) => {
        dispose()
        reject(err)
      })
      proxy.listen(0, '127.0.0.1', () => {
        if (disposed) {
          reject(new Error('bridge dial disposed'))
          return
        }
        const addr = proxy.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        const localUrl = `ws://127.0.0.1:${port}${target.pathname}${target.search}`
        let ws
        try {
          ws = new BridgeWS(localUrl)
        } catch (err) {
          dispose()
          reject(err)
          return
        }
        try {
          ws.binaryType = 'arraybuffer'
        } catch {
          /* ignore */
        }
        resolve({ ws, dispose })
      })
    })

  const connectOnce = () =>
    new Promise((resolve) => {
      let settled = false
      /** @type {ReturnType<typeof setTimeout> | null} */
      let authTimer = null
      let ws = null
      const dialGen = ++bridgeDialGen
      const finish = (ok) => {
        if (settled) return
        settled = true
        if (cancelConnectOnce) cancelConnectOnce = null
        if (authTimer) {
          clearTimeout(authTimer)
          authTimer = null
        }
        if (!ok && dialGen === bridgeDialGen) {
          disposeBridgeDial()
          if (bridge === ws) {
            bridge = null
            bridgeSock = null
          }
        }
        resolve(ok)
      }
      cancelConnectOnce = () => {
        if (authTimer) {
          clearTimeout(authTimer)
          authTimer = null
        }
        if (ws) {
          try {
            ws.close(CLOSE.NORMAL, 'shutdown')
          } catch {
            /* ignore */
          }
          try {
            if (typeof ws.terminate === 'function') ws.terminate()
          } catch {
            /* ignore */
          }
        }
        if (dialGen === bridgeDialGen) disposeBridgeDial()
        bridgeSock = null
        if (bridge === ws) bridge = null
        finish(false)
      }
      if (stopped) {
        finish(false)
        return
      }

      void dialBridge()
        .then((dial) => {
          if (stopped || settled || dialGen !== bridgeDialGen) {
            dial.dispose()
            finish(false)
            return
          }
          currentBridgeDial = dial
          ws = dial.ws
          bridge = ws

          authTimer = setTimeout(() => {
            if (dialGen !== bridgeDialGen) return
            log('warn', 'auth timeout', secrets)
            try {
              ws.close(CLOSE.AUTH_TIMEOUT, 'auth timeout')
            } catch {
              /* ignore */
            }
            finish(false)
          }, 8000)

          ws.addEventListener('open', () => {
            if (settled || dialGen !== bridgeDialGen) return
            try {
              ws.send(
                JSON.stringify({
                  type: 'auth',
                  v: 1,
                  token: cfg.token,
                  serverId: cfg.serverId,
                  meta: {
                    platform: platformMeta(),
                    version: VERSION,
                    mode: 'headless'
                  }
                })
              )
            } catch (err) {
              log('error', `auth send failed: ${err}`, secrets)
              if (authTimer) {
                clearTimeout(authTimer)
                authTimer = null
              }
              finish(false)
            }
          })

          let bridgeInChain = Promise.resolve()
          ws.addEventListener('message', (ev) => {
            if (dialGen !== bridgeDialGen) return
            const data = ev.data
            if (typeof data === 'string') {
              let msg
              try {
                msg = JSON.parse(data)
              } catch {
                return
              }
              if (msg?.type === 'auth_ok') {
                if (authTimer) {
                  clearTimeout(authTimer)
                  authTimer = null
                }
                reconnectAttempt = 0
                log('info', `authenticated as ${cfg.serverId}`, secrets)
                const hb = typeof msg.heartbeatMs === 'number' ? msg.heartbeatMs : 20_000
                clearHeartbeat()
                heartbeatTimer = setInterval(() => {
                  if (!bridge || bridge.readyState !== WS_OPEN) return
                  try {
                    if (typeof bridge.ping === 'function') bridge.ping()
                  } catch {
                    /* ignore */
                  }
                }, hb)
                finish(true)
                return
              }
              if (msg?.type === 'auth_err') {
                if (authTimer) {
                  clearTimeout(authTimer)
                  authTimer = null
                }
                log('error', 'auth rejected', secrets)
                try {
                  ws.close(CLOSE.UNAUTHORIZED, 'unauthorized')
                } catch {
                  /* ignore */
                }
                finish(false)
              }
              return
            }
            bridgeInChain = bridgeInChain.then(async () => {
              if (dialGen !== bridgeDialGen) return
              try {
                const sync = toUint8ArraySync(data)
                const buf = sync ?? (await toUint8Array(data))
                if (buf.byteLength === 0) return
                const { header, payload } = decodeEnvelope(Buffer.from(buf))
                handleEnvelope(header, payload)
              } catch (err) {
                log('warn', `envelope error: ${err}`, secrets)
              }
            })
          })

          ws.addEventListener('close', () => {
            if (dialGen !== bridgeDialGen) return
            if (authTimer) {
              clearTimeout(authTimer)
              authTimer = null
            }
            clearHeartbeat()
            cleanupLocals()
            disposeBridgeDial()
            if (bridge === ws) {
              bridge = null
              bridgeSock = null
            }
            finish(false)
            if (resolveClosedWait) {
              const r = resolveClosedWait
              resolveClosedWait = null
              r()
            }
          })

          ws.addEventListener('error', () => {
            // close handles reconnect
          })
        })
        .catch((err) => {
          log('error', `WebSocket construct failed: ${err}`, secrets)
          if (dialGen === bridgeDialGen) disposeBridgeDial()
          finish(false)
        })
    })

  const waitUntilBridgeClosed = () =>
    new Promise((resolve) => {
      if (stopped || !bridge || bridge.readyState > WS_OPEN) {
        resolve(undefined)
        return
      }
      resolveClosedWait = resolve
    })

  const waitReconnect = (ms) =>
    new Promise((resolve) => {
      if (stopped) {
        resolve(undefined)
        return
      }
      resolveReconnectWait = resolve
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        resolveReconnectWait = null
        resolve(undefined)
      }, ms)
    })

  try {
    while (!stopped) {
      log('info', `connecting ${cfg.bridgeUrl}`, secrets)
      const ok = await connectOnce()
      if (stopped) break
      if (ok) {
        await waitUntilBridgeClosed()
      }
      if (stopped) break
      reconnectAttempt++
      const wait = Math.min(30_000, 1000 * 2 ** Math.min(reconnectAttempt, 5))
      log('info', `reconnect in ${wait}ms (attempt ${reconnectAttempt})`, secrets)
      await waitReconnect(wait)
    }
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    if (opts.signal) {
      try {
        opts.signal.removeEventListener('abort', onAbort)
      } catch {
        /* ignore */
      }
    }
    stop()
  }
  return { stopped: true }
}

const isMain =
  import.meta.main === true ||
  (process.argv[1] != null && pathToFileURL(process.argv[1]).href === import.meta.url)

if (isMain) {
  try {
    const cfg = loadBridgeConfig()
    await runBridgeDaemon(cfg)
    process.exit(0)
  } catch (err) {
    console.error(`[orca-tunnel-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
