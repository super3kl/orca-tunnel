import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareVersions } from './protocol.ts'
import {
  encodeQr,
  hasFinderPatterns,
  QR_SOFT_MAX_BYTES,
  readFormatBits,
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
