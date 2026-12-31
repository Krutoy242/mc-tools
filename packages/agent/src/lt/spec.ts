import type { BoxTuple, BuildSnbtResult, EmitterDef, ItemHolderDef, OnClickDef } from './lt-builder.ts'
import type { TransformableShapeSpec } from './shapes.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'pathe'
import { LtBuilder, normalizeBlockId, parseSliceId } from './lt-builder.ts'
import { assertBox6, compileShapeSpec, isShapeSpec, parseFacingName, shapeSpecBounds } from './shapes.ts'

export type SpecBoxEntry = BoxTuple<string> | TransformableShapeSpec<string>

export interface LtSpecChecks {
  maxTiles?   : number
  supportY?   : number | number[]
  exactVolume?: Record<string, number>
}

export interface LtSpec {
  grid?       : 1 | 2 | 4 | 8 | 16 | 32
  name?       : string
  extends?    : string
  palette?    : Record<string, string>
  boxes?      : SpecBoxEntry[]
  mirrorX?    : SpecBoxEntry[]
  rot4?       : SpecBoxEntry[]
  emitters?   : EmitterDef[]
  itemHolders?: ItemHolderDef[]
  onClick?    : OnClickDef
  children?   : LtSpec[]
  checks?     : LtSpecChecks
}

export interface BuildFromSpecResult extends BuildSnbtResult {
  name: string
  grid: number
  spec: LtSpec
}

const SPEC_KEYS = new Set(['grid', 'name', 'extends', 'palette', 'boxes', 'mirrorX', 'rot4', 'emitters', 'itemHolders', 'onClick', 'children', 'checks'])
const ITEM_HOLDER_KEYS = new Set(['item', 'meta', 'count', 'frame', 'box', 'block', 'facing', 'topRight', 'name'])
const CHECKS_KEYS = new Set(['maxTiles', 'supportY', 'exactVolume'])
const EMITTER_KEYS = new Set([
  'at',
  'box',
  'block',
  'color',
  'name',
  'texture',
  'facing',
  'delay',
  'count',
  'ticker',
  'speed',
  'spread',
  'gravity',
  'lifetime',
  'lifetimeDeviation',
  'startSize',
  'endSize',
  'sizeDeviation',
  'randomColor',
  'collision',
])
const ONCLICK_KEYS = new Set(['sound', 'message'])
const SOUND_KEYS = new Set(['sound', 'volume', 'pitch'])
const MESSAGE_KEYS = new Set(['text', 'allowRightClick'])

function assertAllowedKeys(obj: unknown, allowed: Set<string>, ctx: string): Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError(`${ctx}: expected JSON object`)
  }
  const rec = obj as Record<string, unknown>
  for (const k of Object.keys(rec)) {
    if (!allowed.has(k)) {
      throw new Error(`${ctx}: unknown key "${k}" (allowed: ${[...allowed].join(', ')})`)
    }
  }
  return rec
}

function validateSpecShape(raw: unknown, ctx: string): LtSpec {
  const rec = assertAllowedKeys(raw, SPEC_KEYS, ctx)
  if (rec.grid !== undefined && (typeof rec.grid !== 'number' || ![1, 2, 4, 8, 16, 32].includes(rec.grid))) {
    throw new TypeError(`${ctx}.grid: expected one of 1, 2, 4, 8, 16, 32, got ${JSON.stringify(rec.grid)}`)
  }
  if (rec.name !== undefined && typeof rec.name !== 'string') {
    throw new TypeError(`${ctx}.name: expected string`)
  }
  if (rec.extends !== undefined && (typeof rec.extends !== 'string' || !rec.extends.trim())) {
    throw new TypeError(`${ctx}.extends: expected non-empty string`)
  }
  if (rec.palette !== undefined) {
    if (!rec.palette || typeof rec.palette !== 'object' || Array.isArray(rec.palette)) {
      throw new TypeError(`${ctx}.palette: expected object mapping key -> blockId`)
    }
    for (const [k, v] of Object.entries(rec.palette as Record<string, unknown>)) {
      if (typeof v !== 'string' || !v.trim()) {
        throw new TypeError(`${ctx}.palette.${k}: expected non-empty blockId string`)
      }
    }
  }
  for (const key of ['boxes', 'mirrorX', 'rot4'] as const) {
    if (rec[key] !== undefined && !Array.isArray(rec[key])) {
      throw new TypeError(`${ctx}.${key}: expected array`)
    }
  }
  if (rec.checks !== undefined) {
    const ck = assertAllowedKeys(rec.checks, CHECKS_KEYS, `${ctx}.checks`)
    if (ck.maxTiles !== undefined && (typeof ck.maxTiles !== 'number' || !Number.isInteger(ck.maxTiles) || ck.maxTiles < 0)) {
      throw new TypeError(`${ctx}.checks.maxTiles: expected non-negative integer`)
    }
    if (ck.supportY !== undefined) {
      const ys = Array.isArray(ck.supportY) ? ck.supportY : [ck.supportY]
      for (const y of ys) {
        if (typeof y !== 'number' || !Number.isInteger(y) || y < 0) {
          throw new TypeError(`${ctx}.checks.supportY: expected non-negative integer or array of integers`)
        }
      }
    }
    if (ck.exactVolume !== undefined && (!ck.exactVolume || typeof ck.exactVolume !== 'object' || Array.isArray(ck.exactVolume))) {
      throw new TypeError(`${ctx}.checks.exactVolume: expected object mapping material -> voxel count`)
    }
    if (ck.exactVolume) {
      for (const [k, v] of Object.entries(ck.exactVolume as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
          throw new TypeError(`${ctx}.checks.exactVolume.${k}: expected non-negative integer`)
        }
      }
    }
  }
  if (rec.emitters !== undefined) {
    if (!Array.isArray(rec.emitters)) throw new TypeError(`${ctx}.emitters: expected array`)
    for (let i = 0; i < rec.emitters.length; i++) {
      const em = assertAllowedKeys(rec.emitters[i], EMITTER_KEYS, `${ctx}.emitters[${i}]`)
      if (em.box !== undefined) {
        if (!Array.isArray(em.box) || em.box.length !== 6) {
          throw new TypeError(`${ctx}.emitters[${i}].box: expected [x0,y0,z0,x1,y1,z1]`)
        }
      }
      else if (!Array.isArray(em.at) || em.at.length !== 3) {
        throw new TypeError(`${ctx}.emitters[${i}].at: expected [x,y,z]`)
      }
    }
  }
  if (rec.itemHolders !== undefined) {
    if (!Array.isArray(rec.itemHolders)) throw new TypeError(`${ctx}.itemHolders: expected array`)
    for (let i = 0; i < rec.itemHolders.length; i++) {
      const ih = assertAllowedKeys(rec.itemHolders[i], ITEM_HOLDER_KEYS, `${ctx}.itemHolders[${i}]`)
      if (typeof ih.item !== 'string' || !ih.item.includes(':')) {
        throw new TypeError(`${ctx}.itemHolders[${i}].item: expected "modid:name" string`)
      }
      if (!Array.isArray(ih.frame) || ih.frame.length !== 6) {
        throw new TypeError(`${ctx}.itemHolders[${i}].frame: expected [x0,y0,z0,x1,y1,z1]`)
      }
      assertBox6(ih.frame, `${ctx}.itemHolders[${i}].frame`)
      if (ih.box !== undefined) {
        assertBox6(ih.box, `${ctx}.itemHolders[${i}].box`)
      }
      if (ih.meta !== undefined && (typeof ih.meta !== 'number' || !Number.isInteger(ih.meta) || ih.meta < 0 || ih.meta > 32767)) {
        throw new RangeError(`${ctx}.itemHolders[${i}].meta: expected integer in 0..32767`)
      }
      if (ih.count !== undefined && (typeof ih.count !== 'number' || !Number.isInteger(ih.count) || ih.count < 1 || ih.count > 127)) {
        throw new RangeError(`${ctx}.itemHolders[${i}].count: expected integer in 1..127`)
      }
      if (ih.facing !== undefined) {
        if (typeof ih.facing === 'number') {
          if (!Number.isInteger(ih.facing) || ih.facing < 0 || ih.facing > 5) {
            throw new RangeError(`${ctx}.itemHolders[${i}].facing: expected integer in 0..5`)
          }
        }
        else {
          parseFacingName(ih.facing, `${ctx}.itemHolders[${i}].facing`)
        }
      }
      if (ih.topRight !== undefined && (!Array.isArray(ih.topRight) || ih.topRight.length !== 3)) {
        throw new TypeError(`${ctx}.itemHolders[${i}].topRight: expected [x,y,z]`)
      }
    }
  }
  if (rec.onClick !== undefined) {
    const oc = assertAllowedKeys(rec.onClick, ONCLICK_KEYS, `${ctx}.onClick`)
    if (oc.sound !== undefined && typeof oc.sound !== 'string') {
      assertAllowedKeys(oc.sound, SOUND_KEYS, `${ctx}.onClick.sound`)
    }
    if (oc.message !== undefined && typeof oc.message !== 'string') {
      assertAllowedKeys(oc.message, MESSAGE_KEYS, `${ctx}.onClick.message`)
    }
  }
  if (rec.children !== undefined && !Array.isArray(rec.children)) {
    throw new TypeError(`${ctx}.children: expected array`)
  }
  return rec
}

const SHAPE_ALLOWED_KEYS: Record<string, Set<string>> = {
  inner_corner : new Set(['type', 'mat', 'box', 'corner', 'facing', 'second']),
  outer_corner : new Set(['type', 'mat', 'box', 'corner', 'facing', 'second']),
  pillar       : new Set(['type', 'mat', 'from', 'to', 'axis']),
  wall         : new Set(['type', 'mat', 'direction', 'from', 'to']),
  pyramid      : new Set(['type', 'mat', 'box', 'facing', 'inset']),
  transformable: new Set(['type', 'mat', 'box', 'corners', 'flipped']),
}

function validateShapeEntry(entry: unknown, ctx: string): TransformableShapeSpec<string> {
  const rec = entry as Record<string, unknown>
  const shapeType = rec.type
  if (typeof shapeType !== 'string' || !(shapeType in SHAPE_ALLOWED_KEYS)) {
    throw new Error(`${ctx}.type: unknown shape type ${JSON.stringify(shapeType)} (expected: ${Object.keys(SHAPE_ALLOWED_KEYS).join(', ')})`)
  }
  assertAllowedKeys(rec, SHAPE_ALLOWED_KEYS[shapeType], ctx)
  if (typeof rec.mat !== 'string' || !rec.mat) {
    throw new TypeError(`${ctx}.mat: expected non-empty material string`)
  }
  const compiled = compileShapeSpec(entry as TransformableShapeSpec<string>)
  const [x0, y0, z0] = compiled.box
  if (x0 < 0 || y0 < 0 || z0 < 0) {
    throw new RangeError(`${ctx}: negative coordinate in ${JSON.stringify(compiled.box)}`)
  }
  return entry as TransformableShapeSpec<string>
}

function validateSpecEntry(entry: unknown, ctx: string): SpecBoxEntry {
  if (isShapeSpec(entry)) return validateShapeEntry(entry, ctx)
  return validateBoxTuple(entry, ctx)
}
function validateBoxTuple(tuple: unknown, ctx: string): BoxTuple<string> {
  if (!Array.isArray(tuple) || (tuple.length !== 7 && tuple.length !== 8)) {
    throw new Error(`${ctx}: expected [mat, x0, y0, z0, x1, y1, z1, slice?], got ${JSON.stringify(tuple)}`)
  }
  const [mat, x0, y0, z0, x1, y1, z1, slice] = tuple as unknown[]
  if (typeof mat !== 'string' || !mat) {
    throw new Error(`${ctx}: material key must be a non-empty string, got ${JSON.stringify(mat)}`)
  }
  for (const [i, n] of [x0, y0, z0, x1, y1, z1].entries()) {
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      throw new TypeError(`${ctx}: coordinate #${i} must be an integer, got ${JSON.stringify(n)}`)
    }
  }
  if ((x0 as number) < 0 || (y0 as number) < 0 || (z0 as number) < 0) {
    throw new RangeError(`${ctx}: negative coordinate in ${JSON.stringify(tuple)}`)
  }
  if ((x0 as number) >= (x1 as number) || (y0 as number) >= (y1 as number) || (z0 as number) >= (z1 as number)) {
    throw new RangeError(`${ctx}: empty or inverted bounds in ${JSON.stringify(tuple)} (require x0<x1, y0<y1, z0<z1)`)
  }
  if (slice !== undefined) {
    parseSliceId(slice as string | number)
  }
  return tuple as BoxTuple<string>
}

function mergeSupportY(a?: number | number[], b?: number | number[]): number | number[] | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const list = new Set<number>([
    ...Array.isArray(a) ? a : [a],
    ...Array.isArray(b) ? b : [b],
  ])
  return [...list].sort((x, y) => x - y)
}

function mergeChildren(base: LtSpec[] = [], child: LtSpec[] = []): LtSpec[] {
  const out: LtSpec[] = [...base]
  for (const item of child) {
    if (item.name) {
      const idx = out.findIndex(c => c.name === item.name)
      if (idx >= 0) {
        out[idx] = mergeSpecs(out[idx], item)
        continue
      }
    }
    out.push(item)
  }
  return out
}

function mergeSpecs(base: LtSpec, child: LtSpec): LtSpec {
  if (base.grid !== undefined && child.grid !== undefined && base.grid !== child.grid) {
    throw new Error(`Cannot extend spec with grid=${base.grid} using grid=${child.grid}`)
  }
  const supportY = mergeSupportY(base.checks?.supportY, child.checks?.supportY)
  const exactVolume = base.checks?.exactVolume || child.checks?.exactVolume
    ? { ...base.checks?.exactVolume, ...child.checks?.exactVolume }
    : undefined
  const mergedChecks: LtSpecChecks | undefined = base.checks || child.checks
    ? {
        ...base.checks,
        ...child.checks,
        ...supportY !== undefined ? { supportY } : {},
        ...exactVolume ? { exactVolume } : {},
      }
    : undefined

  return {
    grid       : child.grid ?? base.grid,
    name       : child.name ?? base.name,
    palette    : base.palette || child.palette ? { ...base.palette, ...child.palette } : undefined,
    boxes      : base.boxes || child.boxes ? [...base.boxes ?? [], ...child.boxes ?? []] : undefined,
    mirrorX    : base.mirrorX || child.mirrorX ? [...base.mirrorX ?? [], ...child.mirrorX ?? []] : undefined,
    rot4       : base.rot4 || child.rot4 ? [...base.rot4 ?? [], ...child.rot4 ?? []] : undefined,
    emitters   : child.emitters !== undefined ? child.emitters : base.emitters,
    itemHolders: child.itemHolders !== undefined ? child.itemHolders : base.itemHolders,
    onClick    : child.onClick !== undefined ? child.onClick : base.onClick,
    children   : base.children || child.children ? mergeChildren(base.children, child.children) : undefined,
    checks     : mergedChecks,
  }
}

function resolveSpecObject(rawInput: unknown, baseDir: string, stack: Set<string>, ctx: string): LtSpec {
  const raw = validateSpecShape(rawInput, ctx)
  const ownResolved: LtSpec = {
    ...raw,
    extends : undefined,
    children: raw.children && raw.children.length > 0
      ? raw.children.map((ch, i) => resolveSpecObject(ch, baseDir, stack, `${ctx}.children[${i}]`))
      : raw.children,
  }
  if (raw.extends) {
    const parentPath = resolve(baseDir, raw.extends)
    if (stack.has(parentPath)) {
      throw new Error(`Cyclic "extends" detected: ${[...stack, parentPath].join(' -> ')}`)
    }
    const parentRaw = JSON.parse(readFileSync(parentPath, 'utf8')) as unknown
    stack.add(parentPath)
    const parentResolved = resolveSpecObject(parentRaw, dirname(parentPath), stack, parentPath)
    stack.delete(parentPath)
    return mergeSpecs(parentResolved, ownResolved)
  }
  return ownResolved
}

/** Load a declarative LittleTiles JSON spec file and resolve all `extends` inheritance. */
export function loadLtSpec(filePath: string): LtSpec {
  const abs = resolve(filePath)
  const raw = JSON.parse(readFileSync(abs, 'utf8')) as unknown
  const stack = new Set<string>([abs])
  const resolved = resolveSpecObject(raw, dirname(abs), stack, abs)
  if (!resolved.name) {
    resolved.name = basename(abs, extname(abs))
  }
  return resolved
}

function assertNoUnresolvedExtends(spec: LtSpec, ctx: string): void {
  if (spec.extends !== undefined) {
    throw new Error(`${ctx}: unresolved "extends" ("${spec.extends}") in buildFromSpec(); use buildFromSpecFile() or loadLtSpec()`)
  }
  for (let i = 0; i < (spec.children?.length ?? 0); i++) {
    assertNoUnresolvedExtends(spec.children![i], `${ctx}.children[${i}]`)
  }
}

function computeCanvasSize(spec: LtSpec, grid: number): [number, number, number] {
  let maxX = grid
  let maxY = grid
  let maxZ = grid
  let hasRot4 = false

  const updateMax = (x1: number, y1: number, z1: number) => {
    if (x1 > maxX) maxX = x1
    if (y1 > maxY) maxY = y1
    if (z1 > maxZ) maxZ = z1
  }

  const scanRaw = (s: LtSpec, ctx: string) => {
    if (s.rot4 && s.rot4.length > 0) hasRot4 = true
    for (const [label, group] of [['boxes', s.boxes ?? []], ['mirrorX', s.mirrorX ?? []], ['rot4', s.rot4 ?? []]] as const) {
      for (let i = 0; i < group.length; i++) {
        const entry = validateSpecEntry(group[i], `${ctx}.${label}[${i}]`)
        if (isShapeSpec(entry)) {
          const b = shapeSpecBounds(entry)
          updateMax(b[3], b[4], b[5])
        }
        else {
          updateMax(entry[4], entry[5], entry[6])
        }
      }
    }
    for (let i = 0; i < (s.emitters?.length ?? 0); i++) {
      const e = s.emitters![i]
      if (e.box) {
        for (const [j, n] of e.box.entries()) {
          if (typeof n !== 'number' || !Number.isInteger(n)) {
            throw new TypeError(`${ctx}.emitters[${i}].box[${j}]: must be an integer`)
          }
        }
        if (e.box[0] < 0 || e.box[1] < 0 || e.box[2] < 0) {
          throw new RangeError(`${ctx}.emitters[${i}].box: negative coordinate`)
        }
        if (e.box[0] >= e.box[3] || e.box[1] >= e.box[4] || e.box[2] >= e.box[5]) {
          throw new RangeError(`${ctx}.emitters[${i}].box: empty or inverted bounds`)
        }
        updateMax(e.box[3], e.box[4], e.box[5])
      }
      else {
        for (const [j, n] of e.at.entries()) {
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new RangeError(`${ctx}.emitters[${i}].at[${j}]: must be a non-negative integer`)
          }
        }
        updateMax(e.at[0] + 1, e.at[1] + 1, e.at[2] + 1)
      }
    }
    for (let i = 0; i < (s.itemHolders?.length ?? 0); i++) {
      const ih = s.itemHolders![i]
      for (const [j, n] of ih.frame.entries()) {
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
          throw new RangeError(`${ctx}.itemHolders[${i}].frame[${j}]: must be non-negative integer`)
        }
      }
      updateMax(ih.frame[3], ih.frame[4], ih.frame[5])
      if (ih.box) {
        for (const [j, n] of ih.box.entries()) {
          if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
            throw new RangeError(`${ctx}.itemHolders[${i}].box[${j}]: must be non-negative integer`)
          }
        }
        updateMax(ih.box[3], ih.box[4], ih.box[5])
      }
    }
    for (let i = 0; i < (s.children?.length ?? 0); i++) scanRaw(s.children![i], `${ctx}.children[${i}]`)
  }
  scanRaw(spec, spec.name ?? 'spec')

  let w = Math.max(grid, Math.ceil(maxX / grid) * grid)
  const h = Math.max(grid, Math.ceil(maxY / grid) * grid)
  let l = Math.max(grid, Math.ceil(maxZ / grid) * grid)
  if (hasRot4) {
    const side = Math.max(w, l)
    w = side
    l = side
  }
  return [w, h, l]
}

function collectPaletteKeyMap(spec: LtSpec, inherited: Record<string, string>, map: Map<string, Set<string>>): void {
  const palette = { ...inherited, ...spec.palette }
  for (const [k, v] of Object.entries(palette)) {
    const norm = normalizeBlockId(v)
    let set = map.get(k)
    if (!set) {
      set = new Set()
      map.set(k, set)
    }
    set.add(norm)
  }
  for (const ch of spec.children ?? []) {
    collectPaletteKeyMap(ch, palette, map)
  }
}

function populateBuilder(
  spec: LtSpec,
  width: number,
  height: number,
  length: number,
  grid: number,
  inheritedPalette: Record<string, string>
): LtBuilder {
  const palette = { ...inheritedPalette, ...spec.palette }
  const b = new LtBuilder(width, height, length, grid, palette)

  for (const t of spec.boxes ?? []) {
    const entry = validateSpecEntry(t, spec.name ?? 'spec')
    if (isShapeSpec(entry)) {
      b.addTransformable(entry)
    }
    else {
      const [mat, x0, y0, z0, x1, y1, z1, slice] = entry
      b.box(mat, x0, y0, z0, x1, y1, z1, slice)
    }
  }
  if (spec.mirrorX && spec.mirrorX.length > 0) {
    b.mirrorX(spec.mirrorX.map(t => validateSpecEntry(t, spec.name ?? 'spec')))
  }
  if (spec.rot4 && spec.rot4.length > 0) {
    b.rot4(spec.rot4.map(t => validateSpecEntry(t, spec.name ?? 'spec')))
  }
  for (const e of spec.emitters ?? []) {
    b.addEmitter(e)
  }
  for (const ih of spec.itemHolders ?? []) {
    b.addItemHolder(ih)
  }
  if (spec.onClick) {
    b.setOnClick(spec.onClick)
  }
  for (let i = 0; i < (spec.children?.length ?? 0); i++) {
    const chSpec = spec.children![i]
    if (chSpec.grid !== undefined && chSpec.grid !== grid) {
      throw new Error(`Child "${chSpec.name ?? i}" grid=${chSpec.grid} does not match parent grid=${grid}`)
    }
    if (chSpec.checks !== undefined) {
      throw new Error(`Child "${chSpec.name ?? i}" defines "checks", which are only evaluated on the root spec`)
    }
    const chBuilder = populateBuilder(chSpec, width, height, length, grid, palette)
    b.addChild(chBuilder, { name: chSpec.name ?? `${spec.name ?? 'Model'} Child ${i}`, onClick: chSpec.onClick })
  }
  return b
}

/** Compile an in-memory `LtSpec` object to canonical LittleTiles SNBT and run configured `checks`. */
export function buildFromSpec(
  rawSpec: LtSpec,
  opts: { name?: string, out?: string } = {}
): BuildFromSpecResult {
  const validated = validateSpecShape(rawSpec, rawSpec.name ?? 'spec')
  assertNoUnresolvedExtends(validated, validated.name ?? 'spec')
  const grid = validated.grid ?? 16
  if (![1, 2, 4, 8, 16, 32].includes(grid)) {
    throw new Error(`Invalid grid ${grid} (expected 1, 2, 4, 8, 16, or 32)`)
  }
  const name = opts.name ?? validated.name ?? 'LittleTiles Model'
  const [w, h, l] = computeCanvasSize(validated, grid)
  const root = populateBuilder(validated, w, h, l, grid, {})

  const checks = validated.checks
  if (checks?.supportY !== undefined) {
    const ys = Array.isArray(checks.supportY) ? checks.supportY : [checks.supportY]
    for (const y of ys) {
      root.assertLayerSupported(y)
    }
  }

  const res = root.build(name)
  if (checks?.exactVolume) {
    const keyMap = new Map<string, Set<string>>()
    collectPaletteKeyMap(validated, {}, keyMap)
    for (const [matRef, expected] of Object.entries(checks.exactVolume)) {
      let targetBlockId: string
      const mapped = keyMap.get(matRef)
      if (mapped && mapped.size > 1) {
        throw new Error(`Ambiguous exactVolume key "${matRef}" maps to multiple block IDs: ${[...mapped].join(', ')}`)
      }
      if (mapped && mapped.size === 1) {
        targetBlockId = [...mapped][0]
      }
      else if (matRef.includes(':')) {
        targetBlockId = normalizeBlockId(matRef)
      }
      else {
        throw new Error(`Unknown exactVolume material key or invalid block ID "${matRef}"`)
      }
      const mat = res.materials.find(m => m.blockId === targetBlockId)
      if (!mat) {
        if (expected !== 0) throw new Error(`Material ${matRef} (${targetBlockId}) volume 0 != expected ${expected}`)
        continue
      }
      if (mat.wedgeAabbVoxels > 0) {
        throw new Error(`Material ${matRef} (${targetBlockId}) uses sloped wedges or transformable shapes (forbidden for exact dissolve accounting)`)
      }
      if (mat.totalDissolveVoxels !== expected) {
        throw new Error(`Material ${matRef} (${targetBlockId}) volume ${mat.totalDissolveVoxels} != expected ${expected}`)
      }
    }
  }
  if (checks?.maxTiles !== undefined && res.totalTiles > checks.maxTiles) {
    throw new Error(`"${name}": totalTiles=${res.totalTiles} exceeds checks.maxTiles=${checks.maxTiles}`)
  }

  if (opts.out) {
    mkdirSync(dirname(opts.out), { recursive: true })
    writeFileSync(opts.out, res.snbt, 'utf8')
  }

  return {
    ...res,
    name,
    grid,
    spec: validated,
  }
}

/** Load a JSON spec file (resolving `extends`), compile it, validate `checks`, and optionally write SNBT. */
export function buildFromSpecFile(
  specPath: string,
  opts: { name?: string, out?: string } = {}
): BuildFromSpecResult {
  const spec = loadLtSpec(specPath)
  return buildFromSpec(spec, opts)
}
