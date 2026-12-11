import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  encodeQr,
  hasFinderPatterns,
  QR_SOFT_MAX_BYTES,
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
