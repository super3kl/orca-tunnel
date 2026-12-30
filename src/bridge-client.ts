/**
 * Pure TypeScript WebSocket bridge client.
 * Uses Node built-in globalThis.WebSocket (injectable factory for tests).
 */

import net from 'node:net'
import {
  CLOSE,
  encodeEnvelope,
  decodeEnvelope,
  makeCloseFrame,
  makePingHeader,
  makePongHeader,
  sanitizeCloseCode,
  truncateCloseReason,
  WIRE_VERSION,
  type WireHeader
} from './wire.mjs'
import { redactSecrets } from './pairing.ts'
import {
  bridgeUrlFor,
  clientEndpointFor,
  isLoopbackHostname,
  PLUGIN_VERSION,
  relayTarget,
  type BridgeState,
  type BridgeStatus,
  type ErrorParams,
  type LogEntry,
  type MessageKey,
  type RelayConfig
} from './protocol.ts'

export type WebSocketLike = {
  readonly readyState: number
  readonly CONNECTING?: number
  readonly OPEN?: number
  readonly CLOSING?: number
  readonly CLOSED?: number
  binaryType: string
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null
  onclose: ((ev: { code: number; reason: string; wasClean?: boolean }) => void) | null
  send(data: string | ArrayBuffer | Uint8Array): void
  close(code?: number, reason?: string): void
  ping?: () => void
}

export type WebSocketFactory = (url: string) => WebSocketLike

export type BridgeClientOptions = {
  config: RelayConfig
  token: string
  webSocketFactory?: WebSocketFactory
  onStateChange?: (state: BridgeState) => void
  now?: () => number
  monotonicNow?: () => number
  random?: () => number
  authTimeoutMs?: number
  softDeathMs?: number
  maxEarlyFrames?: number
  maxEarlyBytes?: number
  maxLogs?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  /** Bound for abortable local dial while still CONNECTING (default 10s). */
  localConnectTimeoutMs?: number
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3

/** Graceful OPEN close fallback before hard-abort (dispose uses 0). */
const LOCAL_CLOSE_GRACE_MS = 200
/** Fallback destroy after writing HTTP 502 to a CONNECTING clientSock. */
const REJECT_FLUSH_MS = 25

const HTTP_502 =
  'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'

type Session = {
  connectionId: string
  local: WebSocketLike | null
  early: { opcode: 'text' | 'binary'; payload: Uint8Array }[]
  earlyBytes: number
  opened: boolean
  closed: boolean
  /** Idempotent terminal path already ran. */
  finalized: boolean
  /** Hard-abort local dial/TCP (proxy destroy). Always set for local sessions. */
  abortLocal: ((reason?: string) => void) | null
  closeGraceTimer: ReturnType<typeof setTimeout> | null
  clearConnectTimeout: (() => void) | null
  clearDialTimers: (() => void) | null
  markDialOpened: (() => void) | null
}

type AbortableDialHandle = {
  abort: (reason?: string) => void
  clearConnectTimeout: () => void
  clearAllTimers: () => void
  markOpened: () => void
}

/** Pending OPEN-close grace: cleared on real onclose, timer fire, or dispose. */
type CloseGraceRecord = {
  timer: ReturnType<typeof setTimeout>
  abort: (reason?: string) => void
  reason: string
}

function defaultFactory(url: string): WebSocketLike {
  const WS = globalThis.WebSocket
  if (!WS) throw new Error('globalThis.WebSocket is not available')
  return new WS(url) as unknown as WebSocketLike
}

/**
 * Tear down a dial/proxy socket. Prefer RST only while the stream is still fully open;
 * resetAndDestroy on ended/half-closed sockets emits EINVAL on Node 22 (D1) and can
 * strand TCPSocketWrap handles at 100% CPU — use ordinary destroy() there.
 */
export function killSocket(s: net.Socket | null | undefined, reset = true): void {
  if (!s || s.destroyed) return
  try {
    const fullyOpen =
      !s.readableEnded &&
      !s.writableEnded &&
      (s as net.Socket & { readyState?: string }).readyState === 'open'
    if (
      reset &&
      fullyOpen &&
      typeof s.resetAndDestroy === 'function'
    ) {
      s.resetAndDestroy()
    } else {
      s.destroy()
    }
  } catch {
    try {
      s.destroy()
    } catch {
      // ignore
    }
  }
}

/**
 * Wrap native WebSocket so abort can synthesize CLOSED/onclose.
 * Node 22.23.5 undici leaves readyState at CONNECTING forever on failed handshakes
 * (HTTP 502 / RST / ECONNREFUSED); Node 26 transitions normally.
 */
function wrapNativeLocalWs(real: WebSocketLike): WebSocketLike & { forceClose: (code?: number, reason?: string) => void } {
  let forcedState: number | null = null
  const wrap: WebSocketLike & { forceClose: (code?: number, reason?: string) => void } = {
    get readyState() {
      return forcedState ?? real.readyState
    },
    get binaryType() {
      return real.binaryType
    },
    set binaryType(v: string) {
      real.binaryType = v
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string | ArrayBuffer | Uint8Array) {
      real.send(data)
    },
    close(code?: number, reason?: string) {
      try {
        real.close(code, reason)
      } catch {
        // ignore
      }
      wrap.forceClose(code ?? CLOSE.NORMAL, reason ?? '')
    },
    forceClose(code = 1006, reason = '') {
      if (forcedState === WS_CLOSED) return
      forcedState = WS_CLOSED
      try {
        wrap.onclose?.({ code, reason, wasClean: false })
      } catch {
        // ignore
      }
    }
  }
  real.onopen = (ev) => wrap.onopen?.(ev)
  real.onmessage = (ev) => wrap.onmessage?.(ev)
  real.onerror = (ev) => wrap.onerror?.(ev)
  real.onclose = (ev) => {
    forcedState = WS_CLOSED
    try {
      wrap.onclose?.(ev)
    } catch {
      // ignore
    }
  }
  return wrap
}

/**
 * 1-shot abortable loopback TCP proxy for native WHATWG WebSocket local dials.
 * - Clean upstream HTTP rejections (403) must flush to clientSock (no RST) so Node 22 reaches CLOSED.
 * - Abort before open writes HTTP 502 then ends clientSock so Node 22 leaves CONNECTING.
 */
function beginAbortableLoopbackDial(options: {
  targetPort: number
  path: string
  connectTimeoutMs: number
  onReady: (ws: WebSocketLike) => void
  onUpstreamFailed?: (err: Error) => void
  onTimeout?: () => void
  onListenError?: (err: Error) => void
}): AbortableDialHandle {
  let aborted = false
  let opened = false
  let clientSock: net.Socket | null = null
  let upstream: net.Socket | null = null
  let ws: (WebSocketLike & { forceClose?: (code?: number, reason?: string) => void }) | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let rejectTimer: ReturnType<typeof setTimeout> | null = null
  let failureNotified = false

  const clearConnectTimeout = () => {
    if (connectTimer) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const clearRejectTimer = () => {
    if (rejectTimer) {
      clearTimeout(rejectTimer)
      rejectTimer = null
    }
  }

  const clearAllTimers = () => {
    clearConnectTimeout()
    clearRejectTimer()
  }

  const notifyFailure = (err: Error) => {
    if (failureNotified || opened || aborted) return
    failureNotified = true
    options.onUpstreamFailed?.(err)
  }

  /** Write a clean HTTP 502 so Node 22 native WS leaves CONNECTING → CLOSED. */
  const rejectClientWith502 = (sock: net.Socket) => {
    clearRejectTimer()
    if (sock.destroyed) return
    const finishKill = () => {
      clearRejectTimer()
      killSocket(sock)
    }
    sock.once('close', () => clearRejectTimer())
    sock.once('error', () => finishKill())
    try {
      if (sock.writable) {
        sock.end(HTTP_502)
        rejectTimer = setTimeout(finishKill, REJECT_FLUSH_MS)
      } else {
        finishKill()
      }
    } catch {
      finishKill()
    }
  }

  const closeProxyListener = () => {
    try {
      proxyServer.close()
    } catch {
      // ignore
    }
  }

  const proxyServer = net.createServer((sock) => {
    // Close listener on first connection so undici cannot open a second ghost TCP.
    closeProxyListener()
    if (aborted) {
      rejectClientWith502(sock)
      return
    }
    clientSock = sock
    sock.on('error', () => {
      // Peer reset; ensure upstream dies.
      killSocket(upstream)
    })
    sock.on('close', () => {
      if (!opened) killSocket(upstream)
    })

    const up = net.connect(options.targetPort, '127.0.0.1')
    upstream = up
    // Manual upstream→client forward (not up.pipe(sock)): stream.pipe destroys the
    // destination on source error, which prevented HTTP 502 on ECONNREFUSED and left
    // Node 22 native WS stuck at readyState 0. Clean upstream end still flushes bytes
    // (HTTP 403) then sock.end() so the native handshake fails → CLOSED.
    up.on('data', (chunk: Buffer) => {
      if (sock.destroyed || !sock.writable) return
      if (!sock.write(chunk) && !up.isPaused()) up.pause()
    })
    sock.on('drain', () => {
      up.resume()
    })
    up.on('end', () => {
      // Cause 1: flush complete (e.g. HTTP 403); end clientSock without RST.
      if (!sock.destroyed && sock.writable) sock.end()
    })
    up.on('error', (err) => {
      try {
        sock.unpipe(up)
      } catch {
        // ignore
      }
      killSocket(up)
      if (upstream === up) upstream = null
      notifyFailure(err)
    })
    up.on('close', (hadError) => {
      if (!hadError) return
      if (!opened && !aborted) {
        try {
          sock.unpipe(up)
        } catch {
          // ignore
        }
        notifyFailure(new Error('upstream closed'))
      }
    })

    // Client → upstream still uses pipe (request bytes).
    sock.pipe(up)
  })

  const abort = (reason = 'aborted') => {
    clearConnectTimeout()
    if (aborted) {
      clearRejectTimer()
      return
    }
    aborted = true
    closeProxyListener()

    // Always destroy upstream immediately → physical local TCP 0.
    killSocket(upstream)
    upstream = null

    if (opened) {
      clearRejectTimer()
      closeQuiet(ws, CLOSE.NORMAL, reason)
      killSocket(clientSock)
      clientSock = null
      return
    }

    // Cause 2: abort while !opened — HTTP 502 for runtimes that observe handshake
    // failure, plus forceClose so session.local reaches CLOSED on Node 22 undici.
    const sock = clientSock
    clientSock = null
    if (sock && !sock.destroyed) {
      try {
        sock.unpipe()
      } catch {
        // ignore
      }
      rejectClientWith502(sock)
    }
    ws?.forceClose?.(1006, reason)
  }

  const markOpened = () => {
    opened = true
    clearConnectTimeout()
  }

  proxyServer.once('error', (err) => {
    failureNotified = true
    options.onListenError?.(err)
    abort('proxy listen failed')
  })

  proxyServer.listen(0, '127.0.0.1', () => {
    if (aborted) {
      closeProxyListener()
      return
    }
    const addr = proxyServer.address()
    if (!addr || typeof addr === 'string') {
      failureNotified = true
      options.onListenError?.(new Error('proxy address unavailable'))
      abort('proxy address unavailable')
      return
    }
    const url = `ws://127.0.0.1:${addr.port}${options.path}`
    try {
      ws = wrapNativeLocalWs(defaultFactory(url))
      ws.binaryType = 'arraybuffer'
      options.onReady(ws)
    } catch (err) {
      failureNotified = true
      options.onListenError?.(err instanceof Error ? err : new Error(String(err)))
      abort('local dial failed')
    }
  })

  connectTimer = setTimeout(() => {
    connectTimer = null
    if (aborted || opened) return
    // BridgeClient finalize (onTimeout) calls abort; keep a direct abort as safety net.
    options.onTimeout?.()
    if (!aborted) abort('local connect timeout')
  }, options.connectTimeoutMs)

  return { abort, clearConnectTimeout, clearAllTimers, markOpened }
}

function toUint8Array(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (typeof data === 'string') return new TextEncoder().encode(data)
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  throw new TypeError('unsupported binary message')
}

/**
 * Map an RFC/wire close code to one accepted by the WHATWG WebSocket client API
 * (only 1000 or 3000–4999). Native Node WebSocket throws on 1001/1009/1011/1013 etc.
 */
export function toNativeClientClose(
  code: number,
  reason = ''
): { code: number; reason: string } {
  const sanitized = sanitizeCloseCode(code, CLOSE.NORMAL)
  const text = truncateCloseReason(reason)
  if (sanitized === 1000 || (sanitized >= 3000 && sanitized <= 4999)) {
    return { code: sanitized, reason: text }
  }
  const mappedReason = text
    ? truncateCloseReason(`${text} (mapped from ${sanitized})`)
    : truncateCloseReason(`mapped from ${sanitized}`)
  return { code: CLOSE.NORMAL, reason: mappedReason }
}

function closeQuiet(ws: WebSocketLike | null | undefined, code: number = CLOSE.NORMAL, reason = ''): void {
  if (!ws) return
  const anyWs = ws as WebSocketLike & { terminate?: () => void }
  try {
    if (typeof anyWs.terminate === 'function' && ws.readyState === WS_CONNECTING) {
      anyWs.terminate()
      return
    }
  } catch {
    // fall through to close()
  }
  if (ws.readyState !== WS_CONNECTING && ws.readyState !== WS_OPEN) return
  const mapped = toNativeClientClose(code, reason)
  try {
    ws.close(mapped.code, mapped.reason)
  } catch {
    try {
      ws.close(CLOSE.NORMAL)
    } catch {
      try {
        ws.close()
      } catch {
        try {
          anyWs.terminate?.()
        } catch {
          // ignore
        }
      }
    }
  }
}

export class BridgeClient {
  private config: RelayConfig
  private token: string
  private readonly wsFactory: WebSocketFactory
  private readonly usesCustomFactory: boolean
  private readonly onStateChange?: (state: BridgeState) => void
  private readonly now: () => number
  private readonly monotonicNow: () => number
  private readonly random: () => number
  private readonly authTimeoutMs: number
  private readonly softDeathMs: number
  private readonly maxEarlyFrames: number
  private readonly maxEarlyBytes: number
  private readonly maxLogs: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly localConnectTimeoutMs: number

  private status: BridgeStatus = 'stopped'
  private latencyMs: number | null = null
  private connectedAt: number | null = null
  private authenticated: Pick<RelayConfig, 'relayHost' | 'serverId'> | null = null
  private lastError: string | null = null
  private lastErrorCode: MessageKey | null = null
  private lastErrorParams: ErrorParams | null = null
  private lastErrorDetail: string | null = null
  private logs: LogEntry[] = []
  private sessions = new Map<string, Session>()

  private bridge: WebSocketLike | null = null
  private opGen = 0
  private disposed = false
  private intentionalStop = false
  private reconnectAttempt = 0
  /** Consecutive WebSocket dials that timed out before `open` (PMTU signature). */
  private consecutivePreOpenTimeouts = 0
  /** Relay host the pre-open timeout streak is bound to (cleared on host/config change). */
  private pmtuStreakHost: string | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private authTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongDeadline: ReturnType<typeof setTimeout> | null = null
  private lastPingTs = 0
  private probe: {
    ts: number
    sentAt: number
    promise: Promise<number | null>
    resolve: (rtt: number | null) => void
    timeout?: ReturnType<typeof setTimeout>
    expired: boolean
  } | null = null
  /** Settles the in-flight openBridge promise exactly once on teardown/cancel. */
  private pendingOpenSettle: (() => void) | null = null
  /** OPEN-local close-grace timers retained after session map delete (C2). */
  private pendingCloseGrace = new Set<CloseGraceRecord>()
  /** True when the in-flight dial's deadline fired before WebSocket `open`. */
  private pendingPreOpenTimeout = false

  constructor(options: BridgeClientOptions) {
    this.config = { ...options.config }
    this.token = options.token
    this.usesCustomFactory = Boolean(options.webSocketFactory)
    this.wsFactory = options.webSocketFactory ?? defaultFactory
    this.onStateChange = options.onStateChange
    this.now = options.now ?? Date.now
    this.monotonicNow = options.monotonicNow ?? (() => performance.now())
    this.random = options.random ?? Math.random
    this.authTimeoutMs = options.authTimeoutMs ?? 8000
    this.softDeathMs = options.softDeathMs ?? Math.max(options.config.heartbeatIntervalMs * 2.5, 15_000)
    this.maxEarlyFrames = options.maxEarlyFrames ?? 64
    this.maxEarlyBytes = options.maxEarlyBytes ?? 4 * 1024 * 1024
    this.maxLogs = options.maxLogs ?? 120
    this.backoffBaseMs = options.backoffBaseMs ?? 500
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000
    this.localConnectTimeoutMs = options.localConnectTimeoutMs ?? 10_000
  }

  getState(): BridgeState {
    return {
      status: this.status,
      authenticated: this.authenticated && { ...this.authenticated },
      config: { ...this.config },
      hasToken: this.token.length > 0,
      configGen: 0,
      pairingEpoch: 0,
      latencyMs: this.latencyMs,
      connectedAt: this.connectedAt,
      activeSessions: this.sessions.size,
      lastError: this.lastError,
      lastErrorCode: this.lastErrorCode,
      lastErrorParams: this.lastErrorParams,
      lastErrorDetail: this.lastErrorDetail,
      clientEndpoint: clientEndpointFor(this.authenticated ?? this.config),
      logs: this.logs.slice()
    }
  }

  /** Apply a committed snapshot. A different target needs an explicit credential. */
  updateConfig(config: RelayConfig, token?: string): void {
    if (this.disposed) return
    const targetChanged = relayTarget(config) !== relayTarget(this.config)
    const nextToken = token ?? (targetChanged ? '' : this.token)
    const identityChanged = targetChanged || config.serverId !== this.config.serverId || nextToken !== this.token
    const running = this.status === 'starting' || this.status === 'reconnecting' || this.status === 'connected'
    if (identityChanged) {
      // Invalidate callbacks and stop the old identity before publishing a new one.
      this.intentionalStop = true
      this.opGen++
      this.clearReconnectTimer()
      this.teardownBridge('disconnect')
      this.reconnectAttempt = 0
      this.resetPmtuTimeoutStreak(true)
    }
    this.config = { ...config }
    this.token = nextToken
    if (!identityChanged) {
      this.emit()
    } else if (running && nextToken) {
      this.intentionalStop = false
      const gen = this.opGen
      this.setStatus('starting', null)
      void this.openBridge(gen)
    } else {
      this.setStatus('stopped', null)
    }
  }

  setToken(token: string): void {
    if (!token && !this.token) void this.disconnect()
    else this.updateConfig(this.config, token)
  }

  private resetPmtuTimeoutStreak(clearHint = false): void {
    this.consecutivePreOpenTimeouts = 0
    this.pendingPreOpenTimeout = false
    this.pmtuStreakHost = null
    if (clearHint && this.lastErrorCode === 'bridge.hintPmtuBlackhole') {
      this.lastError = null
      this.lastErrorCode = null
      this.lastErrorParams = null
      this.lastErrorDetail = null
    }
  }

  clearLogs(): void {
    this.logs = []
    this.emit()
  }

  async connect(): Promise<BridgeState> {
    if (this.disposed) return this.getState()
    this.intentionalStop = false
    const gen = ++this.opGen
    this.clearReconnectTimer()
    this.teardownBridge('connect')
    this.setStatus('starting', null)
    await this.openBridge(gen)
    return this.getState()
  }

  async disconnect(): Promise<BridgeState> {
    this.intentionalStop = true
    this.opGen++
    this.clearReconnectTimer()
    this.resetPmtuTimeoutStreak(true)
    this.teardownBridge('disconnect')
    this.connectedAt = null
    this.latencyMs = null
    this.setStatus('stopped', null)
    return this.getState()
  }

  async reconnect(): Promise<BridgeState> {
    if (this.disposed) return this.getState()
    this.intentionalStop = false
    const gen = ++this.opGen
    this.clearReconnectTimer()
    this.teardownBridge('reconnect')
    this.setStatus('starting', null)
    await this.openBridge(gen)
    return this.getState()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.intentionalStop = true
    this.opGen++
    this.clearReconnectTimer()
    this.resetPmtuTimeoutStreak(true)
    this.teardownBridge('dispose')
    this.token = ''
    // C2: sessions already removed may still hold close-grace timers — clear/force-abort all.
    this.clearAllPendingCloseGrace(true)
    this.connectedAt = null
    this.latencyMs = null
    this.lastError = null
    this.lastErrorCode = null
    this.lastErrorParams = null
    this.lastErrorDetail = null
    this.status = 'stopped'
  }

  /** Manual callers share a probe (including a periodic one) and its first UI deadline. */
  ping(timeoutMs = 3000): Promise<number | null> {
    if (!this.bridge || this.bridge.readyState !== WS_OPEN || this.status !== 'connected') {
      return Promise.resolve(null)
    }
    return this.sendPing(timeoutMs)
  }

  private async openBridge(gen: number): Promise<void> {
    if (this.disposed || gen !== this.opGen) return
    if (!this.token) {
      this.setStatus('error', 'Auth token is required', 'bridge.errMissingToken')
      return
    }
    if (!this.config.relayHost) {
      this.setStatus('error', 'relayHost is required', 'bridge.errMissingRelayHost')
      return
    }

    let url: string
    try {
      url = this.assertBridgeUrl(bridgeUrlFor(this.config))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const code: MessageKey =
        msg === 'Plaintext ws:// is only allowed for loopback hosts'
          ? 'bridge.errInsecureWs'
          : msg === 'allowInsecureLoopback is required for ws:// loopback'
            ? 'bridge.errLoopbackOptRequired'
            : 'bridge.errInvalidUrl'
      const detail =
        code === 'bridge.errInvalidUrl' && msg !== 'Invalid bridge URL' ? this.redact(msg) : null
      this.setStatus('error', msg, code, null, detail)
      return
    }

    let ws: WebSocketLike
    try {
      ws = this.wsFactory(url)
    } catch (err) {
      const msg = this.redact(err instanceof Error ? err.message : String(err))
      this.setStatus('error', msg, 'bridge.errConnectFailed', null, msg)
      return
    }
    if (gen !== this.opGen || this.disposed) {
      closeQuiet(ws)
      return
    }

    this.bridge = ws
    ws.binaryType = 'arraybuffer'
    // Prevent `ws` from throwing on early terminate during connect/disconnect races.
    const anyWs = ws as WebSocketLike & { on?: (ev: string, fn: (...args: unknown[]) => void) => void }
    if (typeof anyWs.on === 'function') {
      anyWs.on('error', () => {
        /* surfaced via onclose / onerror */
      })
    }

    await new Promise<void>((resolve) => {
      let settled = false
      let opened = false
      // Every credential or identity change invalidates this generation before mutating config.
      const serverId = this.config.serverId
      this.pendingPreOpenTimeout = false
      const finish = () => {
        if (settled) return
        settled = true
        if (this.pendingOpenSettle === finish) this.pendingOpenSettle = null
        resolve()
      }
      this.pendingOpenSettle = finish

      const isStaleDial = () => gen !== this.opGen || this.bridge !== ws

      this.authTimer = setTimeout(() => {
        if (isStaleDial()) {
          // Host/config switched — release this dial's socket if teardown missed it.
          closeQuiet(ws)
          return finish()
        }
        if (!opened) {
          // Deadline before WebSocket open — PMTU / dial blackhole signature.
          this.pendingPreOpenTimeout = true
          this.log('warn', 'Bridge connect timed out')
          closeQuiet(ws, CLOSE.AUTH_TIMEOUT, 'connect timeout')
        } else {
          this.log('warn', 'Bridge auth timed out')
          closeQuiet(ws, CLOSE.AUTH_TIMEOUT, 'auth timeout')
        }
        // Stay in starting until onclose decides; do not flash error on initial connect.
        finish()
      }, this.authTimeoutMs)

      ws.onopen = () => {
        if (isStaleDial()) return
        opened = true
        this.pendingPreOpenTimeout = false
        try {
          const platform =
            process.platform === 'darwin' ||
            process.platform === 'linux' ||
            process.platform === 'win32'
              ? process.platform
              : 'other'
          ws.send(
            JSON.stringify({
              type: 'auth',
              v: 1,
              token: this.token,
              serverId,
              meta: {
                platform,
                version: PLUGIN_VERSION,
                mode: 'plugin'
              }
            })
          )
        } catch (err) {
          this.log('error', `Failed to send auth: ${err instanceof Error ? err.message : String(err)}`)
          closeQuiet(ws, CLOSE.INTERNAL_ERROR, 'auth send failed')
          finish()
        }
      }

      ws.onmessage = (ev) => {
        if (isStaleDial()) return
        void this.onBridgeMessage(ws, gen, ev.data).then((authed) => {
          if (authed) finish()
        })
      }

      ws.onerror = () => {
        // Errors surface via onclose; keep starting (no error flash).
        this.log('debug', 'Bridge socket error event')
      }

      ws.onclose = (ev) => {
        if (isStaleDial()) return finish()
        if (this.authTimer) {
          clearTimeout(this.authTimer)
          this.authTimer = null
        }
        const preOpenTimeout = this.pendingPreOpenTimeout && !opened
        this.pendingPreOpenTimeout = false
        this.bridge = null
        this.handleBridgeClose(gen, ev.code, ev.reason, preOpenTimeout, this.config.relayHost)
        finish()
      }
    })
  }

  private assertBridgeUrl(url: string): string {
    if (url.startsWith('ws://') || url.startsWith('wss://')) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new Error('Invalid bridge URL')
      }
      if (parsed.protocol === 'ws:') {
        // URL.hostname for IPv6 is bracketed (`[::1]`); isLoopbackHostname normalizes.
        if (!isLoopbackHostname(parsed.hostname)) {
          throw new Error('Plaintext ws:// is only allowed for loopback hosts')
        }
        if (!this.config.allowInsecureLoopback) {
          throw new Error('allowInsecureLoopback is required for ws:// loopback')
        }
      } else if (parsed.protocol !== 'wss:') {
        throw new Error('Bridge URL must use wss:// (or ws:// loopback in tests)')
      }
    } else {
      throw new Error('Bridge URL must use wss:// (or ws:// loopback in tests)')
    }
    if (url.includes('token=')) {
      throw new Error('Token must never appear in the bridge URL')
    }
    return url
  }

  private async onBridgeMessage(ws: WebSocketLike, gen: number, data: unknown): Promise<boolean> {
    if (gen !== this.opGen || this.bridge !== ws) return false

    // Auth is a JSON text frame. With binaryType=arraybuffer some runtimes still
    // deliver text as string; others box it as ArrayBuffer/Uint8Array.
    if (typeof data === 'string') {
      return this.handleAuthOrText(ws, gen, data)
    }

    let bytes: Uint8Array
    try {
      bytes = toUint8Array(data)
    } catch (err) {
      this.log('warn', `Bad bridge message: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }

    // Heuristic: small JSON starting with '{' is control/auth text, not an envelope
    if (bytes.byteLength > 0 && bytes.byteLength < 4096 && bytes[0] === 0x7b) {
      try {
        const text = new TextDecoder().decode(bytes)
        if (text.trimStart().startsWith('{')) {
          return this.handleAuthOrText(ws, gen, text)
        }
      } catch {
        // fall through to binary decode
      }
    }

    // Binary envelope
    try {
      const { header, payload } = decodeEnvelope(bytes)
      this.handleEnvelope(ws, gen, header, payload)
    } catch (err) {
      this.log('warn', `Bad envelope: ${err instanceof Error ? err.message : String(err)}`)
    }
    return this.status === 'connected'
  }

  private handleAuthOrText(ws: WebSocketLike, gen: number, text: string): boolean {
    let msg: unknown
    try {
      msg = JSON.parse(text)
    } catch {
      // Might be a binary frame delivered as string in some mocks — ignore
      return false
    }
    if (!msg || typeof msg !== 'object') return false
    const m = msg as Record<string, unknown>
    if (m.type === 'auth_ok' && m.v === 1) {
      if (this.authTimer) {
        clearTimeout(this.authTimer)
        this.authTimer = null
      }
      if (gen !== this.opGen) return false
      if (m.serverId !== undefined && m.serverId !== this.config.serverId) {
        closeQuiet(ws, CLOSE.UNAUTHORIZED, 'unexpected serverId')
        return false
      }
      this.reconnectAttempt = 0
      this.resetPmtuTimeoutStreak(false)
      this.authenticated = { relayHost: this.config.relayHost, serverId: this.config.serverId }
      this.connectedAt = this.now()
      this.lastError = null
      this.setStatus('connected', null)
      this.startHeartbeat()
      this.log('info', `Authenticated as ${this.config.serverId}`)
      return true
    }
    if (m.type === 'auth_err') {
      this.log('error', `Auth rejected: ${String(m.error ?? 'unauthorized')}`)
      closeQuiet(ws, CLOSE.UNAUTHORIZED, 'unauthorized')
      return true
    }
    return false
  }

  private handleEnvelope(
    ws: WebSocketLike,
    gen: number,
    header: WireHeader,
    payload: Uint8Array
  ): void {
    if (gen !== this.opGen || this.bridge !== ws) return
    switch (header.type) {
      case 'open':
        if (header.connectionId) this.openSession(header.connectionId)
        break
      case 'data':
        if (header.connectionId && header.opcode) {
          this.forwardToLocal(header.connectionId, header.opcode, payload)
        }
        break
      case 'close':
        if (header.connectionId) {
          this.closeSession(header.connectionId, header.code, header.reason, false)
        }
        break
      case 'ping':
        this.sendBinary(makePongHeader(typeof header.ts === 'number' ? header.ts : this.now()))
        break
      case 'pong':
        this.onPong(header)
        break
      default:
        break
    }
  }

  private openSession(connectionId: string): void {
    if (this.sessions.has(connectionId)) return
    const session: Session = {
      connectionId,
      local: null,
      early: [],
      earlyBytes: 0,
      opened: false,
      closed: false,
      finalized: false,
      abortLocal: null,
      closeGraceTimer: null,
      clearConnectTimeout: null,
      clearDialTimers: null,
      markDialOpened: null
    }
    this.sessions.set(connectionId, session)
    this.emit()

    const path = this.config.localOrcaPath.startsWith('/')
      ? this.config.localOrcaPath
      : `/${this.config.localOrcaPath}`
    const localUrl = `ws://127.0.0.1:${this.config.localOrcaPort}${path}`

    const attachLocal = (local: WebSocketLike) => {
      if (session.finalized || session.closed) {
        session.abortLocal?.('session closed')
        return
      }
      session.local = local
      local.binaryType = 'arraybuffer'
      this.wireLocalHandlers(session, local)
    }

    const failLocal = (why: string) => {
      this.log('warn', `Local dial failed: ${why}`)
      this.finalizeLocalSession(session, {
        notifyRelay: true,
        code: CLOSE.TRY_AGAIN_LATER,
        reason: 'local runtime unavailable'
      })
    }

    if (this.usesCustomFactory) {
      let local: WebSocketLike
      try {
        local = this.wsFactory(localUrl)
      } catch (err) {
        failLocal(err instanceof Error ? err.message : String(err))
        return
      }
      session.abortLocal = (reason = 'aborted') => {
        const anyWs = local as WebSocketLike & { terminate?: () => void }
        try {
          if (typeof anyWs.terminate === 'function') {
            anyWs.terminate()
            return
          }
        } catch {
          // fall through
        }
        closeQuiet(local, CLOSE.NORMAL, reason)
      }
      attachLocal(local)
      return
    }

    // Default native factory: abortable 1-shot loopback proxy (A1/B1).
    const handle = beginAbortableLoopbackDial({
      targetPort: this.config.localOrcaPort,
      path,
      connectTimeoutMs: this.localConnectTimeoutMs,
      onReady: (ws) => attachLocal(ws),
      onUpstreamFailed: (err) => failLocal(err.message),
      onTimeout: () => failLocal('local connect timeout'),
      onListenError: (err) => failLocal(err.message)
    })
    session.abortLocal = (reason) => handle.abort(reason)
    session.clearConnectTimeout = () => handle.clearConnectTimeout()
    session.clearDialTimers = () => handle.clearAllTimers()
    session.markDialOpened = () => handle.markOpened()
  }

  private wireLocalHandlers(session: Session, local: WebSocketLike): void {
    const connectionId = session.connectionId

    local.onopen = () => {
      session.clearConnectTimeout?.()
      if (session.finalized || session.closed) return
      session.markDialOpened?.()
      session.opened = true
      for (const frame of session.early) {
        try {
          if (frame.opcode === 'text') {
            local.send(new TextDecoder().decode(frame.payload))
          } else {
            local.send(frame.payload)
          }
        } catch {
          // ignore flush errors
        }
      }
      session.early = []
      session.earlyBytes = 0
      this.emit()
    }

    local.onmessage = (ev) => {
      if (session.closed || session.finalized) return
      try {
        if (typeof ev.data === 'string') {
          const payload = new TextEncoder().encode(ev.data)
          this.sendBinary({
            v: WIRE_VERSION,
            type: 'data',
            connectionId,
            opcode: 'text'
          }, payload)
        } else {
          const payload = toUint8Array(ev.data)
          this.sendBinary({
            v: WIRE_VERSION,
            type: 'data',
            connectionId,
            opcode: 'binary'
          }, payload)
        }
      } catch (err) {
        this.log('warn', `Forward local->bridge failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    local.onerror = () => {
      session.clearConnectTimeout?.()
      this.log('debug', `Local WS error for ${connectionId}`)
      // C1: Node 22 may emit onerror for HTTP 403 without a following onclose.
      if (!session.opened && !session.finalized) {
        this.finalizeLocalSession(session, {
          notifyRelay: true,
          code: CLOSE.TRY_AGAIN_LATER,
          reason: 'local runtime unavailable'
        })
      }
    }

    local.onclose = (ev) => {
      session.clearConnectTimeout?.()
      // C2: always clear close-grace before the finalized early-return.
      this.clearSessionCloseGrace(session)
      if (session.finalized) return
      if (!session.opened) {
        this.finalizeLocalSession(session, {
          notifyRelay: true,
          code: CLOSE.TRY_AGAIN_LATER,
          reason: 'local runtime unavailable'
        })
      } else {
        this.finalizeLocalSession(session, {
          notifyRelay: true,
          code: sanitizeCloseCode(ev.code),
          reason: truncateCloseReason(ev.reason),
          // Transport already closing; still abort proxy sides.
          abortTransport: true
        })
      }
    }
  }

  private forwardToLocal(
    connectionId: string,
    opcode: 'text' | 'binary',
    payload: Uint8Array
  ): void {
    const session = this.sessions.get(connectionId)
    if (!session || session.closed || session.finalized) return
    const local = session.local
    if (!local || !session.opened || local.readyState === WS_CONNECTING) {
      if (session.early.length >= this.maxEarlyFrames || session.earlyBytes + payload.byteLength > this.maxEarlyBytes) {
        this.log('warn', `Early frame buffer exceeded for ${connectionId}`)
        this.closeSession(connectionId, CLOSE.MESSAGE_TOO_BIG, 'early buffer exceeded', true)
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
      this.log('warn', `Forward bridge->local failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private closeSession(
    connectionId: string,
    code: unknown,
    reason: unknown,
    notifyBridge: boolean
  ): void {
    const session = this.sessions.get(connectionId)
    if (!session || session.finalized) return
    this.finalizeLocalSession(session, {
      notifyRelay: notifyBridge,
      code: sanitizeCloseCode(code),
      reason: truncateCloseReason(reason)
    })
  }

  /**
   * Idempotent terminal path for every local-session failure/teardown (B1/B2).
   * Clears timers, removes the session, optionally notifies the relay once, aborts proxy.
   */
  private finalizeLocalSession(
    session: Session,
    opts: {
      notifyRelay: boolean
      silent?: boolean
      code?: number
      reason?: string
      abortTransport?: boolean
      forceAbort?: boolean
    }
  ): void {
    if (session.finalized) {
      session.clearConnectTimeout?.()
      session.clearDialTimers?.()
      this.clearSessionCloseGrace(session)
      return
    }
    session.finalized = true
    session.closed = true

    // B2: clear connect + reject timers before deleting the session.
    session.clearConnectTimeout?.()
    session.clearConnectTimeout = null
    session.clearDialTimers?.()
    session.clearDialTimers = null
    this.clearSessionCloseGrace(session)

    session.early = []
    session.earlyBytes = 0

    const connectionId = session.connectionId
    const local = session.local
    const abort = session.abortLocal
    const opened = session.opened
    session.local = null
    session.abortLocal = null
    this.sessions.delete(connectionId)

    if (opts.notifyRelay) {
      this.sendCloseToBridge(
        connectionId,
        opts.code ?? CLOSE.TRY_AGAIN_LATER,
        opts.reason ?? 'local runtime unavailable'
      )
    }

    const reason = opts.reason ?? 'local runtime unavailable'
    const abortTransport = opts.abortTransport !== false
    if (abortTransport) {
      if (!opened && local && local.readyState === WS_CONNECTING) {
        abort?.(reason)
      } else if (!opened) {
        abort?.(reason)
      } else if (local) {
        closeQuiet(local, opts.code ?? CLOSE.NORMAL, reason)
        // If already CLOSING/CLOSED (e.g. finalize invoked from onclose), abort immediately —
        // arming grace after onclose leaves an orphan 200ms timer (C2).
        if (opts.forceAbort || !abort || local.readyState !== WS_OPEN) {
          abort?.(reason)
        } else {
          const record: CloseGraceRecord = {
            timer: setTimeout(() => {
              this.pendingCloseGrace.delete(record)
              session.closeGraceTimer = null
              abort(reason)
            }, LOCAL_CLOSE_GRACE_MS),
            abort,
            reason
          }
          session.closeGraceTimer = record.timer
          this.pendingCloseGrace.add(record)
        }
      } else {
        abort?.(reason)
      }
    }

    if (!opts.silent) this.emit()
  }

  private clearSessionCloseGrace(session: Session): void {
    const timer = session.closeGraceTimer
    if (!timer) return
    clearTimeout(timer)
    session.closeGraceTimer = null
    for (const rec of this.pendingCloseGrace) {
      if (rec.timer === timer) {
        this.pendingCloseGrace.delete(rec)
        break
      }
    }
  }

  private clearAllPendingCloseGrace(forceAbort: boolean): void {
    for (const rec of [...this.pendingCloseGrace]) {
      clearTimeout(rec.timer)
      this.pendingCloseGrace.delete(rec)
      if (forceAbort) {
        try {
          rec.abort(rec.reason)
        } catch {
          // ignore
        }
      }
    }
  }

  /** Tear down all sessions (bridge drop / dispose / disconnect). */
  private teardownSession(
    session: Session,
    code: number,
    reason: string,
    opts: { forceAbort: boolean }
  ): void {
    this.finalizeLocalSession(session, {
      notifyRelay: false,
      silent: true, // The bridge publishes one consistent snapshot after all sessions are closed.
      code,
      reason,
      forceAbort: opts.forceAbort
    })
  }

  private sendCloseToBridge(connectionId: string, code: unknown, reason: unknown): void {
    const { header, payload } = makeCloseFrame(connectionId, code, reason)
    this.sendBinary(header, payload)
  }

  private sendBinary(header: object, payload?: Uint8Array): void {
    const ws = this.bridge
    if (!ws || ws.readyState !== WS_OPEN) return
    try {
      ws.send(encodeEnvelope(header, payload))
    } catch (err) {
      this.log('warn', `Bridge send failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private sendPing(timeoutMs?: number): Promise<number | null> {
    let probe = this.probe
    if (!probe || probe.expired) {
      // Make timestamps unique even for two sends in one clock tick or after a clock adjustment.
      this.lastPingTs = Math.max(this.now(), this.lastPingTs + 1)
      let resolve!: (rtt: number | null) => void
      const promise = new Promise<number | null>(done => { resolve = done })
      probe = this.probe = {
        ts: this.lastPingTs, sentAt: this.monotonicNow(), promise, resolve, expired: false
      }
      // A short UI timeout must neither kill the socket nor extend its liveness deadline.
      if (!this.pongDeadline) {
        const interval = this.config.heartbeatIntervalMs
        const soft = interval <= 0 || this.softDeathMs < interval
        this.pongDeadline = setTimeout(() => {
          this.log('warn', soft ? 'Soft-death timeout; reconnecting' : 'Heartbeat pong timeout; reconnecting')
          if (soft) this.forceReconnect('soft-death timeout', 'bridge.errSoftDeathTimeout')
          else this.forceReconnect('heartbeat timeout', 'bridge.errHeartbeatTimeout')
        }, soft ? this.softDeathMs : interval)
      }
      this.sendBinary(makePingHeader(probe.ts))
    }
    if (timeoutMs != null && !probe.timeout && this.probe === probe) {
      probe.timeout = setTimeout(() => {
        if (this.probe !== probe) return
        probe.expired = true
        this.latencyMs = null
        probe.resolve(null)
        this.emit()
      }, timeoutMs)
    }
    return probe.promise
  }

  private finishProbe(rtt: number | null): void {
    if (this.pongDeadline) clearTimeout(this.pongDeadline)
    this.pongDeadline = null
    const probe = this.probe
    this.probe = null
    if (!probe) return
    clearTimeout(probe.timeout)
    probe.resolve(rtt)
  }

  private onPong(header: WireHeader): void {
    const probe = this.probe
    if (!probe || (header.ts !== undefined && header.ts !== probe.ts)) return
    // Legacy replies without a timestamp only establish liveness.
    this.latencyMs = header.ts === undefined || probe.expired
      ? null
      : Math.max(0, Math.round(this.monotonicNow() - probe.sentAt))
    this.finishProbe(this.latencyMs)
    this.emit()
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    const interval = this.config.heartbeatIntervalMs
    if (interval <= 0) return
    this.heartbeatTimer = setInterval(() => {
      if (this.status === 'connected' && !this.probe) void this.sendPing()
    }, interval)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
    this.finishProbe(null)
  }

  private forceReconnect(reason: string, errorCode: MessageKey): void {
    if (this.intentionalStop || this.disposed) return
    const gen = ++this.opGen
    this.teardownBridge('force-reconnect')
    this.connectedAt = null
    this.scheduleReconnect(gen, reason, errorCode)
  }

  private handleBridgeClose(
    gen: number,
    code: number,
    reason: string,
    preOpenTimeout = false,
    dialHost: string | null = null
  ): void {
    this.stopHeartbeat()
    this.authenticated = null
    // Bridge is gone — force-abort locals (no close-grace orphan timers).
    this.closeAllSessions(true)
    this.connectedAt = null
    this.latencyMs = null

    if (this.disposed || this.intentionalStop || gen !== this.opGen) {
      if (!this.disposed && this.intentionalStop) this.setStatus('stopped', null)
      return
    }
    // Stale dial after host/config switch — do not count toward PMTU streak.
    if (dialHost != null && dialHost !== this.config.relayHost) return

    // Terminal auth failures — stop reconnecting
    if (code === CLOSE.UNAUTHORIZED || code === CLOSE.SUPERSEDED) {
      const isUnauthorized = code === CLOSE.UNAUTHORIZED
      const msg = isUnauthorized
        ? 'Unauthorized (4001)'
        : 'Superseded by another bridge (4009)'
      this.resetPmtuTimeoutStreak(false)
      this.setStatus(
        'error',
        msg,
        isUnauthorized ? 'bridge.errUnauthorized' : 'bridge.errSuperseded'
      )
      this.log('error', msg)
      return
    }

    this.scheduleReconnect(
      gen,
      reason || `bridge closed (${code})`,
      'bridge.errClosed',
      { code },
      reason || null,
      preOpenTimeout,
      dialHost
    )
  }

  private scheduleReconnect(
    gen: number,
    reason: string,
    errorCode: MessageKey,
    errorParams: ErrorParams | null = null,
    errorDetail: string | null = null,
    preOpenTimeout = false,
    dialHost: string | null = null
  ): void {
    if (this.disposed || this.intentionalStop || gen !== this.opGen) return
    if (dialHost != null && dialHost !== this.config.relayHost) return
    this.clearReconnectTimer()
    const attempt = this.reconnectAttempt++
    const host = this.config.relayHost
    if (preOpenTimeout) {
      if (this.pmtuStreakHost != null && this.pmtuStreakHost !== host) {
        this.consecutivePreOpenTimeouts = 0
      }
      this.pmtuStreakHost = host
      this.consecutivePreOpenTimeouts++
    } else {
      this.consecutivePreOpenTimeouts = 0
      this.pmtuStreakHost = null
    }
    // Only consecutive pre-open dial timeouts on the *same* host surface PMTU guidance.
    // Desktop globalThis.WebSocket cannot set ecdhCurve; diagnosis is advisory only.
    const showPmtu = this.consecutivePreOpenTimeouts >= 2
    const code: MessageKey = showPmtu ? 'bridge.hintPmtuBlackhole' : errorCode
    const detail = showPmtu ? errorDetail ?? reason : errorDetail
    this.setStatus('reconnecting', reason, code, errorParams, detail)
    const exp = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt, 8))
    const low = exp === this.backoffMaxMs ? Math.ceil(exp * 0.8) : exp
    const high = Math.min(this.backoffMaxMs, exp + Math.max(100, exp * 0.2))
    const delay = Math.round(low + this.random() * (high - low))
    this.log('info', `Reconnecting in ${delay}ms (${reason})`)
    if (showPmtu) {
      this.log(
        'warn',
        'Repeated pre-open connect timeouts — check relay MSS clamp / PMTU; desktop WebSocket cannot pin TLS curves'
      )
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disposed || this.intentionalStop || gen !== this.opGen) return
      const next = ++this.opGen
      this.setStatus('starting', null)
      void this.openBridge(next)
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private closeAllSessions(forceAbort = false): void {
    for (const [, session] of [...this.sessions]) {
      this.teardownSession(session, CLOSE.TRY_AGAIN_LATER, 'bridge unavailable', { forceAbort })
    }
  }

  private settlePendingOpen(): void {
    const finish = this.pendingOpenSettle
    this.pendingOpenSettle = null
    if (finish) finish()
  }

  private teardownBridge(why: string): void {
    // Settle any in-flight connect/reconnect BEFORE nulling handlers / clearing timers
    // so cancelled openBridge promises never hang permanently (F5).
    this.settlePendingOpen()
    if (this.authTimer) {
      clearTimeout(this.authTimer)
      this.authTimer = null
    }
    this.stopHeartbeat()
    this.authenticated = null
    this.connectedAt = null
    this.latencyMs = null
    const forceAbort = why === 'dispose' || why === 'disconnect'
    this.closeAllSessions(forceAbort)
    if (forceAbort) this.clearAllPendingCloseGrace(true)
    const ws = this.bridge
    this.bridge = null
    if (ws) {
      ws.onopen = null
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      closeQuiet(ws, CLOSE.NORMAL, 'closing')
    }
  }

  private setStatus(
    status: BridgeStatus,
    error: string | null,
    errorCode: MessageKey | null = null,
    errorParams: ErrorParams | null = null,
    errorDetail: string | null = null
  ): void {
    this.status = status
    if (error != null) {
      this.lastError = this.redact(error)
      this.lastErrorCode = errorCode
      this.lastErrorParams = errorParams
      this.lastErrorDetail = errorDetail ? this.redact(errorDetail) : null
    } else if (status === 'connected' || status === 'stopped') {
      this.lastError = null
      this.lastErrorCode = null
      this.lastErrorParams = null
      this.lastErrorDetail = null
    }
    this.emit()
  }

  private emit(): void {
    this.onStateChange?.(this.getState())
  }

  private log(level: LogEntry['level'], message: string): void {
    const entry: LogEntry = { at: this.now(), level, message: this.redact(message) }
    this.logs.push(entry)
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs)
    }
    this.emit()
  }

  private redact(message: string): string {
    return redactSecrets(message, [this.token].filter(Boolean))
  }
}
