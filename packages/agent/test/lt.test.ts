import { Buffer } from 'node:buffer'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { preprocessArgv } from '../src/cli.ts'
import {
  boxToUV,
  findVanillaJar,
  LtBuilder,
  SLICE_ID,
  TextureAtlasIndex,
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
  })
})
