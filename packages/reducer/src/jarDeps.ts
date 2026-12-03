import type { ReducerCache } from './cache.js'
import { Buffer } from 'node:buffer'
import { stat } from 'node:fs/promises'
import { resolve } from 'pathe'
import yauzl from 'yauzl'
import { purify } from './Mod.js'

export interface JarDepsInfo {
  modids    : string[]
  required  : string[]
  optional  : string[]
  needsScala: boolean
}

const PSEUDO_MODS = new Set(['forge', 'fml', 'mcp', 'minecraft', '*'])
// Only packages that structurally cannot hold a `@Mod` entry class. `lib`,
// `util`, `mixin`, `asm`, `scala`… are deliberately *not* here: McJtyLib and
// BdLib put their `@Mod` class in `mcjty/lib` / `net/bdew/lib`, so skipping
// those silently dropped their declared dependencies.
const SKIP_CLASS_SUBPKG_RE = /\/(?:assets|blocks?|items?|tile(?:entity)?|entities?|entity|models?|renders?|renderer|gui|network|packets?|recipes?|gen|biome|potion|enchant|command|api)\//i

function jarDepsCacheKey(fileName: string, size: number, mtimeMs: number): string {
  return `jarDeps:v2:${purify(fileName) ?? fileName}:${size}:${Math.floor(mtimeMs)}`
}

/**
 * Parse a Forge `@Mod(dependencies = ...)` string (`required-after:foo@[1.0,);after:bar`)
 * into normalized lowercase required & optional modids.
 */
export function parseForgeDepsString(deps: string): { required: string[], optional: string[] } {
  const required = new Set<string>()
  const optional = new Set<string>()
  for (const raw of deps.split(';')) {
    const part = raw.trim()
    if (!part) continue
    const colon = part.indexOf(':')
    const rel = colon >= 0 ? part.slice(0, colon).trim().toLowerCase() : 'after'
    const targetRaw = colon >= 0 ? part.slice(colon + 1).trim() : part
    const at = targetRaw.indexOf('@')
    const id = (at >= 0 ? targetRaw.slice(0, at) : targetRaw).trim().toLowerCase()
    if (!id || PSEUDO_MODS.has(id)) continue
    if (rel.startsWith('required')) required.add(id)
    else if (!required.has(id)) optional.add(id)
  }
  return { required: [...required], optional: [...optional] }
}

/**
 * Lightweight Java `.class` parser reading constant pool + class
 * `RuntimeVisibleAnnotations` for `@net.minecraftforge.fml.common.Mod`
 * (`modid`, `dependencies`, `modLanguage`). Zero external JVM dependencies.
 */
export function parseModAnnotationFromClass(buf: Buffer): { modid?: string, dependencies?: string, modLanguage?: string } | null {
  if (buf.length < 16 || buf.readUInt32BE(0) !== 0xCAFEBABE) return null
  let off = 8
  const cpCount = buf.readUInt16BE(off)
  off += 2
  const utf8 = new Map<number, string>()

  const need = (n: number) => off + n <= buf.length

  for (let idx = 1; idx < cpCount; idx++) {
    if (!need(1)) return null
    const tag = buf[off++]
    switch (tag) {
      case 1: { // Utf8
        if (!need(2)) return null
        const len = buf.readUInt16BE(off)
        off += 2
        if (!need(len)) return null
        utf8.set(idx, buf.toString('utf8', off, off + len))
        off += len
        break
      }
      case 3:
      case 4:
      case 9:
      case 10:
      case 11:
      case 12:
      case 17:
      case 18:
        off += 4
        break
      case 5:
      case 6:
        off += 8
        idx++ // Long/Double occupy 2 constant-pool entries
        break
      case 7:
      case 8:
      case 16:
      case 19:
      case 20:
        off += 2
        break
      case 15:
        off += 3
        break
      default:
        return null
    }
  }

  // access_flags(2) + this_class(2) + super_class(2) + interfaces_count(2)
  if (!need(8)) return null
  off += 6
  const ifaces = buf.readUInt16BE(off)
  off += 2 + ifaces * 2

  const skipMembers = () => {
    if (!need(2)) return false
    const count = buf.readUInt16BE(off)
    off += 2
    for (let i = 0; i < count; i++) {
      if (!need(8)) return false
      off += 6 // access, name, descriptor
      const attrs = buf.readUInt16BE(off)
      off += 2
      for (let a = 0; a < attrs; a++) {
        if (!need(6)) return false
        const alen = buf.readUInt32BE(off + 2)
        off += 6 + alen
      }
    }
    return true
  }
  if (!skipMembers() || !skipMembers()) return null

  // Class attributes
  if (!need(2)) return null
  const classAttrs = buf.readUInt16BE(off)
  off += 2
  for (let a = 0; a < classAttrs; a++) {
    if (!need(6)) return null
    const nameIdx = buf.readUInt16BE(off)
    off += 2
    const alen = buf.readUInt32BE(off)
    off += 4
    const end = off + alen
    if (utf8.get(nameIdx) === 'RuntimeVisibleAnnotations' && end <= buf.length) {
      let cur = off
      function readElementValue(): string | undefined {
        if (cur >= end) return undefined
        const tag = String.fromCharCode(buf[cur++])
        if ('BCDFIJSZs'.includes(tag)) {
          if (cur + 2 > end) return undefined
          const v = buf.readUInt16BE(cur)
          cur += 2
          return tag === 's' ? utf8.get(v) : undefined
        }
        if (tag === 'e') {
          cur += 4
          return undefined
        }
        if (tag === 'c') {
          cur += 2
          return undefined
        }
        if (tag === '@') {
          skipAnnotation()
          return undefined
        }
        if (tag === '[') {
          if (cur + 2 > end) return undefined
          const n = buf.readUInt16BE(cur)
          cur += 2
          for (let i = 0; i < n; i++) readElementValue()
          return undefined
        }
        return undefined
      }
      function skipAnnotation(): { type?: string, pairs: Record<string, string> } | null {
        if (cur + 4 > end) return null
        const typeIdx = buf.readUInt16BE(cur)
        cur += 2
        const numPairs = buf.readUInt16BE(cur)
        cur += 2
        const pairs: Record<string, string> = {}
        for (let i = 0; i < numPairs; i++) {
          if (cur + 2 > end) break
          const kIdx = buf.readUInt16BE(cur)
          cur += 2
          const val = readElementValue()
          const k = utf8.get(kIdx)
          if (k && val !== undefined) pairs[k] = val
        }
        return { type: utf8.get(typeIdx), pairs }
      }

      if (cur + 2 <= end) {
        const numAnns = buf.readUInt16BE(cur)
        cur += 2
        for (let i = 0; i < numAnns; i++) {
          const ann = skipAnnotation()
          if (ann?.type === 'Lnet/minecraftforge/fml/common/Mod;') {
            return {
              ...ann.pairs.modid ? { modid: ann.pairs.modid } : {},
              ...ann.pairs.dependencies ? { dependencies: ann.pairs.dependencies } : {},
              ...ann.pairs.modLanguage ? { modLanguage: ann.pairs.modLanguage } : {},
            }
          }
        }
      }
    }
    off = end
  }
  return null
}

async function readZipEntryBuffer(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise((res, rej) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        rej(err ?? new Error('openReadStream failed'))
        return
      }
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => res(Buffer.concat(chunks)))
      stream.on('error', rej)
    })
  })
}

async function scanJarDepsFromFile(jarPath: string): Promise<JarDepsInfo | null> {
  return new Promise((resolvePromise) => {
    yauzl.open(jarPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) {
        resolvePromise(null)
        return
      }
      const modids = new Set<string>()
      const required = new Set<string>()
      const optional = new Set<string>()
      let needsScala = false

      const finish = () => {
        try {
          zip.close()
        }
        catch { /* ignore */ }
        for (const id of modids) {
          required.delete(id)
          optional.delete(id)
        }
        resolvePromise({
          modids  : [...modids],
          required: [...required],
          optional: [...optional],
          needsScala,
        })
      }

      zip.on('entry', (entry: yauzl.Entry) => {
        const name = entry.fileName
        const isMcmod = name === 'mcmod.info' || name === 'META-INF/mcmod.info'
        const isCandidateClass = name.endsWith('.class')
          && !name.includes('$')
          && !SKIP_CLASS_SUBPKG_RE.test(name)

        if (!isMcmod && !isCandidateClass) {
          setImmediate(() => zip.readEntry())
          return
        }

        readZipEntryBuffer(zip, entry)
          .then((buf) => {
            if (isMcmod) {
              try {
                const parsed = JSON.parse(buf.toString('utf8')) as unknown
                const list = Array.isArray(parsed)
                  ? parsed
                  : parsed && typeof parsed === 'object' && 'modList' in parsed && Array.isArray((parsed as { modList?: unknown }).modList)
                    ? (parsed as { modList: unknown[] }).modList
                    : []
                for (const item of list as Array<{ modid?: string, requiredMods?: string[], dependencies?: string[] }>) {
                  if (item?.modid) modids.add(item.modid.trim().toLowerCase())
                  for (const depStr of item?.requiredMods ?? []) {
                    if (typeof depStr !== 'string') continue
                    const parsedDep = parseForgeDepsString(depStr.includes(':') ? depStr : `required-after:${depStr}`)
                    for (const r of parsedDep.required) required.add(r)
                    for (const o of parsedDep.optional) optional.add(o)
                  }
                  for (const depStr of item?.dependencies ?? []) {
                    if (typeof depStr !== 'string') continue
                    const parsedDep = parseForgeDepsString(depStr.includes(':') ? depStr : `after:${depStr}`)
                    for (const r of parsedDep.required) required.add(r)
                    for (const o of parsedDep.optional) optional.add(o)
                  }
                }
              }
              catch { /* malformed mcmod.info */ }
            }
            else if (buf.includes('Lnet/minecraftforge/fml/common/Mod;')) {
              const ann = parseModAnnotationFromClass(buf)
              if (ann) {
                if (ann.modid) modids.add(ann.modid.trim().toLowerCase())
                if (ann.modLanguage?.toLowerCase() === 'scala') needsScala = true
                if (ann.dependencies) {
                  const parsedDep = parseForgeDepsString(ann.dependencies)
                  for (const r of parsedDep.required) required.add(r)
                  for (const o of parsedDep.optional) optional.add(o)
                }
              }
            }
          })
          .catch(() => {})
          .finally(() => setImmediate(() => zip.readEntry()))
      })
      zip.on('end', finish)
      zip.on('error', () => finish())
      zip.readEntry()
    })
  })
}

/**
 * Load cached `mcmod.info` + `@Mod` bytecode dependency metadata for one jar.
 * Returns `null` when missing or not a readable zip (e.g. tiny stub fixtures).
 */
export async function loadJarDeps(
  modsPath: string,
  fileName: string,
  cache?: ReducerCache
): Promise<JarDepsInfo | null> {
  const fullPath = resolve(modsPath, fileName)
  const st = await stat(fullPath).catch(() => null)
  if (!st || !st.isFile() || st.size === 0) return null

  const key = jarDepsCacheKey(fileName, st.size, st.mtimeMs)
  if (cache) {
    const cached = await cache.getItem<JarDepsInfo>(key)
    if (cached && Array.isArray(cached.modids)) return cached
  }

  const info = await scanJarDepsFromFile(fullPath)
  if (info && cache) {
    await cache.setItem(key, info as unknown as Record<string, unknown>)
  }
  return info
}
