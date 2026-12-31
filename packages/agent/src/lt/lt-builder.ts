import type {
  AxisName,
  Box6,
  CornerName,
  FacingName,
  TransformableDef,
  TransformableShapeSpec,
  Vec3,
} from './shapes.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'pathe'
import {
  compileShapeSpec,
  isShapeSpec,
  isTransformableTopFlat,
  mirrorShapeSpecX,
  rotateShapeSpecY,
  transformableBottomFootprint,
} from './shapes.ts'

/**
 * Verified LittleTiles v1.5.87 offline 7-int sliceID table (`[I;x0,y0,z0,x1,y1,z1,sliceID]`).
 * Matches `LittleSlice.ordinal() + 24`.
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

export type SliceName = Lowercase<keyof typeof SLICE_ID>
export type SliceRef = SliceName | number
export type MatKey = string | number
export type BoxTuple<M extends MatKey = MatKey>
  = | [M, number, number, number, number, number, number]
    | [M, number, number, number, number, number, number, SliceRef?]

export const SLICE_NAME_TO_ID: Record<SliceName, number> = {
  up_back    : SLICE_ID.UP_BACK,
  down_front : SLICE_ID.DOWN_FRONT,
  up_front   : SLICE_ID.UP_FRONT,
  down_back  : SLICE_ID.DOWN_BACK,
  left_front : SLICE_ID.LEFT_FRONT,
  right_back : SLICE_ID.RIGHT_BACK,
  left_back  : SLICE_ID.LEFT_BACK,
  right_front: SLICE_ID.RIGHT_FRONT,
  up_right   : SLICE_ID.UP_RIGHT,
  down_left  : SLICE_ID.DOWN_LEFT,
  up_left    : SLICE_ID.UP_LEFT,
  down_right : SLICE_ID.DOWN_RIGHT,
}

const SLICE_NORMALS: Record<number, [number, number, number]> = {
  [SLICE_ID.UP_BACK]    : [0, 1, -1],
  [SLICE_ID.DOWN_FRONT] : [0, -1, 1],
  [SLICE_ID.UP_FRONT]   : [0, 1, 1],
  [SLICE_ID.DOWN_BACK]  : [0, -1, -1],
  [SLICE_ID.LEFT_FRONT] : [-1, 0, 1],
  [SLICE_ID.RIGHT_BACK] : [1, 0, -1],
  [SLICE_ID.LEFT_BACK]  : [-1, 0, -1],
  [SLICE_ID.RIGHT_FRONT]: [1, 0, 1],
  [SLICE_ID.UP_RIGHT]   : [1, 1, 0],
  [SLICE_ID.DOWN_LEFT]  : [-1, -1, 0],
  [SLICE_ID.UP_LEFT]    : [-1, 1, 0],
  [SLICE_ID.DOWN_RIGHT] : [1, -1, 0],
}

const NORMAL_TO_SLICE = new Map<string, number>(
  Object.entries(SLICE_NORMALS).map(([id, n]) => [`${n[0]},${n[1]},${n[2]}`, Number(id)])
)

export const SLICE_ID_TO_NAME: Record<number, SliceName> = Object.fromEntries(
  Object.entries(SLICE_NAME_TO_ID).map(([k, v]) => [v, k as SliceName])
)

const FULL_TOP_WEDGES = new Set<number>([
  SLICE_ID.DOWN_FRONT,
  SLICE_ID.DOWN_BACK,
  SLICE_ID.DOWN_LEFT,
  SLICE_ID.DOWN_RIGHT,
])

const FULL_BOTTOM_WEDGES = new Set<number>([
  SLICE_ID.UP_FRONT,
  SLICE_ID.UP_BACK,
  SLICE_ID.UP_LEFT,
  SLICE_ID.UP_RIGHT,
])

const VALID_GRIDS = new Set([1, 2, 4, 8, 16, 32])
export const MAX_ALLOWED_DENSITY = 2048

export function normalizeBlockId(blockId: string): string {
  return blockId.endsWith(':0') ? blockId.slice(0, -2) : blockId
}

export function escapeSnbtString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
}

/** Parse a slice name (case-insensitive) or numeric sliceId (`24..35`) to its LittleTiles ID. */
export function parseSliceId(slice: SliceRef): number {
  if (typeof slice === 'number') {
    if (!Number.isInteger(slice) || slice < 24 || slice > 35) {
      throw new Error(`Invalid LittleTiles sliceId ${slice} (expected 24..35)`)
    }
    return slice
  }
  const key = slice.trim().toLowerCase() as SliceName
  const id = SLICE_NAME_TO_ID[key]
  if (id === undefined) {
    throw new Error(`Unknown LittleTiles slice "${slice}" (expected one of: ${Object.keys(SLICE_NAME_TO_ID).join(', ')})`)
  }
  return id
}

/** Mirror a slice ID across the X plane (`nx -> -nx`). */
export function mirrorSliceX(sliceId: number): number {
  const n = SLICE_NORMALS[sliceId]
  if (!n) throw new Error(`Invalid LittleTiles sliceId ${sliceId} (expected 24..35)`)
  const out = NORMAL_TO_SLICE.get(`${-n[0]},${n[1]},${n[2]}`)
  if (out === undefined) throw new Error(`Cannot mirror sliceId ${sliceId} across X`)
  return out
}

/** Rotate a slice ID around the vertical Y axis by `steps` 90° turns (`(nx,nz) -> (-nz,nx)` per step). */
export function rotateSliceY(sliceId: number, steps: number): number {
  const n = SLICE_NORMALS[sliceId]
  if (!n) throw new Error(`Invalid LittleTiles sliceId ${sliceId} (expected 24..35)`)
  let [nx, ny, nz] = n
  const k = ((steps % 4) + 4) % 4
  for (let i = 0; i < k; i++) {
    const tmp = nx
    nx = -nz
    nz = tmp
  }
  const out = NORMAL_TO_SLICE.get(`${nx},${ny},${nz}`)
  if (out === undefined) throw new Error(`Cannot rotate sliceId ${sliceId} by ${steps}`)
  return out
}

/** Mirror a box bounds tuple `[x0,y0,z0,x1,y1,z1]` across `x = axisX`. */
export function mirrorBoxX(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  axisX: number
): [number, number, number, number, number, number] {
  const mx0 = 2 * axisX - x1
  const mx1 = 2 * axisX - x0
  if (!Number.isInteger(mx0) || !Number.isInteger(mx1)) {
    throw new TypeError(`mirrorX axis ${axisX} produced non-integer coordinates`)
  }
  return [mx0, y0, z0, mx1, y1, z1]
}

/** Rotate a box bounds tuple `[x0,y0,z0,x1,y1,z1]` around `(cx, cz)` by `steps` 90° turns in XZ. */
export function rotateBoxY(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  cx: number,
  cz: number,
  steps: number
): [number, number, number, number, number, number] {
  const k = ((steps % 4) + 4) % 4
  let rx0 = x0
  let rz0 = z0
  let rx1 = x1
  let rz1 = z1
  if (k === 1) {
    rx0 = cx + cz - z1
    rz0 = cz - cx + x0
    rx1 = cx + cz - z0
    rz1 = cz - cx + x1
  }
  else if (k === 2) {
    rx0 = 2 * cx - x1
    rz0 = 2 * cz - z1
    rx1 = 2 * cx - x0
    rz1 = 2 * cz - z0
  }
  else if (k === 3) {
    rx0 = cx - cz + z0
    rz0 = cz + cx - x1
    rx1 = cx - cz + z1
    rz1 = cz + cx - x0
  }
  if (!Number.isInteger(rx0) || !Number.isInteger(rz0) || !Number.isInteger(rx1) || !Number.isInteger(rz1)) {
    throw new TypeError(`rot4 center (${cx},${cz}) produced non-integer coordinates`)
  }
  return [rx0, y0, rz0, rx1, y1, rz1]
}

/** Convert `#RRGGBB`, `#AARRGGBB`, or numeric int into signed 32-bit ARGB int for LittleTiles. */
export function hexToArgbInt(color: string | number, defaultAlpha = 255): number {
  if (typeof color === 'number') return color | 0
  let s = color.trim()
  if (s.startsWith('#')) s = s.slice(1)
  else if (s.startsWith('0x') || s.startsWith('0X')) s = s.slice(2)
  if (!/^[0-9a-f]{6}$|^[0-9a-f]{8}$/i.test(s)) {
    throw new Error(`Invalid hex color "${color}" (expected #RRGGBB or #AARRGGBB)`)
  }
  const a = s.length === 8 ? Number.parseInt(s.slice(0, 2), 16) : defaultAlpha & 0xFF
  const off = s.length === 8 ? 2 : 0
  const r = Number.parseInt(s.slice(off, off + 2), 16)
  const g = Number.parseInt(s.slice(off + 2, off + 4), 16)
  const b = Number.parseInt(s.slice(off + 4, off + 6), 16)
  return ((a & 0xFF) << 24) | ((r & 0xFF) << 16) | ((g & 0xFF) << 8) | (b & 0xFF)
}

/** Format a floating-point number as MC SNBT float literal (`0.0f`, `0.018f`, etc.). */
function fmtFloat(v: number): string {
  if (!Number.isFinite(v)) throw new TypeError(`Invalid float value: ${v}`)
  const rounded = Math.round(v * 1e6) / 1e6
  return Number.isInteger(rounded) ? `${rounded}.0f` : `${rounded}f`
}

/**
 * Insert or replace a top-level `display:{Name:"..."}` compound inside a LittleTiles item SNBT string.
 */
export function withItemDisplayName(snbt: string, displayName: string): string {
  const trimmed = snbt.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    throw new Error('Expected SNBT root compound starting with "{" and ending with "}"')
  }
  const escaped = escapeSnbtString(displayName)
  const displayEntry = `display:{Name:"${escaped}"}`
  // Scan top level to see if `display:` is already present
  let depth = 0
  let inQuote = false
  let esc = false
  let displayStart = -1
  let displayEnd = -1
  for (let i = 1; i < trimmed.length - 1; i++) {
    const ch = trimmed[i]
    if (inQuote) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inQuote = false
      continue
    }
    if (ch === '"') {
      inQuote = true
      continue
    }
    if (depth === 0 && trimmed.startsWith('display:', i)) {
      let p = i - 1
      while (p > 0 && /\s/.test(trimmed[p])) p--
      const prev = trimmed[p]
      if (prev === '{' || prev === ',') {
        displayStart = i
        let j = i + 'display:'.length
        let d2 = 0
        let q2 = false
        let e2 = false
        for (; j < trimmed.length - 1; j++) {
          const c2 = trimmed[j]
          if (q2) {
            if (e2) e2 = false
            else if (c2 === '\\') e2 = true
            else if (c2 === '"') q2 = false
            continue
          }
          if (c2 === '"') {
            q2 = true
            continue
          }
          if (c2 === '{' || c2 === '[') d2++
          else if (c2 === '}' || c2 === ']') d2--
          else if (c2 === ',' && d2 === 0) break
        }
        displayEnd = j
        break
      }
    }
    if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
  }
  if (displayStart >= 0) {
    const valStart = displayStart + 'display:'.length
    const existingVal = trimmed.slice(valStart, displayEnd).trim()
    let updatedDisplay = displayEntry
    if (existingVal.startsWith('{') && existingVal.endsWith('}')) {
      const inner = existingVal.slice(1, -1)
      let d3 = 0
      let q3 = false
      let e3 = false
      let nameStart = -1
      let nameEnd = -1
      for (let k = 0; k < inner.length; k++) {
        const c3 = inner[k]
        if (q3) {
          if (e3) e3 = false
          else if (c3 === '\\') e3 = true
          else if (c3 === '"') q3 = false
          continue
        }
        if (c3 === '"') {
          q3 = true
          continue
        }
        if (d3 === 0 && inner.startsWith('Name:', k)) {
          let p = k - 1
          while (p >= 0 && /\s/.test(inner[p])) p--
          if (p < 0 || inner[p] === ',') {
            nameStart = k
            let m = k + 'Name:'.length
            let d4 = 0
            let q4 = false
            let e4 = false
            for (; m < inner.length; m++) {
              const c4 = inner[m]
              if (q4) {
                if (e4) e4 = false
                else if (c4 === '\\') e4 = true
                else if (c4 === '"') q4 = false
                continue
              }
              if (c4 === '"') {
                q4 = true
                continue
              }
              if (c4 === '{' || c4 === '[') d4++
              else if (c4 === '}' || c4 === ']') d4--
              else if (c4 === ',' && d4 === 0) break
            }
            nameEnd = m
            break
          }
        }
        if (c3 === '{' || c3 === '[') d3++
        else if (c3 === '}' || c3 === ']') d3--
      }
      if (nameStart >= 0) {
        updatedDisplay = `display:{${inner.slice(0, nameStart)}Name:"${escaped}"${inner.slice(nameEnd)}}`
      }
      else {
        const trimmedInner = inner.trim()
        updatedDisplay = `display:{Name:"${escaped}"${trimmedInner ? `,${trimmedInner}` : ''}}`
      }
    }
    return `${trimmed.slice(0, displayStart)}${updatedDisplay}${trimmed.slice(displayEnd)}`
  }
  if (trimmed === '{}') return `{${displayEntry}}`
  return `${trimmed.slice(0, -1)},${displayEntry}}`
}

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
  key                : string
  blockId            : string
  tileCount          : number
  boxVoxels          : number
  wedgeAabbVoxels    : number
  totalDissolveVoxels: number
  blocks             : number
  piecesPerBlock     : number
}

interface EmitterBaseDef {
  block             : string
  color             : string | number
  name?             : string
  texture?          : string
  facing?           : number
  delay?            : number
  count?            : number
  ticker?           : number
  speed?            : [number, number, number]
  spread?           : number
  gravity?          : number
  lifetime?         : number
  lifetimeDeviation?: number
  startSize?        : number
  endSize?          : number
  sizeDeviation?    : number
  randomColor?      : boolean
  collision?        : boolean
}

export type EmitterDef
  = | (EmitterBaseDef & { at: [number, number, number], box?: [number, number, number, number, number, number] })
    | (EmitterBaseDef & { at?: [number, number, number], box: [number, number, number, number, number, number] })

export interface ItemHolderDef {
  item     : string
  meta?    : number
  count?   : number
  frame    : [number, number, number, number, number, number]
  box?     : [number, number, number, number, number, number]
  block?   : string
  facing?  : number | 'down' | 'up' | 'north' | 'south' | 'west' | 'east'
  topRight?: [number, number, number]
  name?    : string
}

export interface SoundClickDef {
  sound  : string
  volume?: number
  pitch? : number
}

export interface MessageClickDef {
  text            : string
  allowRightClick?: boolean
}

export interface OnClickDef {
  sound?  : string | SoundClickDef
  message?: string | MessageClickDef
}

export interface ChildOptions {
  name?   : string
  onClick?: OnClickDef
}

interface RegisteredChild {
  builder : LtBuilder
  name?   : string
  onClick?: OnClickDef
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

interface PlacedTile {
  ownerId: number
  owner  : string
  x0     : number
  y0     : number
  z0     : number
  x1     : number
  y1     : number
  z1     : number
}

interface InternalCompileResult {
  tilesSnbt      : string
  totalTiles     : number
  totalWedges    : number
  min            : [number, number, number]
  max            : [number, number, number]
  perBlockCounts : Record<string, number>
  materials      : MaterialVolumeReport[]
  rawChildrenSnbt: string[]
  placedTiles    : PlacedTile[]
}

function floorDiv(a: number, b: number): number {
  return Math.floor(a / b)
}

function formatStructureSnbt(
  name: string,
  onClick: OnClickDef | undefined,
  min: [number, number, number],
  max: [number, number, number],
  grid: number
): string {
  const escapedName = escapeSnbtString(name)
  if (!onClick || (onClick.sound === undefined && onClick.message === undefined)) {
    return `{blocks:[I;],name:"${escapedName}",id:"fixed"}`
  }
  if (onClick.sound !== undefined && onClick.message !== undefined) {
    throw new Error(`Structure "${name}" cannot have both onClick.sound and onClick.message on the same tile list; split one into a child`)
  }
  if (onClick.sound !== undefined) {
    const s = typeof onClick.sound === 'string' ? { sound: onClick.sound } : onClick.sound
    if (typeof s.sound !== 'string' || !s.sound.trim()) {
      throw new Error(`Structure "${name}": onClick.sound must be a non-empty string`)
    }
    const soundId = escapeSnbtString(s.sound)
    const vol = fmtFloat(s.volume ?? 1)
    const pitch = fmtFloat(s.pitch ?? 1)
    const cx = Math.max(1, Math.floor((min[0] + max[0]) / 2))
    const cy = Math.max(1, Math.floor((min[1] + max[1]) / 2))
    const cz = Math.max(1, Math.floor((min[2] + max[2]) / 2))
    return `{id:"advancedDoor",name:"${escapedName}",axisCenter:[I;${cx - 1},${cy - 1},${cz - 1},${cx + 1},${cy + 1},${cz + 1},${grid}],duration:1,interpolation:0,stayAnimated:0b,noClip:0b,sounds:0b,disableRightClick:0b,activateParent:0b,events:[{id:"sound-event",tick:0,activated:0b,sound:"${soundId}",volume:${vol},pitch:${pitch},opening:1b},{id:"sound-event",tick:0,activated:0b,sound:"${soundId}",volume:${vol},pitch:${pitch},opening:0b}],animation:{},state:{state:0,mode:"TOGGLE",delay:0}}`
  }
  const m = typeof onClick.message === 'string' ? { text: onClick.message } : onClick.message
  if (typeof m.text !== 'string' || !m.text.length) {
    throw new Error(`Structure "${name}": onClick.message must be a non-empty string`)
  }
  const text = escapeSnbtString(m.text)
  const right = m.allowRightClick ?? true ? '1b' : '0b'
  return `{id:"message",name:"${escapedName}",text:"${text}",right:${right}}`
}

function validateEmitterDef(def: EmitterDef, idx: number, width: number, height: number, length: number): [number, number, number, number, number, number] {
  const label = `Emitter #${idx}`
  const bounds: [number, number, number, number, number, number] = def.box
    ? [def.box[0], def.box[1], def.box[2], def.box[3], def.box[4], def.box[5]]
    : [def.at[0], def.at[1], def.at[2], def.at[0] + 1, def.at[1] + 1, def.at[2] + 1]
  for (const n of bounds) {
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      throw new TypeError(`${label}: coordinates must be integers, got ${JSON.stringify(bounds)}`)
    }
  }
  const [x0, y0, z0, x1, y1, z1] = bounds
  if (x0 < 0 || y0 < 0 || z0 < 0 || x1 > width || y1 > height || z1 > length) {
    throw new RangeError(`${label}: bounds (${x0},${y0},${z0})-(${x1},${y1},${z1}) outside canvas ${width}x${height}x${length}`)
  }
  if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
    throw new RangeError(`${label}: empty or inverted bounds (${x0},${y0},${z0})-(${x1},${y1},${z1})`)
  }
  if (typeof def.block !== 'string' || !def.block.trim()) {
    throw new Error(`${label}: block must be a non-empty palette key or block ID`)
  }
  if (def.color === undefined || (typeof def.color === 'string' && !def.color.trim())) {
    throw new Error(`${label}: color is required`)
  }
  return bounds
}

function buildEmitterChildSnbt(
  def: EmitterDef,
  idx: number,
  total: number,
  width: number,
  height: number,
  length: number,
  grid: number,
  resolveBlockId: (ref: string) => string,
  ownerPath: string,
  nextOwnerId: () => number
): InternalCompileResult {
  const [x0, y0, z0, x1, y1, z1] = validateEmitterDef(def, idx, width, height, length)
  const blockId = normalizeBlockId(resolveBlockId(def.block))
  const eb = new LtBuilder(width, height, length, grid, { e: blockId })
  eb.box('e', x0, y0, z0, x1, y1, z1)
  const nameRaw = def.name ?? `Emitter ${idx}`
  const compiled = eb.compileOwn(`${ownerPath}/emitter:${nameRaw}#${idx}`, nextOwnerId())
  if (compiled.totalTiles === 0) {
    throw new Error(`Emitter "${nameRaw}" produced 0 tiles`)
  }
  const name = escapeSnbtString(nameRaw)
  const delay = def.delay ?? 12
  const count = def.count ?? 1
  const ticker = def.ticker ?? (total > 0 ? Math.floor((idx * delay) / total) : 0)
  const [sx, sy, sz] = def.speed ?? [0, 0.018, 0]
  const spread = def.spread ?? 0.022
  const facing = def.facing ?? 1
  const colorInt = hexToArgbInt(def.color)
  const gravity = def.gravity ?? 0
  const lifetime = def.lifetime ?? 55
  const lifetimeDeviation = def.lifetimeDeviation ?? 15
  const startSize = def.startSize ?? 0.26
  const endSize = def.endSize ?? 0.04
  const sizeDeviation = def.sizeDeviation ?? 0.08
  const texture = escapeSnbtString(def.texture ?? 'star')
  const randomColor = def.randomColor ? '1b' : '0b'
  const collision = def.collision ? '1b' : '0b'
  const structSnbt = `{id:"particle_emitter",name:"${name}",facing:${facing},tickDelay:${delay},tickCount:${count},ticker:${ticker},speedX:${fmtFloat(sx)},speedY:${fmtFloat(sy)},speedZ:${fmtFloat(sz)},spread:${fmtFloat(spread)},settings:{gravity:${fmtFloat(gravity)},color:${colorInt},lifetime:${lifetime},lifetimeDeviation:${lifetimeDeviation},startSize:${fmtFloat(startSize)},endSize:${fmtFloat(endSize)},sizeDeviation:${fmtFloat(sizeDeviation)},texture:"${texture}",randomColor:${randomColor},collision:${collision}}}`
  return {
    ...compiled,
    rawChildrenSnbt: [`{tiles:${compiled.tilesSnbt},structure:${structSnbt}}`],
  }
}

function floatToRawIntBits(f: number): number {
  const buf = new ArrayBuffer(4)
  const view = new DataView(buf)
  view.setFloat32(0, f, false)
  return view.getInt32(0, false)
}

const FACING_ORDINAL: Record<string, number> = {
  down : 0,
  up   : 1,
  north: 2,
  south: 3,
  west : 4,
  east : 5,
}

function buildItemHolderChildSnbt(
  def: ItemHolderDef,
  idx: number,
  width: number,
  height: number,
  length: number,
  grid: number,
  resolveBlockId: (ref: string) => string,
  ownerPath: string,
  nextOwnerId: () => number
): InternalCompileResult {
  const label = `ItemHolder #${idx}`
  const f = def.frame
  if (!Array.isArray(f) || f.length !== 6) {
    throw new TypeError(`${label}: frame must be [x0,y0,z0,x1,y1,z1]`)
  }
  for (const n of f) {
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      throw new TypeError(`${label}: frame coordinates must be integers, got ${JSON.stringify(f)}`)
    }
  }
  const [fx0, fy0, fz0, fx1, fy1, fz1] = f
  if (fx0 < 0 || fy0 < 0 || fz0 < 0 || fx1 > width || fy1 > height || fz1 > length || fx0 >= fx1 || fy0 >= fy1 || fz0 >= fz1) {
    throw new RangeError(`${label}: frame bounds (${fx0},${fy0},${fz0})-(${fx1},${fy1},${fz1}) invalid for canvas ${width}x${height}x${length}`)
  }
  const tb = def.box ?? [fx0, fy0, fz0, fx0 + 1, fy0 + 1, fz0 + 1]
  if (!Array.isArray(tb) || tb.length !== 6) {
    throw new TypeError(`${label}: box must be [x0,y0,z0,x1,y1,z1]`)
  }
  for (const n of tb) {
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      throw new TypeError(`${label}: box coordinates must be integers, got ${JSON.stringify(tb)}`)
    }
  }
  const [bx0, by0, bz0, bx1, by1, bz1] = tb
  if (bx0 < 0 || by0 < 0 || bz0 < 0 || bx1 > width || by1 > height || bz1 > length || bx0 >= bx1 || by0 >= by1 || bz0 >= bz1) {
    throw new RangeError(`${label}: box bounds (${bx0},${by0},${bz0})-(${bx1},${by1},${bz1}) invalid for canvas ${width}x${height}x${length}`)
  }
  if (typeof def.item !== 'string' || !def.item.includes(':')) {
    throw new Error(`${label}: item must be a valid "modid:name" ID`)
  }
  const blockId = normalizeBlockId(def.block ? resolveBlockId(def.block) : 'minecraft:iron_block')
  const hb = new LtBuilder(width, height, length, grid, { h: blockId })
  hb.box('h', bx0, by0, bz0, bx1, by1, bz1)
  const nameRaw = def.name ?? `Item Holder ${idx}`
  const compiled = hb.compileOwn(`${ownerPath}/item_holder:${nameRaw}#${idx}`, nextOwnerId())
  if (compiled.totalTiles === 0) {
    throw new Error(`ItemHolder "${nameRaw}" produced 0 tiles`)
  }
  const facingOrd = typeof def.facing === 'number'
    ? def.facing
    : FACING_ORDINAL[(def.facing ?? 'south').toLowerCase()]
  if (facingOrd === undefined || !Number.isInteger(facingOrd) || facingOrd < 0 || facingOrd > 5) {
    throw new RangeError(`${label}: invalid facing ${JSON.stringify(def.facing)}`)
  }
  const tr = def.topRight ?? [1, 1, 0]
  if (!Array.isArray(tr) || tr.length !== 3 || tr.some(n => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new TypeError(`${label}: topRight must be [x,y,z] finite numbers`)
  }
  const count = def.count ?? 1
  const meta = def.meta ?? 0
  if (!Number.isInteger(count) || count < 1 || count > 127) {
    throw new RangeError(`${label}: count must be integer in 1..127, got ${count}`)
  }
  if (!Number.isInteger(meta) || meta < 0 || meta > 32767) {
    throw new RangeError(`${label}: meta must be integer in 0..32767, got ${meta}`)
  }
  const itemId = escapeSnbtString(def.item)
  const structSnbt = `{id:"item_holder",name:"${escapeSnbtString(nameRaw)}",frame:[I;${fx0},${fy0},${fz0},${fx1},${fy1},${fz1},${grid}],facing:${facingOrd},topRight:[I;${floatToRawIntBits(tr[0])},${floatToRawIntBits(tr[1])},${floatToRawIntBits(tr[2])}],stack:{id:"${itemId}",Count:${count}b,Damage:${meta}s}}`
  return {
    ...compiled,
    rawChildrenSnbt: [`{tiles:${compiled.tilesSnbt},structure:${structSnbt}}`],
  }
}

/**
 * Multi-block LittleTiles offline builder (supports 1x1x1, 1x2x1, etc. at any valid grid).
 * Accepts both string material keys (`{ metal: 'tconevo:metal_block:1' }`) and legacy numeric keys.
 * Greedy-meshes strictly inside each `grid x grid x grid` block cell so zero boxes ever
 * cross a 1x1x1 block boundary, and supports symmetry (`mirrorX`, `rot4`), children, emitters, and `onClick`.
 */
export class LtBuilder {
  readonly width              : number
  readonly height             : number
  readonly length             : number
  readonly grid               : number
  readonly voxels             : Int32Array
  readonly wedges             : WedgeDef[] = []
  readonly transformables     : TransformableDef[] = []
  readonly palette            : Map<number, string>
  readonly keyToMat           : Map<string, number>
  readonly matToKey           : Map<number, string>
  private readonly children   : RegisteredChild[] = []
  private readonly emitters   : EmitterDef[] = []
  private readonly itemHolders: ItemHolderDef[] = []
  private rootOnClick?        : OnClickDef

  constructor(width: number, height: number, length: number, grid: number, palette: Record<string, string>) {
    if (!VALID_GRIDS.has(grid)) {
      throw new Error(`Invalid LittleTiles grid: ${grid}`)
    }
    this.width = width
    this.height = height
    this.length = length
    this.grid = grid
    this.voxels = new Int32Array(width * height * length)
    this.palette = new Map()
    this.keyToMat = new Map()
    this.matToKey = new Map()

    const entries = Object.entries(palette)
    let nextId = 1
    // First pass: preserve explicit positive integer keys (backward compat with numeric palettes).
    for (const [k, v] of entries) {
      if (/^[1-9]\d*$/.test(k)) {
        const m = Number.parseInt(k, 10)
        this.palette.set(m, normalizeBlockId(v))
        this.keyToMat.set(k, m)
        this.matToKey.set(m, k)
        if (m >= nextId) nextId = m + 1
      }
    }
    // Second pass: assign sequential IDs for named string keys.
    for (const [k, v] of entries) {
      if (/^[1-9]\d*$/.test(k)) continue
      while (this.palette.has(nextId)) nextId++
      const m = nextId++
      this.palette.set(m, normalizeBlockId(v))
      this.keyToMat.set(k, m)
      this.matToKey.set(m, k)
    }
  }

  resolveMat(mat: MatKey): number {
    if (typeof mat === 'number') {
      if (!this.palette.has(mat)) {
        throw new Error(`Unknown material ID ${mat}`)
      }
      return mat
    }
    const id = this.keyToMat.get(mat)
    if (id === undefined) {
      throw new Error(`Unknown material key "${mat}" (available: ${[...this.keyToMat.keys()].join(', ')})`)
    }
    return id
  }

  private resolveBlockId(ref: string): string {
    const matId = this.keyToMat.get(ref)
    if (matId !== undefined) return this.palette.get(matId)!
    if (!ref.includes(':')) {
      throw new Error(`Unknown palette key or invalid block ID "${ref}" (expected key in [${[...this.keyToMat.keys()].join(', ')}] or "modid:name[:meta]")`)
    }
    return normalizeBlockId(ref)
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

  set(x: number, y: number, z: number, mat: MatKey): void {
    if (!this.inBounds(x, y, z)) return
    this.voxels[this.idx(x, y, z)] = this.resolveMat(mat)
  }

  /**
   * Unified box/wedge primitive. Omit `slice` for an axis-aligned filled box;
   * pass a slice name (e.g. `"up_front"`) or numeric ID (`24..35`) for a sloped wedge.
   */
  box(
    mat: MatKey,
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    slice?: SliceRef
  ): this {
    if (slice !== undefined) {
      this.addWedge(mat, x0, y0, z0, x1, y1, z1, slice)
    }
    else {
      this.fillBox(x0, y0, z0, x1, y1, z1, mat)
    }
    return this
  }

  clear(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): this {
    this.clearBox(x0, y0, z0, x1, y1, z1)
    return this
  }

  fillBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, mat: MatKey): void {
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) return
    if (x0 < 0 || y0 < 0 || z0 < 0 || x1 > this.width || y1 > this.height || z1 > this.length) {
      throw new RangeError(
        `Box (${x0},${y0},${z0})-(${x1},${y1},${z1}) out of canvas bounds (${this.width}x${this.height}x${this.length})`
      )
    }
    const m = this.resolveMat(mat)
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) {
          this.voxels[this.idx(x, y, z)] = m
        }
      }
    }
  }

  clearBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    const sx0 = Math.max(0, x0)
    const sy0 = Math.max(0, y0)
    const sz0 = Math.max(0, z0)
    const sx1 = Math.min(this.width, x1)
    const sy1 = Math.min(this.height, y1)
    const sz1 = Math.min(this.length, z1)
    for (let y = sy0; y < sy1; y++) {
      for (let z = sz0; z < sz1; z++) {
        for (let x = sx0; x < sx1; x++) {
          this.voxels[this.idx(x, y, z)] = 0
        }
      }
    }
  }

  /** Draw a centered chamfered octagon slab (`k` = corner cut size). */
  oct(mat: MatKey, cx: number, cz: number, size: number, k: number, y0: number, y1: number): this {
    this.fillOctLayer(cx, cz, size, k, y0, y1, mat)
    return this
  }

  /** Draw a chamfered octagonal ring with an optional inner core fill. */
  octRing(
    outerMat: MatKey,
    outerSize: number,
    outerK: number,
    innerSize: number,
    innerK: number,
    y0: number,
    y1: number,
    coreMat?: MatKey,
    cx = this.width / 2,
    cz = this.length / 2
  ): this {
    if ((innerSize & 1) !== 0) {
      throw new Error(`octRing requires an even innerSize, got ${innerSize}`)
    }
    this.fillOctLayer(cx, cz, outerSize, outerK, y0, y1, outerMat)
    if (coreMat !== undefined) {
      this.fillOctLayer(cx, cz, innerSize, innerK, y0, y1, coreMat)
    }
    else {
      const half = innerSize >> 1
      const x0 = cx - half
      const x1 = cx + half
      const z0 = cz - half
      const z1 = cz + half
      this.clearBox(x0, y0, z0 + innerK, x1, y1, z1 - innerK)
      if (innerK > 0) {
        this.clearBox(x0 + innerK, y0, z0, x1 - innerK, y1, z0 + innerK)
        this.clearBox(x0 + innerK, y0, z1 - innerK, x1 - innerK, y1, z1)
      }
    }
    return this
  }

  fillOctLayer(cx: number, cz: number, size: number, k: number, y0: number, y1: number, mat: MatKey): void {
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
  addWedge(mat: MatKey, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, slice: SliceRef): void {
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) return
    const m = this.resolveMat(mat)
    const sliceId = parseSliceId(slice)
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
    this.wedges.push({ mat: m, x0, y0, z0, x1, y1, z1, sliceId })
  }

  /** Adds a LittleTransformableBox shape strictly inside a single 1x1x1 block cell. */
  addTransformable(spec: TransformableShapeSpec<MatKey>): this {
    const m = this.resolveMat(spec.mat)
    const compiled = compileShapeSpec(spec)
    const [x0, y0, z0, x1, y1, z1] = compiled.box
    if (x0 < 0 || y0 < 0 || z0 < 0 || x1 > this.width || y1 > this.height || z1 > this.length) {
      throw new RangeError(
        `Shape ${spec.type} (${x0},${y0},${z0})-(${x1},${y1},${z1}) out of canvas bounds (${this.width}x${this.height}x${this.length})`
      )
    }
    const g = this.grid
    if (
      floorDiv(x0, g) !== floorDiv(x1 - 1, g)
      || floorDiv(y0, g) !== floorDiv(y1 - 1, g)
      || floorDiv(z0, g) !== floorDiv(z1 - 1, g)
    ) {
      throw new Error(`Shape ${spec.type} (${x0},${y0},${z0})-(${x1},${y1},${z1}) crosses a 1x1x1 block boundary at grid=${g}`)
    }
    this.transformables.push({
      mat    : m,
      x0,
      y0,
      z0,
      x1,
      y1,
      z1,
      corners: compiled.corners,
      flipped: compiled.flipped,
      bBox   : compiled.bBox,
      label  : spec.type,
    })
    return this
  }

  innerCorner(mat: MatKey, box: Box6, corner: CornerName, facing: FacingName, second?: boolean): this {
    return this.addTransformable({ type: 'inner_corner', mat, box, corner, facing, ...second !== undefined ? { second } : {} })
  }

  outerCorner(mat: MatKey, box: Box6, corner: CornerName, facing: FacingName, second?: boolean): this {
    return this.addTransformable({ type: 'outer_corner', mat, box, corner, facing, ...second !== undefined ? { second } : {} })
  }

  pillar(mat: MatKey, from: Box6, to: Box6, axis?: AxisName): this {
    return this.addTransformable({ type: 'pillar', mat, from, to, ...axis !== undefined ? { axis } : {} })
  }

  wall(mat: MatKey, direction: AxisName, from: Box6, to: Box6): this {
    return this.addTransformable({ type: 'wall', mat, direction, from, to })
  }

  pyramid(mat: MatKey, box: Box6, facing: FacingName, inset?: number | [number, number]): this {
    return this.addTransformable({ type: 'pyramid', mat, box, facing, ...inset !== undefined ? { inset } : {} })
  }

  transformable(mat: MatKey, box: Box6, corners: Partial<Record<CornerName, Vec3>>, flipped?: FacingName[]): this {
    return this.addTransformable({ type: 'transformable', mat, box, corners, ...flipped !== undefined ? { flipped } : {} })
  }

  /** Place each box/wedge/shape and its X-mirror across `axisX` (defaults to `width / 2`). */
  mirrorX(items: (BoxTuple | TransformableShapeSpec<MatKey>)[], axisX = this.width / 2): this {
    for (const item of items) {
      if (isShapeSpec(item)) {
        const m = this.resolveMat(item.mat)
        const c0 = compileShapeSpec(item)
        this.addTransformable({ ...item, mat: m })
        const mirrored = mirrorShapeSpecX({ ...item, mat: m }, axisX)
        const c1 = compileShapeSpec(mirrored)
        if (c0.bBox.join(',') !== c1.bBox.join(',')) {
          this.addTransformable(mirrored)
        }
        continue
      }
      const [mat, x0, y0, z0, x1, y1, z1, slice] = item
      const m = this.resolveMat(mat)
      const [mx0, my0, mz0, mx1, my1, mz1] = mirrorBoxX(x0, y0, z0, x1, y1, z1, axisX)
      if (slice !== undefined) {
        const s0 = parseSliceId(slice)
        const s1 = mirrorSliceX(s0)
        this.addWedge(m, x0, y0, z0, x1, y1, z1, s0)
        if (mx0 !== x0 || my0 !== y0 || mz0 !== z0 || mx1 !== x1 || my1 !== y1 || mz1 !== z1 || s1 !== s0) {
          this.addWedge(m, mx0, my0, mz0, mx1, my1, mz1, s1)
        }
      }
      else {
        this.fillBox(x0, y0, z0, x1, y1, z1, m)
        this.fillBox(mx0, my0, mz0, mx1, my1, mz1, m)
      }
    }
    return this
  }

  /** Place each box/wedge/shape at 0°, 90°, 180°, and 270° around `(cx, cz)` (defaults to canvas center). */
  rot4(items: (BoxTuple | TransformableShapeSpec<MatKey>)[], cx = this.width / 2, cz = this.length / 2): this {
    for (const item of items) {
      if (isShapeSpec(item)) {
        const m = this.resolveMat(item.mat)
        const seen = new Set<string>()
        for (let step = 0; step < 4; step++) {
          const rot = rotateShapeSpecY({ ...item, mat: m }, cx, cz, step)
          const sig = compileShapeSpec(rot).bBox.join(',')
          if (seen.has(sig)) continue
          seen.add(sig)
          this.addTransformable(rot)
        }
        continue
      }
      const [mat, x0, y0, z0, x1, y1, z1, slice] = item
      const m = this.resolveMat(mat)
      if (slice !== undefined) {
        const baseSlice = parseSliceId(slice)
        const seen = new Set<string>()
        for (let step = 0; step < 4; step++) {
          const [rx0, ry0, rz0, rx1, ry1, rz1] = rotateBoxY(x0, y0, z0, x1, y1, z1, cx, cz, step)
          const rs = rotateSliceY(baseSlice, step)
          const sig = `${rx0},${ry0},${rz0},${rx1},${ry1},${rz1},${rs}`
          if (seen.has(sig)) continue
          seen.add(sig)
          this.addWedge(m, rx0, ry0, rz0, rx1, ry1, rz1, rs)
        }
      }
      else {
        for (let step = 0; step < 4; step++) {
          const [rx0, ry0, rz0, rx1, ry1, rz1] = rotateBoxY(x0, y0, z0, x1, y1, z1, cx, cz, step)
          this.fillBox(rx0, ry0, rz0, rx1, ry1, rz1, m)
        }
      }
    }
    return this
  }

  /** Add a particle emitter child structure (color accepts `#RRGGBB`, `#AARRGGBB`, or signed int32). */
  addEmitter(def: EmitterDef): this {
    this.emitters.push(def)
    return this
  }

  /** Add a LittleItemHolder child structure displaying an ItemStack inside `frame`. */
  addItemHolder(def: ItemHolderDef): this {
    this.itemHolders.push(def)
    return this
  }

  /** Configure click interaction (`sound` via static `advancedDoor` or `message` via `id:"message"`). */
  setOnClick(onClick: OnClickDef): this {
    this.rootOnClick = onClick
    return this
  }

  /** Attach a child `LtBuilder` structure (optionally with its own name and `onClick` handler). */
  addChild(child: LtBuilder, opts?: ChildOptions): this {
    if (child.grid !== this.grid) {
      throw new Error(`Child grid ${child.grid} does not match parent grid ${this.grid}`)
    }
    this.children.push({ builder: child, name: opts?.name, onClick: opts?.onClick })
    return this
  }

  countVoxels(mat: MatKey): number {
    const m = this.resolveMat(mat)
    let n = 0
    for (let i = 0; i < this.voxels.length; i++) {
      if (this.voxels[i] === m) n++
    }
    return n
  }

  countWedges(mat: MatKey): number {
    const m = this.resolveMat(mat)
    let n = 0
    for (const w of this.wedges) {
      if (w.mat === m) n++
    }
    return n
  }

  /** Returns voxel count, wedge count, and dissolve total for a material key or blockId across this builder + children + emitters. */
  materialVolume(ref: string): { blockId: string, voxels: number, wedgeCount: number, wedgeAabbVoxels: number, totalVoxels: number } {
    const normTarget = this.keyToMat.has(ref) ? this.palette.get(this.keyToMat.get(ref)!)! : normalizeBlockId(ref)
    let voxels = 0
    let wedgeCount = 0
    let wedgeAabbVoxels = 0
    const visit = (b: LtBuilder) => {
      for (const [m, id] of b.palette.entries()) {
        if (id !== normTarget) continue
        for (let i = 0; i < b.voxels.length; i++) {
          if (b.voxels[i] === m) voxels++
        }
        for (const w of b.wedges) {
          if (w.mat === m) {
            wedgeCount++
            wedgeAabbVoxels += (w.x1 - w.x0) * (w.y1 - w.y0) * (w.z1 - w.z0)
          }
        }
        for (const tr of b.transformables) {
          if (tr.mat === m) {
            wedgeCount++
            wedgeAabbVoxels += (tr.x1 - tr.x0) * (tr.y1 - tr.y0) * (tr.z1 - tr.z0)
          }
        }
      }
      for (const e of b.emitters) {
        const ebId = b.resolveBlockId(e.block)
        if (ebId !== normTarget) continue
        const bounds = e.box ?? [e.at[0], e.at[1], e.at[2], e.at[0] + 1, e.at[1] + 1, e.at[2] + 1]
        voxels += (bounds[3] - bounds[0]) * (bounds[4] - bounds[1]) * (bounds[5] - bounds[2])
      }
      for (const ih of b.itemHolders) {
        const hbId = normalizeBlockId(ih.block ? b.resolveBlockId(ih.block) : 'minecraft:iron_block')
        if (hbId !== normTarget) continue
        const f = ih.frame
        const bounds = ih.box ?? [f[0], f[1], f[2], f[0] + 1, f[1] + 1, f[2] + 1]
        voxels += (bounds[3] - bounds[0]) * (bounds[4] - bounds[1]) * (bounds[5] - bounds[2])
      }
      for (const c of b.children) visit(c.builder)
    }
    visit(this)
    return {
      blockId    : normTarget,
      voxels,
      wedgeCount,
      wedgeAabbVoxels,
      totalVoxels: voxels + wedgeAabbVoxels,
    }
  }

  assertMaterialVolumeRange(ref: string, minVoxels: number, maxExclusiveVoxels: number, allowWedges = false): number {
    const info = this.materialVolume(ref)
    if (info.voxels === 0 && info.wedgeCount === 0) {
      const hasInPalette = this.hasBlockInTree(info.blockId)
      if (!hasInPalette) throw new Error(`Material ${info.blockId} not found in palette`)
    }
    if (!allowWedges && info.wedgeCount > 0) {
      throw new Error(`Material ${ref} has ${info.wedgeCount} sloped wedges (forbidden for exact dissolve accounting)`)
    }
    if (info.totalVoxels < minVoxels || info.totalVoxels >= maxExclusiveVoxels) {
      throw new Error(`Material ${ref} volume ${info.totalVoxels} outside [${minVoxels}, ${maxExclusiveVoxels})`)
    }
    return info.totalVoxels
  }

  private hasBlockInTree(normBlockId: string): boolean {
    for (const id of this.palette.values()) {
      if (id === normBlockId) return true
    }
    for (const c of this.children) {
      if (c.builder.hasBlockInTree(normBlockId)) return true
    }
    return false
  }

  /**
   * Assert every voxel and wedge starting at layer `y` rests on solid voxels (or full-top inverted wedges)
   * on layer `y - 1` across the combined tree (root + non-emitter children).
   */
  assertLayerSupported(y: number, allowedSupportMats?: Set<number> | MatKey[]): void {
    if (y <= 0) return
    const trees: LtBuilder[] = []
    const collect = (b: LtBuilder) => {
      trees.push(b)
      for (const c of b.children) collect(c.builder)
    }
    collect(this)

    let allowedIds: Set<number> | null = null
    let allowedBlockIds: Set<string> | null = null
    if (allowedSupportMats instanceof Set) {
      allowedIds = allowedSupportMats
    }
    else if (Array.isArray(allowedSupportMats)) {
      allowedBlockIds = new Set(allowedSupportMats.map(m => typeof m === 'number' ? this.palette.get(m) ?? '' : this.resolveBlockId(m)))
    }

    const isAllowed = (b: LtBuilder, m: number): boolean => {
      if (m <= 0) return false
      if (allowedIds) return b === this && allowedIds.has(m)
      if (allowedBlockIds) return allowedBlockIds.has(b.palette.get(m) ?? '')
      return true
    }

    const maxW = Math.max(...trees.map(t => t.width))
    const maxL = Math.max(...trees.map(t => t.length))
    const wedgeSupport = new Uint8Array(maxW * maxL)
    const extraBoxes: { b: LtBuilder, blockId: string, bounds: Box6, label: string }[] = []
    for (const t of trees) {
      for (const w of t.wedges) {
        if (w.y0 <= y - 1 && w.y1 >= y && isAllowed(t, w.mat)) {
          if (!FULL_TOP_WEDGES.has(w.sliceId)) continue
          for (let z = w.z0; z < w.z1; z++) {
            for (let x = w.x0; x < w.x1; x++) wedgeSupport[x + maxW * z] = 1
          }
        }
      }
      for (const tr of t.transformables) {
        if (tr.y1 === y && isAllowed(t, tr.mat) && isTransformableTopFlat(tr)) {
          for (let z = tr.z0; z < tr.z1; z++) {
            for (let x = tr.x0; x < tr.x1; x++) wedgeSupport[x + maxW * z] = 1
          }
        }
      }
      for (const e of t.emitters) {
        const bounds: Box6 = e.box ?? [e.at[0], e.at[1], e.at[2], e.at[0] + 1, e.at[1] + 1, e.at[2] + 1]
        const blockId = t.resolveBlockId(e.block)
        extraBoxes.push({ b: t, blockId, bounds, label: `emitter "${e.name ?? e.block}"` })
      }
      for (const ih of t.itemHolders) {
        const f = ih.frame
        const bounds: Box6 = ih.box ?? [f[0], f[1], f[2], f[0] + 1, f[1] + 1, f[2] + 1]
        const blockId = normalizeBlockId(ih.block ? t.resolveBlockId(ih.block) : 'minecraft:iron_block')
        extraBoxes.push({ b: t, blockId, bounds, label: `item_holder "${ih.name ?? ih.item}"` })
      }
    }

    const isAllowedBlockId = (blockId: string): boolean => {
      if (allowedBlockIds) return allowedBlockIds.has(blockId)
      if (allowedIds) {
        for (const id of allowedIds) {
          if (this.palette.get(id) === blockId) return true
        }
        return false
      }
      return true
    }

    for (const ex of extraBoxes) {
      if (ex.bounds[1] <= y - 1 && ex.bounds[4] >= y && isAllowedBlockId(ex.blockId)) {
        for (let z = ex.bounds[2]; z < ex.bounds[5]; z++) {
          for (let x = ex.bounds[0]; x < ex.bounds[3]; x++) wedgeSupport[x + maxW * z] = 1
        }
      }
    }

    const hasSolidBelow = (x: number, z: number): boolean => {
      if (wedgeSupport[x + maxW * z] === 1) return true
      for (const t of trees) {
        const m = t.get(x, y - 1, z)
        if (isAllowed(t, m)) return true
      }
      return false
    }

    const describeBelow = (x: number, z: number): string => {
      for (const t of trees) {
        const m = t.get(x, y - 1, z)
        if (m > 0) return t.palette.get(m) ?? String(m)
      }
      return 'empty'
    }

    for (const t of trees) {
      for (let z = 0; z < t.length; z++) {
        for (let x = 0; x < t.width; x++) {
          if (t.get(x, y, z) === 0) continue
          if (!hasSolidBelow(x, z)) {
            throw new Error(`Unsupported voxel at (${x},${y},${z}) — below on layer ${y - 1} is ${describeBelow(x, z)}`)
          }
        }
      }
      for (let i = 0; i < t.wedges.length; i++) {
        const w = t.wedges[i]
        if (w.y0 !== y) continue
        if (FULL_BOTTOM_WEDGES.has(w.sliceId)) {
          for (let z = w.z0; z < w.z1; z++) {
            for (let x = w.x0; x < w.x1; x++) {
              if (!hasSolidBelow(x, z)) {
                throw new Error(`Unsupported upright wedge #${i} cell at (${x},${y},${z}) — missing support on layer ${y - 1}`)
              }
            }
          }
        }
        else {
          let anySupport = false
          for (let z = w.z0; z < w.z1 && !anySupport; z++) {
            for (let x = w.x0; x < w.x1; x++) {
              if (hasSolidBelow(x, z)) {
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
      for (let i = 0; i < t.transformables.length; i++) {
        const tr = t.transformables[i]
        if (tr.y0 !== y) continue
        const fp = transformableBottomFootprint(tr)
        if (!fp) {
          throw new Error(`Floating shape ${tr.label} #${i} (${tr.x0},${tr.y0},${tr.z0})-(${tr.x1},${tr.y1},${tr.z1}) has no bottom contact at y=${y}`)
        }
        const xStart = fp.maxX > fp.minX ? fp.minX : Math.min(fp.minX, tr.x1 - 1)
        const xEnd = fp.maxX > fp.minX ? fp.maxX : xStart + 1
        const zStart = fp.maxZ > fp.minZ ? fp.minZ : Math.min(fp.minZ, tr.z1 - 1)
        const zEnd = fp.maxZ > fp.minZ ? fp.maxZ : zStart + 1
        let anySupport = false
        for (let z = zStart; z < zEnd && !anySupport; z++) {
          for (let x = xStart; x < xEnd; x++) {
            if (hasSolidBelow(x, z)) {
              anySupport = true
              break
            }
          }
        }
        if (!anySupport) {
          throw new Error(`Floating shape ${tr.label} #${i} (${tr.x0},${tr.y0},${tr.z0})-(${tr.x1},${tr.y1},${tr.z1}) has no support on layer ${y - 1}`)
        }
      }
    }
    for (const ex of extraBoxes) {
      if (ex.bounds[1] !== y) continue
      let anySupport = false
      for (let z = ex.bounds[2]; z < ex.bounds[5] && !anySupport; z++) {
        for (let x = ex.bounds[0]; x < ex.bounds[3]; x++) {
          if (hasSolidBelow(x, z)) {
            anySupport = true
            break
          }
        }
      }
      if (!anySupport) {
        throw new Error(`Floating ${ex.label} (${ex.bounds.join(',')}) has no support on layer ${y - 1}`)
      }
    }
  }

  validateShapes(): void {
    for (let i = 0; i < this.transformables.length; i++) {
      const a = this.transformables[i]
      if (!this.palette.has(a.mat)) {
        throw new Error(`Shape ${a.label} #${i} references unknown material ${a.mat}`)
      }
      for (let y = a.y0; y < a.y1; y++) {
        for (let z = a.z0; z < a.z1; z++) {
          for (let x = a.x0; x < a.x1; x++) {
            if (this.get(x, y, z) !== 0) {
              throw new Error(`Shape ${a.label} #${i} (${a.x0},${a.y0},${a.z0})-(${a.x1},${a.y1},${a.z1}) overlaps voxel at (${x},${y},${z})`)
            }
          }
        }
      }
      for (let j = 0; j < this.wedges.length; j++) {
        const w = this.wedges[j]
        if (a.x0 < w.x1 && a.x1 > w.x0 && a.y0 < w.y1 && a.y1 > w.y0 && a.z0 < w.z1 && a.z1 > w.z0) {
          throw new Error(`Shape ${a.label} #${i} overlaps wedge #${j}`)
        }
      }
      for (let j = i + 1; j < this.transformables.length; j++) {
        const b = this.transformables[j]
        if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0 && a.z0 < b.z1 && a.z1 > b.z0) {
          throw new Error(`Shape ${a.label} #${i} overlaps shape ${b.label} #${j}`)
        }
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

  private compileOwn(owner: string, ownerId: number): InternalCompileResult {
    this.validateWedges()
    this.validateShapes()

    const g = this.grid
    const bxCount = Math.ceil(this.width / g)
    const byCount = Math.ceil(this.height / g)
    const bzCount = Math.ceil(this.length / g)

    const byMat = new Map<number, number[][]>()
    const boxVoxelsByMat = new Map<number, number>()
    const wedgeAabbByMat = new Map<number, number>()
    const perBlockCounts: Record<string, number> = {}
    const placedTiles: PlacedTile[] = []
    const pushBox = (mat: number, arr: number[]) => {
      let list = byMat.get(mat)
      if (!list) {
        list = []
        byMat.set(mat, list)
      }
      list.push(arr)
      placedTiles.push({ ownerId, owner, x0: arr[0], y0: arr[1], z0: arr[2], x1: arr[3], y1: arr[4], z1: arr[5] })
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

    for (const tr of this.transformables) {
      const vol = (tr.x1 - tr.x0) * (tr.y1 - tr.y0) * (tr.z1 - tr.z0)
      wedgeAabbByMat.set(tr.mat, (wedgeAabbByMat.get(tr.mat) ?? 0) + vol)
      pushBox(tr.mat, tr.bBox)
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
        key           : this.matToKey.get(mat) ?? String(mat),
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

    if (totalTiles === 0) {
      minX = 0
      minY = 0
      minZ = 0
    }

    return {
      tilesSnbt      : `[${tileEntries.join(',')}]`,
      totalTiles,
      totalWedges    : this.wedges.length + this.transformables.length,
      min            : [minX, minY, minZ],
      max            : [maxX, maxY, maxZ],
      perBlockCounts,
      materials,
      rawChildrenSnbt: [],
      placedTiles,
    }
  }

  private compileTree(ownerPath: string, own: InternalCompileResult, nextOwnerId: () => number): InternalCompileResult {
    const perBlockCounts: Record<string, number> = { ...own.perBlockCounts }
    const placedTiles: PlacedTile[] = [...own.placedTiles]
    const matMap = new Map<string, MaterialVolumeReport>()
    const addMats = (list: MaterialVolumeReport[]) => {
      for (const m of list) {
        const prev = matMap.get(m.blockId)
        if (!prev) {
          matMap.set(m.blockId, { ...m })
        }
        else {
          prev.tileCount += m.tileCount
          prev.boxVoxels += m.boxVoxels
          prev.wedgeAabbVoxels += m.wedgeAabbVoxels
          prev.totalDissolveVoxels += m.totalDissolveVoxels
          prev.blocks = prev.totalDissolveVoxels / (this.grid * this.grid * this.grid)
          prev.piecesPerBlock = prev.blocks > 0 ? 1 / prev.blocks : 0
        }
      }
    }
    let min: [number, number, number] = [...own.min]
    let max: [number, number, number] = [...own.max]
    let hasBounds = own.totalTiles > 0
    const mergeBounds = (bMin: [number, number, number], bMax: [number, number, number]) => {
      if (!hasBounds) {
        min = [...bMin]
        max = [...bMax]
        hasBounds = true
      }
      else {
        min = [Math.min(min[0], bMin[0]), Math.min(min[1], bMin[1]), Math.min(min[2], bMin[2])]
        max = [Math.max(max[0], bMax[0]), Math.max(max[1], bMax[1]), Math.max(max[2], bMax[2])]
      }
    }

    addMats(own.materials)
    let totalTiles = own.totalTiles
    let totalWedges = own.totalWedges
    const rawChildrenSnbt: string[] = []

    const mergeCounts = (c: Record<string, number>) => {
      for (const [k, v] of Object.entries(c)) {
        perBlockCounts[k] = (perBlockCounts[k] ?? 0) + v
      }
    }

    for (let i = 0; i < this.children.length; i++) {
      const ch = this.children[i]
      const chName = ch.name ?? `${ownerPath} Child ${i}`
      const chPath = `${ownerPath}/${chName}#${i}`
      const chOwn = ch.builder.compileOwn(chPath, nextOwnerId())
      const cr = ch.builder.compileTree(chPath, chOwn, nextOwnerId)
      const effectiveOnClick = ch.onClick ?? ch.builder.rootOnClick
      if (effectiveOnClick && (effectiveOnClick.sound !== undefined || effectiveOnClick.message !== undefined)) {
        if (chOwn.totalTiles === 0) {
          throw new Error(`Child structure "${chName}" defines onClick but has no own tiles`)
        }
        if (effectiveOnClick.sound !== undefined && cr.rawChildrenSnbt.length > 0) {
          throw new Error(`Child structure "${chName}" cannot put onClick.sound alongside nested children/emitters`)
        }
      }
      if (cr.totalTiles > 0) mergeBounds(cr.min, cr.max)
      totalTiles += cr.totalTiles
      totalWedges += cr.totalWedges
      mergeCounts(cr.perBlockCounts)
      addMats(cr.materials)
      placedTiles.push(...cr.placedTiles)
      const chStruct = formatStructureSnbt(chName, effectiveOnClick, chOwn.min, chOwn.max, this.grid)
      const chChildrenPart = cr.rawChildrenSnbt.length > 0 ? `,children:[${cr.rawChildrenSnbt.join(',')}]` : ''
      rawChildrenSnbt.push(`{tiles:${cr.tilesSnbt}${chChildrenPart},structure:${chStruct}}`)
    }

    for (let i = 0; i < this.emitters.length; i++) {
      const er = buildEmitterChildSnbt(
        this.emitters[i],
        i,
        this.emitters.length,
        this.width,
        this.height,
        this.length,
        this.grid,
        ref => this.resolveBlockId(ref),
        ownerPath,
        nextOwnerId
      )
      if (er.totalTiles > 0) mergeBounds(er.min, er.max)
      totalTiles += er.totalTiles
      mergeCounts(er.perBlockCounts)
      addMats(er.materials)
      placedTiles.push(...er.placedTiles)
      rawChildrenSnbt.push(...er.rawChildrenSnbt)
    }

    for (let i = 0; i < this.itemHolders.length; i++) {
      const hr = buildItemHolderChildSnbt(
        this.itemHolders[i],
        i,
        this.width,
        this.height,
        this.length,
        this.grid,
        ref => this.resolveBlockId(ref),
        ownerPath,
        nextOwnerId
      )
      if (hr.totalTiles > 0) mergeBounds(hr.min, hr.max)
      totalTiles += hr.totalTiles
      mergeCounts(hr.perBlockCounts)
      addMats(hr.materials)
      placedTiles.push(...hr.placedTiles)
      rawChildrenSnbt.push(...hr.rawChildrenSnbt)
    }

    return {
      tilesSnbt: own.tilesSnbt,
      totalTiles,
      totalWedges,
      min,
      max,
      perBlockCounts,
      materials: [...matMap.values()],
      rawChildrenSnbt,
      placedTiles,
    }
  }

  private assertNoCrossTreeOverlaps(placed: PlacedTile[]): void {
    for (let i = 0; i < placed.length; i++) {
      const a = placed[i]
      for (let j = i + 1; j < placed.length; j++) {
        const b = placed[j]
        if (a.ownerId === b.ownerId) continue
        if (a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0 && a.z0 < b.z1 && a.z1 > b.z0) {
          throw new Error(
            `Cross-structure overlap between "${a.owner}" (${a.x0},${a.y0},${a.z0})-(${a.x1},${a.y1},${a.z1})`
            + ` and "${b.owner}" (${b.x0},${b.y0},${b.z0})-(${b.x1},${b.y1},${b.z1})`
          )
        }
      }
    }
  }

  build(name: string, outPath?: string): BuildSnbtResult {
    let ownerSeq = 1
    const nextOwnerId = () => ownerSeq++
    const own = this.compileOwn(name, nextOwnerId())
    const compiled = this.compileTree(name, own, nextOwnerId)
    this.assertNoCrossTreeOverlaps(compiled.placedTiles)
    const maxTilesPerBlock = Math.max(0, ...Object.values(compiled.perBlockCounts))
    if (maxTilesPerBlock > MAX_ALLOWED_DENSITY) {
      throw new Error(`Block tile count ${maxTilesPerBlock} exceeds survival maxAllowedDensity=${MAX_ALLOWED_DENSITY}`)
    }

    const tilesPart = compiled.tilesSnbt
    const childrenList = compiled.rawChildrenSnbt
    let rootStruct = formatStructureSnbt(name, undefined, compiled.min, compiled.max, this.grid)
    if (this.rootOnClick && (this.rootOnClick.sound !== undefined || this.rootOnClick.message !== undefined)) {
      if (own.totalTiles === 0) {
        throw new Error(`Structure "${name}" defines onClick but has no own tiles`)
      }
      if (this.rootOnClick.sound !== undefined && childrenList.length > 0) {
        throw new Error(
          `Structure "${name}" cannot put onClick.sound on root alongside children/emitters; `
          + `move the clickable part into a named child so root stays id:"fixed" with its own base tiles`
        )
      }
      rootStruct = formatStructureSnbt(name, this.rootOnClick, own.min, own.max, this.grid)
    }

    const childrenPart = childrenList.length > 0 ? `,children:[${childrenList.join(',')}]` : ''
    const min = compiled.min
    const size: [number, number, number] = [
      compiled.max[0] - compiled.min[0],
      compiled.max[1] - compiled.min[1],
      compiled.max[2] - compiled.min[2],
    ]
    const snbt = `{tiles:${tilesPart}${childrenPart},min:[I;${min[0]},${min[1]},${min[2]}],size:[I;${size[0]},${size[1]},${size[2]}],grid:${this.grid},count:${compiled.totalTiles},structure:${rootStruct}}`

    if (outPath) {
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, snbt, 'utf8')
    }

    return {
      snbt,
      totalTiles    : compiled.totalTiles,
      totalWedges   : compiled.totalWedges,
      min,
      size,
      maxTilesPerBlock,
      perBlockCounts: compiled.perBlockCounts,
      materials     : compiled.materials,
    }
  }
}
