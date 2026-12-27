import { Buffer } from 'node:buffer'
import { inflateSync } from 'node:zlib'

export interface DecodedPng {
  width : number
  height: number
  rgba  : Uint8Array
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Zero-dependency PNG decoder supporting non-interlaced IHDR/PLTE/tRNS/IDAT
 * across color types 0, 2, 3, 4, 6 and bit depths 1, 2, 4, 8, 16.
 */
export function decodePng(buf: Buffer): DecodedPng | null {
  if (buf.length < 33) return null
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47
    || buf[4] !== 0x0D || buf[5] !== 0x0A || buf[6] !== 0x1A || buf[7] !== 0x0A
  ) {
    return null
  }

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let plte: Buffer | null = null
  let trns: Buffer | null = null
  const idatChunks: Buffer[] = []

  let off = 8
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const dataStart = off + 8
    const dataEnd = dataStart + len
    if (dataEnd > buf.length) break
    const data = buf.subarray(dataStart, dataEnd)

    if (type === 'IHDR' && len >= 13) {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    }
    else if (type === 'PLTE') {
      plte = data
    }
    else if (type === 'tRNS') {
      trns = data
    }
    else if (type === 'IDAT') {
      idatChunks.push(data)
    }
    else if (type === 'IEND') {
      break
    }
    off = dataEnd + 4
  }

  if (width <= 0 || height <= 0 || interlace !== 0 || idatChunks.length === 0) return null
  if (![1, 2, 4, 8, 16].includes(bitDepth)) return null

  const channels = colorType === 0
    ? 1
    : colorType === 2
      ? 3
      : colorType === 3
        ? 1
        : colorType === 4
          ? 2
          : colorType === 6
            ? 4
            : 0
  if (channels === 0) return null

  let raw: Buffer
  try {
    raw = inflateSync(Buffer.concat(idatChunks))
  }
  catch {
    return null
  }

  const bitsPerPixel = channels * bitDepth
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8))
  const stride = Math.ceil((width * bitsPerPixel) / 8)
  if (raw.length < (stride + 1) * height) return null

  const scanlines = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const srcStart = y * (stride + 1) + 1
    const dstStart = y * stride
    const prevStart = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[srcStart + x]
      const a = x >= bpp ? scanlines[dstStart + x - bpp] : 0
      const b = y > 0 ? scanlines[prevStart + x] : 0
      const c = y > 0 && x >= bpp ? scanlines[prevStart + x - bpp] : 0
      let out = val
      if (filter === 1) out = (val + a) & 0xFF
      else if (filter === 2) out = (val + b) & 0xFF
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xFF
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xFF
      scanlines[dstStart + x] = out
    }
  }

  const rgba = new Uint8Array(width * height * 4)
  const sampleAt = (lineOff: number, idx: number): number => {
    if (bitDepth === 8) return scanlines[lineOff + idx]
    if (bitDepth === 16) return scanlines[lineOff + idx * 2] // high byte
    const bitPos = idx * bitDepth
    const byteIdx = lineOff + (bitPos >> 3)
    const shift = 8 - bitDepth - (bitPos & 7)
    const mask = (1 << bitDepth) - 1
    return (scanlines[byteIdx] >> shift) & mask
  }
  const scaleTo8 = (v: number): number => {
    if (bitDepth === 8 || bitDepth === 16) return v
    const max = (1 << bitDepth) - 1
    return Math.round((v * 255) / max)
  }

  const sampleRaw16 = (lineOff: number, idx: number): number => {
    if (bitDepth === 16) return (scanlines[lineOff + idx * 2] << 8) | scanlines[lineOff + idx * 2 + 1]
    return sampleAt(lineOff, idx)
  }
  const tRnsGray = colorType === 0 && trns && trns.length >= 2
    ? trns.readUInt16BE(0)
    : -1
  const tRnsRgb = colorType === 2 && trns && trns.length >= 6
    ? [
        trns.readUInt16BE(0),
        trns.readUInt16BE(2),
        trns.readUInt16BE(4),
      ]
    : null

  for (let y = 0; y < height; y++) {
    const lineOff = y * stride
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4
      if (colorType === 6) {
        rgba[dst] = sampleAt(lineOff, x * 4)
        rgba[dst + 1] = sampleAt(lineOff, x * 4 + 1)
        rgba[dst + 2] = sampleAt(lineOff, x * 4 + 2)
        rgba[dst + 3] = sampleAt(lineOff, x * 4 + 3)
      }
      else if (colorType === 2) {
        const rawR = sampleRaw16(lineOff, x * 3)
        const rawG = sampleRaw16(lineOff, x * 3 + 1)
        const rawB = sampleRaw16(lineOff, x * 3 + 2)
        rgba[dst] = scaleTo8(sampleAt(lineOff, x * 3))
        rgba[dst + 1] = scaleTo8(sampleAt(lineOff, x * 3 + 1))
        rgba[dst + 2] = scaleTo8(sampleAt(lineOff, x * 3 + 2))
        rgba[dst + 3] = tRnsRgb && rawR === tRnsRgb[0] && rawG === tRnsRgb[1] && rawB === tRnsRgb[2] ? 0 : 255
      }
      else if (colorType === 3) {
        const pi = sampleAt(lineOff, x)
        if (plte && pi * 3 + 2 < plte.length) {
          rgba[dst] = plte[pi * 3]
          rgba[dst + 1] = plte[pi * 3 + 1]
          rgba[dst + 2] = plte[pi * 3 + 2]
        }
        rgba[dst + 3] = trns && pi < trns.length ? trns[pi] : 255
      }
      else if (colorType === 4) {
        const g = scaleTo8(sampleAt(lineOff, x * 2))
        rgba[dst] = g
        rgba[dst + 1] = g
        rgba[dst + 2] = g
        rgba[dst + 3] = sampleAt(lineOff, x * 2 + 1)
      }
      else {
        const rawG = sampleRaw16(lineOff, x)
        const g = scaleTo8(sampleAt(lineOff, x))
        rgba[dst] = g
        rgba[dst + 1] = g
        rgba[dst + 2] = g
        rgba[dst + 3] = tRnsGray >= 0 && rawG === tRnsGray ? 0 : 255
      }
    }
  }

  return { width, height, rgba }
}
