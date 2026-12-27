import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'pathe'

/**
 * Verified LittleTiles v1.5.87 offline 7-int sliceID table (`[I;x0,y0,z0,x1,y1,z1,sliceID]`).
 * Matches `scripts/debug/lt.zs` (`24 + LittleSlice.ordinal()`).
 */
export const SLICE_ID = {
  UP_BACK    : 24, // [ 0, 1,-1] X_US_DN_RIGHT
  DOWN_FRONT : 25, // [ 0,-1, 1] X_US_DN_LEFT
  UP_FRONT   : 26, // [ 0, 1, 1] X_DS_UN_RIGHT
  DOWN_BACK  : 27, // [ 0,-1,-1] X_DS_UN_LEFT
  LEFT_FRONT : 28, // [-1, 0, 1] Y_ES_WN_RIGHT
  RIGHT_BACK : 29, // [ 1, 0,-1] Y_ES_WN_LEFT
  LEFT_BACK  : 30, // [-1, 0,-1] Y_WS_EN_RIGHT
  RIGHT_FRONT: 31, // [ 1, 0, 1] Y_WS_EN_LEFT
  UP_RIGHT   : 32, // [ 1, 1, 0] Z_WU_ED_RIGHT
  DOWN_LEFT  : 33, // [-1,-1, 0] Z_WU_ED_LEFT
  UP_LEFT    : 34, // [-1, 1, 0] Z_WD_EU_RIGHT
  DOWN_RIGHT : 35, // [ 1,-1, 0] Z_WD_EU_LEFT
} as const

export interface WedgeDef {
  mat    : number
  x0     : number
  y0     : number
  z0     : number
  x1     : number
  y1     : number
  z1     : number
  sliceId: number
}

export interface MaterialVolumeReport {
  mat                : number
  blockId            : string
  tileCount          : number
  boxVoxels          : number
  wedgeAabbVoxels    : number
  totalDissolveVoxels: number
  blocks             : number
  piecesPerBlock     : number
}

export interface BuildSnbtResult {
  snbt            : string
  totalTiles      : number
  totalWedges     : number
  min             : [number, number, number]
  size            : [number, number, number]
  maxTilesPerBlock: number
  perBlockCounts  : Record<string, number>
  materials       : MaterialVolumeReport[]
}

function floorDiv(a: number, b: number): number {
  return Math.floor(a / b)
}

/**
 * Multi-block LittleTiles offline builder (supports 1x1x1, 1x2x1, etc. at any valid grid).
 * Greedy-meshes strictly inside each `grid x grid x grid` block cell so zero boxes ever
 * cross a 1x1x1 block boundary, and validates wedges against voxels, overlaps, and bounds.
 */
export class LtBuilder {
  readonly width  : number
  readonly height : number
  readonly length : number
  readonly grid   : number
  readonly voxels : Int32Array
  readonly wedges : WedgeDef[] = []
  readonly palette: Map<number, string>

  constructor(width: number, height: number, length: number, grid: number, palette: Record<number, string>) {
    if (![1, 2, 4, 8, 16, 32].includes(grid)) {
      throw new Error(`Invalid LittleTiles grid: ${grid}`)
    }
    this.width = width
    this.height = height
    this.length = length
    this.grid = grid
    this.voxels = new Int32Array(width * height * length)
    this.palette = new Map()
    for (const [k, v] of Object.entries(palette)) {
      const m = Number.parseInt(k, 10)
      this.palette.set(m, v.endsWith(':0') ? v.slice(0, -2) : v)
    }
  }

  idx(x: number, y: number, z: number): number {
    return x + this.width * (z + this.length * y)
  }

  inBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && x < this.width && y >= 0 && y < this.height && z >= 0 && z < this.length
  }

  get(x: number, y: number, z: number): number {
    if (!this.inBounds(x, y, z)) return 0
    return this.voxels[this.idx(x, y, z)]
  }

  set(x: number, y: number, z: number, mat: number): void {
    if (!this.inBounds(x, y, z)) return
    this.voxels[this.idx(x, y, z)] = mat
  }

  fillBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, mat: number): void {
    const sx0 = Math.max(0, x0)
    const sy0 = Math.max(0, y0)
    const sz0 = Math.max(0, z0)
    const sx1 = Math.min(this.width, x1)
    const sy1 = Math.min(this.height, y1)
    const sz1 = Math.min(this.length, z1)
    for (let y = sy0; y < sy1; y++) {
      for (let z = sz0; z < sz1; z++) {
        for (let x = sx0; x < sx1; x++) {
          this.voxels[this.idx(x, y, z)] = mat
        }
      }
    }
  }

  clearBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    this.fillBox(x0, y0, z0, x1, y1, z1, 0)
  }

  fillOctLayer(cx: number, cz: number, size: number, k: number, y0: number, y1: number, mat: number): void {
    if ((size & 1) !== 0) {
      throw new Error(`fillOctLayer requires an even size, got ${size}`)
    }
    const half = size >> 1
    const x0 = cx - half
    const x1 = cx + half
    const z0 = cz - half
    const z1 = cz + half
    this.fillBox(x0, y0, z0 + k, x1, y1, z1 - k, mat)
    if (k > 0) {
      this.fillBox(x0 + k, y0, z0, x1 - k, y1, z0 + k, mat)
      this.fillBox(x0 + k, y0, z1 - k, x1 - k, y1, z1, mat)
    }
  }

  /** Adds a sloped wedge strictly inside a single 1x1x1 block cell. */
  addWedge(mat: number, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, sliceId: number): void {
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) return
    if (sliceId < 24 || sliceId > 35) {
      throw new Error(`Invalid LittleTiles sliceId ${sliceId} (expected 24..35)`)
    }
    if (x0 < 0 || y0 < 0 || z0 < 0 || x1 > this.width || y1 > this.height || z1 > this.length) {
      throw new Error(`Wedge (${x0},${y0},${z0})-(${x1},${y1},${z1}) out of canvas bounds`)
    }
    const g = this.grid
    if (
      floorDiv(x0, g) !== floorDiv(x1 - 1, g)
      || floorDiv(y0, g) !== floorDiv(y1 - 1, g)
      || floorDiv(z0, g) !== floorDiv(z1 - 1, g)
    ) {
      throw new Error(`Wedge (${x0},${y0},${z0})-(${x1},${y1},${z1}) crosses a 1x1x1 block boundary at grid=${g}`)
    }
    this.wedges.push({ mat, x0, y0, z0, x1, y1, z1, sliceId })
  }

  countVoxels(mat: number): number {
    let n = 0
    for (let i = 0; i < this.voxels.length; i++) {
      if (this.voxels[i] === mat) n++
    }
    return n
  }

  countWedges(mat: number): number {
    let n = 0
    for (const w of this.wedges) {
      if (w.mat === mat) n++
    }
    return n
  }

  assertMaterialVolumeRange(blockId: string, minVoxels: number, maxExclusiveVoxels: number, allowWedges = false): number {
    const normId = blockId.endsWith(':0') ? blockId.slice(0, -2) : blockId
    let targetMat = -1
    for (const [m, id] of this.palette.entries()) {
      if (id === normId) {
        targetMat = m
        break
      }
    }
    if (targetMat < 0) throw new Error(`Material ${normId} not found in palette`)
    const wedgeCount = this.countWedges(targetMat)
    if (!allowWedges && wedgeCount > 0) {
      throw new Error(`Material ${blockId} has ${wedgeCount} sloped wedges (forbidden for exact dissolve accounting)`)
    }
    let total = this.countVoxels(targetMat)
    for (const w of this.wedges) {
      if (w.mat === targetMat) total += (w.x1 - w.x0) * (w.y1 - w.y0) * (w.z1 - w.z0)
    }
    if (total < minVoxels || total >= maxExclusiveVoxels) {
      throw new Error(`Material ${blockId} volume ${total} outside [${minVoxels}, ${maxExclusiveVoxels})`)
    }
    return total
  }

  assertLayerSupported(y: number, allowedSupportMats?: Set<number>): void {
    if (y <= 0) return
    const isSolidAt = (x: number, yy: number, z: number): boolean => {
      const m = this.get(x, yy, z)
      return m > 0 && (!allowedSupportMats || allowedSupportMats.has(m))
    }
    // Only count wedges whose top face actually has full horizontal footprint;
    // UP_FRONT/UP_BACK/UP_LEFT/UP_RIGHT taper to a zero-width edge at y1 and cannot carry weight.
    const fullTopWedges = new Set<number>([
      SLICE_ID.DOWN_FRONT,
      SLICE_ID.DOWN_BACK,
      SLICE_ID.DOWN_LEFT,
      SLICE_ID.DOWN_RIGHT,
    ])
    const wedgeSupport = new Uint8Array(this.width * this.length)
    for (const w of this.wedges) {
      if (w.y0 <= y - 1 && w.y1 >= y && (!allowedSupportMats || allowedSupportMats.has(w.mat))) {
        if (!fullTopWedges.has(w.sliceId)) continue
        for (let z = w.z0; z < w.z1; z++) {
          for (let x = w.x0; x < w.x1; x++) wedgeSupport[x + this.width * z] = 1
        }
      }
    }
    for (let z = 0; z < this.length; z++) {
      for (let x = 0; x < this.width; x++) {
        if (this.get(x, y, z) === 0) continue
        if (!isSolidAt(x, y - 1, z) && wedgeSupport[x + this.width * z] !== 1) {
          throw new Error(`Unsupported voxel at (${x},${y},${z}) — below material is ${this.get(x, y - 1, z)}`)
        }
      }
    }
    // Also verify wedges starting at layer y are supported underneath
    for (let i = 0; i < this.wedges.length; i++) {
      const w = this.wedges[i]
      if (w.y0 !== y) continue
      let anySupport = false
      for (let z = w.z0; z < w.z1 && !anySupport; z++) {
        for (let x = w.x0; x < w.x1; x++) {
          if (isSolidAt(x, y - 1, z) || wedgeSupport[x + this.width * z] === 1) {
            anySupport = true
            break
          }
        }
      }
      if (!anySupport) {
        throw new Error(`Floating wedge #${i} (${w.x0},${w.y0},${w.z0})-(${w.x1},${w.y1},${w.z1}) has no support on layer ${y - 1}`)
      }
    }
  }

  validateWedges(): void {
    for (let i = 0; i < this.wedges.length; i++) {
      const a = this.wedges[i]
      if (!this.palette.has(a.mat)) {
        throw new Error(`Wedge #${i} references unknown material ${a.mat}`)
      }
      for (let y = a.y0; y < a.y1; y++) {
        for (let z = a.z0; z < a.z1; z++) {
          for (let x = a.x0; x < a.x1; x++) {
            if (this.get(x, y, z) !== 0) {
              throw new Error(`Wedge #${i} (${a.x0},${a.y0},${a.z0})-(${a.x1},${a.y1},${a.z1}) overlaps voxel at (${x},${y},${z})`)
            }
          }
        }
      }
      for (let j = i + 1; j < this.wedges.length; j++) {
        const b = this.wedges[j]
        if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0 && a.z0 < b.z1 && a.z1 > b.z0) {
          throw new Error(`Wedge #${i} overlaps wedge #${j}`)
        }
      }
    }
  }

  build(name: string, outPath?: string): BuildSnbtResult {
    this.validateWedges()

    const g = this.grid
    const bxCount = Math.ceil(this.width / g)
    const byCount = Math.ceil(this.height / g)
    const bzCount = Math.ceil(this.length / g)

    const byMat = new Map<number, number[][]>()
    const boxVoxelsByMat = new Map<number, number>()
    const wedgeAabbByMat = new Map<number, number>()
    const perBlockCounts: Record<string, number> = {}
    const pushBox = (mat: number, arr: number[]) => {
      let list = byMat.get(mat)
      if (!list) {
        list = []
        byMat.set(mat, list)
      }
      list.push(arr)
      const bk = `${floorDiv(arr[0], g)},${floorDiv(arr[1], g)},${floorDiv(arr[2], g)}`
      perBlockCounts[bk] = (perBlockCounts[bk] ?? 0) + 1
    }

    for (let by = 0; by < byCount; by++) {
      for (let bz = 0; bz < bzCount; bz++) {
        for (let bx = 0; bx < bxCount; bx++) {
          const ox = bx * g
          const oy = by * g
          const oz = bz * g
          const bw = Math.min(g, this.width - ox)
          const bh = Math.min(g, this.height - oy)
          const bl = Math.min(g, this.length - oz)
          if (bw <= 0 || bh <= 0 || bl <= 0) continue

          const used = new Uint8Array(bw * bh * bl)
          const lIdx = (x: number, y: number, z: number) => x + bw * (z + bl * y)

          for (let y = 0; y < bh; y++) {
            for (let z = 0; z < bl; z++) {
              for (let x = 0; x < bw; x++) {
                const li = lIdx(x, y, z)
                if (used[li]) continue
                const mat = this.voxels[this.idx(ox + x, oy + y, oz + z)]
                if (mat === 0) {
                  used[li] = 1
                  continue
                }
                if (!this.palette.has(mat)) {
                  throw new Error(`Voxel at (${ox + x},${oy + y},${oz + z}) has unmapped material ${mat}`)
                }
                let ex = x + 1
                while (ex < bw && !used[lIdx(ex, y, z)] && this.voxels[this.idx(ox + ex, oy + y, oz + z)] === mat) ex++
                let ez = z + 1
                while (ez < bl) {
                  let okZ = true
                  for (let xx = x; xx < ex; xx++) {
                    if (used[lIdx(xx, y, ez)] || this.voxels[this.idx(ox + xx, oy + y, oz + ez)] !== mat) {
                      okZ = false
                      break
                    }
                  }
                  if (!okZ) break
                  ez++
                }
                let ey = y + 1
                while (ey < bh) {
                  let okY = true
                  for (let zz = z; zz < ez && okY; zz++) {
                    for (let xx = x; xx < ex; xx++) {
                      if (used[lIdx(xx, ey, zz)] || this.voxels[this.idx(ox + xx, oy + ey, oz + zz)] !== mat) {
                        okY = false
                        break
                      }
                    }
                  }
                  if (!okY) break
                  ey++
                }
                for (let yy = y; yy < ey; yy++) {
                  for (let zz = z; zz < ez; zz++) {
                    for (let xx = x; xx < ex; xx++) used[lIdx(xx, yy, zz)] = 1
                  }
                }
                const vol = (ex - x) * (ey - y) * (ez - z)
                boxVoxelsByMat.set(mat, (boxVoxelsByMat.get(mat) ?? 0) + vol)
                pushBox(mat, [ox + x, oy + y, oz + z, ox + ex, oy + ey, oz + ez])
              }
            }
          }
        }
      }
    }

    for (const w of this.wedges) {
      const vol = (w.x1 - w.x0) * (w.y1 - w.y0) * (w.z1 - w.z0)
      wedgeAabbByMat.set(w.mat, (wedgeAabbByMat.get(w.mat) ?? 0) + vol)
      pushBox(w.mat, [w.x0, w.y0, w.z0, w.x1, w.y1, w.z1, w.sliceId])
    }

    const perBlockVol = g * g * g
    let minX = this.width
    let minY = this.height
    let minZ = this.length
    let maxX = 0
    let maxY = 0
    let maxZ = 0
    let totalTiles = 0
    const tileEntries: string[] = []
    const materials: MaterialVolumeReport[] = []

    for (const [mat, list] of [...byMat.entries()].sort((a, b) => a[0] - b[0])) {
      for (const b of list) {
        minX = Math.min(minX, b[0])
        minY = Math.min(minY, b[1])
        minZ = Math.min(minZ, b[2])
        maxX = Math.max(maxX, b[3])
        maxY = Math.max(maxY, b[4])
        maxZ = Math.max(maxZ, b[5])
        totalTiles++
      }
      const blockId = this.palette.get(mat)!
      const boxVoxels = boxVoxelsByMat.get(mat) ?? 0
      const wedgeAabbVoxels = wedgeAabbByMat.get(mat) ?? 0
      const totalDissolveVoxels = boxVoxels + wedgeAabbVoxels
      const blocks = totalDissolveVoxels / perBlockVol
      materials.push({
        mat,
        blockId,
        tileCount     : list.length,
        boxVoxels,
        wedgeAabbVoxels,
        totalDissolveVoxels,
        blocks,
        piecesPerBlock: blocks > 0 ? 1 / blocks : 0,
      })
      const boxesStr = list.map(b => `[I;${b.join(',')}]`).join(',')
      tileEntries.push(`{boxes:[${boxesStr}],tile:{block:"${blockId}"}}`)
    }

    const maxTilesPerBlock = Math.max(0, ...Object.values(perBlockCounts))
    if (maxTilesPerBlock > 2048) {
      throw new Error(`Block tile count ${maxTilesPerBlock} exceeds survival maxAllowedDensity=2048`)
    }
    const escapedName = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const snbt = `{tiles:[${tileEntries.join(',')}],min:[I;${minX},${minY},${minZ}],size:[I;${maxX - minX},${maxY - minY},${maxZ - minZ}],grid:${g},count:${totalTiles},structure:{blocks:[I;],name:"${escapedName}",id:"fixed"}}`

    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, snbt, 'utf8')
    }

    return {
      snbt,
      totalTiles,
      totalWedges: this.wedges.length,
      min        : [minX, minY, minZ],
      size       : [maxX - minX, maxY - minY, maxZ - minZ],
      maxTilesPerBlock,
      perBlockCounts,
      materials,
    }
  }
}
