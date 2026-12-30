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
  makePingHeader,
  makePongHeader,
  sanitizeCloseCode,
  truncateCloseReason,
  validateServerId,
  validateToken,
  WIRE_VERSION
} from '../../src/wire.mjs'

const VERSION = '0.3.5'
const WS_CONNECTING = 0
const WS_OPEN = 1
const DEFAULT_HEARTBEAT_MS = 20_000
const DEFAULT_KEEPALIVE_MS = 15_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_AUTH_TIMEOUT_MS = 10_000
const LOCAL_CONNECT_TIMEOUT_MS = 10_000
const LOCAL_CLOSE_GRACE_MS = 200
const MAX_EARLY_FRAMES = 32
const MAX_EARLY_BYTES = 1024 * 1024
/** Classic TLS 1.3 ECDH curves — avoids large post-quantum ClientHello (ML-KEM). */
export const CLASSIC_TLS_ECDH_CURVE = 'X25519:P-256:P-384'
const TLS_ECDH_CURVE_MAX_LEN = 128
const TLS_ECDH_CURVE_RE = /^[A-Za-z0-9:_+-]+$/
/** Consecutive TLS-handshake timeouts before auto-downgrade (PMTU blackhole signature). */
const TLS_TIMEOUT_DOWNGRADE_THRESHOLD = 2
const PMTU_HINT =
  'possible small-MTU / PMTU blackhole with post-quantum TLS (ML-KEM). ' +
  'Try ORCA_TUNNEL_TLS_ECDH_CURVE=classic; also ensure relay :443 clamps TCP MSS (e.g. 1360) and tcp_mtu_probing=1'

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

// The peer controls the entire close reason. Strip credentials before truncating
// so a boundary cannot expose part of a known secret or URL.
function safeCloseReason(reason, secrets) {
  return redact(reason ?? '', secrets)
    .replace(/[a-z][a-z\d+.-]*:\/\/\S+/gi, '[URL]')
    .replace(/\b(?:bearer\s+|(?:token|password|secret)\s*[:=]\s*)\S+/gi, '[REDACTED]')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim().slice(0, 80)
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

function backoffWindow(range, fallback) {
  return Array.isArray(range) && range.length === 2 && range.every(Number.isInteger) &&
    range[0] > 0 && range[0] <= range[1] && range[1] <= 2_147_483_647 ? range : fallback
}

function boundedMs(value, fallback, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback
}

/**
 * Parse ORCA_TUNNEL_TLS_ECDH_CURVE.
 * - unset / empty / `auto` → Node/OpenSSL defaults (may include ML-KEM on Node 24+)
 * - `classic` → X25519:P-256:P-384
 * - explicit allowlisted curve list → used as-is
 * Invalid values fall back to auto with a warn message (caller logs it).
 * @param {string | undefined | null} raw
 * @returns {{ mode: 'auto' | 'classic' | 'explicit', ecdhCurve: string | null, warn: string | null }}
 */
export function resolveTlsEcdhCurve(raw) {
  if (raw == null) return { mode: 'auto', ecdhCurve: null, warn: null }
  const trimmed = String(raw).trim()
  if (!trimmed || trimmed.toLowerCase() === 'auto') {
    return { mode: 'auto', ecdhCurve: null, warn: null }
  }
  if (trimmed.toLowerCase() === 'classic') {
    return { mode: 'classic', ecdhCurve: CLASSIC_TLS_ECDH_CURVE, warn: null }
  }
  if (
    trimmed.length > TLS_ECDH_CURVE_MAX_LEN ||
    !TLS_ECDH_CURVE_RE.test(trimmed) ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return {
      mode: 'auto',
      ecdhCurve: null,
      warn:
        `invalid ORCA_TUNNEL_TLS_ECDH_CURVE (need auto|classic|curve list ` +
        `[A-Za-z0-9:_+-], max ${TLS_ECDH_CURVE_MAX_LEN}); falling back to auto`
    }
  }
  // OpenSSL preflight — charset-valid names can still be unknown curves.
  try {
    tls.createSecureContext({ ecdhCurve: trimmed })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      mode: 'auto',
      ecdhCurve: null,
      warn:
        `invalid ORCA_TUNNEL_TLS_ECDH_CURVE=${trimmed} (OpenSSL rejected: ${detail}); falling back to auto`
    }
  }
  return { mode: 'explicit', ecdhCurve: trimmed, warn: null }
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
  const tlsEcdh = resolveTlsEcdhCurve(get('ORCA_TUNNEL_TLS_ECDH_CURVE', 'auto'))
  return {
    relayHost: host,
    serverId,
    token,
    localPort,
    localPath,
    allowInsecureLoopback: allowInsecure,
    keepAliveInitialDelayMs: boundedMs(
      Number(get('ORCA_TUNNEL_KEEPALIVE_MS')), DEFAULT_KEEPALIVE_MS, 1000, 120_000
    ),
    connectTimeoutMs: boundedMs(
      Number(get('ORCA_TUNNEL_CONNECT_TIMEOUT_MS')), DEFAULT_CONNECT_TIMEOUT_MS, 100, 120_000
    ),
    authTimeoutMs: boundedMs(
      Number(get('ORCA_TUNNEL_AUTH_TIMEOUT_MS')), DEFAULT_AUTH_TIMEOUT_MS, 100, 120_000
    ),
    tlsEcdhCurveMode: tlsEcdh.mode,
    tlsEcdhCurve: tlsEcdh.ecdhCurve,
    tlsEcdhCurveWarn: tlsEcdh.warn,
    bridgeUrl: `${scheme}://${host}/_bridge`,
    secrets: [token]
  }
}

/**
 * @param {ReturnType<typeof loadBridgeConfig>} cfg
 * @param {{
 *   WebSocketImpl?: typeof WebSocket,
 *   LocalWebSocketImpl?: typeof WebSocket,
 *   signal?: AbortSignal,
 *   tlsCa?: string | Buffer | Array<string | Buffer>,
 *   tlsEcdhCurve?: string | null,
 *   keepAliveInitialDelayMs?: number,
 *   connectTimeoutMs?: number,
 *   authTimeoutMs?: number,
 *   heartbeatMs?: number,
 *   heartbeatTimeoutMs?: number,
 *   softDeathMs?: number,
 *   backoffBaseMs?: number,
 *   backoffMaxMs?: number,
 *   stableConnectionMs?: number,
 *   unauthorizedBackoffMs?: [number, number],
 *   supersededBackoffMs?: [number, number],
 *   random?: () => number
 * }} [opts]
 */
export async function runBridgeDaemon(cfg, opts = {}) {
  const BridgeWS = opts.WebSocketImpl ?? globalThis.WebSocket
  const LocalWS = opts.LocalWebSocketImpl ?? opts.WebSocketImpl ?? globalThis.WebSocket
  if (typeof BridgeWS !== 'function') throw new Error('WebSocket is not available')
  if (typeof LocalWS !== 'function') throw new Error('Local WebSocket is not available')

  const keepAliveInitialDelayMs = boundedMs(
    opts.keepAliveInitialDelayMs ?? cfg.keepAliveInitialDelayMs, DEFAULT_KEEPALIVE_MS, 1000, 120_000
  )
  const connectTimeoutMs = boundedMs(
    opts.connectTimeoutMs ?? cfg.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS, 100, 120_000
  )
  const authTimeoutMs = boundedMs(
    opts.authTimeoutMs ?? cfg.authTimeoutMs, DEFAULT_AUTH_TIMEOUT_MS, 100, 120_000
  )
  const backoffBaseMs = boundedMs(opts.backoffBaseMs, 1000, 1, 15_000)
  const backoffMaxMs = boundedMs(opts.backoffMaxMs, 15_000, backoffBaseMs, 120_000)
  const stableConnectionMs = boundedMs(opts.stableConnectionMs, 30_000, 1, 2_147_483_647)
  const unauthorizedBackoff = backoffWindow(opts.unauthorizedBackoffMs, [60_000, 300_000])
  const supersededBackoff = backoffWindow(opts.supersededBackoffMs, [60_000, 180_000])
  const random = opts.random ?? Math.random

  let stopped = false
  /** @type {import('ws').WebSocket | WebSocket | null} */
  let bridge = null
  /** @type {Map<string, LocalSession>} */
  const locals = new Map()
  let reconnectAttempt = 0
  /** @type {(() => void) | null} */
  let resolveReconnectWait = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null
  /** @type {(() => void) | null} */
  let cancelConnectOnce = null
  const secrets = cfg.secrets
  /** Optional PEM CA bundle for tests (never disables verification). */
  const tlsCa = opts.tlsCa

  if (cfg.tlsEcdhCurveWarn) log('warn', cfg.tlsEcdhCurveWarn, secrets)

  /** @type {'auto' | 'classic' | 'explicit'} */
  const configuredCurveMode = cfg.tlsEcdhCurveMode ?? 'auto'
  /** Effective ecdhCurve for tls.connect; null = Node/OpenSSL default. */
  let effectiveEcdhCurve =
    opts.tlsEcdhCurve !== undefined ? opts.tlsEcdhCurve : (cfg.tlsEcdhCurve ?? null)
  let autoDowngraded = false
  let consecutiveTlsTimeouts = 0
  /** After classic also fails consecutively, alternate with defaults to avoid permanent stuck. */
  let alternateWithDefault = false
  /** Log the long PMTU advisory at most once per process to avoid reconnect spam. */
  let pmtuHintLogged = false

  const describeCurve = () => {
    if (effectiveEcdhCurve == null) return 'node-default'
    if (effectiveEcdhCurve === CLASSIC_TLS_ECDH_CURVE) {
      return autoDowngraded ? 'classic (auto-downgraded)' : 'classic'
    }
    return effectiveEcdhCurve
  }

  /**
   * @param {'tls-handshake-timeout' | 'other'} endReason
   * @param {string} [attemptCurveLabel] curve label actually used for this dial
   */
  const noteConnectAttemptEnd = (endReason, attemptCurveLabel = describeCurve()) => {
    if (endReason !== 'tls-handshake-timeout') {
      consecutiveTlsTimeouts = 0
      return
    }
    if (configuredCurveMode !== 'auto') return
    consecutiveTlsTimeouts++
    if (!autoDowngraded && consecutiveTlsTimeouts >= TLS_TIMEOUT_DOWNGRADE_THRESHOLD) {
      autoDowngraded = true
      alternateWithDefault = false
      effectiveEcdhCurve = CLASSIC_TLS_ECDH_CURVE
      consecutiveTlsTimeouts = 0
      log(
        'warn',
        `consecutive TLS handshake timeouts; switching to classic curves ${CLASSIC_TLS_ECDH_CURVE} ` +
          `to avoid post-quantum ClientHello PMTU blackholes (TLS 1.3 + cert verify unchanged)`,
        secrets
      )
      return
    }
    if (autoDowngraded && consecutiveTlsTimeouts >= TLS_TIMEOUT_DOWNGRADE_THRESHOLD) {
      consecutiveTlsTimeouts = 0
      // Probe the other side of the pair; attribute the failure to *this* attempt's curve.
      const nextIsDefault = !alternateWithDefault
      alternateWithDefault = nextIsDefault
      effectiveEcdhCurve = nextIsDefault ? null : CLASSIC_TLS_ECDH_CURVE
      const nextLabel = nextIsDefault ? 'node-default' : 'classic'
      log(
        'warn',
        `ECDH ${attemptCurveLabel} also timing out; next attempt will use ${nextLabel} ` +
          `(likely network outage, not PMTU)`,
        secrets
      )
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

  const finalizeLocal = (session) => {
    clearTimeout(session.closeGraceTimer)
    session.closeGraceTimer = null
    killSocket(session.upstreamSock)
    killSocket(session.clientSock)
    session.upstreamSock = null
    session.clientSock = null
    locals.delete(session.connectionId)
  }

  const destroyLocal = (session, code = CLOSE.NORMAL, reason = 'shutdown', force = false) => {
    if (session.closed) {
      if (force) finalizeLocal(session)
      return
    }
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
    if (force) {
      finalizeLocal(session)
      return
    }
    // Keep tracking until grace expires so we can force-kill unresponsive peers.
    session.closeGraceTimer = setTimeout(() => finalizeLocal(session), LOCAL_CLOSE_GRACE_MS)
    session.closeGraceTimer.unref?.()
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
    cancelConnectOnce?.()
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
      if (session.closed) {
        killSocket(clientSock)
        return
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

  /**
   * @param {(ws: any) => void} onReady
   * @param {(err: unknown) => void} onError
   * @param {{
   *   onPhase?: (phase: 'tcp' | 'tls' | 'ws-upgrade') => void,
   *   getPhase?: () => 'tcp' | 'tls' | 'ws-upgrade'
   * }} [phaseCtl]
   */
  const dialBridge = (onReady, onError, phaseCtl = {}) => {
    const target = new URL(cfg.bridgeUrl)
    const useTls = target.protocol === 'wss:'
    if (!useTls && target.protocol !== 'ws:') {
      throw new Error(`unsupported bridge URL protocol: ${target.protocol}`)
    }
    if (!useTls && !(cfg.allowInsecureLoopback && isLoopbackHostname(target.hostname))) {
      throw new Error('plaintext ws:// bridge requires allowInsecureLoopback on loopback')
    }
    const targetPort = Number(target.port || (useTls ? 443 : 80))
    const rawHost = target.hostname
    // URL.hostname may keep IPv6 brackets (`[::1]`); strip before net/tls.connect.
    let connectHost =
      rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
    if (connectHost === 'localhost') connectHost = '127.0.0.1'
    const authority = target.host
    const servername = isIpHostname(rawHost) ? undefined : rawHost
    let clientSock = null
    let upstream = null
    let disposed = false
    /** @type {'tcp' | 'tls' | 'ws-upgrade'} */
    let phase = 'tcp'
    const setPhase = (next) => {
      phase = next
      phaseCtl.onPhase?.(next)
    }
    const hostRewrite = { buf: null, done: false }

    const disposeProxy = () => {
      if (disposed) return
      disposed = true
      proxy.close()
      killSocket(upstream, !useTls)
      killSocket(clientSock)
      hostRewrite.buf = null
    }

    const bindPipe = (sock, up) => {
      sock.on('error', () => killSocket(up, !useTls))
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
          killSocket(up, !useTls)
        }
      })
      up.on('drain', () => sock.resume())
      sock.on('end', () => {
        if (!up.destroyed && up.writable) up.end()
      })
    }

    const proxy = net.createServer((sock) => {
      proxy.close()
      if (disposed) {
        killSocket(sock)
        return
      }
      clientSock = sock
      try {
        if (useTls) {
          const curve = effectiveEcdhCurve
          upstream = tls.connect({
            host: connectHost,
            port: targetPort,
            servername,
            rejectUnauthorized: true,
            ...(tlsCa ? { ca: tlsCa } : {}),
            ...(curve ? { ecdhCurve: curve } : {})
          })
          // TCP up but TLS handshake pending — PMTU-blackhole signature lives here.
          upstream.once('connect', () => {
            if (phase === 'tcp') setPhase('tls')
          })
          upstream.once('secureConnect', () => setPhase('ws-upgrade'))
        } else {
          upstream = net.connect(targetPort, connectHost)
          upstream.once('connect', () => setPhase('ws-upgrade'))
        }
        bindPipe(sock, upstream)
      } catch (err) {
        onError(err)
        return
      }
      try {
        if (!upstream.destroyed && typeof upstream.setKeepAlive === 'function') {
          upstream.setKeepAlive(true, keepAliveInitialDelayMs)
        }
      } catch {
        // The socket may already have closed.
      }
    })
    proxy.once('error', onError)
    proxy.listen(0, '127.0.0.1', () => {
      if (disposed) return
      const port = proxy.address().port
      const localUrl = `ws://127.0.0.1:${port}${target.pathname}${target.search}`
      let ws
      try {
        ws = new BridgeWS(localUrl)
      } catch (err) {
        onError(err)
        return
      }
      try {
        ws.binaryType = 'arraybuffer'
      } catch {
        /* ignore */
      }
      onReady(ws)
    })
    return {
      dispose: disposeProxy,
      getPhase: () => phase
    }
  }

  // An attempt owns its transport and timers from dialing through disconnection.
  const connectOnce = () =>
    new Promise((resolve) => {
      let settled = false
      let authenticatedAt = null
      let endNoted = false
      let ws = null
      /** @type {{ dispose: () => void, getPhase: () => 'tcp' | 'tls' | 'ws-upgrade' } | null} */
      let dial = null
      let authTimer = null
      let heartbeatTimer = null
      let heartbeatReplyTimer = null
      let softDeathTimer = null
      let lastActivityAt = 0
      let inbound = Promise.resolve()
      /** @type {'tcp' | 'tls' | 'ws-upgrade' | 'auth'} */
      let connectPhase = 'tcp'
      const attemptCurveLabel = describeCurve()

      /** @param {'tls-handshake-timeout' | 'other'} endReason */
      const noteEnd = (endReason) => {
        if (endNoted) return
        endNoted = true
        noteConnectAttemptEnd(endReason, attemptCurveLabel)
      }

      const finish = (closeCode = 0) => {
        if (settled) return
        settled = true
        // Non-TLS ends (remote close, abort, dial errors already via fail) must reset the streak.
        if (authenticatedAt === null) noteEnd('other')
        else if (performance.now() - authenticatedAt >= stableConnectionMs) reconnectAttempt = 0
        cancelConnectOnce = null
        clearTimeout(connectTimer)
        clearTimeout(authTimer)
        clearInterval(heartbeatTimer)
        clearTimeout(heartbeatReplyTimer)
        clearTimeout(softDeathTimer)
        bridge = null
        dial?.dispose()
        for (const session of locals.values()) {
          destroyLocal(session, CLOSE.NORMAL, 'bridge unavailable', true)
        }
        if (ws) {
          ws.removeEventListener?.('open', onOpen)
          ws.removeEventListener?.('message', onMessage)
          try {
            if (ws.readyState <= WS_OPEN) {
              if (typeof ws.terminate === 'function') ws.terminate()
              else ws.close(CLOSE.NORMAL, 'shutdown')
            }
          } catch {
            /* ignore */
          }
        }
        resolve(closeCode)
      }

      /** @param {string} message @param {'tls-handshake-timeout' | 'other'} [endReason] */
      const fail = (message, endReason = 'other') => {
        if (settled) return
        noteEnd(endReason)
        log('warn', message, secrets)
        finish()
      }

      const noteActivity = () => {
        lastActivityAt = performance.now()
        clearTimeout(heartbeatReplyTimer)
        heartbeatReplyTimer = null
      }

      const startHeartbeat = (advertisedMs) => {
        const relayInterval = Number.isFinite(advertisedMs) && advertisedMs > 0
          ? Math.min(60_000, Math.max(1000, Math.round(advertisedMs)))
          : DEFAULT_HEARTBEAT_MS
        const heartbeatMs = boundedMs(opts.heartbeatMs, relayInterval, 10, 60_000)
        const heartbeatTimeoutMs = boundedMs(opts.heartbeatTimeoutMs, heartbeatMs, 10, 120_000)
        const softDeathMs = boundedMs(
          opts.softDeathMs, Math.max(heartbeatMs * 2.5, 15_000), 10, 300_000
        )
        const checkActivity = () => {
          const remaining = softDeathMs - (performance.now() - lastActivityAt)
          if (remaining <= 0) fail('soft-death timeout; bridge inactive')
          else softDeathTimer = setTimeout(checkActivity, Math.ceil(remaining))
        }

        noteActivity()
        softDeathTimer = setTimeout(checkActivity, softDeathMs)
        heartbeatTimer = setInterval(() => {
          if (heartbeatReplyTimer || ws.readyState !== WS_OPEN) return
          try {
            ws.send(encodeEnvelope(makePingHeader()))
          } catch (err) {
            fail(`heartbeat send failed: ${err}`)
            return
          }
          heartbeatReplyTimer = setTimeout(
            () => fail('heartbeat reply timeout; bridge inactive'),
            heartbeatTimeoutMs
          )
        }, heartbeatMs)
      }

      const onOpen = () => {
        clearTimeout(connectTimer)
        connectPhase = 'auth'
        try {
          ws.send(JSON.stringify({
            type: 'auth',
            v: WIRE_VERSION,
            token: cfg.token,
            serverId: cfg.serverId,
            meta: {
              platform: platformMeta(),
              version: VERSION,
              mode: 'headless'
            }
          }))
          authTimer = setTimeout(() => fail('auth timeout'), authTimeoutMs)
        } catch (err) {
          fail(`auth send failed: ${err}`)
        }
      }

      const onMessage = ({ data }) => {
        inbound = inbound.then(async () => {
          if (settled) return
          if (typeof data === 'string') {
            if (authenticatedAt !== null || !authTimer) return
            let msg
            try {
              msg = JSON.parse(data)
            } catch {
              return
            }
            if (msg?.type === 'auth_err') {
              finish(CLOSE.UNAUTHORIZED)
            } else if (msg?.type === 'auth_ok' && (msg.v === undefined || msg.v === WIRE_VERSION)) {
              clearTimeout(authTimer)
              authTimer = null
              authenticatedAt = performance.now()
              bridge = ws
              consecutiveTlsTimeouts = 0
              // Exact line required by upgrade-macos-bridge / upgrade-bridge-probe matchers.
              log('info', `authenticated as ${cfg.serverId}`, secrets)
              log('info', `tls ecdh curve: ${describeCurve()}`, secrets)
              startHeartbeat(msg.heartbeatMs)
            }
            return
          }
          if (authenticatedAt === null) return
          try {
            const bytes = toUint8ArraySync(data) ?? (await toUint8Array(data))
            if (settled) return
            const { header, payload } = decodeEnvelope(bytes)
            noteActivity()
            handleEnvelope(header, payload)
          } catch (err) {
            log('warn', `envelope error: ${err}`, secrets)
          }
        })
      }

      const onError = () => fail('bridge WebSocket error')
      const onClose = (ev) => {
        ws.removeEventListener?.('error', onError)
        ws.removeEventListener?.('close', onClose)
        if (settled) return
        const code = Number.isInteger(ev.code) ? ev.code : 1006
        const reason = safeCloseReason(ev.reason, secrets)
        log('warn', `bridge closed code=${code} reason=${reason || '(none)'}`, secrets)
        finish(code)
      }
      const onReady = (socket) => {
        ws = socket
        ws.addEventListener('open', onOpen, { once: true })
        ws.addEventListener('message', onMessage)
        ws.addEventListener('close', onClose)
        ws.addEventListener('error', onError)
      }

      const onConnectTimeout = () => {
        if (settled) return
        const phase = dial?.getPhase?.() ?? connectPhase
        if (phase === 'tls') {
          if (!pmtuHintLogged) {
            log('warn', `TLS handshake timeout (ecdh: ${attemptCurveLabel}); ${PMTU_HINT}`, secrets)
            pmtuHintLogged = true
          } else {
            log('warn', `TLS handshake timeout (ecdh: ${attemptCurveLabel})`, secrets)
          }
          // Keep exact trailing phrase for upgrade-macos-bridge + existing tests.
          fail('connect timeout', 'tls-handshake-timeout')
          return
        }
        if (phase === 'tcp') {
          log('warn', 'TCP connect timeout', secrets)
        } else if (phase === 'ws-upgrade') {
          log('warn', 'WebSocket upgrade timeout', secrets)
        }
        fail('connect timeout', 'other')
      }

      cancelConnectOnce = () => finish()
      const connectTimer = setTimeout(onConnectTimeout, connectTimeoutMs)
      try {
        dial = dialBridge(
          onReady,
          (err) => fail(`bridge dial failed: ${err}`),
          {
            onPhase: (phase) => {
              connectPhase = phase
            }
          }
        )
      } catch (err) {
        fail(`bridge dial failed: ${err}`)
      }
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
      log('info', `connecting ${new URL(cfg.bridgeUrl).origin}/_bridge (tls ecdh: ${describeCurve()})`, secrets)
      const code = await connectOnce()
      if (stopped) break
      const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(reconnectAttempt++, 31))
      let window = [Math.max(1, delay * 0.8), Math.min(backoffMaxMs, delay * 1.2)]
      if (code === CLOSE.UNAUTHORIZED) {
        log('warn', 'auth rejected by relay (4001 unauthorized)', secrets)
        window = unauthorizedBackoff
      } else if (code === CLOSE.SUPERSEDED) {
        log('warn', `bridge superseded by another connection for serverId=${cfg.serverId} (4009)`, secrets)
        window = supersededBackoff
      }
      const [low, high] = window
      const wait = Math.round(low + (high - low) * random())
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
  } catch (err) {
    console.error(`[orca-tunnel-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  }
}
