import { Buffer } from 'node:buffer'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'

export interface ZipEntryInfo {
  name             : string
  method           : number
  compSize         : number
  uncompSize       : number
  localHeaderOffset: number
}

/**
 * Minimal read-only ZIP reader backed by `node:zlib` (no external deps, no spawns).
 * Parses the Central Directory once so extracting specific entries is O(1) seek+read.
 */
export class ZipReader {
  readonly path: string
  readonly entries = new Map<string, ZipEntryInfo>()
  private fd   : number | null = null

  constructor(filePath: string) {
    this.path = filePath.replace(/\\/g, '/')
    this.fd = openSync(this.path, 'r')
    this.parseCentralDirectory()
  }

  private readAt(offset: number, length: number): Buffer {
    if (this.fd === null) throw new Error(`ZipReader closed: ${this.path}`)
    const buf = Buffer.allocUnsafe(length)
    let total = 0
    while (total < length) {
      const n = readSync(this.fd, buf, total, length - total, offset + total)
      if (n === 0) break
      total += n
    }
    return total === length ? buf : buf.subarray(0, total)
  }

  private parseCentralDirectory(): void {
    const fileSize = statSync(this.path).size
    const tailLen = Math.min(fileSize, 65557)
    const tail = this.readAt(fileSize - tailLen, tailLen)

    // Find End of Central Directory (0x06054b50) validating comment length matches tail end.
    let eocdPos = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054B50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocdPos = i
        break
      }
    }
    if (eocdPos < 0) return

    const cdSize = tail.readUInt32LE(eocdPos + 12)
    const cdOffset = tail.readUInt32LE(eocdPos + 16)
    const cdEntries = tail.readUInt16LE(eocdPos + 10)
    if (cdEntries === 0xFFFF || cdOffset === 0xFFFFFFFF || cdSize === 0xFFFFFFFF) {
      console.warn(`[ZipReader] Skipping ZIP64 archive: ${this.path}`)
      return
    }
    if (cdOffset + cdSize > fileSize) return

    const cd = this.readAt(cdOffset, cdSize)
    let pos = 0
    for (let i = 0; i < cdEntries && pos + 46 <= cd.length; i++) {
      if (cd.readUInt32LE(pos) !== 0x02014B50) break
      const method = cd.readUInt16LE(pos + 10)
      const compSize = cd.readUInt32LE(pos + 20)
      const uncompSize = cd.readUInt32LE(pos + 24)
      const nameLen = cd.readUInt16LE(pos + 28)
      const extraLen = cd.readUInt16LE(pos + 30)
      const commentLen = cd.readUInt16LE(pos + 32)
      const localHeaderOffset = cd.readUInt32LE(pos + 42)
      const rawName = cd.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
      const name = rawName.replace(/\\/g, '/')
      if (!name.endsWith('/')) {
        this.entries.set(name, { name, method, compSize, uncompSize, localHeaderOffset })
      }
      pos += 46 + nameLen + extraLen + commentLen
    }
  }

  has(name: string): boolean {
    return this.entries.has(name.replace(/\\/g, '/'))
  }

  readBuffer(name: string): Buffer | null {
    const info = this.entries.get(name.replace(/\\/g, '/'))
    if (!info) return null
    const hdr = this.readAt(info.localHeaderOffset, 30)
    if (hdr.length < 30 || hdr.readUInt32LE(0) !== 0x04034B50) return null
    const nameLen = hdr.readUInt16LE(26)
    const extraLen = hdr.readUInt16LE(28)
    const dataOffset = info.localHeaderOffset + 30 + nameLen + extraLen
    const raw = this.readAt(dataOffset, info.compSize)
    if (info.method === 0) return raw
    if (info.method === 8) return inflateRawSync(raw)
    throw new Error(`Unsupported ZIP method ${info.method} in ${this.path}:${info.name}`)
  }

  readText(name: string): string | null {
    const buf = this.readBuffer(name)
    return buf ? buf.toString('utf8') : null
  }

  close(): void {
    if (this.fd !== null) {
      closeSync(this.fd)
      this.fd = null
    }
  }
}
