/**
 * Zero-dependency QR Code encoder (Byte mode, ECC Level L/M).
 * Auto-selects version to fit Orca v:2 pairing links (~150–600 bytes).
 * Oversized / empty input returns a soft error (never throws).
 */

export type QrEcc = 'L' | 'M'
export type QrEncodeOk = {
  ok: true
  version: number
  ecc: QrEcc
  size: number
  modules: boolean[][]
  svg: string
  dataUri: string
}
export type QrEncodeErr = {
  ok: false
  errorCode: 'qr.errTooLarge' | 'qr.errEmpty'
  maxBytes: number
  inputBytes: number
}
export type QrEncodeResult = QrEncodeOk | QrEncodeErr

const QUIET_ZONE = 4
export const QR_SOFT_MAX_BYTES = 600

const BYTE_CAPACITY_L = [
  0, 17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586, 644, 718, 792, 858,
  929, 1003, 1091, 1171, 1273, 1367, 1465, 1528, 1628, 1732, 1840, 1952, 2068, 2188, 2303, 2431,
  2563, 2699, 2809, 2953
]
const BYTE_CAPACITY_M = [
  0, 14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
  711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989,
  2099, 2213, 2331
]

/** ECC block structure [ecPerBlock, blocks1, data1, (blocks2, data2)?] per version for L/M. */
const EC_L: number[][] = [
  [],
  [7, 1, 19],
  [10, 1, 34],
  [15, 1, 55],
  [20, 1, 80],
  [26, 1, 108],
  [18, 2, 68],
  [20, 2, 78],
  [24, 2, 97],
  [30, 2, 116],
  [18, 2, 68, 2, 69],
  [20, 4, 81],
  [24, 2, 92, 2, 93],
  [26, 4, 107],
  [30, 3, 115, 1, 116],
  [22, 5, 87, 1, 88],
  [24, 5, 98, 1, 99],
  [28, 1, 107, 5, 108],
  [30, 5, 120, 1, 121],
  [28, 3, 113, 4, 114],
  [28, 3, 107, 5, 108],
  [28, 4, 116, 4, 117],
  [28, 2, 111, 7, 112],
  [30, 4, 121, 5, 122],
  [30, 6, 117, 4, 118],
  [26, 8, 106, 4, 107],
  [28, 10, 114, 2, 115],
  [30, 8, 122, 4, 123],
  [30, 3, 117, 10, 118],
  [30, 7, 116, 7, 117],
  [30, 5, 115, 10, 116],
  [30, 13, 115, 3, 116],
  [30, 17, 115],
  [30, 17, 115, 1, 116],
  [30, 13, 115, 6, 116],
  [30, 12, 121, 7, 122],
  [30, 6, 121, 14, 122],
  [30, 17, 122, 4, 123],
  [30, 4, 122, 18, 123],
  [30, 20, 117, 4, 118],
  [30, 19, 118, 6, 119]
]
const EC_M: number[][] = [
  [],
  [10, 1, 16],
  [16, 1, 28],
  [26, 1, 44],
  [18, 2, 32],
  [24, 2, 43],
  [16, 4, 27],
  [18, 4, 31],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
  [30, 1, 50, 4, 51],
  [22, 6, 36, 2, 37],
  [22, 8, 37, 1, 38],
  [24, 4, 40, 5, 41],
  [24, 5, 41, 5, 42],
  [28, 7, 45, 3, 46],
  [28, 10, 46, 1, 47],
  [26, 9, 43, 4, 44],
  [26, 3, 44, 11, 45],
  [26, 3, 41, 13, 42],
  [26, 17, 42],
  [28, 17, 46],
  [28, 4, 47, 14, 48],
  [28, 6, 45, 14, 46],
  [28, 8, 47, 13, 48],
  [28, 19, 46, 4, 47],
  [28, 22, 45, 3, 46],
  [28, 3, 45, 23, 46],
  [28, 21, 45, 7, 46],
  [28, 19, 47, 10, 48],
  [28, 2, 46, 29, 47],
  [28, 10, 46, 23, 47],
  [28, 14, 46, 21, 47],
  [28, 14, 46, 23, 47],
  [28, 12, 47, 26, 48],
  [28, 6, 47, 34, 48],
  [28, 29, 46, 14, 47],
  [28, 13, 46, 32, 47],
  [28, 40, 47, 7, 48],
  [28, 18, 47, 31, 48]
]

const ALIGNMENT_POSITIONS: number[][] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134],
  [6, 34, 60, 86, 112, 138],
  [6, 30, 58, 86, 114, 142],
  [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154],
  [6, 28, 54, 80, 106, 132, 158],
  [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166],
  [6, 30, 58, 86, 114, 142, 170]
]

const REMAINDER_BITS = [
  0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 3, 3, 3, 3, 3,
  3, 3, 0, 0, 0, 0, 0, 0
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
;(() => {
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
})()

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0
  return GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsGenerator(ecLen: number): number[] {
  let gen = [1]
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(gen.length + 1).fill(0)
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j]
      next[j + 1] ^= gfMul(gen[j], GF_EXP[i])
    }
    gen = next
  }
  return gen
}

function rsEncode(data: number[], ecLen: number): number[] {
  const gen = rsGenerator(ecLen)
  const res = data.concat(new Array(ecLen).fill(0))
  for (let i = 0; i < data.length; i++) {
    const factor = res[i]
    if (factor === 0) continue
    for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], factor)
  }
  return res.slice(data.length)
}

function chooseVersion(byteLen: number, ecc: QrEcc): number | null {
  const table = ecc === 'L' ? BYTE_CAPACITY_L : BYTE_CAPACITY_M
  for (let v = 1; v <= 40; v++) if (table[v] >= byteLen) return v
  return null
}

function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16
}

function ecTable(ecc: QrEcc): number[][] {
  return ecc === 'L' ? EC_L : EC_M
}

function totalDataCodewords(version: number, ecc: QrEcc): number {
  const row = ecTable(ecc)[version]
  let total = 0
  for (let i = 1; i < row.length; i += 2) total += row[i] * row[i + 1]
  return total
}

function buildDataCodewords(bytes: Uint8Array, version: number, ecc: QrEcc): number[] {
  const bits: number[] = []
  const push = (value: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4)
  push(bytes.length, charCountBits(version))
  for (const b of bytes) push(b, 8)

  const capacityBits = totalDataCodewords(version, ecc) * 8
  const term = Math.min(4, capacityBits - bits.length)
  for (let i = 0; i < term; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const codewords: number[] = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j]
    codewords.push(v)
  }
  const pad = [0xec, 0x11]
  let p = 0
  while (codewords.length < totalDataCodewords(version, ecc)) {
    codewords.push(pad[p % 2])
    p++
  }
  return codewords
}

function interleave(data: number[], version: number, ecc: QrEcc): number[] {
  const row = ecTable(ecc)[version]
  const ecPerBlock = row[0]
  const blocks: { data: number[]; ec: number[] }[] = []
  let offset = 0
  for (let i = 1; i < row.length; i += 2) {
    const count = row[i]
    const dataLen = row[i + 1]
    for (let b = 0; b < count; b++) {
      const blockData = data.slice(offset, offset + dataLen)
      offset += dataLen
      blocks.push({ data: blockData, ec: rsEncode(blockData, ecPerBlock) })
    }
  }
  const out: number[] = []
  const maxData = Math.max(...blocks.map((b) => b.data.length))
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.data.length) out.push(b.data[i])
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const b of blocks) out.push(b.ec[i])
  }
  return out
}

function matrixSize(version: number): number {
  return 17 + 4 * version
}

type Cell = boolean | null

function placeFinder(mod: Cell[][], ox: number, oy: number): void {
  const n = mod.length
  for (let y = -1; y <= 7; y++) {
    for (let x = -1; x <= 7; x++) {
      const xx = ox + x
      const yy = oy + y
      if (xx < 0 || yy < 0 || xx >= n || yy >= n) continue
      if (x === -1 || y === -1 || x === 7 || y === 7) {
        mod[yy][xx] = false
        continue
      }
      const border = x === 0 || x === 6 || y === 0 || y === 6
      const center = x >= 2 && x <= 4 && y >= 2 && y <= 4
      mod[yy][xx] = border || center
    }
  }
}

function placeAlignment(mod: Cell[][], cx: number, cy: number): void {
  for (let y = -2; y <= 2; y++) {
    for (let x = -2; x <= 2; x++) {
      const m = Math.max(Math.abs(x), Math.abs(y))
      mod[cy + y][cx + x] = m === 0 || m === 2
    }
  }
}

function maskFn(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0
    case 1:
      return y % 2 === 0
    case 2:
      return x % 3 === 0
    case 3:
      return (x + y) % 3 === 0
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  }
}

function formatBits(ecc: QrEcc, mask: number): number {
  const eccVal = ecc === 'L' ? 0b01 : 0b00
  const data = (eccVal << 3) | mask
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if (((rem >>> i) & 1) !== 0) rem ^= 0b10100110111 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0b101010000010010
}

/** ISO format-info coords for bit b (0 = LSB). Each entry is [x, y]. */
function formatCopyCoords(n: number, copy: 0 | 1): Array<[number, number]> {
  if (copy === 0) {
    // Near top-left finder (nayuki / ISO Figure 25)
    return [
      [8, 0],
      [8, 1],
      [8, 2],
      [8, 3],
      [8, 4],
      [8, 5],
      [8, 7],
      [8, 8],
      [7, 8],
      [5, 8],
      [4, 8],
      [3, 8],
      [2, 8],
      [1, 8],
      [0, 8]
    ]
  }
  return [
    [n - 1, 8],
    [n - 2, 8],
    [n - 3, 8],
    [n - 4, 8],
    [n - 5, 8],
    [n - 6, 8],
    [n - 7, 8],
    [n - 8, 8],
    [8, n - 7],
    [8, n - 6],
    [8, n - 5],
    [8, n - 4],
    [8, n - 3],
    [8, n - 2],
    [8, n - 1]
  ]
}

function drawFormat(mod: Cell[][], ecc: QrEcc, mask: number): void {
  const bits = formatBits(ecc, mask)
  const n = mod.length
  const copy1 = formatCopyCoords(n, 0)
  const copy2 = formatCopyCoords(n, 1)
  for (let b = 0; b < 15; b++) {
    const dark = ((bits >>> b) & 1) === 1
    const [x1, y1] = copy1[b]
    const [x2, y2] = copy2[b]
    mod[y1][x1] = dark
    mod[y2][x2] = dark
  }
  mod[n - 8][8] = true // dark module
}

/** Read the 15-bit format info from one ISO copy (0 = near TL finder, 1 = secondary). */
export function readFormatBits(modules: boolean[][], copy: 0 | 1): number {
  const n = modules.length
  const coords = formatCopyCoords(n, copy)
  let bits = 0
  for (let b = 0; b < 15; b++) {
    const [x, y] = coords[b]
    if (modules[y][x]) bits |= 1 << b
  }
  return bits
}

function versionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if (((rem >>> i) & 1) !== 0) rem ^= 0b1111100100101 << (i - 12)
  }
  return (version << 12) | rem
}

function drawVersion(mod: Cell[][], version: number): void {
  if (version < 7) return
  const bits = versionBits(version)
  const n = mod.length
  let k = 0
  for (let a = 0; a < 6; a++) {
    for (let b = 0; b < 3; b++) {
      const dark = ((bits >>> k) & 1) === 1
      mod[a][n - 11 + b] = dark
      mod[n - 11 + b][a] = dark
      k++
    }
  }
}

function penaltyScore(mod: boolean[][]): number {
  const n = mod.length
  let score = 0
  for (let y = 0; y < n; y++) {
    let run = 1
    for (let x = 1; x < n; x++) {
      if (mod[y][x] === mod[y][x - 1]) run++
      else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }
  for (let x = 0; x < n; x++) {
    let run = 1
    for (let y = 1; y < n; y++) {
      if (mod[y][x] === mod[y - 1][x]) run++
      else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    if (run >= 5) score += 3 + (run - 5)
  }
  for (let y = 0; y < n - 1; y++) {
    for (let x = 0; x < n - 1; x++) {
      const v = mod[y][x]
      if (v === mod[y][x + 1] && v === mod[y + 1][x] && v === mod[y + 1][x + 1]) score += 3
    }
  }
  const finder = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0]
  const finder2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1]
  const match = (row: boolean[], i: number, pat: number[]) =>
    pat.every((v, k) => row[i + k] === Boolean(v))
  for (let y = 0; y < n; y++) {
    for (let x = 0; x <= n - 11; x++) {
      if (match(mod[y], x, finder) || match(mod[y], x, finder2)) score += 40
    }
  }
  for (let x = 0; x < n; x++) {
    const col = mod.map((r) => r[x])
    for (let y = 0; y <= n - 11; y++) {
      if (match(col, y, finder) || match(col, y, finder2)) score += 40
    }
  }
  let dark = 0
  for (const row of mod) for (const c of row) if (c) dark++
  score += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10
  return score
}

function buildMatrix(codewords: number[], version: number, ecc: QrEcc): boolean[][] {
  const size = matrixSize(version)
  const base: Cell[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => null))

  placeFinder(base, 0, 0)
  placeFinder(base, size - 7, 0)
  placeFinder(base, 0, size - 7)

  for (let i = 8; i < size - 8; i++) {
    if (base[6][i] === null) base[6][i] = i % 2 === 0
    if (base[i][6] === null) base[i][6] = i % 2 === 0
  }

  const aligns = ALIGNMENT_POSITIONS[version]
  for (const cy of aligns) {
    for (const cx of aligns) {
      if (cx <= 8 && cy <= 8) continue
      if (cx >= size - 9 && cy <= 8) continue
      if (cx <= 8 && cy >= size - 9) continue
      placeAlignment(base, cx, cy)
    }
  }

  // Reserve format / timing / dark module slots
  for (let i = 0; i < 9; i++) {
    if (base[8][i] === null) base[8][i] = false
    if (base[i][8] === null) base[i][8] = false
  }
  for (let i = 0; i < 8; i++) {
    if (base[8][size - 1 - i] === null) base[8][size - 1 - i] = false
    if (base[size - 1 - i][8] === null) base[size - 1 - i][8] = false
  }
  drawVersion(base, version)

  let best: boolean[][] | null = null
  let bestScore = Infinity
  const totalBits = codewords.length * 8

  for (let mask = 0; mask < 8; mask++) {
    const mod: Cell[][] = base.map((row) => row.slice())
    let bitIdx = 0
    let upward = true
    for (let x = size - 1; x > 0; x -= 2) {
      if (x === 6) x--
      for (let i = 0; i < size; i++) {
        const y = upward ? size - 1 - i : i
        for (const dx of [0, -1]) {
          const xx = x + dx
          if (mod[y][xx] !== null) continue
          let dark = false
          if (bitIdx < totalBits) {
            const b = codewords[bitIdx >> 3]
            dark = ((b >>> (7 - (bitIdx & 7))) & 1) === 1
            bitIdx++
          }
          if (maskFn(mask, xx, y)) dark = !dark
          mod[y][xx] = dark
        }
      }
      upward = !upward
    }
    // Remainder bits stay light (already null→filled as false above when bitIdx exhausted)
    void REMAINDER_BITS[version]
    drawFormat(mod, ecc, mask)
    const final = mod.map((row) => row.map((c) => Boolean(c)))
    const score = penaltyScore(final)
    if (score < bestScore) {
      bestScore = score
      best = final
    }
  }
  return best!
}

/** True when the three corner finder patterns match the 7×7 template. */
export function hasFinderPatterns(modules: boolean[][]): boolean {
  const n = modules.length
  if (n < 21) return false
  const check = (ox: number, oy: number): boolean => {
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 7; x++) {
        const border = x === 0 || x === 6 || y === 0 || y === 6
        const center = x >= 2 && x <= 4 && y >= 2 && y <= 4
        if (modules[oy + y][ox + x] !== (border || center)) return false
      }
    }
    return true
  }
  return check(0, 0) && check(n - 7, 0) && check(0, n - 7)
}

export function selectQrVersion(byteLen: number, ecc: QrEcc = 'M'): number | null {
  return chooseVersion(byteLen, ecc)
}

export function modulesToSvg(modules: boolean[][], cell = 4, quiet = QUIET_ZONE): string {
  const n = modules.length
  const dim = (n + quiet * 2) * cell
  const rects: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges">`,
    `<rect width="${dim}" height="${dim}" fill="#ffffff"/>`
  ]
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!modules[y][x]) continue
      rects.push(
        `<rect x="${(x + quiet) * cell}" y="${(y + quiet) * cell}" width="${cell}" height="${cell}" fill="#000000"/>`
      )
    }
  }
  rects.push('</svg>')
  return rects.join('')
}

export function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** ISO/IEC 18004 quiet zone: 4 light modules on every side. */
export const QR_QUIET_ZONE = QUIET_ZONE

export type QrUnicodeOptions = {
  ecc?: QrEcc
  softMaxBytes?: number
  quiet?: number
  /**
   * When true, swap glyph polarity so dark modules stay visually dark on a
   * dark CodeView (light foreground on dark background).
   */
  invert?: boolean
}

export type QrUnicodeOk = {
  ok: true
  text: string
  version: number
  ecc: QrEcc
  size: number
  rows: number
  cols: number
}

export type QrUnicodeResult = QrUnicodeOk | QrEncodeErr

function moduleDark(
  modules: boolean[][],
  x: number,
  y: number,
  quiet: number
): boolean {
  const n = modules.length
  const mx = x - quiet
  const my = y - quiet
  if (mx < 0 || my < 0 || mx >= n || my >= n) return false
  return modules[my][mx] === true
}

function halfBlock(upperDark: boolean, lowerDark: boolean): string {
  if (upperDark && lowerDark) return '█'
  if (upperDark) return '▀'
  if (lowerDark) return '▄'
  return ' '
}

/**
 * Render a QR module grid as a Unicode half-block matrix.
 * Dark modules use ▀ / ▄ / █ (same polarity as `orca pair --mobile` after
 * stripping ANSI). Light modules and the quiet zone are spaces.
 */
export function modulesToUnicode(
  modules: boolean[][],
  opts?: { quiet?: number; invert?: boolean }
): string {
  const quiet = opts?.quiet ?? QR_QUIET_ZONE
  const invert = opts?.invert === true
  const n = modules.length
  const dim = n + quiet * 2
  const lines: string[] = []
  for (let y = 0; y < dim; y += 2) {
    let line = ''
    for (let x = 0; x < dim; x++) {
      let upper = moduleDark(modules, x, y, quiet)
      let lower = y + 1 < dim ? moduleDark(modules, x, y + 1, quiet) : false
      if (invert) {
        upper = !upper
        lower = !lower
      }
      line += halfBlock(upper, lower)
    }
    lines.push(line)
  }
  return lines.join('\n')
}

/** Flip Unicode QR polarity for the opposite panel theme. */
export function invertQrUnicode(text: string): string {
  let out = ''
  for (const ch of text) {
    if (ch === '█') out += ' '
    else if (ch === ' ') out += '█'
    else if (ch === '▀') out += '▄'
    else if (ch === '▄') out += '▀'
    else out += ch
  }
  return out
}

/**
 * Encode UTF-8 text as a scan-ready Unicode QR. Soft-fails like encodeQr.
 * Default quiet zone is 4 modules; default polarity is dark-on-light.
 */
export function renderQrUnicode(
  data: string,
  options?: QrUnicodeOptions
): QrUnicodeResult {
  const encoded = encodeQr(typeof data === 'string' ? data : '', {
    ecc: options?.ecc,
    softMaxBytes: options?.softMaxBytes
  })
  if (!encoded.ok) return encoded
  const quiet = options?.quiet ?? QR_QUIET_ZONE
  const text = modulesToUnicode(encoded.modules, {
    quiet,
    invert: options?.invert === true
  })
  const rows = text.length === 0 ? 0 : text.split('\n').length
  const cols = rows === 0 ? 0 : text.split('\n')[0]!.length
  return {
    ok: true,
    text,
    version: encoded.version,
    ecc: encoded.ecc,
    size: encoded.size,
    rows,
    cols
  }
}

export const QR_MODULE_PX = 4
export const QR_NODE_BUDGET = 4200

export type QrRun = { dark: boolean; len: number }

export type QrRunsOk = {
  ok: true
  rows: QrRun[][]
  version: number
  ecc: QrEcc
  size: number
  quiet: number
  dim: number
  nodeCount: number
}

export type QrRunsResult = QrRunsOk | QrEncodeErr

function moduleAt(
  modules: boolean[][],
  x: number,
  y: number,
  quiet: number
): boolean {
  const n = modules.length
  const mx = x - quiet
  const my = y - quiet
  if (mx < 0 || my < 0 || mx >= n || my >= n) return false
  return modules[my][mx] === true
}

/** Horizontal same-color runs for a module grid, including the quiet zone. */
export function modulesToRuns(
  modules: boolean[][],
  opts?: { quiet?: number; invert?: boolean }
): QrRun[][] {
  const quiet = opts?.quiet ?? QR_QUIET_ZONE
  const invert = opts?.invert === true
  const dim = modules.length + quiet * 2
  const rows: QrRun[][] = []
  for (let y = 0; y < dim; y++) {
    const runs: QrRun[] = []
    let currentDark = invert ? !moduleAt(modules, 0, y, quiet) : moduleAt(modules, 0, y, quiet)
    let len = 1
    for (let x = 1; x < dim; x++) {
      let dark = moduleAt(modules, x, y, quiet)
      if (invert) dark = !dark
      if (dark === currentDark) {
        len++
      } else {
        runs.push({ dark: currentDark, len })
        currentDark = dark
        len = 1
      }
    }
    runs.push({ dark: currentDark, len })
    rows.push(runs)
  }
  return rows
}

/** Declarative Box node count for run-length QR: container + row + light run + 2 per dark run. */
export function countQrRunNodes(rows: readonly (readonly QrRun[])[]): number {
  let nodes = 1
  for (const row of rows) {
    nodes += 1
    for (const run of row) nodes += run.dark ? 2 : 1
  }
  return nodes
}

/**
 * Encode pairing text as compact horizontal runs. Defaults to ECC L so a
 * 364-byte mobile URL stays at version 12 (73×73 with quiet zone).
 */
export function encodeQrRuns(
  data: string,
  options?: { ecc?: QrEcc; softMaxBytes?: number; quiet?: number; invert?: boolean }
): QrRunsResult {
  const encoded = encodeQr(typeof data === 'string' ? data : '', {
    ecc: options?.ecc ?? 'L',
    softMaxBytes: options?.softMaxBytes
  })
  if (!encoded.ok) return encoded
  const quiet = options?.quiet ?? QR_QUIET_ZONE
  const rows = modulesToRuns(encoded.modules, { quiet, invert: options?.invert === true })
  return {
    ok: true,
    rows,
    version: encoded.version,
    ecc: encoded.ecc,
    size: encoded.size,
    quiet,
    dim: encoded.size + quiet * 2,
    nodeCount: countQrRunNodes(rows)
  }
}

/**
 * Encode UTF-8 text as QR. Prefers ECC M, falls back to L.
 * Soft-fails when empty or beyond softMaxBytes / absolute capacity.
 */
export function encodeQr(
  text: string,
  opts?: { ecc?: QrEcc; softMaxBytes?: number; cell?: number }
): QrEncodeResult {
  const softMax = opts?.softMaxBytes ?? QR_SOFT_MAX_BYTES
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, errorCode: 'qr.errEmpty', maxBytes: softMax, inputBytes: 0 }
  }
  const bytes = new TextEncoder().encode(text)
  const inputBytes = bytes.byteLength
  if (inputBytes > softMax) {
    return { ok: false, errorCode: 'qr.errTooLarge', maxBytes: softMax, inputBytes }
  }

  let ecc: QrEcc = opts?.ecc ?? 'M'
  let version = chooseVersion(inputBytes, ecc)
  if (version == null && (!opts?.ecc || opts.ecc === 'M')) {
    ecc = 'L'
    version = chooseVersion(inputBytes, ecc)
  }
  if (version == null) {
    return { ok: false, errorCode: 'qr.errTooLarge', maxBytes: BYTE_CAPACITY_L[40], inputBytes }
  }

  const dataCw = buildDataCodewords(bytes, version, ecc)
  const interleaved = interleave(dataCw, version, ecc)
  const modules = buildMatrix(interleaved, version, ecc)
  const svg = modulesToSvg(modules, opts?.cell ?? 4, QUIET_ZONE)
  return {
    ok: true,
    version,
    ecc,
    size: modules.length,
    modules,
    svg,
    dataUri: svgToDataUri(svg)
  }
}
