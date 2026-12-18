// No credentials in argv, URLs, subprocess environments or diagnostics.
// This probe is a relay CLIENT. Never open /_bridge: doing so with the same
// serverId would evict the existing bridge and all of its sessions.
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'

const context = {
  protocol: 'orca-mobile-e2ee', initiator: 'mobile', responder: 'desktop', transport: 'direct'
}
const payloadKinds = ['text', 'binary']

function valid32(value) {
  return typeof value === 'string' && value.length === 44 &&
    Buffer.from(value, 'base64').length === 32 && Buffer.from(value, 'base64').toString('base64') === value
}

// Orca Tunnel transparently forwards WebSocket messages to orcad's direct
// listener. Only do hello -> ready; never authenticate a device, pair or run RPCs.
function hello(url, signal) {
  signal.throwIfAborted()
  const { publicKey } = generateKeyPairSync('x25519')
  const clientNonceB64 = randomBytes(32).toString('base64')
  const message = JSON.stringify({
    type: 'e2ee_hello', v: 2, clientNonceB64, context,
    clientPublicKeyB64: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
    capabilities: { framing: [2], payloadKinds }
  })
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let key, closing, failed = false
    const fail = () => {
      if (failed) return
      failed = true
      signal.removeEventListener('abort', fail)
      closing = setTimeout(() => reject(new Error('close timeout')), 500)
      try { ws.close() } catch { /* the bounded grace timer still applies */ }
    }
    signal.addEventListener('abort', fail, { once: true })
    ws.onerror = fail
    ws.onopen = () => {
      try { ws.send(message) } catch { fail() }
    }
    ws.onmessage = ({ data }) => {
      try {
        if (typeof data !== 'string' || data.length > 8192 || key) return fail()
        const ready = JSON.parse(data)
        if (ready.type !== 'e2ee_ready' || ready.v !== 2 || ready.clientNonceB64 !== clientNonceB64 ||
            !valid32(ready.desktopNonceB64) || !valid32(ready.desktopPublicKeyB64) ||
            !isDeepStrictEqual(ready.context, context) || ready.selection?.framing !== 2 ||
            !isDeepStrictEqual(ready.selection.payloadKinds, payloadKinds)) return fail()
        key = ready.desktopPublicKeyB64
        ws.close(1000)
      } catch { fail() }
    }
    ws.onclose = (event) => {
      signal.removeEventListener('abort', fail)
      clearTimeout(closing)
      if (!failed && key && event.wasClean && event.code === 1000) resolve(key)
      else reject(new Error('unexpected close'))
    }
  })
}

// A strict common subset of static Bash assignments and the daemon config.
// Reject shell expansions, metacharacters, duplicate names and unknown keys.
function parseConfig(data, testMode) {
  const env = Object.create(null)
  const names = new Set(['RELAY_HOST', 'SERVER_ID', 'TOKEN', 'LOCAL_PORT', 'LOCAL_PATH',
    'HEARTBEAT_MS', 'KEEPALIVE_MS', 'CONNECT_TIMEOUT_MS', 'AUTH_TIMEOUT_MS'])
  if (testMode) names.add('ALLOW_INSECURE_LOOPBACK')
  for (const line of data.toString('utf8').split('\n')) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue
    const m = /^[ \t]*(?:export[ \t]+)?ORCA_TUNNEL_([A-Z_]+)=(['"]?)([A-Za-z0-9._~:/%\[\]-]+)\2[ \t]*$/.exec(line)
    if (!m || !names.delete(m[1]) || (!m[2] && m[3].startsWith('~'))) throw new Error('non-static assignment')
    if ((m[1] === 'LOCAL_PORT' || m[1].endsWith('_MS')) && !/^\d+$/.test(m[3])) throw new Error('invalid decimal')
    env[`ORCA_TUNNEL_${m[1]}`] = m[3]
  }
  return env
}

const limit = 256 * 1024
class Transient extends Error {}
async function readStatus(url, token, signal) {
  let res
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` }, redirect: 'manual', cache: 'no-store', signal
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      if (res.status === 429 || res.status >= 500) throw new Transient()
      throw new Error('relay status rejected')
    }
    const chunks = []
    let length = 0
    // Count actual decoded bytes, not an untrusted Content-Length.
    for await (const part of res.body) {
      length += part.byteLength
      if (length > limit) throw new Error('relay response too large') // iterator cancels on throw
      chunks.push(part)
    }
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch (error) {
    if (error instanceof TypeError || signal.aborted) throw new Transient()
    throw error
  }
}

// The controller supplies bytes read in this Node process from a verified fd.
export function bridgeProbe(data, testMode = false) {
  const env = parseConfig(data, testMode)
  const host = env.ORCA_TUNNEL_RELAY_HOST
  const id = env.ORCA_TUNNEL_SERVER_ID
  const token = env.ORCA_TUNNEL_TOKEN
  const port = Number.parseInt(env.ORCA_TUNNEL_LOCAL_PORT || '6768', 10)
  const path = env.ORCA_TUNNEL_LOCAL_PATH || '/'
  if (!host || /[\s\\/?#@]/.test(host) || !id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id) ||
      !token || !/^[A-Za-z0-9._~-]{16,256}$/.test(token) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid configuration')
  // Plaintext is only available to the isolated test harness on IPv4 loopback.
  if (testMode && (!/^127\.0\.0\.1:\d+$/.test(host) || env.ORCA_TUNNEL_ALLOW_INSECURE_LOOPBACK !== '1')) {
    throw new Error('expected test relay')
  }
  const api = new URL(`${testMode ? 'http' : 'https'}://${host}/api/servers`)
  const remote = new URL(`${testMode ? 'ws' : 'wss'}://${host}/s/${id}`)
  const local = new URL(`ws://127.0.0.1:${port}${path.startsWith('/') ? '' : '/'}${path}`)
  return {
    authLine: `[orca-tunnel-bridge] info: authenticated as ${id}`,
    async registration(version, deadline) {
      let body
      for (let attempt = 0; ; attempt++) {
        const remaining = Math.floor(deadline - performance.now())
        if (remaining < 1) throw new Error('deadline')
        try {
          body = await readStatus(api, token, AbortSignal.timeout(Math.min(4000, remaining)))
          break
        } catch (err) {
          const delay = 250 * 2 ** attempt
          if (!(err instanceof Transient) || attempt >= 2 || performance.now() + delay >= deadline) throw err
          await sleep(delay)
        }
      }
      const node = body.servers?.find((entry) => entry.serverId === id)
      if (!body.ok || node?.meta?.mode !== 'headless' || node.meta.version !== version ||
          !Number.isSafeInteger(node.connectedAt) || !Number.isSafeInteger(node.lastSeenAt) ||
          node.lastSeenAt < node.connectedAt || !Number.isSafeInteger(body.serverTime) ||
          body.serverTime < node.lastSeenAt) throw new Error('registration unavailable')
      return { connectedAt: node.connectedAt, lastSeenAt: node.lastSeenAt, age: body.serverTime - node.lastSeenAt }
    },
    async roundTrip(signal) {
      // Compare the desktop identity from two independent, fresh handshakes;
      // a relay HTTP 101, a loopback TCP accept, or an echo is not sufficient.
      const directKey = await hello(local, signal)
      const routedKey = await hello(remote, signal)
      if (directKey !== routedKey) throw new Error('different desktop')
    }
  }
}
