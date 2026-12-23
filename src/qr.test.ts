import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareVersions } from './protocol.ts'
import {
  countQrRunNodes,
  encodeQr,
  encodeQrRuns,
  hasFinderPatterns,
  invertQrUnicode,
  modulesToRuns,
  QR_NODE_BUDGET,
  QR_QUIET_ZONE,
  QR_SOFT_MAX_BYTES,
  readFormatBits,
  renderQrUnicode,
  selectQrVersion
} from './qr.ts'

test('QR finder patterns present for short and mid inputs', () => {
  const short = encodeQr('orca://pair?v=2&x=1')
  assert.equal(short.ok, true)
  if (!short.ok) return
  assert.ok(hasFinderPatterns(short.modules))
  assert.equal(short.size, 17 + 4 * short.version)

  const mid = encodeQr('A'.repeat(200))
  assert.equal(mid.ok, true)
  if (!mid.ok) return
  assert.ok(hasFinderPatterns(mid.modules))
})

test('QR version selection grows with payload and fits 150–600 byte band', () => {
  const v150 = selectQrVersion(150, 'M')
  const v400 = selectQrVersion(400, 'M')
  const v600L = selectQrVersion(600, 'L')
  assert.ok(v150 != null && v150 >= 1)
  assert.ok(v400 != null && v400 > (v150 as number))
  assert.ok(v600L != null && v600L >= 16)

  const enc150 = encodeQr('x'.repeat(150))
  const enc400 = encodeQr('y'.repeat(400))
  assert.equal(enc150.ok, true)
  assert.equal(enc400.ok, true)
  if (enc150.ok && enc400.ok) {
    assert.ok(enc400.version >= enc150.version)
  }
})

test('QR soft-fails on empty and oversized input without throwing', () => {
  const empty = encodeQr('')
  assert.equal(empty.ok, false)
  if (!empty.ok) assert.equal(empty.errorCode, 'qr.errEmpty')

  const huge = encodeQr('z'.repeat(QR_SOFT_MAX_BYTES + 1))
  assert.equal(huge.ok, false)
  if (!huge.ok) {
    assert.equal(huge.errorCode, 'qr.errTooLarge')
    assert.equal(huge.inputBytes, QR_SOFT_MAX_BYTES + 1)
    assert.equal(huge.maxBytes, QR_SOFT_MAX_BYTES)
  }
})

test('QR SVG includes quiet zone and high-contrast fills', () => {
  const r = encodeQr('https://example.com/pair#demo')
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.match(r.svg, /fill="#ffffff"/)
  assert.match(r.svg, /fill="#000000"/)
  assert.match(r.dataUri, /^data:image\/svg\+xml/)
  // quiet zone: viewBox larger than module grid alone
  const m = /viewBox="0 0 (\d+) (\d+)"/.exec(r.svg)
  assert.ok(m)
  const dim = Number(m![1])
  assert.ok(dim > r.size * 4)
})

test('QR prefers M and falls back to L near capacity', () => {
  // 520 bytes fits L@15 / needs higher for M
  const r = encodeQr('n'.repeat(520))
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.ok(r.ecc === 'M' || r.ecc === 'L')
  assert.ok(hasFinderPatterns(r.modules))
})

test('QR dual format-info copies are identical for L and M', () => {
  for (const ecc of ['L', 'M'] as const) {
    const r = encodeQr('format-copy-check', { ecc })
    assert.equal(r.ok, true)
    if (!r.ok) return
    const a = readFormatBits(r.modules, 0)
    const b = readFormatBits(r.modules, 1)
    assert.equal(a, b, `format copies differ for ECC ${ecc}`)
  }
})

test('QR second format copy alone remains valid after destroying the first copy', () => {
  const r = encodeQr('recover-via-second-format-copy')
  assert.equal(r.ok, true)
  if (!r.ok) return
  const before = readFormatBits(r.modules, 1)
  // Wipe first-copy format modules near TL finder
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) r.modules[8][i] = false
    if (i <= 5 || i === 7) r.modules[i][8] = false
  }
  const after = readFormatBits(r.modules, 1)
  assert.equal(after, before)
})

test('QR L v28/v29 block tables encode beyond soft max when softMaxBytes raised', () => {
  // Capacities: L v28 = 1528, L v29 = 1628
  const a = encodeQr('Z'.repeat(1528), { ecc: 'L', softMaxBytes: 2000 })
  const b = encodeQr('Z'.repeat(1628), { ecc: 'L', softMaxBytes: 2000 })
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  if (a.ok) {
    assert.equal(a.version, 28)
    assert.ok(hasFinderPatterns(a.modules))
    assert.equal(readFormatBits(a.modules, 0), readFormatBits(a.modules, 1))
  }
  if (b.ok) {
    assert.equal(b.version, 29)
    assert.ok(hasFinderPatterns(b.modules))
    assert.equal(readFormatBits(b.modules, 0), readFormatBits(b.modules, 1))
  }
})

const HALF_BLOCK_CHARSET = new Set([' ', '▀', '▄', '█'])

function fakeMobilePairingUrl(length = 364): string {
  const prefix = 'orca://pair?code='
  return prefix + 'A'.repeat(Math.max(0, length - prefix.length))
}

test('renderQrUnicode draws a half-block matrix with a 4-module quiet zone', () => {
  const payload = 'https://example.com/pair#demo'
  const rendered = renderQrUnicode(payload)
  assert.equal(rendered.ok, true)
  if (!rendered.ok) return
  const encoded = encodeQr(payload)
  assert.equal(encoded.ok, true)
  if (!encoded.ok) return

  assert.equal(rendered.version, encoded.version)
  assert.equal(rendered.size, encoded.size)
  const dim = encoded.size + QR_QUIET_ZONE * 2
  assert.equal(rendered.cols, dim)
  assert.equal(rendered.rows, Math.ceil(dim / 2))

  const lines = rendered.text.split('\n')
  assert.equal(lines.length, rendered.rows)
  for (const line of lines) {
    assert.equal(line.length, rendered.cols)
    for (const ch of line) assert.equal(HALF_BLOCK_CHARSET.has(ch), true)
  }

  // Quiet zone is light: first/last rows and outer columns stay spaces.
  for (let i = 0; i < QR_QUIET_ZONE; i++) {
    assert.equal(lines[0]![i], ' ')
    assert.equal(lines[0]![rendered.cols - 1 - i], ' ')
  }
  assert.match(rendered.text, /[▀▄█]/)
  assert.equal(rendered.text.includes('\t'), false)
})

test('renderQrUnicode fits a 364-byte mobile pairing URL within CodeView limits', () => {
  const url = fakeMobilePairingUrl(364)
  assert.equal(url.length, 364)
  const rendered = renderQrUnicode(url)
  assert.equal(rendered.ok, true)
  if (!rendered.ok) return
  assert.ok(rendered.version >= 1)
  assert.ok(rendered.cols > 20)
  assert.ok(rendered.rows > 10)
  const utf8 = new TextEncoder().encode(rendered.text).byteLength
  assert.ok(utf8 < 16 * 1024, `qrText utf8 ${utf8} exceeds 16KiB`)
  assert.ok(rendered.text.length < 16 * 1024)
})

test('renderQrUnicode soft-fails empty and oversized input; invert swaps polarity', () => {
  const empty = renderQrUnicode('')
  assert.equal(empty.ok, false)
  if (!empty.ok) assert.equal(empty.errorCode, 'qr.errEmpty')

  const huge = renderQrUnicode('z'.repeat(QR_SOFT_MAX_BYTES + 1))
  assert.equal(huge.ok, false)
  if (!huge.ok) {
    assert.equal(huge.errorCode, 'qr.errTooLarge')
    assert.equal(huge.inputBytes, QR_SOFT_MAX_BYTES + 1)
  }

  const rendered = renderQrUnicode('invert-check')
  assert.equal(rendered.ok, true)
  if (!rendered.ok) return
  const inverted = invertQrUnicode(rendered.text)
  assert.equal(invertQrUnicode(inverted), rendered.text)
  assert.notEqual(inverted, rendered.text)
  const invertedOpt = renderQrUnicode('invert-check', { invert: true })
  assert.equal(invertedOpt.ok, true)
  if (invertedOpt.ok) assert.equal(invertedOpt.text, inverted)
})

test('encodeQrRuns defaults to ECC L and fits a 364-byte mobile pairing URL', () => {
  const url = fakeMobilePairingUrl(364)
  assert.equal(url.length, 364)
  const runs = encodeQrRuns(url)
  assert.equal(runs.ok, true)
  if (!runs.ok) return
  assert.equal(runs.ecc, 'L')
  assert.equal(runs.quiet, QR_QUIET_ZONE)
  assert.equal(runs.dim, runs.size + QR_QUIET_ZONE * 2)
  assert.equal(runs.rows.length, runs.dim)
  let covered = 0
  for (const row of runs.rows) {
    const width = row.reduce((sum, run) => sum + run.len, 0)
    assert.equal(width, runs.dim)
    covered += row.length
  }
  assert.ok(covered > 0)
  assert.equal(runs.nodeCount, countQrRunNodes(runs.rows))
  assert.ok(runs.nodeCount <= QR_NODE_BUDGET, `nodeCount ${runs.nodeCount} exceeds budget`)
  const encoded = encodeQr(url, { ecc: 'L' })
  assert.equal(encoded.ok, true)
  if (!encoded.ok) return
  const inverted = modulesToRuns(encoded.modules, { invert: true })
  assert.equal(inverted.length, runs.dim)
  assert.ok(countQrRunNodes(inverted) <= QR_NODE_BUDGET)
})

test('encodeQrRuns soft-fails empty and oversized input', () => {
  const empty = encodeQrRuns('')
  assert.equal(empty.ok, false)
  if (!empty.ok) assert.equal(empty.errorCode, 'qr.errEmpty')
  const huge = encodeQrRuns('z'.repeat(QR_SOFT_MAX_BYTES + 1))
  assert.equal(huge.ok, false)
  if (!huge.ok) assert.equal(huge.errorCode, 'qr.errTooLarge')
})

test('R2 SemVer: reject empty ids / leading-zero prerelease; BigInt core compare', () => {
  assert.equal(compareVersions('0.10.0', '0.3.0'), 1)
  assert.equal(compareVersions('0.3.0-beta.1', '0.3.0'), -1)
  assert.equal(compareVersions('0.3.0garbage', '0.3.0'), null)
  assert.equal(compareVersions('1.0.0-01', '1.0.0-1'), null)
  assert.equal(compareVersions('1.0.0-a..b', '1.0.0'), null)
  assert.equal(compareVersions('1.0.0-.', '1.0.0'), null)
  assert.equal(compareVersions('1.0.0+build..x', '1.0.0'), null)
  assert.equal(compareVersions('9007199254740992.0.0', '9007199254740993.0.0'), -1)
  assert.equal(compareVersions('1.0.0-9007199254740992', '1.0.0-9007199254740993'), -1)
})
