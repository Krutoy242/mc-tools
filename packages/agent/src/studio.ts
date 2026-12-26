import type { AgentOptions } from './client.ts'
import { readFileSync } from 'node:fs'
import { sendCommand } from './client.ts'

export const STUDIO_TIMEOUT_MS = 120_000

export interface StudioBlockCell {
  id   : string
  meta?: number
  nbt? : string
}

/** Dense 3D array ordered `blocks[y][z][x]`. */
export type StudioBlocksArray = Array<Array<Array<string | StudioBlockCell | null | undefined>>>

export interface StudioTileEntity {
  x   : number
  y   : number
  z   : number
  snbt: string
}

export interface StudioStructurePayload {
  size         : [number, number, number]
  palette      : string[]
  blocks       : number[]
  metadata?    : number[]
  tileEntities?: StudioTileEntity[]
}

export interface StudioCameraInfo {
  x    : number
  y    : number
  z    : number
  yaw  : number
  pitch: number
  fov  : number
  dist : number
}

export interface StudioResult {
  ok                  : boolean
  err?                : string
  action?             : string
  kind?               : string
  path?               : string
  width?              : number
  height?             : number
  tileSize?           : number
  blocksPlaced?       : number
  tileEntitiesApplied?: number
  ltGrid?             : number
  ltTiles?            : number
  stage?              : number[]
  bounds?             : number[]
  cleared?            : boolean
  cameras?            : Record<string, StudioCameraInfo>
  perf?               : Record<string, unknown>
}

export interface StudioStageOptions {
  size?  : number | [number, number, number]
  origin?: [number, number, number]
  pad?   : number
  force? : boolean
}

export interface StudioShotOptions {
  out?     : string
  tileSize?: number
  fov?     : number
  isoFov?  : number
  margin?  : number
  labels?  : boolean
}

export interface StudioRenderOptions extends StudioStageOptions, StudioShotOptions {
  structure?: StudioStructurePayload
  blocks?   : StudioBlocksArray
  ltSnbt?   : string
  ltFile?   : string
}

const AIR_IDS = new Set(['', '_', 'air', 'minecraft:air'])
const RC_IGNORED_BLOCKS = new Set([
  'reccomplex:generic_space',
  'reccomplex:generic_solid',
])

function isAirBlockId(id: string | null | undefined): boolean {
  if (!id) return true
  return AIR_IDS.has(id.trim().toLowerCase())
}

function parseBlockToken(raw: string): { id: string, meta: number } {
  const t = raw.trim()
  if (isAirBlockId(t)) return { id: 'minecraft:air', meta: 0 }
  const firstColon = t.indexOf(':')
  if (firstColon < 0) return { id: `minecraft:${t}`, meta: 0 }
  const secondColon = t.indexOf(':', firstColon + 1)
  if (secondColon > 0) {
    const tail = t.slice(secondColon + 1)
    if (/^\d+$/.test(tail)) {
      return { id: t.slice(0, secondColon), meta: Number.parseInt(tail, 10) }
    }
    return { id: t, meta: 0 }
  }
  const tail = t.slice(firstColon + 1)
  if (/^\d+$/.test(tail)) {
    return { id: `minecraft:${t.slice(0, firstColon)}`, meta: Number.parseInt(tail, 10) }
  }
  return { id: t, meta: 0 }
}

/**
 * Convert a dense `blocks[y][z][x]` array into the compact palette+indices
 * wire format (`x + width * (y + height * z)`).
 */
export function normalizeBlocksArray(blocks: StudioBlocksArray): StudioStructurePayload {
  const h = blocks.length
  let l = 0
  let w = 0
  for (let y = 0; y < h; y++) {
    const rows = blocks[y] ?? []
    if (rows.length > l) l = rows.length
    for (let z = 0; z < rows.length; z++) {
      const cols = rows[z] ?? []
      if (cols.length > w) w = cols.length
    }
  }
  if (w <= 0 || h <= 0 || l <= 0) {
    return { size: [0, 0, 0], palette: ['minecraft:air'], blocks: [], metadata: [], tileEntities: [] }
  }

  const palette: string[] = ['minecraft:air']
  const paletteMap = new Map<string, number>([['minecraft:air', 0]])
  const outBlocks = Array.from<number>({ length: w * h * l }).fill(0)
  const outMeta = Array.from<number>({ length: w * h * l }).fill(0)
  const tileEntities: StudioTileEntity[] = []

  for (let y = 0; y < h; y++) {
    const rows = blocks[y] ?? []
    for (let z = 0; z < rows.length; z++) {
      const cols = rows[z] ?? []
      for (let x = 0; x < cols.length; x++) {
        const cell = cols[x]
        if (cell == null) continue
        let id: string
        let meta = 0
        let snbt: string | undefined
        if (typeof cell === 'string') {
          const parsed = parseBlockToken(cell)
          id = parsed.id
          meta = parsed.meta
        }
        else {
          const parsed = parseBlockToken(cell.id)
          id = parsed.id
          meta = cell.meta ?? parsed.meta
          snbt = cell.nbt
        }
        if (isAirBlockId(id)) continue
        let pi = paletteMap.get(id)
        if (pi === undefined) {
          pi = palette.length
          palette.push(id)
          paletteMap.set(id, pi)
        }
        const off = x + w * (y + h * z)
        outBlocks[off] = pi
        outMeta[off] = meta
        if (snbt && snbt.trim()) {
          tileEntities.push({ x, y, z, snbt: snbt.trim() })
        }
      }
    }
  }

  return {
    size    : [w, h, l],
    palette,
    blocks  : outBlocks,
    metadata: outMeta,
    tileEntities,
  }
}

interface NbtTagLike {
  type : string
  value: unknown
}

function escapeSnbtString(s: string): string {
  // MC 1.12.2 JsonToNBT.readQuotedString only supports \\ and \" escapes.
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function nbtNumberValue(v: unknown): number {
  if (typeof v === 'bigint') return Number(v)
  if (Array.isArray(v) && v.length === 2) {
    // prismarine-nbt long tuple [high, low]
    return (v[0] as number) * 0x100000000 + ((v[1] as number) >>> 0)
  }
  return Number(v)
}

/** Serialize a prismarine-nbt tag node into Minecraft 1.12.2 SNBT syntax. */
export function nbtTagToSnbt(tag: NbtTagLike): string {
  switch (tag.type) {
    case 'byte': return `${Number(tag.value)}b`
    case 'short': return `${Number(tag.value)}s`
    case 'int': return `${Number(tag.value)}`
    case 'long': {
      if (typeof tag.value === 'bigint') return `${tag.value.toString()}L`
      if (Array.isArray(tag.value) && tag.value.length === 2) {
        const hi = BigInt(tag.value[0] as number)
        const lo = BigInt((tag.value[1] as number) >>> 0)
        return `${((hi << 32n) | lo).toString()}L`
      }
      return `${nbtNumberValue(tag.value)}L`
    }
    case 'float': return `${Number(tag.value)}f`
    case 'double': return `${Number(tag.value)}d`
    case 'string': return escapeSnbtString(String(tag.value ?? ''))
    case 'byteArray': return `[B;${(tag.value as number[]).map(v => `${v}B`).join(',')}]`
    case 'intArray': return `[I;${(tag.value as number[]).join(',')}]`
    case 'longArray': return `[L;${(tag.value as unknown[]).map(v => `${nbtTagToSnbt({ type: 'long', value: v })}`).join(',')}]`
    case 'list': {
      const lv = tag.value as { type: string, value: unknown[] }
      if (!lv || !Array.isArray(lv.value) || lv.value.length === 0) return '[]'
      return `[${lv.value.map(item => nbtTagToSnbt({ type: lv.type, value: item })).join(',')}]`
    }
    case 'compound': {
      const obj = tag.value as Record<string, NbtTagLike>
      const parts: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        if (!v || typeof v !== 'object' || !('type' in v)) continue
        const key = /^[\w+.-]+$/.test(k) ? k : escapeSnbtString(k)
        parts.push(`${key}:${nbtTagToSnbt(v)}`)
      }
      return `{${parts.join(',')}}`
    }
    default: return escapeSnbtString(String(tag.value ?? ''))
  }
}

/**
 * Load a Recurrent Complex `.rcst` file into a studio structure payload:
 * filters `reccomplex:generic_space` / `reccomplex:generic_solid` to air and
 * upgrades pre-1.11 TileEntity IDs via `LEGACY_TILE_ENTITY_IDS`.
 */
export async function loadRcstStudioPayload(filePath: string): Promise<StudioStructurePayload> {
  const { LEGACY_TILE_ENTITY_IDS, readRcst, tilePos } = await import('@mctools/utils/reccomplex')
  const s = readRcst(filePath)
  const palette = s.palette.map(id => RC_IGNORED_BLOCKS.has(id) ? 'minecraft:air' : id)
  const tileEntities: StudioTileEntity[] = []
  for (const te of s.tileEntities) {
    const [tx, ty, tz] = tilePos(te)
    if (tx < 0 || ty < 0 || tz < 0 || tx >= s.width || ty >= s.height || tz >= s.length) continue
    const off = tx + s.width * (ty + s.height * tz)
    if (isAirBlockId(palette[s.blocks[off]])) continue
    const cloned: Record<string, NbtTagLike> = { ...te }
    const idTag = cloned.id
    if (idTag && idTag.type === 'string') {
      const rawId = String(idTag.value)
      const mapped = LEGACY_TILE_ENTITY_IDS[rawId]
      if (mapped) cloned.id = { type: 'string', value: mapped }
    }
    tileEntities.push({
      x   : tx,
      y   : ty,
      z   : tz,
      snbt: nbtTagToSnbt({ type: 'compound', value: cloned }),
    })
  }
  return {
    size    : [s.width, s.height, s.length],
    palette,
    blocks  : s.blocks,
    metadata: s.metadata,
    tileEntities,
  }
}

/** Load a LittleTiles SNBT payload directly from a text file. */
export function loadLtSnbtFile(filePath: string): string {
  return readFileSync(filePath, 'utf8').trim()
}

function buildStudioReq(action: string, opts: StudioRenderOptions = {}): Record<string, unknown> {
  const req: Record<string, unknown> = { cmd: 'studio', action }
  if (opts.size !== undefined) req.size = opts.size
  if (opts.origin !== undefined) req.origin = opts.origin
  if (opts.pad !== undefined) req.pad = opts.pad
  if (opts.force !== undefined) req.force = opts.force
  if (opts.out !== undefined) req.out = opts.out
  if (opts.tileSize !== undefined) req.tileSize = opts.tileSize
  if (opts.fov !== undefined) req.fov = opts.fov
  if (opts.isoFov !== undefined) req.isoFov = opts.isoFov
  if (opts.margin !== undefined) req.margin = opts.margin
  if (opts.labels !== undefined) req.labels = opts.labels
  if (opts.structure !== undefined) {
    req.structure = opts.structure
  }
  else if (opts.blocks !== undefined) {
    req.structure = normalizeBlocksArray(opts.blocks)
  }
  if (opts.ltSnbt !== undefined) {
    req.lt = { snbt: opts.ltSnbt }
  }
  else if (opts.ltFile !== undefined) {
    req.lt = { snbt: loadLtSnbtFile(opts.ltFile) }
  }
  return req
}

export async function studioSetup(opts: StudioStageOptions = {}, agentOpts: AgentOptions = {}): Promise<StudioResult> {
  return sendCommand(buildStudioReq('setup', opts), { timeoutMs: STUDIO_TIMEOUT_MS, ...agentOpts }) as Promise<StudioResult>
}

export async function studioShot(opts: StudioShotOptions = {}, agentOpts: AgentOptions = {}): Promise<StudioResult> {
  return sendCommand(buildStudioReq('shot', opts), { timeoutMs: STUDIO_TIMEOUT_MS, ...agentOpts }) as Promise<StudioResult>
}

export async function studioClear(opts: { force?: boolean } = {}, agentOpts: AgentOptions = {}): Promise<StudioResult> {
  return sendCommand(buildStudioReq('clear', opts), { timeoutMs: STUDIO_TIMEOUT_MS, ...agentOpts }) as Promise<StudioResult>
}

export async function studioRender(opts: StudioRenderOptions = {}, agentOpts: AgentOptions = {}): Promise<StudioResult> {
  return sendCommand(buildStudioReq('render', opts), { timeoutMs: STUDIO_TIMEOUT_MS, ...agentOpts }) as Promise<StudioResult>
}

/**
 * Convenience wrapper matching `studioScreenshot(blocksArray[][][])`:
 * builds an auto-fitted studio, places the 3D block array, and returns the 2x2 stitched PNG result.
 */
export async function studioScreenshot(
  blocks: StudioBlocksArray,
  opts: Omit<StudioRenderOptions, 'blocks' | 'structure'> = {},
  agentOpts: AgentOptions = {}
): Promise<StudioResult> {
  return studioRender({ ...opts, blocks }, agentOpts)
}
