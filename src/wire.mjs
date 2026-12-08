/**
 * Shared binary envelope codec + protocol constants.
 * Imported by BOTH the Orca plugin bridge client and the VPS relay server.
 * Zero dependencies — Node built-ins only.
 */

export const WIRE_VERSION = 1
export const MAX_HEADER_BYTES = 16 * 1024
export const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024
export const MAX_CLOSE_REASON_BYTES = 123

export const FRAME_TYPES = Object.freeze(['open', 'data', 'close', 'ping', 'pong'])
export const OPCODES = Object.freeze(['text', 'binary'])

export const CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  NO_STATUS: 1005,
  ABNORMAL: 1006,
  INVALID_PAYLOAD: 1007,
  POLICY_VIOLATION: 1008,
  MESSAGE_TOO_BIG: 1009,
  MANDATORY_EXT: 1010,
  INTERNAL_ERROR: 1011,
  SERVICE_RESTART: 1012,
  TRY_AGAIN_LATER: 1013,
  BAD_GATEWAY: 1014,
  TLS_HANDSHAKE: 1015,
  UNAUTHORIZED: 4001,
  AUTH_TIMEOUT: 4008,
  SUPERSEDED: 4009
})

const SERVER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const TOKEN_RE = /^[A-Za-z0-9._~-]{16,256}$/

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function validateServerId(value) {
  return typeof value === 'string' && SERVER_ID_RE.test(value)
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function validateToken(value) {
  if (typeof value !== 'string') return false
  if (!TOKEN_RE.test(value)) return false
  // Reject control chars / whitespace / quotes even if somehow outside the class
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (c <= 0x20 || c === 0x22 || c === 0x27 || c === 0x7f) return false
  }
  return true
}

/**
 * Sanitize a WebSocket close code to a sendable value.
 * Reserved / invalid codes (1005, 1006, 1015, out of range) become 1000 or 1011.
 * @param {unknown} code
 * @param {number} [fallback=1000]
 * @returns {number}
 */
export function sanitizeCloseCode(code, fallback = CLOSE.NORMAL) {
  if (typeof code !== 'number' || !Number.isInteger(code)) return fallback
  if (code === CLOSE.NO_STATUS || code === CLOSE.ABNORMAL || code === CLOSE.TLS_HANDSHAKE) {
    return fallback
  }
  if (code === 1000 || code === 1001 || code === 1002 || code === 1003) return code
  if (code >= 1007 && code <= 1014) return code
  if (code >= 3000 && code <= 4999) return code
  return fallback
}

/**
 * Truncate a close reason to <= 123 UTF-8 bytes without splitting a Unicode code point
 * (never leave a lone UTF-16 surrogate).
 * @param {unknown} reason
 * @returns {string}
 */
export function truncateCloseReason(reason) {
  if (typeof reason !== 'string' || reason.length === 0) return ''
  const encoder = new TextEncoder()
  if (encoder.encode(reason).length <= MAX_CLOSE_REASON_BYTES) return reason
  let out = ''
  for (const ch of reason) {
    const next = out + ch
    if (encoder.encode(next).length > MAX_CLOSE_REASON_BYTES) break
    out = next
  }
  return out
}

/**
 * @param {object} header
 * @param {Uint8Array | ArrayBuffer | Buffer | null | undefined} [payload]
 * @returns {Uint8Array}
 */
export function encodeEnvelope(header, payload) {
  if (!header || typeof header !== 'object') {
    throw new TypeError('encodeEnvelope: header must be an object')
  }
  const headerJson = JSON.stringify(header)
  const headerBytes = new TextEncoder().encode(headerJson)
  if (headerBytes.length > MAX_HEADER_BYTES) {
    throw new RangeError(`encodeEnvelope: header exceeds ${MAX_HEADER_BYTES} bytes`)
  }
  let payloadBytes
  if (payload == null) {
    payloadBytes = new Uint8Array(0)
  } else if (payload instanceof Uint8Array) {
    payloadBytes = payload
  } else if (payload instanceof ArrayBuffer) {
    payloadBytes = new Uint8Array(payload)
  } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(payload)) {
    payloadBytes = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
  } else {
    throw new TypeError('encodeEnvelope: payload must be Uint8Array, ArrayBuffer, or Buffer')
  }
  if (payloadBytes.byteLength > MAX_PAYLOAD_BYTES) {
    throw new RangeError(`encodeEnvelope: payload exceeds ${MAX_PAYLOAD_BYTES} bytes`)
  }
  const out = new Uint8Array(4 + headerBytes.length + payloadBytes.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint32(0, headerBytes.length, false)
  out.set(headerBytes, 4)
  if (payloadBytes.byteLength > 0) out.set(payloadBytes, 4 + headerBytes.length)
  return out
}

/**
 * @param {Uint8Array | ArrayBuffer | Buffer} buffer
 * @param {{ maxHeaderBytes?: number, maxPayloadBytes?: number }} [limits]
 * @returns {{ header: object, payload: Uint8Array }}
 */
export function decodeEnvelope(buffer, limits = {}) {
  const maxHeader = limits.maxHeaderBytes ?? MAX_HEADER_BYTES
  const maxPayload = limits.maxPayloadBytes ?? MAX_PAYLOAD_BYTES
  let bytes
  if (buffer instanceof Uint8Array) bytes = buffer
  else if (buffer instanceof ArrayBuffer) bytes = new Uint8Array(buffer)
  else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(buffer)) {
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  } else {
    throw new TypeError('decodeEnvelope: buffer must be Uint8Array, ArrayBuffer, or Buffer')
  }
  if (bytes.byteLength < 4) {
    throw new RangeError('decodeEnvelope: truncated header length')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headerLen = view.getUint32(0, false)
  if (headerLen <= 0 || headerLen > maxHeader) {
    throw new RangeError(`decodeEnvelope: invalid header length ${headerLen}`)
  }
  if (bytes.byteLength < 4 + headerLen) {
    throw new RangeError('decodeEnvelope: truncated header')
  }
  const payloadLen = bytes.byteLength - 4 - headerLen
  if (payloadLen > maxPayload) {
    throw new RangeError(`decodeEnvelope: payload exceeds ${maxPayload} bytes`)
  }
  const headerText = new TextDecoder('utf-8', { fatal: true }).decode(
    bytes.subarray(4, 4 + headerLen)
  )
  let header
  try {
    header = JSON.parse(headerText)
  } catch {
    throw new SyntaxError('decodeEnvelope: header is not valid JSON')
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new TypeError('decodeEnvelope: header must be a JSON object')
  }
  validateFrameHeader(header)
  const payload =
    payloadLen === 0 ? new Uint8Array(0) : bytes.slice(4 + headerLen, 4 + headerLen + payloadLen)
  return { header, payload }
}

/**
 * @param {object} header
 */
export function validateFrameHeader(header) {
  if (header.v !== WIRE_VERSION) {
    throw new RangeError(`validateFrameHeader: unsupported version ${String(header.v)}`)
  }
  if (!FRAME_TYPES.includes(header.type)) {
    throw new TypeError(`validateFrameHeader: invalid type ${String(header.type)}`)
  }
  if (header.type === 'data') {
    if (!OPCODES.includes(header.opcode)) {
      throw new TypeError(`validateFrameHeader: invalid opcode ${String(header.opcode)}`)
    }
  }
  if (header.type === 'open' || header.type === 'data' || header.type === 'close') {
    if (typeof header.connectionId !== 'string' || header.connectionId.length === 0) {
      throw new TypeError('validateFrameHeader: connectionId required')
    }
  }
  if (header.type === 'close' && header.code !== undefined) {
    if (typeof header.code !== 'number' || !Number.isInteger(header.code)) {
      throw new TypeError('validateFrameHeader: close code must be an integer')
    }
  }
}

/**
 * Build a sanitized close header (+ empty payload ready for encode).
 * @param {string} connectionId
 * @param {unknown} [code]
 * @param {unknown} [reason]
 * @returns {{ header: object, payload: Uint8Array }}
 */
export function makeCloseFrame(connectionId, code, reason) {
  return {
    header: {
      v: WIRE_VERSION,
      type: 'close',
      connectionId,
      code: sanitizeCloseCode(code, CLOSE.NORMAL),
      reason: truncateCloseReason(reason)
    },
    payload: new Uint8Array(0)
  }
}

/**
 * @param {number} [ts]
 * @returns {object}
 */
export function makePingHeader(ts = Date.now()) {
  return { v: WIRE_VERSION, type: 'ping', ts }
}

/**
 * @param {number} [ts]
 * @returns {object}
 */
export function makePongHeader(ts = Date.now()) {
  return { v: WIRE_VERSION, type: 'pong', ts }
}
