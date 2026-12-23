/**
 * Orca v:2 pairing payload parser / endpoint rewriter and secret redactor.
 * Do NOT inject a `version` field; validate `v === 2` and rewrite ONLY `endpoint`.
 */

import { parseRelayAuthority, type ErrorParams, type MessageKey } from './protocol.ts'
import { validateServerId } from './wire.mjs'

/** Limits mirrored from Orca 1.4.295 PairingOfferSchema / mobile-pairing-protocol-limits. */
export const PAIRING_CODE_MAX_CHARACTERS = 128 * 1024
export const PAIRING_INPUT_MAX_CHARACTERS = PAIRING_CODE_MAX_CHARACTERS + 1024
export const PAIRING_ENDPOINT_MAX_CHARACTERS = 16 * 1024
export const PAIRING_DEVICE_TOKEN_MAX_CHARACTERS = 64 * 1024
export const PAIRING_PUBLIC_KEY_MAX_CHARACTERS = 4 * 1024
export const PAIRING_RELAY_URL_MAX_CHARACTERS = 2048

export type PairingPayload = {
  v: 2
  endpoint: string
  deviceToken: string
  publicKeyB64: string
  [key: string]: unknown
}

export type RewriteOk = { ok: true; pairingUrl: string; endpoint: string; payload: PairingPayload }
export type RewriteErr = {
  ok: false
  error: string
  errorCode?: MessageKey
  errorParams?: ErrorParams
  errorDetail?: string
}
export type RewriteResult = RewriteOk | RewriteErr

function isBase64UrlChar(c: number): boolean {
  return (
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2d ||
    c === 0x5f ||
    c === 0x3d
  )
}

function looksLikeBase64Url(s: string): boolean {
  if (s.length < 16) return false
  for (let i = 0; i < s.length; i++) {
    if (!isBase64UrlChar(s.charCodeAt(i))) return false
  }
  return true
}

/** Decode base64url (with or without `=` padding) to UTF-8 text. */
export function decodeBase64Url(input: string): string {
  let s = input.replace(/-/g, '+').replace(/_/g, '/')
  const pad = s.length % 4
  if (pad === 2) s += '=='
  else if (pad === 3) s += '='
  else if (pad === 1) throw new Error('invalid base64url length')
  const buf = Buffer.from(s, 'base64')
  if (buf.length === 0 && s.length > 0) throw new Error('invalid base64url')
  return buf.toString('utf8')
}

export function encodeBase64Url(text: string): string {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

/**
 * Extract a pairing code from:
 * - `orca://pair?code=...`
 * - bare base64url
 * - `#pairing=...` URLs
 */
export function extractPairingCode(input: string): string | null {
  if (typeof input !== 'string') return null
  if (input.length > PAIRING_INPUT_MAX_CHARACTERS) return null
  const raw = input.trim()
  if (!raw) return null

  if (/^orca:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      const code = url.searchParams.get('code')
      if (code) return code
    } catch {
      const m = raw.match(/[?&]code=([^&#]+)/i)
      if (m?.[1]) return decodeURIComponent(m[1])
    }
    return null
  }

  const hashIdx = raw.indexOf('#pairing=')
  if (hashIdx >= 0) {
    const rest = raw.slice(hashIdx + '#pairing='.length)
    const end = rest.search(/[&\s]/)
    return end >= 0 ? rest.slice(0, end) : rest
  }

  const q = raw.match(/[?&]pairing=([^&#]+)/i)
  if (q?.[1]) return decodeURIComponent(q[1])

  if (looksLikeBase64Url(raw)) return raw
  return null
}

function isCanonicalHttpsOrigin(value: string): boolean {
  if (value.length > PAIRING_RELAY_URL_MAX_CHARACTERS) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && value === parsed.origin
  } catch {
    return false
  }
}

/** Max invite TTL (10m) + cell clock skew (30s), mirrored from Orca PairingOfferSchema. */
const MAX_INVITE_TTL_MS = 10 * 60 * 1000
const INVITE_EXPIRY_CLOCK_SKEW_MS = 30 * 1000

/** Canonical standard base64 Curve25519 key: 32 bytes, `^[A-Za-z0-9+/]{43}=$`. */
export function isCanonicalBase64Key(value: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false
  try {
    const buf = Buffer.from(value, 'base64')
    if (buf.length !== 32) return false
    return buf.toString('base64') === value
  } catch {
    return false
  }
}

function validateRelayOffer(relay: unknown, nowMs: number): string | null {
  if (!relay || typeof relay !== 'object' || Array.isArray(relay)) {
    return 'Invalid relay object'
  }
  const r = relay as Record<string, unknown>
  if (r.v !== 1) return 'Unsupported relay version (expected v: 1)'
  if (typeof r.directorUrl !== 'string' || !isCanonicalHttpsOrigin(r.directorUrl)) {
    return 'Invalid relay.directorUrl'
  }
  if (typeof r.cellUrl !== 'string' || !isCanonicalHttpsOrigin(r.cellUrl)) {
    return 'Invalid relay.cellUrl'
  }
  if (
    typeof r.assignmentEpoch !== 'number' ||
    !Number.isInteger(r.assignmentEpoch) ||
    r.assignmentEpoch < 0 ||
    !Number.isSafeInteger(r.assignmentEpoch)
  ) {
    return 'Invalid relay.assignmentEpoch'
  }
  if (typeof r.relayHostId !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(r.relayHostId)) {
    return 'Invalid relay.relayHostId'
  }
  if (typeof r.inviteToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(r.inviteToken)) {
    return 'Invalid relay.inviteToken'
  }
  if (r.e2eeFraming !== 2) return 'Invalid relay.e2eeFraming'
  // Required when relay is present: future integer, ≤ now + 10m + 30s skew.
  if (typeof r.inviteExpiresAt !== 'number' || !Number.isInteger(r.inviteExpiresAt)) {
    return 'Invalid relay.inviteExpiresAt'
  }
  if (
    !(
      r.inviteExpiresAt > nowMs &&
      r.inviteExpiresAt <= nowMs + MAX_INVITE_TTL_MS + INVITE_EXPIRY_CLOCK_SKEW_MS
    )
  ) {
    return 'Expected a future invite expiry no more than 10 minutes away'
  }
  return null
}

export function parsePairingPayload(input: string, nowMs: number = Date.now()): RewriteResult {
  if (typeof input !== 'string' || input.length > PAIRING_INPUT_MAX_CHARACTERS) {
    return { ok: false, error: 'Pairing input too large', errorCode: 'pairing.errInputTooLarge' }
  }
  const code = extractPairingCode(input)
  if (!code) return { ok: false, error: 'No pairing code found', errorCode: 'pairing.errNoCode' }
  if (code.length > PAIRING_CODE_MAX_CHARACTERS) {
    return { ok: false, error: 'Pairing code too large', errorCode: 'pairing.errCodeTooLarge' }
  }
  let jsonText: string
  try {
    jsonText = decodeBase64Url(code)
  } catch {
    return {
      ok: false,
      error: 'Pairing code is not valid base64url',
      errorCode: 'pairing.errInvalidBase64'
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return {
      ok: false,
      error: 'Pairing payload is not valid JSON',
      errorCode: 'pairing.errInvalidJson'
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Pairing payload must be a JSON object',
      errorCode: 'pairing.errMustBeObject'
    }
  }
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 2) {
    const version = String(obj.v)
    return {
      ok: false,
      error: `Unsupported pairing version (expected v: 2, got ${version})`,
      errorCode: 'pairing.errUnsupportedVersion',
      errorParams: { version }
    }
  }
  if (typeof obj.endpoint !== 'string' || obj.endpoint.trim().length === 0) {
    return {
      ok: false,
      error: 'Pairing payload missing endpoint',
      errorCode: 'pairing.errMissingEndpoint'
    }
  }
  if (obj.endpoint.length > PAIRING_ENDPOINT_MAX_CHARACTERS) {
    return {
      ok: false,
      error: 'Pairing endpoint too large',
      errorCode: 'pairing.errEndpointTooLarge'
    }
  }
  if (typeof obj.deviceToken !== 'string' || obj.deviceToken.length === 0) {
    return {
      ok: false,
      error: 'Pairing payload missing deviceToken',
      errorCode: 'pairing.errMissingDeviceToken'
    }
  }
  if (obj.deviceToken.length > PAIRING_DEVICE_TOKEN_MAX_CHARACTERS) {
    return {
      ok: false,
      error: 'deviceToken too large',
      errorCode: 'pairing.errDeviceTokenTooLarge'
    }
  }
  if (typeof obj.publicKeyB64 !== 'string' || obj.publicKeyB64.length === 0) {
    return {
      ok: false,
      error: 'Pairing payload missing publicKeyB64',
      errorCode: 'pairing.errMissingPublicKey'
    }
  }
  if (obj.publicKeyB64.length > PAIRING_PUBLIC_KEY_MAX_CHARACTERS) {
    return {
      ok: false,
      error: 'publicKeyB64 too large',
      errorCode: 'pairing.errPublicKeyTooLarge'
    }
  }
  if (obj.scope !== undefined && obj.scope !== 'mobile' && obj.scope !== 'runtime') {
    return {
      ok: false,
      error: "Invalid scope (expected 'mobile' | 'runtime')",
      errorCode: 'pairing.errInvalidScope'
    }
  }
  if (obj.pairedDeviceId !== undefined) {
    if (typeof obj.pairedDeviceId !== 'string' || obj.pairedDeviceId.length === 0 || obj.pairedDeviceId.length > 128) {
      return {
        ok: false,
        error: 'Invalid pairedDeviceId',
        errorCode: 'pairing.errInvalidPairedDeviceId'
      }
    }
  }
  if (obj.relay !== undefined) {
    const relayErr = validateRelayOffer(obj.relay, nowMs)
    if (relayErr) {
      return {
        ok: false,
        error: relayErr,
        errorCode: 'pairing.errInvalidRelay',
        errorDetail: relayErr
      }
    }
    if (obj.scope === 'runtime') {
      return {
        ok: false,
        error: 'Relay is invalid for runtime scope',
        errorCode: 'pairing.errInvalidRelay',
        errorDetail: 'Relay is invalid for runtime scope'
      }
    }
    if (typeof obj.publicKeyB64 !== 'string' || !isCanonicalBase64Key(obj.publicKeyB64)) {
      return {
        ok: false,
        error: 'Relay offers require a canonical 32-byte public key',
        errorCode: 'pairing.errInvalidRelay',
        errorDetail: 'Relay offers require a canonical 32-byte public key'
      }
    }
  }
  return {
    ok: true,
    pairingUrl: `orca://pair?code=${encodeBase64Url(JSON.stringify(obj))}`,
    endpoint: obj.endpoint,
    payload: obj as PairingPayload
  }
}

/**
 * Normalize a relay host / endpoint input into `host` or `host:port` (no scheme).
 * Distinguishes real URI schemes from bare `host:port`.
 * Rejects http://, ws://, credentials, fragments, whitespace, and bad ports.
 */
export function normalizeRelayHostInput(input: string): { ok: true; host: string } | { ok: false; error: string } {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return { ok: false, error: 'Empty host' }
  if (/\s/.test(raw)) return { ok: false, error: 'Host must not contain whitespace' }
  if (raw.includes('#') || raw.includes('?')) {
    return { ok: false, error: 'Host must not contain fragments or query strings' }
  }
  if (raw.includes('@')) {
    return { ok: false, error: 'Host must not contain credentials' }
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return { ok: false, error: 'Invalid URL' }
    }
    const scheme = url.protocol.replace(/:$/, '').toLowerCase()
    if (scheme === 'http' || scheme === 'ws') {
      return { ok: false, error: `Rejected insecure scheme ${scheme}://` }
    }
    if (scheme !== 'https' && scheme !== 'wss') {
      return { ok: false, error: `Unsupported scheme ${scheme}://` }
    }
    if (url.username || url.password) {
      return { ok: false, error: 'Host must not contain credentials' }
    }
    if (url.hash) {
      return { ok: false, error: 'Host must not contain fragments' }
    }
    const host = url.port ? `${url.hostname}:${url.port}` : url.hostname
    return parseRelayAuthority(host)
  }

  if (raw.includes('/')) {
    return { ok: false, error: 'Bare host must not include a path' }
  }
  return parseRelayAuthority(raw)
}

/**
 * Build the client endpoint: `wss://<relayHost>/s/<serverId>`
 */
export function buildClientEndpoint(relayHost: string, serverId: string): RewriteResult {
  if (!validateServerId(serverId)) {
    return { ok: false, error: 'Invalid serverId', errorCode: 'pairing.errInvalidServerId' }
  }
  const hostResult = normalizeRelayHostInput(relayHost)
  if (!hostResult.ok) {
    return {
      ok: false,
      error: hostResult.error,
      errorCode: 'pairing.errInvalidRelayHost',
      errorDetail: hostResult.error
    }
  }
  const endpoint = `wss://${hostResult.host}/s/${serverId}`
  return {
    ok: true,
    pairingUrl: '',
    endpoint,
    payload: { v: 2, endpoint, deviceToken: '', publicKeyB64: '' }
  }
}

/**
 * Rewrite ONLY the `endpoint` field of a v:2 pairing payload.
 * Preserves every other field untouched.
 */
export function rewritePairingEndpoint(
  pairingInput: string,
  relayHost: string,
  serverId: string,
  nowMs: number = Date.now()
): RewriteResult {
  const parsed = parsePairingPayload(pairingInput, nowMs)
  if (!parsed.ok) return parsed
  const ep = buildClientEndpoint(relayHost, serverId)
  if (!ep.ok) return ep

  const next: PairingPayload = { ...parsed.payload, endpoint: ep.endpoint }
  const code = encodeBase64Url(JSON.stringify(next))
  return {
    ok: true,
    pairingUrl: `orca://pair?code=${code}`,
    endpoint: ep.endpoint,
    payload: next
  }
}

/**
 * Redact secrets from log / error text.
 * - auth token (any nonempty length when provided in extraSecrets)
 * - deviceToken / publicKeyB64 JSON fields (handles escaped quotes)
 * - full orca://pair?code=... and #pairing=... payloads
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (!text) return text
  let out = text

  out = out.replace(/orca:\/\/pair\?code=[A-Za-z0-9._~+=\-/]+/gi, 'orca://pair?code=[REDACTED]')
  out = out.replace(/#pairing=[A-Za-z0-9._~+=\-/]+/gi, '#pairing=[REDACTED]')
  out = out.replace(/Authorization:\s*Bearer\s+\S+/gi, 'Authorization: Bearer [REDACTED]')
  out = out.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
  out = out.replace(
    /("(?:deviceToken|publicKeyB64)"\s*:\s*")(?:\\.|[^"\\])*(")/g,
    '$1[REDACTED]$2'
  )
  out = out.replace(/\b(deviceToken|publicKeyB64)=([^\s&"']+)/gi, '$1=[REDACTED]')

  const secrets = extraSecrets
    .filter((s) => typeof s === 'string' && s.length > 0)
    .slice()
    .sort((a, b) => b.length - a.length)

  for (const secret of secrets) {
    // Literal-safe replacement (no RegExp constructor) — longest-first above
    out = out.split(secret).join('[REDACTED]')
  }

  return out
}
