#!/usr/bin/env node
/**
 * Headless Orca Tunnel bridge daemon (Node 22+, zero npm deps).
 * Reuses ../../src/wire.mjs for binary frames; reports meta.mode = headless.
 * Local side is a real WebSocket client to ws://127.0.0.1:<port>/ (not raw TCP).
 */
import process from 'node:process'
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
const LOCAL_CONNECT_TIMEOUT_MS = 10_000
const MAX_EARLY_FRAMES = 32
const MAX_EARLY_BYTES = 1024 * 1024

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
 * @param {{ WebSocketImpl?: typeof WebSocket, LocalWebSocketImpl?: typeof WebSocket, signal?: AbortSignal }} [opts]
 */
export async function runBridgeDaemon(cfg, opts = {}) {
  const BridgeWS = opts.WebSocketImpl ?? globalThis.WebSocket
  const LocalWS = opts.LocalWebSocketImpl ?? opts.WebSocketImpl ?? globalThis.WebSocket
  if (typeof BridgeWS !== 'function') throw new Error('WebSocket is not available')
  if (typeof LocalWS !== 'function') throw new Error('Local WebSocket is not available')

  let stopped = false
  /** @type {import('ws').WebSocket | WebSocket | null} */
  let bridge = null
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
  const secrets = cfg.secrets

  /**
   * @typedef {{
   *   connectionId: string,
   *   local: any,
   *   early: Array<{ opcode: 'text'|'binary', payload: Uint8Array }>,
   *   earlyBytes: number,
   *   opened: boolean,
   *   closed: boolean,
   *   connectTimer: ReturnType<typeof setTimeout> | null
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
    locals.delete(session.connectionId)
  }

  const cleanupLocals = () => {
    for (const session of [...locals.values()]) {
      destroyLocal(session)
    }
    locals.clear()
  }

  const closeBridgeSocket = () => {
    clearHeartbeat()
    cleanupLocals()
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
      bridge = null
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
    const localUrl = `ws://127.0.0.1:${cfg.localPort}${cfg.localPath}`
    /** @type {LocalSession} */
    const session = {
      connectionId,
      local: null,
      early: [],
      earlyBytes: 0,
      opened: false,
      closed: false,
      connectTimer: null
    }
    locals.set(connectionId, session)

    let local
    try {
      local = new LocalWS(localUrl)
    } catch (err) {
      log('warn', `local WS construct failed: ${err}`, secrets)
      locals.delete(connectionId)
      sendBridgeBinary({
        v: WIRE_VERSION,
        type: 'close',
        connectionId,
        code: CLOSE.TRY_AGAIN_LATER,
        reason: 'local runtime unavailable'
      })
      return
    }
    try {
      local.binaryType = 'arraybuffer'
    } catch {
      /* ignore */
    }
    session.local = local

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
    // Keep referenced so the process stays alive during dial.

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
      void (async () => {
        try {
          if (typeof ev.data === 'string') {
            sendBridgeBinary(
              { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'text' },
              new TextEncoder().encode(ev.data)
            )
          } else {
            const payload = await toUint8Array(ev.data)
            sendBridgeBinary(
              { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' },
              payload
            )
          }
        } catch (err) {
          log('warn', `local→bridge failed: ${err}`, secrets)
        }
      })()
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

  const connectOnce = () =>
    new Promise((resolve) => {
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        resolve(ok)
      }
      if (stopped) {
        finish(false)
        return
      }
      let ws
      try {
        ws = new BridgeWS(cfg.bridgeUrl)
      } catch (err) {
        log('error', `WebSocket construct failed: ${err}`, secrets)
        finish(false)
        return
      }
      try {
        ws.binaryType = 'arraybuffer'
      } catch {
        /* ignore */
      }
      bridge = ws

      const authTimer = setTimeout(() => {
        log('warn', 'auth timeout', secrets)
        try {
          ws.close(CLOSE.AUTH_TIMEOUT, 'auth timeout')
        } catch {
          /* ignore */
        }
        finish(false)
      }, 8000)

      ws.addEventListener('open', () => {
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
          clearTimeout(authTimer)
          finish(false)
        }
      })

      ws.addEventListener('message', (ev) => {
        const data = ev.data
        if (typeof data === 'string') {
          let msg
          try {
            msg = JSON.parse(data)
          } catch {
            return
          }
          if (msg?.type === 'auth_ok') {
            clearTimeout(authTimer)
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
            clearTimeout(authTimer)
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
        void (async () => {
          try {
            const buf = await toUint8Array(data)
            if (buf.byteLength === 0) return
            const { header, payload } = decodeEnvelope(Buffer.from(buf))
            handleEnvelope(header, payload)
          } catch (err) {
            log('warn', `envelope error: ${err}`, secrets)
          }
        })()
      })

      ws.addEventListener('close', () => {
        clearTimeout(authTimer)
        clearHeartbeat()
        cleanupLocals()
        if (bridge === ws) bridge = null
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
