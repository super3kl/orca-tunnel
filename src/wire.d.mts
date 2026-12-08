/** Strict TypeScript declarations for src/wire.mjs */

export const WIRE_VERSION: 1
export const MAX_HEADER_BYTES: number
export const MAX_PAYLOAD_BYTES: number
export const MAX_CLOSE_REASON_BYTES: number

export const FRAME_TYPES: readonly ['open', 'data', 'close', 'ping', 'pong']
export const OPCODES: readonly ['text', 'binary']

export const CLOSE: Readonly<{
  NORMAL: number
  GOING_AWAY: number
  PROTOCOL_ERROR: number
  UNSUPPORTED_DATA: number
  NO_STATUS: number
  ABNORMAL: number
  INVALID_PAYLOAD: number
  POLICY_VIOLATION: number
  MESSAGE_TOO_BIG: number
  MANDATORY_EXT: number
  INTERNAL_ERROR: number
  SERVICE_RESTART: number
  TRY_AGAIN_LATER: number
  BAD_GATEWAY: number
  TLS_HANDSHAKE: number
  UNAUTHORIZED: number
  AUTH_TIMEOUT: number
  SUPERSEDED: number
}>

export type FrameType = (typeof FRAME_TYPES)[number]
export type Opcode = (typeof OPCODES)[number]

export type WireHeader = {
  v: number
  type: FrameType
  connectionId?: string
  opcode?: Opcode
  code?: number
  reason?: string
  ts?: number
}

export function validateServerId(value: unknown): value is string
export function validateToken(value: unknown): value is string
export function sanitizeCloseCode(code: unknown, fallback?: number): number
export function truncateCloseReason(reason: unknown): string

export function encodeEnvelope(
  header: object,
  payload?: Uint8Array | ArrayBuffer | null
): Uint8Array

export function decodeEnvelope(
  buffer: Uint8Array | ArrayBuffer,
  limits?: { maxHeaderBytes?: number; maxPayloadBytes?: number }
): { header: WireHeader; payload: Uint8Array }

export function validateFrameHeader(header: object): void

export function makeCloseFrame(
  connectionId: string,
  code?: unknown,
  reason?: unknown
): { header: WireHeader; payload: Uint8Array }

export function makePingHeader(ts?: number): WireHeader
export function makePongHeader(ts?: number): WireHeader
