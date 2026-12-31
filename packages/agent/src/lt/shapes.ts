export type CornerName = 'eun' | 'eus' | 'edn' | 'eds' | 'wun' | 'wus' | 'wdn' | 'wds'
export type FacingName = 'down' | 'up' | 'north' | 'south' | 'west' | 'east'
export type AxisName = 'x' | 'y' | 'z'
export type Box6 = [number, number, number, number, number, number]
export type Vec3 = [number, number, number]

/** CreativeCore `BoxCorner.values()` ordinal order (`0..7`). */
export const CORNER_ORDER: readonly CornerName[] = [
  'eun', // 0: +X, +Y, -Z
  'eus', // 1: +X, +Y, +Z
  'edn', // 2: +X, -Y, -Z
  'eds', // 3: +X, -Y, +Z
  'wun', // 4: -X, +Y, -Z
  'wus', // 5: -X, +Y, +Z
  'wdn', // 6: -X, -Y, -Z
  'wds', // 7: -X, -Y, +Z
] as const

export const CORNER_ORDINAL: Record<CornerName, number> = {
  eun: 0,
  eus: 1,
  edn: 2,
  eds: 3,
  wun: 4,
  wus: 5,
  wdn: 6,
  wds: 7,
}

/** Minecraft `EnumFacing.values()` ordinal order (`0..5`). */
export const FACING_ORDER: readonly FacingName[] = [
  'down',
  'up',
  'north',
  'south',
  'west',
  'east',
] as const

export const FACING_ORDINAL: Record<FacingName, number> = {
  down : 0,
  up   : 1,
  north: 2,
  south: 3,
  west : 4,
  east : 5,
}

/** CreativeCore `BoxFace.corners[0..3]` order (`getCornerInQuestion(false,false)=[2], (true,false)=[0]`). */
const BOX_FACE_CORNERS: Record<FacingName, readonly [CornerName, CornerName, CornerName, CornerName]> = {
  east : ['eus', 'eds', 'edn', 'eun'],
  west : ['wun', 'wdn', 'wds', 'wus'],
  up   : ['wun', 'wus', 'eus', 'eun'],
  down : ['wds', 'wdn', 'edn', 'eds'],
  south: ['wus', 'wds', 'eds', 'eus'],
  north: ['eun', 'edn', 'wdn', 'wun'],
}

const OPPOSITE_FACING: Record<FacingName, FacingName> = {
  down : 'up',
  up   : 'down',
  north: 'south',
  south: 'north',
  west : 'east',
  east : 'west',
}

const FACING_AXIS: Record<FacingName, AxisName> = {
  down : 'y',
  up   : 'y',
  north: 'z',
  south: 'z',
  west : 'x',
  east : 'x',
}

const AXIS_INDEX: Record<AxisName, 0 | 1 | 2> = { x: 0, y: 1, z: 2 }

const OTHER_AXES: Record<AxisName, readonly [AxisName, AxisName]> = {
  x: ['y', 'z'],
  y: ['x', 'z'],
  z: ['x', 'y'],
}

const CORNER_MIRROR_X: Record<CornerName, CornerName> = {
  eun: 'wun',
  eus: 'wus',
  edn: 'wdn',
  eds: 'wds',
  wun: 'eun',
  wus: 'eus',
  wdn: 'edn',
  wds: 'eds',
}

const FACING_MIRROR_X: Record<FacingName, FacingName> = {
  down : 'down',
  up   : 'up',
  north: 'north',
  south: 'south',
  east : 'west',
  west : 'east',
}

// Matches rotateBoxY(step=1): (dx, dz) -> (-dz, +dx) => E -> S -> W -> N -> E
const CORNER_ROT_Y_1: Record<CornerName, CornerName> = {
  eun: 'eus',
  eus: 'wus',
  wus: 'wun',
  wun: 'eun',
  edn: 'eds',
  eds: 'wds',
  wds: 'wdn',
  wdn: 'edn',
}

const FACING_ROT_Y_1: Record<FacingName, FacingName> = {
  up   : 'up',
  down : 'down',
  east : 'south',
  south: 'west',
  west : 'north',
  north: 'east',
}

function buildFlipInvertMap(
  mapFace: (f: FacingName) => FacingName,
  mapCorner: (c: CornerName) => CornerName
): Record<FacingName, boolean> {
  const out = {} as Record<FacingName, boolean>
  for (const src of FACING_ORDER) {
    const dst = mapFace(src)
    const sc = BOX_FACE_CORNERS[src]
    const dc = BOX_FACE_CORNERS[dst]
    const m0 = mapCorner(sc[0])
    const m2 = mapCorner(sc[2])
    const keeps = (m0 === dc[0] && m2 === dc[2]) || (m0 === dc[2] && m2 === dc[0])
    const flips = (m0 === dc[1] && m2 === dc[3]) || (m0 === dc[3] && m2 === dc[1])
    if (!keeps && !flips) {
      throw new Error(`Invalid face diagonal mapping ${src} -> ${dst}`)
    }
    out[src] = flips
  }
  return out
}

const MIRROR_X_FLIP_INVERT = buildFlipInvertMap(f => FACING_MIRROR_X[f], c => CORNER_MIRROR_X[c])
const ROT_Y_1_FLIP_INVERT = buildFlipInvertMap(f => FACING_ROT_Y_1[f], c => CORNER_ROT_Y_1[c])

export interface InnerCornerShapeSpec<M extends string | number = string> {
  type   : 'inner_corner'
  mat    : M
  box    : Box6
  corner : CornerName
  facing : FacingName
  second?: boolean
}

export interface OuterCornerShapeSpec<M extends string | number = string> {
  type   : 'outer_corner'
  mat    : M
  box    : Box6
  corner : CornerName
  facing : FacingName
  second?: boolean
}

export interface PillarShapeSpec<M extends string | number = string> {
  type : 'pillar'
  mat  : M
  from : Box6
  to   : Box6
  axis?: AxisName
}

export interface WallShapeSpec<M extends string | number = string> {
  type     : 'wall'
  mat      : M
  direction: AxisName
  from     : Box6
  to       : Box6
}

export interface PyramidShapeSpec<M extends string | number = string> {
  type  : 'pyramid'
  mat   : M
  box   : Box6
  facing: FacingName
  inset?: number | [number, number]
}

export interface RawTransformableShapeSpec<M extends string | number = string> {
  type    : 'transformable'
  mat     : M
  box     : Box6
  corners : Partial<Record<CornerName, Vec3>>
  flipped?: FacingName[]
}

export type TransformableShapeSpec<M extends string | number = string>
  = | InnerCornerShapeSpec<M>
    | OuterCornerShapeSpec<M>
    | PillarShapeSpec<M>
    | WallShapeSpec<M>
    | PyramidShapeSpec<M>
    | RawTransformableShapeSpec<M>

export interface CompiledTransformable {
  box    : Box6
  corners: Partial<Record<CornerName, Vec3>> // relative deltas [dx, dy, dz]
  flipped: FacingName[]
  bBox   : number[]
}

export interface TransformableDef {
  mat    : number
  x0     : number
  y0     : number
  z0     : number
  x1     : number
  y1     : number
  z1     : number
  corners: Partial<Record<CornerName, Vec3>>
  flipped: FacingName[]
  bBox   : number[]
  label  : string
}

export function isShapeSpec(entry: unknown): entry is TransformableShapeSpec<string | number> {
  return !!entry && typeof entry === 'object' && !Array.isArray(entry) && 'type' in entry
}

export function assertBox6(b: unknown, label: string): Box6 {
  if (!Array.isArray(b) || b.length !== 6) {
    throw new TypeError(`${label}: expected [x0,y0,z0,x1,y1,z1]`)
  }
  for (let i = 0; i < 6; i++) {
    if (typeof b[i] !== 'number' || !Number.isInteger(b[i])) {
      throw new TypeError(`${label}[${i}]: expected integer, got ${JSON.stringify(b[i])}`)
    }
  }
  const [x0, y0, z0, x1, y1, z1] = b as Box6
  if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
    throw new RangeError(`${label}: empty or inverted bounds ${JSON.stringify(b)}`)
  }
  return [x0, y0, z0, x1, y1, z1]
}

export function parseCornerName(raw: unknown, ctx = 'corner'): CornerName {
  if (typeof raw !== 'string') throw new TypeError(`${ctx}: expected corner string`)
  const k = raw.trim().toLowerCase() as CornerName
  if (!(k in CORNER_ORDINAL)) {
    throw new Error(`${ctx}: unknown corner "${raw}" (expected: ${CORNER_ORDER.join(', ')})`)
  }
  return k
}

export function parseFacingName(raw: unknown, ctx = 'facing'): FacingName {
  if (typeof raw !== 'string') throw new TypeError(`${ctx}: expected facing string`)
  const k = raw.trim().toLowerCase() as FacingName
  if (!(k in FACING_ORDINAL)) {
    throw new Error(`${ctx}: unknown facing "${raw}" (expected: ${FACING_ORDER.join(', ')})`)
  }
  return k
}

export function parseAxisName(raw: unknown, ctx = 'axis'): AxisName {
  if (typeof raw !== 'string') throw new TypeError(`${ctx}: expected "x", "y", or "z"`)
  const k = raw.trim().toLowerCase()
  if (k !== 'x' && k !== 'y' && k !== 'z') {
    throw new Error(`${ctx}: unknown axis "${raw}" (expected: x, y, z)`)
  }
  return k
}

export function cornerBaseCoord(box: Box6, corner: CornerName): Vec3 {
  return [
    corner[0] === 'e' ? box[3] : box[0],
    corner[1] === 'u' ? box[4] : box[1],
    corner[2] === 's' ? box[5] : box[2],
  ]
}

function cornerHasFacing(corner: CornerName, facing: FacingName): boolean {
  if (facing === 'east') return corner[0] === 'e'
  if (facing === 'west') return corner[0] === 'w'
  if (facing === 'up') return corner[1] === 'u'
  if (facing === 'down') return corner[1] === 'd'
  if (facing === 'south') return corner[2] === 's'
  return corner[2] === 'n'
}

function boxFaceCoord(box: Box6, facing: FacingName): number {
  switch (facing) {
    case 'west': return box[0]
    case 'down': return box[1]
    case 'north': return box[2]
    case 'east': return box[3]
    case 'up': return box[4]
    case 'south': return box[5]
  }
}

function flipCornerAxis(corner: CornerName, axis: AxisName): CornerName {
  const c = corner.split('') as [string, string, string]
  if (axis === 'x') c[0] = c[0] === 'e' ? 'w' : 'e'
  else if (axis === 'y') c[1] = c[1] === 'u' ? 'd' : 'u'
  else c[2] = c[2] === 's' ? 'n' : 's'
  return c.join('') as CornerName
}

function mirrorBox6X(box: Box6, axisX: number): Box6 {
  const mx0 = 2 * axisX - box[3]
  const mx1 = 2 * axisX - box[0]
  if (!Number.isInteger(mx0) || !Number.isInteger(mx1)) {
    throw new TypeError(`mirrorX axis ${axisX} produced non-integer coordinates`)
  }
  return [mx0, box[1], box[2], mx1, box[4], box[5]]
}

function rotateBox6Y(box: Box6, cx: number, cz: number, steps: number): Box6 {
  const k = ((steps % 4) + 4) % 4
  let [x0, y0, z0, x1, y1, z1] = box
  for (let i = 0; i < k; i++) {
    const nx0 = cx + cz - z1
    const nz0 = cz - cx + x0
    const nx1 = cx + cz - z0
    const nz1 = cz - cx + x1
    x0 = nx0
    z0 = nz0
    x1 = nx1
    z1 = nz1
  }
  if (!Number.isInteger(x0) || !Number.isInteger(z0) || !Number.isInteger(x1) || !Number.isInteger(z1)) {
    throw new TypeError(`rot4 center (${cx},${cz}) produced non-integer coordinates`)
  }
  return [x0, y0, z0, x1, y1, z1]
}

/**
 * Encode relative corner deltas and face flip flags into LittleTiles v1.5.87 `LittleTransformableBox` `int[]`.
 * Enforces tight AABB invariant (`base + delta ∈ [min, max]`) and throws if all deltas are zero.
 */
export function encodeTransformableBox(
  box: Box6,
  corners: Partial<Record<CornerName, Vec3>>,
  flipped: readonly FacingName[] = []
): number[] {
  const [x0, y0, z0, x1, y1, z1] = assertBox6(box, 'transformable.box')
  let indicator = 0x80000000 | 0
  for (const rawF of flipped) {
    const f = parseFacingName(rawF, 'transformable.flipped')
    indicator |= 1 << (24 + FACING_ORDINAL[f])
  }
  const shorts: number[] = []
  for (let ci = 0; ci < CORNER_ORDER.length; ci++) {
    const name = CORNER_ORDER[ci]
    const delta = corners[name]
    if (!delta) continue
    if (!Array.isArray(delta) || delta.length !== 3 || !delta.every(Number.isInteger)) {
      throw new TypeError(`transformable.corners.${name}: expected [dx,dy,dz] integers`)
    }
    const base = cornerBaseCoord(box, name)
    const tx = base[0] + delta[0]
    const ty = base[1] + delta[1]
    const tz = base[2] + delta[2]
    if (tx < x0 || tx > x1 || ty < y0 || ty > y1 || tz < z0 || tz > z1) {
      throw new RangeError(
        `transformable.corners.${name}: target (${tx},${ty},${tz}) outside box (${x0},${y0},${z0})-(${x1},${y1},${z1})`
      )
    }
    for (let axis = 0; axis < 3; axis++) {
      const d = delta[axis]
      if (d !== 0) {
        if (d < -32768 || d > 32767) {
          throw new RangeError(`transformable.corners.${name}[${axis}] delta ${d} out of int16 range`)
        }
        indicator |= 1 << (ci * 3 + axis)
        shorts.push(d)
      }
    }
  }
  if (shorts.length === 0) {
    throw new Error(`transformable box (${x0},${y0},${z0})-(${x1},${y1},${z1}) has no non-zero corner deltas`)
  }
  const packed: number[] = []
  for (let i = 0; i < shorts.length; i += 2) {
    const hi = shorts[i] & 0xFFFF
    const lo = (i + 1 < shorts.length ? shorts[i + 1] : 0) & 0xFFFF
    packed.push(((hi << 16) | lo) | 0)
  }
  return [x0, y0, z0, x1, y1, z1, indicator | 0, ...packed]
}

function setDeltaForTarget(
  box: Box6,
  corners: Partial<Record<CornerName, Vec3>>,
  corner: CornerName,
  axis: AxisName,
  targetCoord: number
): void {
  const base = cornerBaseCoord(box, corner)
  const ai = AXIS_INDEX[axis]
  const cur: Vec3 = corners[corner] ? [...corners[corner]] : [0, 0, 0]
  cur[ai] = targetCoord - base[ai]
  corners[corner] = cur
}

/** Compile any high-level `TransformableShapeSpec` to canonical relative corners + flip bits + `bBox`. */
export function compileShapeSpec<M extends string | number>(spec: TransformableShapeSpec<M>): CompiledTransformable {
  if (spec.type === 'inner_corner' || spec.type === 'outer_corner') {
    const box = assertBox6(spec.box, `${spec.type}.box`)
    const corner = parseCornerName(spec.corner, `${spec.type}.corner`)
    const rawFacing = parseFacingName(spec.facing, `${spec.type}.facing`)
    const facing = cornerHasFacing(corner, rawFacing) ? rawFacing : OPPOSITE_FACING[rawFacing]
    const axis = FACING_AXIS[facing]
    const oppCoord = boxFaceCoord(box, OPPOSITE_FACING[facing])
    const fc = BOX_FACE_CORNERS[facing]
    // Matches LittleShapeInnerCorner / OuterCorner: getCornerInQuestion(false,false)=[2], (true,false)=[0]
    let flip = fc[2] !== corner && fc[0] !== corner
    if (spec.second) flip = !flip

    const corners: Partial<Record<CornerName, Vec3>> = {}
    setDeltaForTarget(box, corners, corner, axis, oppCoord)
    if (spec.type === 'outer_corner') {
      const [a1, a2] = OTHER_AXES[axis]
      setDeltaForTarget(box, corners, flipCornerAxis(corner, a1), axis, oppCoord)
      setDeltaForTarget(box, corners, flipCornerAxis(corner, a2), axis, oppCoord)
    }
    const flipped: FacingName[] = flip ? [facing] : []
    return { box, corners, flipped, bBox: encodeTransformableBox(box, corners, flipped) }
  }

  if (spec.type === 'pillar') {
    const from = assertBox6(spec.from, 'pillar.from')
    const to = assertBox6(spec.to, 'pillar.to')
    const box: Box6 = [
      Math.min(from[0], to[0]),
      Math.min(from[1], to[1]),
      Math.min(from[2], to[2]),
      Math.max(from[3], to[3]),
      Math.max(from[4], to[4]),
      Math.max(from[5], to[5]),
    ]
    let axis: AxisName
    if (spec.axis !== undefined) {
      axis = parseAxisName(spec.axis, 'pillar.axis')
    }
    else {
      const sx = box[3] - box[0]
      const sy = box[4] - box[1]
      const sz = box[5] - box[2]
      if (sy >= sx && sy >= sz) axis = 'y'
      else if (sx >= sz) axis = 'x'
      else axis = 'z'
    }
    const ai = AXIS_INDEX[axis]
    const [a1, a2] = OTHER_AXES[axis]
    const i1 = AXIS_INDEX[a1]
    const i2 = AXIS_INDEX[a2]
    const negFirst = from[ai] + from[ai + 3] <= to[ai] + to[ai + 3]
    const negCap = negFirst ? from : to
    const posCap = negFirst ? to : from
    const negFace: FacingName = axis === 'x' ? 'west' : axis === 'y' ? 'down' : 'north'
    const posFace: FacingName = OPPOSITE_FACING[negFace]
    const corners: Partial<Record<CornerName, Vec3>> = {}
    for (const [face, cap] of [[negFace, negCap], [posFace, posCap]] as const) {
      for (const c of BOX_FACE_CORNERS[face]) {
        const base = cornerBaseCoord(box, c)
        setDeltaForTarget(box, corners, c, axis, boxFaceCoord(cap, face))
        setDeltaForTarget(box, corners, c, a1, base[i1] === box[i1] ? cap[i1] : cap[i1 + 3])
        setDeltaForTarget(box, corners, c, a2, base[i2] === box[i2] ? cap[i2] : cap[i2 + 3])
      }
    }
    return { box, corners, flipped: [], bBox: encodeTransformableBox(box, corners, []) }
  }

  if (spec.type === 'wall') {
    const direction = parseAxisName(spec.direction, 'wall.direction')
    const from = assertBox6(spec.from, 'wall.from')
    const to = assertBox6(spec.to, 'wall.to')
    const box: Box6 = [
      Math.min(from[0], to[0]),
      Math.min(from[1], to[1]),
      Math.min(from[2], to[2]),
      Math.max(from[3], to[3]),
      Math.max(from[4], to[4]),
      Math.max(from[5], to[5]),
    ]
    const [o1, o2] = OTHER_AXES[direction]
    const runAxis = (box[AXIS_INDEX[o1] + 3] - box[AXIS_INDEX[o1]]) >= (box[AXIS_INDEX[o2] + 3] - box[AXIS_INDEX[o2]])
      ? o1
      : o2
    const thickAxis = runAxis === o1 ? o2 : o1
    const ri = AXIS_INDEX[runAxis]
    const ti = AXIS_INDEX[thickAxis]
    const negFirst = from[ri] + from[ri + 3] <= to[ri] + to[ri + 3]
    const negCap = negFirst ? from : to
    const posCap = negFirst ? to : from
    const negFace: FacingName = runAxis === 'x' ? 'west' : runAxis === 'y' ? 'down' : 'north'
    const posFace: FacingName = OPPOSITE_FACING[negFace]
    const corners: Partial<Record<CornerName, Vec3>> = {}
    for (const [face, cap] of [[negFace, negCap], [posFace, posCap]] as const) {
      for (const c of BOX_FACE_CORNERS[face]) {
        const base = cornerBaseCoord(box, c)
        setDeltaForTarget(box, corners, c, thickAxis, base[ti] === box[ti] ? cap[ti] : cap[ti + 3])
      }
    }
    return { box, corners, flipped: [], bBox: encodeTransformableBox(box, corners, []) }
  }

  if (spec.type === 'pyramid') {
    const box = assertBox6(spec.box, 'pyramid.box')
    const facing = parseFacingName(spec.facing, 'pyramid.facing')
    const axis = FACING_AXIS[facing]
    const [a1, a2] = OTHER_AXES[axis]
    const i1 = AXIS_INDEX[a1]
    const i2 = AXIS_INDEX[a2]
    const s1 = box[i1 + 3] - box[i1]
    const s2 = box[i2 + 3] - box[i2]
    let d1: number
    let d2: number
    if (spec.inset === undefined) {
      if ((s1 & 1) !== 0 || (s2 & 1) !== 0) {
        throw new RangeError(`pyramid: odd face span (${s1}x${s2}) on ${JSON.stringify(box)}; pass explicit inset`)
      }
      d1 = s1 / 2
      d2 = s2 / 2
    }
    else if (typeof spec.inset === 'number') {
      if (!Number.isInteger(spec.inset) || spec.inset < 0) {
        throw new RangeError(`pyramid.inset: expected non-negative integer, got ${spec.inset}`)
      }
      d1 = spec.inset
      d2 = spec.inset
    }
    else if (Array.isArray(spec.inset) && spec.inset.length === 2 && spec.inset.every(n => Number.isInteger(n) && n >= 0)) {
      [d1, d2] = spec.inset
    }
    else {
      throw new TypeError('pyramid.inset: expected non-negative integer or [du, dv]')
    }
    const lo1 = box[i1] + d1
    const hi1 = box[i1 + 3] - d1
    const lo2 = box[i2] + d2
    const hi2 = box[i2 + 3] - d2
    if (lo1 > hi1 || lo2 > hi2) {
      throw new RangeError(`pyramid.inset [${d1},${d2}] exceeds face span (${s1}x${s2})`)
    }
    const corners: Partial<Record<CornerName, Vec3>> = {}
    for (const c of BOX_FACE_CORNERS[facing]) {
      const base = cornerBaseCoord(box, c)
      setDeltaForTarget(box, corners, c, a1, base[i1] === box[i1] ? lo1 : hi1)
      setDeltaForTarget(box, corners, c, a2, base[i2] === box[i2] ? lo2 : hi2)
    }
    return { box, corners, flipped: [], bBox: encodeTransformableBox(box, corners, []) }
  }

  if (spec.type === 'transformable') {
    const box = assertBox6(spec.box, 'transformable.box')
    if (!spec.corners || typeof spec.corners !== 'object' || Array.isArray(spec.corners)) {
      throw new TypeError('transformable.corners: expected object mapping corner -> [dx,dy,dz]')
    }
    const corners: Partial<Record<CornerName, Vec3>> = {}
    for (const [k, v] of Object.entries(spec.corners)) {
      const ck = parseCornerName(k, 'transformable.corners')
      if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isInteger)) {
        throw new TypeError(`transformable.corners.${k}: expected [dx,dy,dz] integers`)
      }
      corners[ck] = [v[0], v[1], v[2]]
    }
    const flipped = (spec.flipped ?? []).map(f => parseFacingName(f, 'transformable.flipped'))
    return { box, corners, flipped, bBox: encodeTransformableBox(box, corners, flipped) }
  }

  throw new Error(`Unknown transformable shape type "${(spec as { type?: string }).type}"`)
}

/** Mirror a raw `CompiledTransformable` across `x = axisX` using bytecode-verified corner/flip tables. */
export function mirrorTransformableX(t: CompiledTransformable, axisX: number): CompiledTransformable {
  const box = mirrorBox6X(t.box, axisX)
  const corners: Partial<Record<CornerName, Vec3>> = {}
  for (const [k, v] of Object.entries(t.corners) as [CornerName, Vec3][]) {
    corners[CORNER_MIRROR_X[k]] = [-v[0], v[1], v[2]]
  }
  const srcSet = new Set<FacingName>(t.flipped)
  const flipped: FacingName[] = []
  for (const f of FACING_ORDER) {
    const dst = FACING_MIRROR_X[f]
    if (srcSet.has(f) !== MIRROR_X_FLIP_INVERT[f]) flipped.push(dst)
  }
  return { box, corners, flipped, bBox: encodeTransformableBox(box, corners, flipped) }
}

/** Rotate a raw `CompiledTransformable` by `steps` 90° turns around `(cx, cz)` (`(dx,dz) -> (-dz,+dx)`). */
export function rotateTransformableY(t: CompiledTransformable, cx: number, cz: number, steps: number): CompiledTransformable {
  const k = ((steps % 4) + 4) % 4
  if (k === 0) return t
  const box = rotateBox6Y(t.box, cx, cz, k)
  const corners: Partial<Record<CornerName, Vec3>> = {}
  for (const [c, v] of Object.entries(t.corners) as [CornerName, Vec3][]) {
    let nc: CornerName = c
    let [dx, dy, dz] = v
    for (let i = 0; i < k; i++) {
      nc = CORNER_ROT_Y_1[nc]
      const ndx = -dz
      dz = dx
      dx = ndx
    }
    corners[nc] = [dx, dy, dz]
  }
  let cur = new Set<FacingName>(t.flipped)
  for (let i = 0; i < k; i++) {
    const next = new Set<FacingName>()
    for (const f of FACING_ORDER) {
      if (cur.has(f) !== ROT_Y_1_FLIP_INVERT[f]) next.add(FACING_ROT_Y_1[f])
    }
    cur = next
  }
  const flipped = FACING_ORDER.filter(f => cur.has(f))
  return { box, corners, flipped, bBox: encodeTransformableBox(box, corners, flipped) }
}

/** Mirror a high-level shape spec across `x = axisX` (keeps unused face flip bits clean at `0`). */
export function mirrorShapeSpecX<M extends string | number>(
  spec: TransformableShapeSpec<M>,
  axisX: number
): TransformableShapeSpec<M> {
  if (spec.type === 'inner_corner' || spec.type === 'outer_corner') {
    const corner = CORNER_MIRROR_X[parseCornerName(spec.corner)]
    const rawFacing = parseFacingName(spec.facing)
    const aligned = cornerHasFacing(parseCornerName(spec.corner), rawFacing) ? rawFacing : OPPOSITE_FACING[rawFacing]
    const facing = FACING_MIRROR_X[aligned]
    const origFc = BOX_FACE_CORNERS[aligned]
    const origFlip = (origFc[2] !== parseCornerName(spec.corner) && origFc[0] !== parseCornerName(spec.corner)) !== Boolean(spec.second)
    const targetFlip = origFlip !== MIRROR_X_FLIP_INVERT[aligned]
    const newFc = BOX_FACE_CORNERS[facing]
    const newBaseFlip = newFc[2] !== corner && newFc[0] !== corner
    return {
      ...spec,
      box   : mirrorBox6X(spec.box, axisX),
      corner,
      facing,
      second: newBaseFlip !== targetFlip,
    }
  }
  if (spec.type === 'pillar' || spec.type === 'wall') {
    return { ...spec, from: mirrorBox6X(spec.from, axisX), to: mirrorBox6X(spec.to, axisX) }
  }
  if (spec.type === 'pyramid') {
    return { ...spec, box: mirrorBox6X(spec.box, axisX), facing: FACING_MIRROR_X[parseFacingName(spec.facing)] }
  }
  const compiled = mirrorTransformableX(compileShapeSpec(spec), axisX)
  return {
    type   : 'transformable',
    mat    : spec.mat,
    box    : compiled.box,
    corners: compiled.corners,
    flipped: compiled.flipped,
  }
}

/** Rotate a high-level shape spec by `steps` 90° turns around `(cx, cz)`. */
export function rotateShapeSpecY<M extends string | number>(
  spec: TransformableShapeSpec<M>,
  cx: number,
  cz: number,
  steps: number
): TransformableShapeSpec<M> {
  const k = ((steps % 4) + 4) % 4
  if (k === 0) return spec
  if (spec.type === 'inner_corner' || spec.type === 'outer_corner') {
    let corner = parseCornerName(spec.corner)
    let rawFacing = parseFacingName(spec.facing)
    rawFacing = cornerHasFacing(corner, rawFacing) ? rawFacing : OPPOSITE_FACING[rawFacing]
    let curFlip = (BOX_FACE_CORNERS[rawFacing][2] !== corner && BOX_FACE_CORNERS[rawFacing][0] !== corner) !== Boolean(spec.second)
    for (let i = 0; i < k; i++) {
      curFlip = curFlip !== ROT_Y_1_FLIP_INVERT[rawFacing]
      corner = CORNER_ROT_Y_1[corner]
      rawFacing = FACING_ROT_Y_1[rawFacing]
    }
    const newFc = BOX_FACE_CORNERS[rawFacing]
    const newBaseFlip = newFc[2] !== corner && newFc[0] !== corner
    return {
      ...spec,
      box   : rotateBox6Y(spec.box, cx, cz, k),
      corner,
      facing: rawFacing,
      second: newBaseFlip !== curFlip,
    }
  }
  if (spec.type === 'pillar') {
    const b = shapeSpecBounds(spec)
    const sx = b[3] - b[0]
    const sy = b[4] - b[1]
    const sz = b[5] - b[2]
    let axis = spec.axis !== undefined ? parseAxisName(spec.axis, 'pillar.axis') : (sy >= sx && sy >= sz ? 'y' : sx >= sz ? 'x' : 'z')
    if ((k & 1) === 1) {
      if (axis === 'x') axis = 'z'
      else if (axis === 'z') axis = 'x'
    }
    return { ...spec, from: rotateBox6Y(spec.from, cx, cz, k), to: rotateBox6Y(spec.to, cx, cz, k), axis }
  }
  if (spec.type === 'wall') {
    const compiled = rotateTransformableY(compileShapeSpec(spec), cx, cz, k)
    return {
      type   : 'transformable',
      mat    : spec.mat,
      box    : compiled.box,
      corners: compiled.corners,
      flipped: compiled.flipped,
    }
  }
  if (spec.type === 'pyramid') {
    let facing = parseFacingName(spec.facing)
    for (let i = 0; i < k; i++) facing = FACING_ROT_Y_1[facing]
    let inset = spec.inset
    if (Array.isArray(inset) && (k & 1) === 1) {
      inset = [inset[1], inset[0]]
    }
    return { ...spec, box: rotateBox6Y(spec.box, cx, cz, k), facing, ...inset !== undefined ? { inset } : {} }
  }
  const compiled = rotateTransformableY(compileShapeSpec(spec), cx, cz, k)
  return {
    type   : 'transformable',
    mat    : spec.mat,
    box    : compiled.box,
    corners: compiled.corners,
    flipped: compiled.flipped,
  }
}

/** True iff all four top corners (`eun`,`eus`,`wun`,`wus`) have zero X/Y/Z offset. */
export function isTransformableTopFlat(t: Pick<TransformableDef, 'corners'>): boolean {
  for (const c of ['eun', 'eus', 'wun', 'wus'] as const) {
    const d = t.corners[c]
    if (d && (d[0] !== 0 || d[1] !== 0 || d[2] !== 0)) return false
  }
  return true
}

/** Compute bounding XZ cells touched by corners remaining on the bottom plane (`y === y0`). */
export function transformableBottomFootprint(t: Pick<TransformableDef, 'x0' | 'y0' | 'z0' | 'x1' | 'y1' | 'z1' | 'corners'>): {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
} | null {
  const box: Box6 = [t.x0, t.y0, t.z0, t.x1, t.y1, t.z1]
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  let count = 0
  for (const c of CORNER_ORDER) {
    const base = cornerBaseCoord(box, c)
    const d = t.corners[c] ?? [0, 0, 0]
    const y = base[1] + d[1]
    if (y !== t.y0) continue
    const x = base[0] + d[0]
    const z = base[2] + d[2]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
    count++
  }
  if (count === 0) return null
  return { minX, maxX, minZ, maxZ }
}

/** Compute conservative tight bounds for canvas sizing of any `TransformableShapeSpec`. */
export function shapeSpecBounds(spec: TransformableShapeSpec<string | number>): Box6 {
  if (spec.type === 'pillar' || spec.type === 'wall') {
    const f = assertBox6(spec.from, `${spec.type}.from`)
    const t = assertBox6(spec.to, `${spec.type}.to`)
    return [
      Math.min(f[0], t[0]),
      Math.min(f[1], t[1]),
      Math.min(f[2], t[2]),
      Math.max(f[3], t[3]),
      Math.max(f[4], t[4]),
      Math.max(f[5], t[5]),
    ]
  }
  return assertBox6(spec.box, `${spec.type}.box`)
}
