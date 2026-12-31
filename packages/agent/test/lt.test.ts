import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { preprocessArgv } from '../src/cli.ts'
import {
  boxToUV,
  buildFromSpec,
  buildFromSpecFile,
  compileShapeSpec,
  encodeTransformableBox,
  findVanillaJar,
  hexToArgbInt,
  LtBuilder,
  mirrorBoxX,
  mirrorShapeSpecX,
  mirrorSliceX,
  mirrorTransformableX,
  parseSliceId,
  rotateBoxY,
  rotateShapeSpecY,
  rotateSliceY,
  rotateTransformableY,
  SLICE_ID,
  TextureAtlasIndex,
  withItemDisplayName,
} from '../src/index.ts'

const temps: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lt-test-'))
  temps.push(dir)
  return dir
}

function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xEDB88320 : 0)
  }
  return (c ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
  return Buffer.concat([len, tag, data, crc])
}

function makeRgbaPng(w: number, h: number, rgba: number[]): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    for (let x = 0; x < w * 4; x++) raw[y * (w * 4 + 1) + 1 + x] = rgba[y * w * 4 + x]
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))])
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('lt tools', () => {
  it('handles boxToUV wraparound at grid boundary and negative coords', () => {
    expect(boxToUV(32, [32, 0, 0, 34, 4, 1], 'north')).toEqual({ u0: 0.9375, v0: 0.875, u1: 1, v1: 1 })
    expect(boxToUV(32, [-2, 0, 0, 0, 4, 1], 'south')).toEqual({ u0: 0.9375, v0: 0.875, u1: 1, v1: 1 })
  })

  it('flips V along Z for down face while keeping up face unflipped', () => {
    expect(boxToUV(32, [0, 0, 2, 4, 1, 6], 'up')).toEqual({ u0: 0, v0: 0.0625, u1: 0.125, v1: 0.1875 })
    expect(boxToUV(32, [0, 0, 2, 4, 1, 6], 'down')).toEqual({ u0: 0, v0: 0.8125, u1: 0.125, v1: 0.9375 })
    expect(boxToUV(32, [0, 0, 32, 4, 1, 34], 'down')).toEqual({ u0: 0, v0: 0.9375, u1: 0.125, v1: 1 })
  })

  it('computes continuous alphaCoverage for semi-transparent glass and composites multi-layer quads', () => {
    const dir = makeTempDir()
    const texDir = join(dir, 'resources', 'assets', 'testmod', 'textures', 'blocks')
    mkdirSync(texDir, { recursive: true })
    // 1x1 semi-transparent blue glass (alpha = 128 => ~0.502 coverage)
    writeFileSync(join(texDir, 'glass.png'), makeRgbaPng(1, 1, [0, 128, 255, 128]))
    // 1x1 opaque red dot overlay
    writeFileSync(join(texDir, 'frame.png'), makeRgbaPng(1, 1, [255, 0, 0, 255]))

    const atlas = new TextureAtlasIndex(dir)
    try {
      const glass = atlas.sampleBlockFace({
        id      : 'testmod:glass',
        mod     : 'testmod',
        light   : 0,
        layer   : 'CUTOUT_OR_TRANS',
        fullCube: true,
        opaque  : false,
        particle: 'testmod:blocks/glass',
        faces   : {
          north: { sprite: 'testmod:blocks/glass', quads: 1, tintIndex: -1, tint: '' },
          south: { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          east : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          west : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          up   : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          down : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
        },
      }, 'north')
      expect(glass).not.toBeNull()
      expect(glass!.alphaCoverage).toBeCloseTo(128 / 255, 2)
      expect(glass!.hex).toBe('#0080ff')

      const layered = atlas.sampleBlockFace({
        id      : 'testmod:framed',
        mod     : 'testmod',
        light   : 0,
        layer   : 'CUTOUT_OR_TRANS',
        fullCube: true,
        opaque  : false,
        particle: 'testmod:blocks/glass',
        faces   : {
          north: {
            sprite   : 'testmod:blocks/glass',
            quads    : 2,
            tintIndex: -1,
            tint     : '',
            layers   : [
              { sprite: 'testmod:blocks/glass', tintIndex: -1, tint: '' },
              { sprite: 'testmod:blocks/frame', tintIndex: -1, tint: '' },
            ],
          },
          south: { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          east : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          west : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          up   : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
          down : { sprite: '', quads: 0, tintIndex: -1, tint: '' },
        },
      }, 'north')
      expect(layered!.layerCount).toBe(2)
      expect(layered!.alphaCoverage).toBe(1)
      expect(layered!.hex).toBe('#ff0000')
    }
    finally {
      atlas.close()
    }
  })

  it('discovers vanilla jar dynamically via versions/ directory', () => {
    const dir = makeTempDir()
    const saved = {
      MC_VANILLA_JAR        : process.env.MC_VANILLA_JAR,
      PRISM_LIBS            : process.env.PRISM_LIBS,
      PRISMLAUNCHER_DATA_DIR: process.env.PRISMLAUNCHER_DATA_DIR,
      APPDATA               : process.env.APPDATA,
      LOCALAPPDATA          : process.env.LOCALAPPDATA,
      XDG_DATA_HOME         : process.env.XDG_DATA_HOME,
      USERPROFILE           : process.env.USERPROFILE,
      HOME                  : process.env.HOME,
    }
    try {
      for (const k of Object.keys(saved)) delete process.env[k]
      expect(findVanillaJar(dir, join(dir, 'nonexistent.jar'))).toBeNull()
      const vdir = join(dir, 'versions', 'Forge 1.12.2')
      mkdirSync(vdir, { recursive: true })
      const jarPath = join(vdir, 'Forge 1.12.2.jar')
      writeFileSync(jarPath, 'stub')
      expect(findVanillaJar(dir)).toBe(jarPath.replace(/\\/g, '/'))
    }
    finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('builds valid multi-block SNBT and rejects invalid wedge support/sliceId', () => {
    const b = new LtBuilder(16, 32, 16, 16, { 1: 'minecraft:stone:0', 2: 'minecraft:glass' })
    b.fillBox(0, 0, 0, 16, 2, 16, 1)
    b.addWedge(2, 0, 2, 0, 4, 4, 4, SLICE_ID.UP_FRONT)
    b.assertLayerSupported(2, new Set([1]))
    expect(b.assertMaterialVolumeRange('minecraft:stone:0', 512, 513, false)).toBe(512)
    expect(() => b.addWedge(2, 0, 2, 0, 4, 4, 4, 99)).toThrow(/sliceId/)
    const res = b.build('Test "Obj" \\ 1')
    expect(res.totalTiles).toBe(2)
    expect(res.snbt).toContain('name:"Test \\"Obj\\" \\\\ 1"')
  })

  it('preprocessArgv keeps lt and lt palette subcommands with flags', () => {
    expect(preprocessArgv(['lt', 'dump', '--mod', 'chisel', '--json'])).toEqual([
      'lt',
      'dump',
      '--mod=chisel',
      '--json',
    ])
    expect(preprocessArgv(['lt', 'palette', 'query', '--color', '#00ffff', '--box', '0,0,0,4,4,4', '--glowing'])).toEqual([
      'lt',
      'palette',
      'query',
      '--color=#00ffff',
      '--box=0,0,0,4,4,4',
      '--glowing',
    ])
    expect(preprocessArgv(['lt', 'verify', '.cache/lt/trophy_rat_tech.snbt', '--max-boxes', '500'])).toEqual([
      'lt',
      'verify',
      '--max-boxes=500',
      '.cache/lt/trophy_rat_tech.snbt',
    ])
    expect(preprocessArgv(['lt', 'build', 'a.json', '--out', 'a.snbt', '--verify', '--render', 'a.png', '--give', '--name', 'Demo'])).toEqual([
      'lt',
      'build',
      '--out=a.snbt',
      '--verify',
      '--render=a.png',
      '--give',
      '--name=Demo',
      'a.json',
    ])
    expect(preprocessArgv(['give', '--lt', 'a.snbt', '--name', 'Demo'])).toEqual([
      'give',
      '--lt=a.snbt',
      '--name=Demo',
    ])
    expect(preprocessArgv(['lt', 'palette', 'query', '--color', '#00ffff', '--compact'])).toEqual([
      'lt',
      'palette',
      'query',
      '--color=#00ffff',
      '--compact',
    ])
  })

  it('supports string material keys, unified box(), oct(), octRing(), and string slices', () => {
    const b = new LtBuilder(32, 32, 32, 32, {
      metal: 'tconevo:metal_block:1',
      stone: 'minecraft:stone:0',
      glow : 'randomthings:luminousblock:9',
    })
    b.box('metal', 0, 0, 0, 32, 2, 32)
    b.oct('stone', 16, 16, 12, 2, 2, 4)
    b.octRing('glow', 10, 1, 6, 1, 4, 5, 'stone')
    b.box('stone', 12, 2, 2, 20, 6, 7, 'up_back')
    expect(() => b.box('unknown', 0, 0, 0, 1, 1, 1)).toThrow(/Unknown material key/)
    expect(() => b.box('stone', 0, 0, 0, 1, 1, 1, 'bad_slice')).toThrow(/Unknown LittleTiles slice/)
    expect(parseSliceId('UP_FRONT')).toBe(SLICE_ID.UP_FRONT)
    const res = b.build('Unified')
    expect(res.totalWedges).toBe(1)
    expect(res.snbt).toContain('block:"minecraft:stone"')
    expect(res.snbt).not.toContain('minecraft:stone:0')
    expect(res.materials.find(m => m.key === 'metal')?.totalDissolveVoxels).toBe(2048)
  })

  it('transforms box coordinates and slices accurately under mirrorX and rot4', () => {
    // Magic pedestal wedge verification: (12,2,1)-(20,6,7) up_back around (16,16)
    expect(rotateBoxY(12, 2, 1, 20, 6, 7, 16, 16, 1)).toEqual([25, 2, 12, 31, 6, 20])
    expect(rotateBoxY(12, 2, 1, 20, 6, 7, 16, 16, 2)).toEqual([12, 2, 25, 20, 6, 31])
    expect(rotateBoxY(12, 2, 1, 20, 6, 7, 16, 16, 3)).toEqual([1, 2, 12, 7, 6, 20])
    expect(rotateSliceY(SLICE_ID.UP_BACK, 1)).toBe(SLICE_ID.UP_RIGHT)
    expect(rotateSliceY(SLICE_ID.UP_BACK, 2)).toBe(SLICE_ID.UP_FRONT)
    expect(rotateSliceY(SLICE_ID.UP_BACK, 3)).toBe(SLICE_ID.UP_LEFT)
    expect(rotateSliceY(SLICE_ID.DOWN_BACK, 1)).toBe(SLICE_ID.DOWN_RIGHT)
    expect(rotateSliceY(SLICE_ID.DOWN_BACK, 2)).toBe(SLICE_ID.DOWN_FRONT)
    expect(rotateSliceY(SLICE_ID.DOWN_BACK, 3)).toBe(SLICE_ID.DOWN_LEFT)

    // mirrorX verification + round-trip identity for every slice
    expect(mirrorBoxX(1, 2, 12, 7, 6, 20, 16)).toEqual([25, 2, 12, 31, 6, 20])
    expect(mirrorSliceX(SLICE_ID.UP_LEFT)).toBe(SLICE_ID.UP_RIGHT)
    expect(mirrorSliceX(SLICE_ID.LEFT_FRONT)).toBe(SLICE_ID.RIGHT_FRONT)
    expect(mirrorSliceX(SLICE_ID.UP_BACK)).toBe(SLICE_ID.UP_BACK)
    for (let s = 24; s <= 35; s++) {
      expect(mirrorSliceX(mirrorSliceX(s))).toBe(s)
      expect(rotateSliceY(s, 4)).toBe(s)
    }

    // Builder mirrorX + rot4 with self-symmetric wedge deduplication
    const b = new LtBuilder(32, 32, 32, 32, { s: 'minecraft:stone' })
    b.rot4([['s', 12, 2, 1, 20, 6, 7, 'up_back']])
    b.mirrorX([['s', 12, 8, 1, 20, 10, 4, 'up_back']]) // self-symmetric across X=16 -> 1 wedge, no overlap error
    b.mirrorX([['s', 2, 8, 10, 6, 10, 14, 'up_left']]) // asymmetric -> 2 wedges
    const res = b.build('Symmetry')
    expect(res.totalWedges).toBe(7)
    expect(res.snbt).toContain('[I;25,2,12,31,6,20,32]')
    expect(res.snbt).toContain('[I;12,2,25,20,6,31,26]')
    expect(res.snbt).toContain('[I;1,2,12,7,6,20,34]')
  })

  it('converts hex colors to signed ARGB int32 and builds emitters, onClick, and children', () => {
    expect(hexToArgbInt('#78f5ff')).toBe(((255 << 24) | (0x78 << 16) | (0xF5 << 8) | 0xFF) | 0)
    expect(hexToArgbInt('#80ff0000')).toBe(((0x80 << 24) | 0xFF0000) | 0)
    expect(() => hexToArgbInt('bad')).toThrow(/Invalid hex color/)

    const root = new LtBuilder(32, 32, 32, 32, {
      base: 'chisel:laboratory:7',
      glow: 'randomthings:luminousblock:9',
    })
    root.box('base', 4, 0, 4, 28, 10, 28)
    root.addEmitter({ at: [2, 9, 2], block: 'glow', color: '#78f5ff', delay: 12 })
    root.addEmitter({ at: [29, 9, 29], block: 'glow', color: '#eb8cff', delay: 12 })

    const sndChild = new LtBuilder(32, 32, 32, 32, { gold: 'chisel:blockgold:2' })
    sndChild.box('gold', 12, 10, 12, 20, 18, 20)
    root.addChild(sndChild, { name: 'Bell', onClick: { sound: 'rats:rat_flute' } })

    const msgChild = new LtBuilder(32, 32, 32, 32, { gold: 'chisel:blockgold:2' })
    msgChild.box('gold', 12, 18, 12, 20, 20, 20)
    root.addChild(msgChild, { name: 'Plaque', onClick: { message: 'Hello "Rat"!' } })

    const res = root.build('Interactive')
    expect(res.totalTiles).toBe(5) // 1 base + 2 emitters + 2 children
    expect(res.snbt).toContain('ticker:0')
    expect(res.snbt).toContain('ticker:6')
    expect(res.snbt).toContain(`color:${hexToArgbInt('#78f5ff')}`)
    expect(res.snbt).toContain('id:"advancedDoor"')
    expect(res.snbt).toContain('sound:"rats:rat_flute"')
    expect(res.snbt).toContain('opening:1b')
    expect(res.snbt).toContain('opening:0b')
    expect(res.snbt).toContain('id:"message",name:"Plaque",text:"Hello \\"Rat\\"!",right:1b')

    // Root onClick.sound with no siblings attaches directly to root structure (no empty tiles:[] wrapper)
    const single = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    single.box('stone', 0, 0, 0, 16, 16, 16).setOnClick({ sound: { sound: 'minecraft:block.note.harp', volume: 0.5, pitch: 1.5 } })
    const sres = single.build('NoteBlock')
    expect(sres.snbt).not.toContain('tiles:[],children:')
    expect(sres.snbt).toContain('structure:{id:"advancedDoor",name:"NoteBlock"')
    expect(sres.snbt).toContain('volume:0.5f,pitch:1.5f')

    // Root onClick.sound with siblings throws; root onClick.message with siblings attaches to root
    const badRootSnd = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone', glow: 'randomthings:luminousblock:9' })
    badRootSnd.box('stone', 0, 0, 0, 4, 4, 4).addEmitter({ at: [6, 0, 6], block: 'glow', color: '#78f5ff' }).setOnClick({ sound: 'rats:rat_flute' })
    expect(() => badRootSnd.build('BadRootSnd')).toThrow(/cannot put onClick\.sound on root/)

    const msgRoot = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone', glow: 'randomthings:luminousblock:9' })
    msgRoot.box('stone', 0, 0, 0, 4, 4, 4).addEmitter({ at: [6, 0, 6], block: 'glow', color: '#78f5ff' }).setOnClick({ message: 'Hi!' })
    expect(msgRoot.build('MsgRoot').snbt).toContain('structure:{id:"message",name:"MsgRoot",text:"Hi!",right:1b}')

    // Root onClick with 0 own tiles throws instead of silently dropping
    const emptyClick = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    const childOnly = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    childOnly.box('stone', 0, 0, 0, 4, 4, 4)
    emptyClick.addChild(childOnly, { name: 'Part' }).setOnClick({ message: 'Oops' })
    expect(() => emptyClick.build('EmptyRoot')).toThrow(/no own tiles/)

    // Child setOnClick() is honored when added without opts.onClick
    const p2 = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    p2.box('stone', 0, 0, 0, 4, 4, 4)
    const c2 = new LtBuilder(16, 16, 16, 16, { gold: 'chisel:blockgold:2' })
    c2.box('gold', 0, 4, 0, 4, 8, 4).setOnClick({ sound: 'rats:rat_flute' })
    p2.addChild(c2, { name: 'OwnClick' })
    expect(p2.build('Parent').snbt).toContain('id:"advancedDoor",name:"OwnClick"')

    // Reject cross-tree overlaps (emitter inside base, child overlapping root)
    const ovEmitter = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone', glow: 'randomthings:luminousblock:9' })
    ovEmitter.box('stone', 0, 0, 0, 8, 8, 8).addEmitter({ at: [2, 2, 2], block: 'glow', color: '#78f5ff' })
    expect(() => ovEmitter.build('OvEmitter')).toThrow(/Cross-structure overlap/)

    const ovChild = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    ovChild.box('stone', 0, 0, 0, 8, 8, 8)
    const chOv = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    chOv.box('stone', 4, 4, 4, 10, 10, 10)
    ovChild.addChild(chOv, { name: 'BadChild' })
    expect(() => ovChild.build('OvChild')).toThrow(/Cross-structure overlap/)

    // materialVolume includes emitters; resolveBlockId rejects typoed key without ':'
    const emVol = new LtBuilder(16, 16, 16, 16, { glow: 'randomthings:luminousblock:9' })
    emVol.box('glow', 0, 0, 0, 2, 2, 2).addEmitter({ at: [4, 0, 4], block: 'glow', color: '#00ffff' })
    expect(emVol.materialVolume('glow').totalVoxels).toBe(9)
    const badEm = new LtBuilder(16, 16, 16, 16, { glow: 'randomthings:luminousblock:9' })
    badEm.box('glow', 0, 0, 0, 2, 2, 2).addEmitter({ at: [4, 0, 4], block: 'glwo', color: '#00ffff' })
    expect(() => badEm.build('BadEm')).toThrow(/Unknown palette key or invalid block ID "glwo"/)

    // octRing rejects odd innerSize even without coreMat
    const oddRing = new LtBuilder(16, 16, 16, 16, { s: 'minecraft:stone' })
    expect(() => oddRing.octRing('s', 12, 1, 7, 1, 0, 2)).toThrow(/even innerSize/)

    // Reject both sound and message on one structure
    const bad = new LtBuilder(16, 16, 16, 16, { stone: 'minecraft:stone' })
    bad.box('stone', 0, 0, 0, 4, 4, 4).setOnClick({ sound: 'a', message: 'b' })
    expect(() => bad.build('Bad')).toThrow(/both onClick\.sound and onClick\.message/)
  })

  it('compiles declarative JSON specs with extends, checks, children, and display names', () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'base.json'), JSON.stringify({
      grid   : 32,
      palette: {
        metal: 'tconevo:metal_block:1',
        stone: 'minecraft:stone:0',
        glow : 'randomthings:luminousblock:9',
      },
      boxes: [
        ['metal', 0, 0, 0, 32, 2, 32],
      ],
      rot4: [
        ['stone', 12, 2, 1, 20, 6, 7, 'up_back'],
      ],
      checks: {
        supportY   : 2,
        exactVolume: { metal: 2048 },
      },
    }))
    writeFileSync(join(dir, 'child.json'), JSON.stringify({
      name   : 'Cap',
      palette: {
        cap: 'chisel:blockgold:2',
      },
      boxes: [
        ['cap', 12, 6, 12, 20, 10, 20],
      ],
      onClick: { message: 'Shiny!' },
    }))
    writeFileSync(join(dir, 'trophy.json'), JSON.stringify({
      extends : './base.json',
      name    : 'Test Trophy',
      boxes   : [['stone', 7, 2, 7, 25, 6, 25]],
      emitters: [
        { at: [6, 9, 6], block: 'glow', color: '#78f5ff' },
        { at: [25, 9, 25], block: 'glow', color: '#78f5ff' },
      ],
      children: [{ extends: './child.json' }],
      checks  : { maxTiles: 10, supportY: 6 },
    }))

    const outPath = join(dir, 'trophy.snbt')
    const built = buildFromSpecFile(join(dir, 'trophy.json'), { out: outPath })
    expect(built.grid).toBe(32)
    expect(built.totalTiles).toBe(9) // metal + 4 rot4 + core + 2 emitters + cap
    expect(built.totalWedges).toBe(4)
    expect(built.spec.checks?.supportY).toEqual([2, 6])
    expect(built.snbt).toContain('id:"particle_emitter"')
    expect(built.snbt).toContain('id:"message",name:"Cap",text:"Shiny!",right:1b')
    expect(withItemDisplayName(built.snbt, 'Custom Name')).toContain(',display:{Name:"Custom Name"}}')
    expect(withItemDisplayName('{a:1, display:{Name:"Old"},b:2}', 'New')).toBe('{a:1, display:{Name:"New"},b:2}')
    expect(withItemDisplayName('{a:1,display:{Name:"Old",Lore:["keep"]}}', 'New')).toBe('{a:1,display:{Name:"New",Lore:["keep"]}}')
    expect(withItemDisplayName('{a:1,display:{Lore:["keep"]}}', 'New')).toBe('{a:1,display:{Name:"New",Lore:["keep"]}}')

    // Multi-line message escaping + box-only emitter union typing
    const ml = buildFromSpec({
      grid    : 16,
      palette : { s: 'minecraft:stone', g: 'randomthings:luminousblock:9' },
      boxes   : [['s', 0, 0, 0, 4, 2, 4]],
      emitters: [{ box: [6, 0, 6, 8, 2, 8], block: 'g', color: '#00ffff' }],
      onClick : { message: 'Line 1\nLine 2\r\nLine 3' },
    })
    expect(ml.snbt).toContain('text:"Line 1\\nLine 2\\r\\nLine 3"')

    // Cross-tree overlaps caught across distinct emitter branches, duplicate sibling names, and ancestor paths
    expect(() => buildFromSpec({
      grid    : 16,
      palette : { s: 'minecraft:stone', g: 'randomthings:luminousblock:9' },
      boxes   : [['s', 0, 0, 0, 2, 2, 2]],
      emitters: [{ at: [6, 0, 6], block: 'g', color: '#00ffff' }],
      children: [{ boxes: [['s', 8, 0, 8, 10, 2, 10]], emitters: [{ at: [6, 0, 6], block: 'g', color: '#00ffff' }] }],
    })).toThrow(/Cross-structure overlap/)

    expect(() => buildFromSpec({
      grid    : 16,
      palette : { s: 'minecraft:stone' },
      boxes   : [['s', 0, 0, 0, 2, 2, 2]],
      children: [
        { name: 'Dup', boxes: [['s', 4, 0, 4, 8, 2, 8]] },
        { name: 'Dup', boxes: [['s', 6, 0, 6, 10, 2, 10]] },
      ],
    })).toThrow(/Cross-structure overlap/)

    // Child grid mismatch and child checks are rejected
    expect(() => buildFromSpec({
      grid    : 32,
      palette : { s: 'minecraft:stone' },
      boxes   : [['s', 0, 0, 0, 4, 2, 4]],
      children: [{ grid: 16, boxes: [['s', 6, 0, 6, 8, 2, 8]] }],
    })).toThrow(/grid=16 does not match parent grid=32/)

    expect(() => buildFromSpec({
      grid    : 16,
      palette : { s: 'minecraft:stone' },
      boxes   : [['s', 0, 0, 0, 4, 2, 4]],
      children: [{ boxes: [['s', 6, 0, 6, 8, 2, 8]], checks: { maxTiles: 1 } }],
    })).toThrow(/defines "checks"/)

    // validateSpecShape rejects bad value types
    expect(() => buildFromSpec({ extends: '   ' })).toThrow(/expected non-empty string/)
    expect(() => buildFromSpec({ palette: { a: 123 } } as never)).toThrow(/expected non-empty blockId string/)
    expect(() => buildFromSpec({ boxes: 'nope' } as never)).toThrow(/expected array/)
    expect(() => buildFromSpec({ checks: { supportY: '12' } } as never)).toThrow(/expected non-negative integer/)
    expect(() => buildFromSpec({ checks: { maxTiles: Number.NaN } })).toThrow(/expected non-negative integer/)
    expect(() => buildFromSpec({ checks: { exactVolume: { s: 1.5 } } })).toThrow(/expected non-negative integer/)

    // Child extends resolves BEFORE mergeChildren by inherited name (no silent drop or duplication)
    writeFileSync(join(dir, 'baseWithChild.json'), JSON.stringify({
      grid    : 16,
      palette : { a: 'minecraft:stone' },
      boxes   : [['a', 0, 0, 0, 16, 2, 16]],
      children: [{ name: 'Top', boxes: [['a', 2, 2, 2, 4, 4, 4]] }],
    }))
    writeFileSync(join(dir, 'extraTop.json'), JSON.stringify({
      name : 'Top',
      boxes: [['a', 6, 2, 6, 8, 4, 8]],
    }))
    writeFileSync(join(dir, 'derivedChild.json'), JSON.stringify({
      extends : './baseWithChild.json',
      children: [{ extends: './extraTop.json' }],
    }))
    const dc = buildFromSpecFile(join(dir, 'derivedChild.json'))
    expect(dc.totalTiles).toBe(3) // 1 base + 2 merged boxes inside single child "Top"
    expect(dc.snbt.match(/name:"Top"/g)?.length).toBe(1)

    // Unresolved extends rejected in buildFromSpec
    expect(() => buildFromSpec({ extends: './missing.json' })).toThrow(/unresolved "extends"/)

    // Unknown JSON keys, negative bounds, inverted bounds rejected
    expect(() => buildFromSpec({ grid: 16, onclick: { sound: 'a' } } as never)).toThrow(/unknown key "onclick"/)
    expect(() => buildFromSpec({ grid: 16, palette: { a: 'minecraft:stone' }, boxes: [['a', -1, 0, 0, 4, 2, 4]] })).toThrow(/negative coordinate/)
    expect(() => buildFromSpec({ grid: 16, palette: { a: 'minecraft:stone' }, boxes: [['a', 4, 0, 0, 2, 2, 4]] })).toThrow(/empty or inverted/)

    // Non-square rot4 equalizes canvas width/length to 32x32 so rotation center is (16,16)
    const nonSq = buildFromSpec({
      grid   : 16,
      palette: { a: 'minecraft:stone' },
      boxes  : [['a', 0, 0, 0, 32, 2, 16]],
      rot4   : [['a', 2, 2, 2, 4, 4, 4]],
    })
    // [2,2]-[4,4] rotated around (16,16) reaches Z=30 (never negative Z!)
    expect(nonSq.min[2]).toBe(0)
    expect(nonSq.size[0]).toBe(32)
    expect(nonSq.size[2]).toBe(30)

    // checks.supportY rejects unsupported child voxel and partially overhanging upright UP_* wedge
    expect(() => buildFromSpec({
      grid    : 16,
      palette : { a: 'minecraft:stone' },
      boxes   : [['a', 0, 0, 0, 4, 2, 4]],
      children: [{ boxes: [['a', 10, 2, 10, 12, 4, 12]] }],
      checks  : { supportY: 2 },
    })).toThrow(/Unsupported voxel/)
    expect(() => buildFromSpec({
      grid   : 16,
      palette: { a: 'minecraft:stone' },
      boxes  : [['a', 0, 0, 0, 2, 2, 4], ['a', 0, 2, 0, 4, 4, 4, 'up_right']],
      checks : { supportY: 2 },
    })).toThrow(/Unsupported upright wedge/)

    // checks.exactVolume resolves child-scoped palette keys & rejects ambiguous keys
    const childKey = buildFromSpec({
      grid    : 16,
      palette : { a: 'minecraft:stone' },
      boxes   : [['a', 0, 0, 0, 4, 2, 4]],
      children: [{ palette: { gold: 'chisel:blockgold:2' }, boxes: [['gold', 0, 2, 0, 2, 4, 2]] }],
      checks  : { exactVolume: { gold: 8 } },
    })
    expect(childKey.totalTiles).toBe(2)
    expect(() => buildFromSpec({
      grid    : 16,
      palette : { a: 'minecraft:stone' },
      boxes   : [['a', 0, 0, 0, 4, 2, 4]],
      children: [{ palette: { a: 'chisel:blockgold:2' }, boxes: [['a', 0, 2, 0, 2, 4, 2]] }],
      checks  : { exactVolume: { a: 8 } },
    })).toThrow(/Ambiguous exactVolume key/)

    // checks.maxTiles rejects over-budget specs
    expect(() => buildFromSpec({
      grid   : 16,
      palette: { a: 'minecraft:stone', b: 'minecraft:dirt' },
      boxes  : [['a', 0, 0, 0, 4, 4, 4], ['b', 4, 0, 0, 8, 4, 4]],
      checks : { maxTiles: 1 },
    })).toThrow(/exceeds checks\.maxTiles/)

    // checks.exactVolume rejects sloped wedges
    expect(() => buildFromSpec({
      grid   : 16,
      palette: { m: 'tconevo:metal_block:1' },
      boxes  : [['m', 0, 0, 0, 4, 4, 4, 'up_front']],
      checks : { exactVolume: { m: 64 } },
    })).toThrow(/sloped wedges/)

    // extends detects cycles and grid mismatch
    writeFileSync(join(dir, 'cycA.json'), JSON.stringify({ extends: './cycB.json' }))
    writeFileSync(join(dir, 'cycB.json'), JSON.stringify({ extends: './cycA.json' }))
    expect(() => buildFromSpecFile(join(dir, 'cycA.json'))).toThrow(/Cyclic "extends"/)

    writeFileSync(join(dir, 'g16.json'), JSON.stringify({ grid: 16, palette: { a: 'minecraft:stone' }, boxes: [['a', 0, 0, 0, 2, 2, 2]] }))
    writeFileSync(join(dir, 'g32.json'), JSON.stringify({ extends: './g16.json', grid: 32 }))
    expect(() => buildFromSpecFile(join(dir, 'g32.json'))).toThrow(/Cannot extend spec with grid=16 using grid=32/)
  })

  it('compiles and validates itemHolders with exact NBT encoding and overlap detection', () => {
    const res = buildFromSpec({
      grid       : 32,
      name       : 'Holder Box',
      palette    : { glass: 'minecraft:stained_glass:5', dark: 'minecraft:concrete:15' },
      boxes      : [['dark', 0, 0, 0, 4, 4, 4]],
      itemHolders: [{
        name    : 'Endest Pearl',
        item    : 'avaritia:endest_pearl',
        frame   : [9, 26, 15, 23, 40, 17],
        box     : [8, 25, 25, 24, 41, 26],
        block   : 'glass',
        facing  : 'south',
        topRight: [1, 1, 0],
      }],
    })
    expect(res.snbt).toContain('id:"item_holder"')
    expect(res.snbt).toContain('id:"avaritia:endest_pearl",Count:1b,Damage:0s')
    expect(res.snbt).toContain('frame:[I;9,26,15,23,40,17,32]')
    expect(res.snbt).toContain('facing:3')
    expect(res.snbt).not.toContain('noClip:1b')

    // Reject cross-tree overlap between itemHolder box and base tiles
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 8, 8, 8]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [2, 2, 2, 6, 6, 6], box: [2, 2, 2, 4, 4, 4], block: 'a' }],
    })).toThrow(/Cross-structure overlap/)

    // Reject non-integer frame/box, invalid meta/count/topRight
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 2, 2, 2]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [1.5, 2, 2, 6, 6, 6] }],
    })).toThrow(/frame/)
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 2, 2, 2]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [1, 2, 2, 6, 6, 6], box: [1, 2, 2, 4, 4] as unknown as [number, number, number, number, number, number] }],
    })).toThrow(/box/)
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 2, 2, 2]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [1, 2, 2, 6, 6, 6], topRight: [Number.NaN, 1, 0] }],
    })).toThrow(/topRight/)
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 2, 2, 2]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [1, 2, 2, 6, 6, 6], count: 0 }],
    })).toThrow(/count/)
    expect(() => buildFromSpec({
      grid       : 16,
      palette    : { a: 'minecraft:stone' },
      boxes      : [['a', 0, 0, 0, 2, 2, 2]],
      itemHolders: [{ item: 'minecraft:diamond', frame: [1, 2, 2, 6, 6, 6], meta: 40000 }],
    })).toThrow(/meta/)
  })

  it('encodes LittleTransformableBox shapes, flip bits, symmetry, and invariants', () => {
    // Bit-packing + negative indicator + int16 short packing
    const raw = encodeTransformableBox([0, 0, 0, 4, 4, 4], { eun: [-1, 0, 2] }, ['up'])
    expect(raw.length).toBe(8)
    expect(raw[6]).toBeLessThan(0)
    expect(raw[6] & (1 << 25)).not.toBe(0) // UP ordinal 1 -> bit 25
    expect(raw[6] & (1 << 0)).not.toBe(0) // eun.x
    expect(raw[6] & (1 << 1)).toBe(0) // eun.y == 0
    expect(raw[6] & (1 << 2)).not.toBe(0) // eun.z
    expect(raw[7]).toBe(((-1 & 0xFFFF) << 16) | 2)

    // Reject empty delta and out-of-AABB delta
    expect(() => encodeTransformableBox([0, 0, 0, 4, 4, 4], {})).toThrow(/no non-zero/)
    expect(() => encodeTransformableBox([0, 0, 0, 4, 4, 4], { eun: [1, 0, 0] })).toThrow(/outside box/)

    // inner_corner & outer_corner flip bits match LittleShape bytecode
    const ic1 = compileShapeSpec({ type: 'inner_corner', mat: 'a', box: [0, 0, 0, 4, 4, 4], corner: 'eun', facing: 'up' })
    expect(ic1.corners.eun).toEqual([0, -4, 0])
    expect(ic1.flipped).toEqual(['up']) // up corners=[wun,wus,eus,eun]; eun is [3] != [0],[2]
    const oc1 = compileShapeSpec({ type: 'outer_corner', mat: 'a', box: [0, 0, 0, 4, 4, 4], corner: 'wun', facing: 'up' })
    expect(Object.keys(oc1.corners).sort()).toEqual(['eun', 'wun', 'wus'])
    expect(oc1.flipped).toEqual([]) // wun is [0]

    // mirrorX is an involution for both raw and high-level shapes
    const rawC = compileShapeSpec({ type: 'transformable', mat: 'a', box: [4, 0, 4, 12, 8, 12], corners: { eun: [-2, -1, 1] }, flipped: ['up', 'east'] })
    const m2 = mirrorTransformableX(mirrorTransformableX(rawC, 16), 16)
    expect(m2.bBox).toEqual(rawC.bBox)
    const icM2 = mirrorShapeSpecX(mirrorShapeSpecX({ type: 'inner_corner', mat: 'a', box: [4, 0, 4, 10, 6, 10], corner: 'eun', facing: 'up' }, 16), 16)
    expect(compileShapeSpec(icM2).bBox).toEqual(compileShapeSpec({ type: 'inner_corner', mat: 'a', box: [4, 0, 4, 10, 6, 10], corner: 'eun', facing: 'up' }).bBox)

    // rot4 is a 4-turn identity
    let cur = rawC
    for (let i = 0; i < 4; i++) cur = rotateTransformableY(cur, 16, 16, 1)
    expect(cur.bBox).toEqual(rawC.bBox)
    let curS: Parameters<typeof rotateShapeSpecY>[0] = { type: 'outer_corner', mat: 'a', box: [4, 0, 4, 10, 6, 10], corner: 'eus', facing: 'up' }
    for (let i = 0; i < 4; i++) curS = rotateShapeSpecY(curS, 16, 16, 1)
    expect(compileShapeSpec(curS).bBox).toEqual(compileShapeSpec({ type: 'outer_corner', mat: 'a', box: [4, 0, 4, 10, 6, 10], corner: 'eus', facing: 'up' }).bBox)

    // pillar, wall, pyramid (sharp & frustum + odd span rejection)
    const pil = compileShapeSpec({ type: 'pillar', mat: 'a', from: [4, 0, 4, 8, 4, 8], to: [10, 12, 6, 14, 16, 10] })
    expect(pil.box).toEqual([4, 0, 4, 14, 16, 10])
    expect(pil.bBox[6]).toBeLessThan(0)
    const wall = compileShapeSpec({ type: 'wall', mat: 'a', direction: 'y', from: [2, 0, 2, 4, 10, 6], to: [14, 0, 6, 16, 10, 10] })
    expect(wall.bBox[6]).toBeLessThan(0)
    const pyr = compileShapeSpec({ type: 'pyramid', mat: 'a', box: [8, 0, 8, 24, 12, 24], facing: 'up' })
    expect(pyr.corners.eun).toEqual([-8, 0, 8])
    expect(pyr.corners.wus).toEqual([8, 0, -8])
    const frus = compileShapeSpec({ type: 'pyramid', mat: 'a', box: [8, 0, 8, 24, 12, 24], facing: 'up', inset: [2, 4] })
    expect(frus.corners.eun).toEqual([-2, 0, 4])
    expect(() => compileShapeSpec({ type: 'pyramid', mat: 'a', box: [8, 0, 8, 23, 12, 24], facing: 'up' })).toThrow(/odd face span/)

    // JSON spec round-trip with shapes in boxes/rot4 + cross-cell + exactVolume + fillBox bounds
    const built = buildFromSpec({
      grid   : 32,
      name   : 'Shape Demo',
      palette: { s: 'minecraft:stone', m: 'tconevo:metal_block:1' },
      boxes  : [
        ['m', 0, 0, 0, 32, 2, 32],
        { type: 'pyramid', mat: 's', box: [8, 2, 8, 24, 14, 24], facing: 'up' },
      ],
      rot4: [
        { type: 'pillar', mat: 's', from: [2, 2, 2, 5, 4, 5], to: [5, 10, 5, 8, 12, 8] },
      ],
      checks: { maxTiles: 10, supportY: 2, exactVolume: { m: 2048 } },
    })
    expect(built.totalTiles).toBe(6)
    expect(built.totalWedges).toBe(5)

    // Cross-cell rejection & fillBox out-of-bounds throw & exactVolume rejection
    expect(() => buildFromSpec({
      grid   : 16,
      palette: { s: 'minecraft:stone' },
      boxes  : [{ type: 'pyramid', mat: 's', box: [0, 8, 0, 16, 24, 16], facing: 'up' }],
    })).toThrow(/crosses a 1x1x1 block boundary/)
    expect(() => {
      const b = new LtBuilder(16, 16, 16, 16, { s: 'minecraft:stone' })
      b.fillBox(-1, 0, 0, 4, 4, 4, 's')
    }).toThrow(/out of canvas bounds/)
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { m: 'tconevo:metal_block:1' },
      boxes  : [{ type: 'pyramid', mat: 'm', box: [0, 0, 0, 16, 8, 16], facing: 'up' }],
      checks : { exactVolume: { m: 2048 } },
    })).toThrow(/sloped wedges/)

    // Overlapping transformables rejected
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { s: 'minecraft:stone' },
      boxes  : [
        { type: 'pyramid', mat: 's', box: [0, 0, 0, 16, 8, 16], facing: 'up' },
        { type: 'pyramid', mat: 's', box: [8, 0, 8, 24, 8, 24], facing: 'up' },
      ],
    })).toThrow(/overlaps shape/)

    // supportY detects floating transformable and allows flat-top transformable support
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { s: 'minecraft:stone' },
      boxes  : [
        ['s', 0, 0, 0, 8, 2, 8],
        { type: 'pyramid', mat: 's', box: [16, 2, 16, 24, 8, 24], facing: 'up' },
      ],
      checks: { supportY: 2 },
    })).toThrow(/no support on layer 1/)
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { s: 'minecraft:stone' },
      boxes  : [
        { type: 'pyramid', mat: 's', box: [8, 0, 8, 24, 8, 24], facing: 'down' },
        ['s', 12, 8, 12, 20, 10, 20],
      ],
      checks: { supportY: 8 },
    })).not.toThrow()

    // Inverted pyramid ending at y=8 does NOT provide full AABB support at y=6
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { s: 'minecraft:stone' },
      boxes  : [
        { type: 'pyramid', mat: 's', box: [8, 0, 8, 24, 8, 24], facing: 'down' },
        ['s', 8, 6, 8, 10, 7, 10],
      ],
      checks: { supportY: 6 },
    })).toThrow(/Unsupported voxel/)

    // Unknown shape key rejected & numeric facing (0..5) accepted on itemHolders
    expect(() => buildFromSpec({
      grid   : 32,
      palette: { s: 'minecraft:stone' },
      boxes  : [{ type: 'pyramid', mat: 's', box: [8, 0, 8, 24, 8, 24], facing: 'up', insets: 2 } as unknown as Parameters<typeof buildFromSpec>[0]['boxes'][0]],
    })).toThrow(/unknown key "insets"/)
    expect(() => buildFromSpec({
      grid       : 32,
      palette    : { s: 'minecraft:stone' },
      boxes      : [['s', 0, 0, 0, 4, 4, 4]],
      itemHolders: [{ item: 'minecraft:ender_pearl', frame: [8, 8, 8, 16, 16, 16], facing: 3 }],
    })).not.toThrow()
    expect(() => buildFromSpec({
      grid       : 32,
      palette    : { s: 'minecraft:stone' },
      boxes      : [['s', 0, 0, 0, 4, 4, 4]],
      itemHolders: [{ item: 'minecraft:ender_pearl', frame: [8, 8, 8, 16, 16, 16], facing: 6 }],
    })).toThrow(/0\.\.5/)

    // Diagonal equal-span wall rotation preserves true 90-degree geometry
    const diagWall: Parameters<typeof rotateShapeSpecY>[0] = { type: 'wall', mat: 's', direction: 'y', from: [4, 0, 4, 8, 8, 8], to: [12, 0, 12, 16, 8, 16] }
    const rw = compileShapeSpec(rotateShapeSpecY(diagWall, 16, 16, 1))
    expect(rw.box).toEqual([16, 0, 4, 28, 8, 16])
    let rw4 = diagWall
    for (let i = 0; i < 4; i++) rw4 = rotateShapeSpecY(rw4, 16, 16, 1)
    expect(compileShapeSpec(rw4).bBox).toEqual(compileShapeSpec(diagWall).bBox)
  })
})
