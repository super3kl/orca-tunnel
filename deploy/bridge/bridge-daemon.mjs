#!/usr/bin/env node
/**
 * Headless Orca Tunnel bridge daemon (Node 22+, zero npm deps).
 * Reuses ../../src/wire.mjs for binary frames; reports meta.mode = headless.
 */
import { createConnection } from 'node:net'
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

function env(name, fallback = '') {
  const v = process.env[name]
  return typeof v === 'string' && v.length > 0 ? v : fallback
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
  const line = `[orca-tunnel-bridge] ${level}: ${redact(msg, secrets)}`
  if (level === 'error') console.error(line)
  else console.error(line)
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
  const allowInsecure = get('ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK', '') === '1'
  if (!relayHost) throw new Error('ORCA_TUNNEL_RELAY_HOST is required')
  if (!validateServerId(serverId)) throw new Error('ORCA_TUNNEL_SERVER_ID is invalid')
  if (!validateToken(token)) throw new Error('ORCA_TUNNEL_TOKEN is invalid')
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new Error('ORCA_TUNNEL_LOCAL_PORT is invalid')
  }
  const { host, hostname } = parseRelayHost(relayHost)
  const loopback = isLoopbackHostname(hostname)
  if (!loopback && allowInsecure) {
    // Non-loopback never allows plaintext
  }
  if (!loopback) {
    // must use wss
  } else if (!allowInsecure) {
    // loopback still defaults to wss unless allow flag
  }
  const scheme = loopback && allowInsecure ? 'ws' : 'wss'
  if (scheme === 'ws' && !loopback) {
    throw new Error('plaintext ws:// is only allowed for loopback hosts')
  }
  return {
    relayHost: host,
    serverId,
    token,
    localPort,
    allowInsecureLoopback: allowInsecure,
    bridgeUrl: `${scheme}://${host}/_bridge`,
    secrets: [token]
  }
}

/**
 * @param {ReturnType<typeof loadBridgeConfig>} cfg
 * @param {{ WebSocketImpl?: typeof WebSocket, signal?: AbortSignal }} [opts]
 */
export async function runBridgeDaemon(cfg, opts = {}) {
  const WS = opts.WebSocketImpl ?? globalThis.WebSocket
  if (typeof WS !== 'function') throw new Error('WebSocket is not available')

  let stopped = false
  let bridge = null
  /** @type {Map<string, import('node:net').Socket>} */
  const locals = new Map()
  let heartbeatTimer = null
  let reconnectAttempt = 0
  let reconnectWait = null
  const secrets = cfg.secrets

  const cleanupLocals = () => {
    for (const [, sock] of locals) {
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
    }
    locals.clear()
  }

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
  }

  const closeBridge = () => {
    clearHeartbeat()
    cleanupLocals()
    if (bridge) {
      try {
        bridge.close(CLOSE.NORMAL, 'shutdown')
      } catch {
        try {
          bridge.close()
        } catch {
          /* ignore */
        }
      }
      bridge = null
    }
  }

  const stop = () => {
    stopped = true
    if (reconnectWait) {
      try {
        clearTimeout(reconnectWait)
      } catch {
        /* ignore */
      }
      reconnectWait = null
    }
    closeBridge()
  }

  const onSignal = () => {
    log('info', 'signal received — shutting down', secrets)
    stop()
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  if (opts.signal) {
    if (opts.signal.aborted) stop()
    else opts.signal.addEventListener('abort', () => stop(), { once: true })
  }

  const openLocal = (connectionId) => {
    const sock = createConnection({ host: '127.0.0.1', port: cfg.localPort })
    locals.set(connectionId, sock)
    sock.on('data', (buf) => {
      if (!bridge || bridge.readyState !== 1) return
      try {
        bridge.send(
          encodeEnvelope(
            { v: WIRE_VERSION, type: 'data', connectionId, opcode: 'binary' },
            new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
          )
        )
      } catch (err) {
        log('warn', `forward local→bridge failed: ${err}`, secrets)
      }
    })
    sock.on('close', () => {
      locals.delete(connectionId)
      if (!bridge || bridge.readyState !== 1) return
      try {
        bridge.send(
          encodeEnvelope({
            v: WIRE_VERSION,
            type: 'close',
            connectionId,
            code: CLOSE.NORMAL,
            reason: 'local closed'
          })
        )
      } catch {
        /* ignore */
      }
    })
    sock.on('error', () => {
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
    })
  }

  const handleEnvelope = (header, payload) => {
    if (header.type === 'open' && typeof header.connectionId === 'string') {
      openLocal(header.connectionId)
      return
    }
    if (header.type === 'data' && typeof header.connectionId === 'string') {
      const sock = locals.get(header.connectionId)
      if (!sock) return
      try {
        sock.write(Buffer.from(payload))
      } catch {
        /* ignore */
      }
      return
    }
    if (header.type === 'close' && typeof header.connectionId === 'string') {
      const sock = locals.get(header.connectionId)
      if (sock) {
        try {
          sock.destroy()
        } catch {
          /* ignore */
        }
        locals.delete(header.connectionId)
      }
      return
    }
    if (header.type === 'ping') {
      if (bridge && bridge.readyState === 1) {
        try {
          bridge.send(encodeEnvelope(makePongHeader(header)))
        } catch {
          /* ignore */
        }
      }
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
      let ws
      try {
        ws = new WS(cfg.bridgeUrl)
      } catch (err) {
        log('error', `WebSocket construct failed: ${err}`, secrets)
        finish(false)
        return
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
      if (typeof authTimer.unref === 'function') authTimer.unref()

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
              if (!bridge || bridge.readyState !== 1) return
              try {
                if (typeof bridge.ping === 'function') bridge.ping()
              } catch {
                /* ignore */
              }
            }, hb)
            if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref()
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
        try {
          const buf =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : data instanceof Uint8Array
                ? data
                : new Uint8Array(0)
          const { header, payload } = decodeEnvelope(Buffer.from(buf))
          handleEnvelope(header, payload)
        } catch (err) {
          log('warn', `envelope error: ${err}`, secrets)
        }
      })

      ws.addEventListener('close', () => {
        clearTimeout(authTimer)
        clearHeartbeat()
        cleanupLocals()
        bridge = null
        finish(false)
      })

      ws.addEventListener('error', () => {
        // close handles reconnect
      })
    })

  while (!stopped) {
    log('info', `connecting ${cfg.bridgeUrl}`, secrets)
    const ok = await connectOnce()
    if (stopped) break
    if (ok) {
      // wait until socket closes
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if (stopped || !bridge || bridge.readyState > 1) {
            clearInterval(check)
            resolve(undefined)
          }
        }, 250)
        if (typeof check.unref === 'function') check.unref()
      })
    }
    if (stopped) break
    reconnectAttempt++
    const wait = Math.min(30_000, 1000 * 2 ** Math.min(reconnectAttempt, 5))
    log('info', `reconnect in ${wait}ms (attempt ${reconnectAttempt})`, secrets)
    await new Promise((resolve) => {
      reconnectWait = setTimeout(() => {
        reconnectWait = null
        resolve(undefined)
      }, wait)
      if (typeof reconnectWait.unref === 'function') reconnectWait.unref()
    })
  }

  process.off('SIGINT', onSignal)
  process.off('SIGTERM', onSignal)
  closeBridge()
  return { stopped: true }
}

void sanitizeCloseCode
void truncateCloseReason
void env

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
