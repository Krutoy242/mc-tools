import { Buffer } from 'node:buffer'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { loadJarDeps, parseForgeDepsString, parseModAnnotationFromClass } from '../src/jarDeps.js'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

/** Build a minimal valid Java .class buffer with @Mod(modid, dependencies, modLanguage). */
function buildSyntheticModClass(opts: { modid: string, dependencies?: string, modLanguage?: string }): Buffer {
  const pool: Buffer[] = []
  const addUtf8 = (s: string) => {
    const strBuf = Buffer.from(s, 'utf8')
    const entry = Buffer.alloc(3 + strBuf.length)
    entry[0] = 1 // CONSTANT_Utf8
    entry.writeUInt16BE(strBuf.length, 1)
    strBuf.copy(entry, 3)
    pool.push(entry)
    return pool.length // 1-based CP index
  }
  const addClass = (nameIdx: number) => {
    const entry = Buffer.alloc(3)
    entry[0] = 7 // CONSTANT_Class
    entry.writeUInt16BE(nameIdx, 1)
    pool.push(entry)
    return pool.length
  }

  const thisName = addUtf8('com/example/TestMod')
  const thisCls = addClass(thisName)
  const superName = addUtf8('java/lang/Object')
  const superCls = addClass(superName)
  const rvaName = addUtf8('RuntimeVisibleAnnotations')
  const modDesc = addUtf8('Lnet/minecraftforge/fml/common/Mod;')

  const pairs: Array<[number, number]> = []
  pairs.push([addUtf8('modid'), addUtf8(opts.modid)])
  if (opts.dependencies) pairs.push([addUtf8('dependencies'), addUtf8(opts.dependencies)])
  if (opts.modLanguage) pairs.push([addUtf8('modLanguage'), addUtf8(opts.modLanguage)])

  // RuntimeVisibleAnnotations payload: u2 num_annotations, annotation (type_index, num_pairs, pairs...)
  const annBuf = Buffer.alloc(2 + 2 + 2 + pairs.length * 5)
  let p = 0
  annBuf.writeUInt16BE(1, p)
  p += 2 // 1 annotation
  annBuf.writeUInt16BE(modDesc, p)
  p += 2
  annBuf.writeUInt16BE(pairs.length, p)
  p += 2
  for (const [k, v] of pairs) {
    annBuf.writeUInt16BE(k, p)
    p += 2
    annBuf[p++] = 's'.charCodeAt(0) // string value tag
    annBuf.writeUInt16BE(v, p)
    p += 2
  }

  const header = Buffer.alloc(10)
  header.writeUInt32BE(0xCAFEBABE, 0)
  header.writeUInt16BE(0, 4)
  header.writeUInt16BE(52, 6)
  header.writeUInt16BE(pool.length + 1, 8)

  const mid = Buffer.alloc(14)
  mid.writeUInt16BE(0x0021, 0) // access_flags
  mid.writeUInt16BE(thisCls, 2)
  mid.writeUInt16BE(superCls, 4)
  mid.writeUInt16BE(0, 6) // interfaces_count
  mid.writeUInt16BE(0, 8) // fields_count
  mid.writeUInt16BE(0, 10) // methods_count
  mid.writeUInt16BE(1, 12) // attributes_count

  const attrHdr = Buffer.alloc(6)
  attrHdr.writeUInt16BE(rvaName, 0)
  attrHdr.writeUInt32BE(annBuf.length, 2)

  return Buffer.concat([header, ...pool, mid, attrHdr, annBuf])
}

describe('jarDeps (Forge @Mod & mcmod.info dependency extraction)', () => {
  it('parses Forge dependencies strings and skips pseudo-mods', () => {
    expect(parseForgeDepsString('required-after:baubles@[1.5.2,);required-before:foo;after:jei;before:forge;required-after:minecraft'))
      .toEqual({
        required: ['baubles', 'foo'],
        optional: ['jei'],
      })
  })

  it('extracts @Mod(modid, dependencies, modLanguage) from Java .class constant pool + RVA', () => {
    const buf = buildSyntheticModClass({
      modid       : 'scalartest',
      dependencies: 'required-after:somelib@[1.0,);after:optlib',
      modLanguage : 'scala',
    })
    expect(parseModAnnotationFromClass(buf)).toEqual({
      modid       : 'scalartest',
      dependencies: 'required-after:somelib@[1.0,);after:optlib',
      modLanguage : 'scala',
    })
  })

  it('reads Scalar Legacy modid from real pack jar when present', async () => {
    const packMods = resolve(__dirname, '../../../../mods')
    const scalarJar = join(packMods, 'Scalar Legacy-1.0.1.jar')
    if (!existsSync(scalarJar)) {
      const tmp = mkdtempSync(join(tmpdir(), 'jardeps-empty-'))
      temps.push(tmp)
      mkdirSync(tmp, { recursive: true })
      expect(await loadJarDeps(tmp, 'missing.jar')).toBeNull()
      return
    }
    const deps = await loadJarDeps(packMods, 'Scalar Legacy-1.0.1.jar')
    expect(deps?.modids).toContain('scalar')
  })

  it('treats mcmod.info requiredMods as required and bare dependencies entries as optional', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jardeps-mcmod-'))
    temps.push(dir)
    const data = Buffer.from(JSON.stringify([{
      modid       : 'mymod',
      requiredMods: ['reqmod'],
      dependencies: ['softmod', 'required-after:hardviaflag'],
    }]), 'utf8')
    const name = Buffer.from('mcmod.info', 'utf8')
    // Minimal uncompressed ZIP archive with 1 local file header + central dir + EOCD
    const lfh = Buffer.alloc(30 + name.length)
    lfh.writeUInt32LE(0x04034B50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt32LE(data.length, 18)
    lfh.writeUInt32LE(data.length, 22)
    lfh.writeUInt16LE(name.length, 26)
    name.copy(lfh, 30)

    const cdh = Buffer.alloc(46 + name.length)
    cdh.writeUInt32LE(0x02014B50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt32LE(data.length, 20)
    cdh.writeUInt32LE(data.length, 24)
    cdh.writeUInt16LE(name.length, 28)
    name.copy(cdh, 46)

    const cdOffset = lfh.length + data.length
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054B50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdh.length, 12)
    eocd.writeUInt32LE(cdOffset, 16)

    writeFileSync(join(dir, 'mymod.jar'), Buffer.concat([lfh, data, cdh, eocd]))
    const res = await loadJarDeps(dir, 'mymod.jar')
    expect(res?.required.sort()).toEqual(['hardviaflag', 'reqmod'])
    expect(res?.optional).toEqual(['softmod'])
  })

  it('scans @Mod classes in lib/util/mixin subpackages (McJtyLib, BdLib) instead of skipping them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jardeps-lib-'))
    temps.push(dir)
    const classBuf = buildSyntheticModClass({
      modid       : 'mcjtylib',
      dependencies: 'required-after:forge@[14.23.5.2860,)',
    })
    const entryName = Buffer.from('mcjty/lib/McJtyLib.class', 'utf8')
    // One stored (uncompressed) ZIP entry, same hand-rolled layout as above.
    const lfh = Buffer.alloc(30 + entryName.length)
    lfh.writeUInt32LE(0x04034B50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt32LE(classBuf.length, 18)
    lfh.writeUInt32LE(classBuf.length, 22)
    lfh.writeUInt16LE(entryName.length, 26)
    entryName.copy(lfh, 30)

    const cdh = Buffer.alloc(46 + entryName.length)
    cdh.writeUInt32LE(0x02014B50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt32LE(classBuf.length, 20)
    cdh.writeUInt32LE(classBuf.length, 24)
    cdh.writeUInt16LE(entryName.length, 28)
    entryName.copy(cdh, 46)

    const cdOffset = lfh.length + classBuf.length
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054B50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(cdh.length, 12)
    eocd.writeUInt32LE(cdOffset, 16)

    writeFileSync(join(dir, 'mcjtylib.jar'), Buffer.concat([lfh, classBuf, cdh, eocd]))
    const res = await loadJarDeps(dir, 'mcjtylib.jar')
    expect(res?.modids).toEqual(['mcjtylib'])
  })
})
