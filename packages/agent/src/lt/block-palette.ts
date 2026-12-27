import type { Buffer } from 'node:buffer'
import type { DecodedPng } from './png.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { dirname, join, relative } from 'pathe'
import {  decodePng } from './png.ts'
import { ZipReader } from './zip.ts'

export type Face = 'up' | 'down' | 'north' | 'south' | 'east' | 'west'
export type BloomSource = 'base' | 'overlay' | 'lightValue' | 'none'

export interface UVRect {
  u0: number
  v0: number
  u1: number
  v1: number
}

export interface ClientFaceQuad {
  sprite   : string
  tintIndex: number
  tint     : string
}

export interface ClientFaceInfo {
  sprite   : string
  quads    : number
  tintIndex: number
  tint     : string
  nullFace?: boolean
  layers?  : ClientFaceQuad[]
}

export interface ClientBlockEntry {
  id      : string
  mod     : string
  light   : number
  layer   : string
  fullCube: boolean
  opaque  : boolean
  particle: string
  faces   : Record<Face, ClientFaceInfo>
}

export interface ClientBlockDump {
  blocks: ClientBlockEntry[]
}

export interface McmetaInfo {
  animated  : boolean
  bloomLayer: boolean
  ctmLight  : number
  raw?      : Record<string, unknown>
}

export interface SpriteAsset {
  key           : string // "modid:blocks/path/name"
  source        : string // archive or folder label
  pngPath       : string
  pngReader     : () => Buffer | null
  mcmeta        : McmetaInfo
  overlayKey?   : string
  overlaySource?: string
  overlayReader?: () => Buffer | null
  overlayMcmeta?: McmetaInfo
}

export interface SampleResult {
  blockId       : string
  mod           : string
  face          : Face
  sprite        : string
  uv            : UVRect
  avgRgb        : [number, number, number]
  hex           : string
  hsl           : [number, number, number]
  oklab         : [number, number, number]
  stdDev        : number
  alphaCoverage : number
  animated      : boolean
  tinted        : boolean
  renderLayer   : string
  lightValue    : number
  glowing       : boolean
  bloomLight    : number
  bloomCoverage : number
  bloomRgb      : [number, number, number] | null
  bloomHex      : string | null
  bloomSource   : BloomSource
  sourcePack    : string
  overlaySource?: string
  layerCount    : number
}

export interface PaletteIndex {
  generatedAt    : string
  blockCount     : number
  bloomBlockCount: number
  blocks: Record<string, {
    id      : string
    mod     : string
    light   : number
    layer   : string
    fullCube: boolean
    opaque  : boolean
    faces: Record<Face, {
      sprite       : string
      tint         : string
      hex          : string
      rgb          : [number, number, number]
      hsl          : [number, number, number]
      oklab        : [number, number, number]
      stdDev       : number
      alphaCoverage: number
      animated     : boolean
      glowing      : boolean
      bloomLight   : number
      bloomCoverage: number
      bloomHex     : string | null
      bloomSource  : BloomSource
    }>
  }>
}

const FACES: Face[] = ['down', 'up', 'north', 'south', 'east', 'west']
const OVERLAY_SUFFIXES = ['_glow', '_bloom', '_emissive']

function normPath(p: string): string {
  return p.replace(/\\/g, '/')
}

/**
 * Dynamically discovers a Minecraft 1.12.2 vanilla client JAR without hardcoded
 * machine paths. Order: explicit arg -> `MC_VANILLA_JAR` -> `<repoRoot>/versions`
 * -> PrismLauncher/CurseForge env-derived directories.
 */
export function findVanillaJar(repoRoot: string, explicitJar?: string): string | null {
  if (explicitJar && existsSync(explicitJar)) return normPath(explicitJar)
  const envJar = process.env.MC_VANILLA_JAR
  if (envJar && existsSync(envJar)) return normPath(envJar)

  const candidates: string[] = [
    join(repoRoot, 'versions', 'Forge 1.12.2', 'Forge 1.12.2.jar'),
    join(repoRoot, 'versions', '1.12.2', '1.12.2.jar'),
  ]
  const versionsDir = join(repoRoot, 'versions')
  if (existsSync(versionsDir)) {
    try {
      for (const d of readdirSync(versionsDir)) {
        if (d.includes('1.12.2')) {
          candidates.push(join(versionsDir, d, `${d}.jar`))
        }
      }
    }
    catch {
      // ignore unreadable versions dir
    }
  }

  const prismRoots: string[] = []
  if (process.env.PRISM_LIBS) prismRoots.push(process.env.PRISM_LIBS)
  if (process.env.PRISMLAUNCHER_DATA_DIR) prismRoots.push(join(process.env.PRISMLAUNCHER_DATA_DIR, 'libraries'))
  if (process.env.APPDATA) prismRoots.push(join(process.env.APPDATA, 'PrismLauncher', 'libraries'))
  if (process.env.LOCALAPPDATA) prismRoots.push(join(process.env.LOCALAPPDATA, 'PrismLauncher', 'libraries'))
  if (process.env.XDG_DATA_HOME) prismRoots.push(join(process.env.XDG_DATA_HOME, 'PrismLauncher', 'libraries'))
  if (process.env.HOME) prismRoots.push(join(process.env.HOME, '.local', 'share', 'PrismLauncher', 'libraries'))
  for (const lib of prismRoots) {
    candidates.push(join(lib, 'com', 'mojang', 'minecraft', '1.12.2', 'minecraft-1.12.2-client.jar'))
  }

  const home = process.env.USERPROFILE ?? process.env.HOME
  if (home) {
    candidates.push(join(home, 'curseforge', 'minecraft', 'Install', 'versions', '1.12.2', '1.12.2.jar'))
  }

  for (const c of candidates) {
    if (existsSync(c)) return normPath(c)
  }
  return null
}

export function rgbToHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')
  return `#${c(r)}${c(g)}${c(b)}`
}

export function hexToRgb(hex: string): [number, number, number] {
  const s = hex.trim().replace(/^#/, '')
  const v = s.length === 3
    ? s.split('').map(ch => ch + ch).join('')
    : s.padStart(6, '0').slice(-6)
  return [
    Number.parseInt(v.slice(0, 2), 16),
    Number.parseInt(v.slice(2, 4), 16),
    Number.parseInt(v.slice(4, 6), 16),
  ]
}

export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, Math.round(l * 1000) / 10]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [Math.round(h * 600) / 10, Math.round(s * 1000) / 10, Math.round(l * 1000) / 10]
}

function srgbToLinear(c: number): number {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
}

export function rgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const rl = srgbToLinear(r)
  const gl = srgbToLinear(g)
  const bl = srgbToLinear(b)
  const l = Math.cbrt(0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl)
  const m = Math.cbrt(0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl)
  const s = Math.cbrt(0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

export function oklabDist(a: [number, number, number], b: [number, number, number]): number {
  const dl = a[0] - b[0]
  const da = a[1] - b[1]
  const db = a[2] - b[2]
  return Math.sqrt(dl * dl + da * da + db * db)
}

/**
 * Maps a LittleTiles box `[x0,y0,z0,x1,y1,z1]` on `grid` to the exact texture UV
 * rectangle rendered on `face` (modulo `grid`, with `v` inverted for vertical faces).
 */
export function boxToUV(grid: number, box: [number, number, number, number, number, number], face: Face): UVRect {
  const [x0, y0, z0, x1, y1, z1] = box
  const wrap = (v: number, isEnd: boolean): number => {
    const m = ((v % grid) + grid) % grid
    if (isEnd && m === 0) return grid
    return m
  }
  const uSpan = (a: number, b: number): [number, number] => {
    if (b - a >= grid) return [0, 1]
    const wa = wrap(a, false)
    const wb = wrap(b, true)
    return wa < wb ? [wa / grid, wb / grid] : [0, 1]
  }
  const vFlip = (a: number, b: number): [number, number] => {
    if (b - a >= grid) return [0, 1]
    const wa = wrap(a, false)
    const wb = wrap(b, true)
    return wa < wb ? [1 - wb / grid, 1 - wa / grid] : [0, 1]
  }

  switch (face) {
    case 'up': {
      const [u0, u1] = uSpan(x0, x1)
      const [v0, v1] = uSpan(z0, z1)
      return { u0, v0, u1, v1 }
    }
    case 'down': {
      const [u0, u1] = uSpan(x0, x1)
      const [v0, v1] = vFlip(z0, z1)
      return { u0, v0, u1, v1 }
    }
    case 'north': {
      const [u0, u1] = uSpan(grid - x1, grid - x0)
      const [v0, v1] = vFlip(y0, y1)
      return { u0, v0, u1, v1 }
    }
    case 'south': {
      const [u0, u1] = uSpan(x0, x1)
      const [v0, v1] = vFlip(y0, y1)
      return { u0, v0, u1, v1 }
    }
    case 'west': {
      const [u0, u1] = uSpan(z0, z1)
      const [v0, v1] = vFlip(y0, y1)
      return { u0, v0, u1, v1 }
    }
    case 'east': {
      const [u0, u1] = uSpan(grid - z1, grid - z0)
      const [v0, v1] = vFlip(y0, y1)
      return { u0, v0, u1, v1 }
    }
  }
}

function parseMcmeta(rawText: string | null): McmetaInfo {
  if (!rawText) return { animated: false, bloomLayer: false, ctmLight: 0 }
  try {
    const obj = JSON.parse(rawText) as Record<string, unknown>
    const animated = obj.animation !== undefined && obj.animation !== null
    const ctm = obj.ctm as Record<string, unknown> | undefined
    const layer = typeof ctm?.layer === 'string' ? ctm.layer.toUpperCase() : ''
    const extra = ctm?.extra as Record<string, unknown> | undefined
    const rawLight = typeof extra?.light === 'number' ? extra.light : 0
    const bloomLayer = layer === 'BLOOM'
    const ctmLight = bloomLayer && rawLight === 0 ? 15 : rawLight
    return { animated, bloomLayer, ctmLight, raw: obj }
  }
  catch {
    return { animated: false, bloomLayer: false, ctmLight: 0 }
  }
}

function assetPathToSpriteKey(relPath: string): string | null {
  const m = relPath.match(/^assets\/([^/]+)\/textures\/(.+)\.png$/i)
  if (!m) return null
  return `${m[1]}:${m[2]}`
}

function readResourcePackList(repoRoot: string): string[] {
  const optPath = join(repoRoot, 'options.txt')
  if (!existsSync(optPath)) return []
  const txt = readFileSync(optPath, 'utf8')
  const line = txt.split(/\r?\n/).find(l => l.startsWith('resourcePacks:'))
  if (!line) return []
  try {
    const arr = JSON.parse(line.slice('resourcePacks:'.length)) as unknown
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : []
  }
  catch {
    return []
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

/**
 * Loads texture + BloomTech `.mcmeta` metadata across vanilla JAR, all mod JARs,
 * modpack `resources/`, and active resource packs in Minecraft override priority.
 */
export class TextureAtlasIndex {
  readonly sprites = new Map<string, SpriteAsset>()
  readonly overlays = new Map<string, { source: string, reader: () => Buffer | null, mcmeta: McmetaInfo }>()
  private readonly zips: ZipReader[] = []
  private readonly pngCache = new Map<string, DecodedPng | null>()
  private readonly overlayPngCache = new Map<string, DecodedPng | null>()

  constructor(repoRoot = process.cwd(), opts: { vanillaJar?: string } = {}) {
    const root = normPath(repoRoot)

    // 1. Lowest priority: Vanilla MC JAR (resolved dynamically, zero hardcoded paths)
    const vanillaJar = findVanillaJar(root, opts.vanillaJar)
    if (vanillaJar) {
      this.indexZip(vanillaJar, 'vanilla')
    }

    // 2. Mod JARs
    const modsDir = join(root, 'mods')
    if (existsSync(modsDir)) {
      const jars = readdirSync(modsDir).filter(f => f.endsWith('.jar')).sort()
      for (const jar of jars) {
        this.indexZip(join(modsDir, jar), `mod:${jar}`)
      }
    }

    // 2b. Modpack ResourceLoader folder (`resources/assets/...` or `resources/<modid>/textures/...`)
    const resDir = join(root, 'resources')
    if (existsSync(resDir)) {
      this.indexFolder(resDir, 'resources')
    }

    // 3. Active resource packs in options.txt order (later entry overrides earlier)
    const rpList = readResourcePackList(root)
    const rpDir = join(root, 'resourcepacks')
    for (const rpName of rpList) {
      const full = join(rpDir, rpName)
      if (!existsSync(full)) continue
      const st = statSync(full)
      if (st.isDirectory()) this.indexFolder(full, `rp:${rpName}`)
      else if (rpName.endsWith('.zip')) this.indexZip(full, `rp:${rpName}`)
    }

    // 4. Bind companion *_glow / *_bloom / *_emissive overlays onto base sprites
    for (const [ovKey, ov] of this.overlays.entries()) {
      for (const suffix of OVERLAY_SUFFIXES) {
        if (!ovKey.endsWith(suffix)) continue
        const baseKey = ovKey.slice(0, -suffix.length)
        const base = this.sprites.get(baseKey)
        if (base && (ov.mcmeta.bloomLayer || ov.mcmeta.ctmLight > 0 || !base.overlayKey)) {
          base.overlayKey = ovKey
          base.overlaySource = ov.source
          base.overlayReader = ov.reader
          base.overlayMcmeta = ov.mcmeta
        }
        break
      }
    }
  }

  private registerTexture(
    key: string,
    source: string,
    pngPath: string,
    pngReader: () => Buffer | null,
    mcmeta: McmetaInfo,
    isPackOverlay: boolean
  ): void {
    const lower = key.toLowerCase()
    const isOverlay = OVERLAY_SUFFIXES.some(s => lower.endsWith(s))
    const existing = this.sprites.get(key)

    if (isOverlay && (mcmeta.bloomLayer || mcmeta.ctmLight > 0 || isPackOverlay)) {
      this.overlays.set(key, { source, reader: pngReader, mcmeta })
    }

    // When a higher-priority pack replaces a PNG, use the new PNG's own mcmeta (don't leak stale
    // flags from an overridden lower-priority pack). `.png.mcmeta`-only overrides are merged in
    // indexZip/indexFolder after the PNG pass.
    const resolvedSource = existing && isPackOverlay && mcmeta.bloomLayer && existing.source !== source
      ? `${existing.source}+${source}`
      : source
    this.sprites.set(key, {
      key,
      source: resolvedSource,
      pngPath,
      pngReader,
      mcmeta,
    })
  }

  private indexZip(zipPath: string, label: string): void {
    let z: ZipReader
    try {
      z = new ZipReader(zipPath)
    }
    catch {
      return
    }
    this.zips.push(z)
    const isPack = label.startsWith('rp:')
    const touchedKeys = new Set<string>()

    for (const name of z.entries.keys()) {
      if (!name.startsWith('assets/') || !name.includes('/textures/')) continue
      if (name.endsWith('.png')) {
        const key = assetPathToSpriteKey(name)
        if (!key) continue
        touchedKeys.add(key)
        const metaName = `${name}.mcmeta`
        const mcmeta = z.has(metaName) ? parseMcmeta(z.readText(metaName)) : { animated: false, bloomLayer: false, ctmLight: 0 }
        this.registerTexture(key, label, name, () => z.readBuffer(name), mcmeta, isPack)
      }
    }

    // Handle `.png.mcmeta`-only overrides in resource packs (e.g. BloomTech adding BLOOM to Chisel)
    if (isPack) {
      for (const name of z.entries.keys()) {
        if (!name.startsWith('assets/') || !name.includes('/textures/') || !name.endsWith('.png.mcmeta')) continue
        const pngName = name.slice(0, -'.mcmeta'.length)
        const key = assetPathToSpriteKey(pngName)
        if (!key || touchedKeys.has(key)) continue
        const mcmeta = parseMcmeta(z.readText(name))
        const existing = this.sprites.get(key)
        if (existing) {
          existing.mcmeta = {
            animated  : mcmeta.animated || existing.mcmeta.animated,
            bloomLayer: mcmeta.bloomLayer || existing.mcmeta.bloomLayer,
            ctmLight  : Math.max(mcmeta.ctmLight, existing.mcmeta.ctmLight),
            raw       : mcmeta.raw ?? existing.mcmeta.raw,
          }
          if (mcmeta.bloomLayer || mcmeta.ctmLight > 0) {
            existing.source = `${existing.source}+${label}`
          }
          if (OVERLAY_SUFFIXES.some(s => key.toLowerCase().endsWith(s))) {
            this.overlays.set(key, { source: existing.source, reader: existing.pngReader, mcmeta: existing.mcmeta })
          }
        }
      }
    }
  }

  private indexFolder(folderPath: string, label: string): void {
    const isResourceLoader = label === 'resources'
    const assetsDir = isResourceLoader ? folderPath : join(folderPath, 'assets')
    if (!existsSync(assetsDir)) return
    const files = walkFiles(assetsDir)
    const isPack = label.startsWith('rp:')
    const touchedKeys = new Set<string>()

    for (const full of files) {
      const rawRel = normPath(relative(folderPath, full))
      const rel = isResourceLoader && !rawRel.startsWith('assets/') ? `assets/${rawRel}` : rawRel
      if (!rel.includes('/textures/') || !rel.endsWith('.png')) continue
      const key = assetPathToSpriteKey(rel)
      if (!key) continue
      touchedKeys.add(key)
      const metaFull = `${full}.mcmeta`
      const mcmeta = existsSync(metaFull)
        ? parseMcmeta(readFileSync(metaFull, 'utf8'))
        : { animated: false, bloomLayer: false, ctmLight: 0 }
      this.registerTexture(key, label, rel, () => readFileSync(full), mcmeta, isPack)
    }

    if (isPack) {
      for (const full of files) {
        const rawRel = normPath(relative(folderPath, full))
        const rel = isResourceLoader && !rawRel.startsWith('assets/') ? `assets/${rawRel}` : rawRel
        if (!rel.includes('/textures/') || !rel.endsWith('.png.mcmeta')) continue
        const pngRel = rel.slice(0, -'.mcmeta'.length)
        const key = assetPathToSpriteKey(pngRel)
        if (!key || touchedKeys.has(key)) continue
        const mcmeta = parseMcmeta(readFileSync(full, 'utf8'))
        const existing = this.sprites.get(key)
        if (existing) {
          existing.mcmeta = {
            animated  : mcmeta.animated || existing.mcmeta.animated,
            bloomLayer: mcmeta.bloomLayer || existing.mcmeta.bloomLayer,
            ctmLight  : Math.max(mcmeta.ctmLight, existing.mcmeta.ctmLight),
            raw       : mcmeta.raw ?? existing.mcmeta.raw,
          }
          if (mcmeta.bloomLayer || mcmeta.ctmLight > 0) existing.source = `${existing.source}+${label}`
          if (OVERLAY_SUFFIXES.some(s => key.toLowerCase().endsWith(s))) {
            this.overlays.set(key, { source: existing.source, reader: existing.pngReader, mcmeta: existing.mcmeta })
          }
        }
      }
    }
  }

  getDecodedBase(sprite: SpriteAsset): DecodedPng | null {
    if (this.pngCache.has(sprite.key)) return this.pngCache.get(sprite.key)!
    const buf = sprite.pngReader()
    const dec = buf ? decodePng(buf) : null
    this.pngCache.set(sprite.key, dec)
    return dec
  }

  getDecodedOverlay(sprite: SpriteAsset): DecodedPng | null {
    if (!sprite.overlayKey || !sprite.overlayReader) return null
    if (this.overlayPngCache.has(sprite.overlayKey)) return this.overlayPngCache.get(sprite.overlayKey)!
    const buf = sprite.overlayReader()
    const dec = buf ? decodePng(buf) : null
    this.overlayPngCache.set(sprite.overlayKey, dec)
    return dec
  }

  resolveSprite(rawSpriteName: string): SpriteAsset | null {
    if (!rawSpriteName) return null
    const direct = this.sprites.get(rawSpriteName)
    if (direct) return direct
    if (!rawSpriteName.includes(':')) {
      return this.sprites.get(`minecraft:${rawSpriteName}`) ?? null
    }
    return null
  }

  sampleBlockFace(block: ClientBlockEntry, face: Face, uv: UVRect = { u0: 0, v0: 0, u1: 1, v1: 1 }): SampleResult | null {
    const faceInfo = block.faces[face]
    if (!faceInfo || faceInfo.quads <= 0) return null

    // Build ordered unique layer list (supports new multi-layer dumps & legacy single-sprite dumps)
    const rawLayers: ClientFaceQuad[] = faceInfo.layers && faceInfo.layers.length > 0
      ? faceInfo.layers
      : (faceInfo.sprite ? [{ sprite: faceInfo.sprite, tintIndex: faceInfo.tintIndex, tint: faceInfo.tint }] : [])

    interface ResolvedLayer {
      sprite     : SpriteAsset
      base       : DecodedPng
      overlay    : DecodedPng | null
      tintRgb    : [number, number, number]
      tinted     : boolean
      isAnim     : boolean
      frameW     : number
      frameH     : number
      baseIsBloom: boolean
      ovIsBloom  : boolean
    }
    const layers: ResolvedLayer[] = []
    for (const q of rawLayers) {
      if (!q.sprite) continue
      const sprite = this.resolveSprite(q.sprite)
      if (!sprite) continue
      const base = this.getDecodedBase(sprite)
      if (!base) continue
      const isAnim = sprite.mcmeta.animated || (base.height > base.width && base.height % base.width === 0)
      const frameW = base.width
      const frameH = isAnim ? Math.min(base.width, base.height) : base.height
      const tinted = Boolean(q.tint && q.tint.startsWith('#'))
      const tintRgb = tinted ? hexToRgb(q.tint) : [255, 255, 255] as [number, number, number]
      const overlay = this.getDecodedOverlay(sprite)
      const baseIsBloom = sprite.mcmeta.bloomLayer || sprite.mcmeta.ctmLight > 0
      const ovIsBloom = Boolean(overlay && sprite.overlayMcmeta && (sprite.overlayMcmeta.bloomLayer || sprite.overlayMcmeta.ctmLight > 0))
      layers.push({ sprite, base, overlay, tintRgb, tinted, isAnim, frameW, frameH, baseIsBloom, ovIsBloom })
    }
    if (layers.length === 0) return null

    // Choose sampling grid from the highest-resolution layer (preserving frame 0 for animations)
    const refW = Math.max(...layers.map(l => l.frameW))
    const refH = Math.max(...layers.map(l => l.frameH))
    const px0 = Math.max(0, Math.min(refW - 1, Math.floor(uv.u0 * refW)))
    const py0 = Math.max(0, Math.min(refH - 1, Math.floor(uv.v0 * refH)))
    const px1 = Math.max(px0 + 1, Math.min(refW, Math.ceil(uv.u1 * refW)))
    const py1 = Math.max(py0 + 1, Math.min(refH, Math.ceil(uv.v1 * refH)))

    let totalPx = 0
    let alphaWeightSum = 0
    let sr = 0
    let sg = 0
    let sb = 0
    let sr2 = 0
    let sg2 = 0
    let sb2 = 0

    let bloomWeightSum = 0
    let br = 0
    let bg = 0
    let bb = 0
    let anyBloomLayer = false
    let maxCtmLight = 0
    let primarySource: BloomSource = 'none'

    for (const l of layers) {
      if (l.baseIsBloom || l.ovIsBloom) anyBloomLayer = true
      maxCtmLight = Math.max(maxCtmLight, l.sprite.mcmeta.ctmLight, l.ovIsBloom ? l.sprite.overlayMcmeta?.ctmLight ?? 0 : 0)
    }

    for (let y = py0; y < py1; y++) {
      for (let x = px0; x < px1; x++) {
        totalPx++
        const u = (x + 0.5) / refW
        const v = (y + 0.5) / refH

        // Porter-Duff src-over compositing across all quad layers + companion glow overlays
        let cr = 0
        let cg = 0
        let cb = 0
        let ca = 0 // 0..1

        let pxBloomA = 0
        let pxBr = 0
        let pxBg = 0
        let pxBb = 0
        let pxBloomFromOv = false

        for (const l of layers) {
          const lx = Math.min(l.frameW - 1, Math.floor(u * l.frameW))
          const ly = Math.min(l.frameH - 1, Math.floor(v * l.frameH))
          const bi = (ly * l.base.width + lx) * 4
          const ba = l.base.rgba[bi + 3] / 255
          if (ba > 0) {
            const lr = (l.base.rgba[bi] * l.tintRgb[0]) / 255
            const lg = (l.base.rgba[bi + 1] * l.tintRgb[1]) / 255
            const lb = (l.base.rgba[bi + 2] * l.tintRgb[2]) / 255
            const outA = ba + ca * (1 - ba)
            if (outA > 0) {
              cr = (lr * ba + cr * ca * (1 - ba)) / outA
              cg = (lg * ba + cg * ca * (1 - ba)) / outA
              cb = (lb * ba + cb * ca * (1 - ba)) / outA
              ca = outA
            }
            if (l.baseIsBloom && !l.ovIsBloom && ba > pxBloomA) {
              pxBloomA = ba
              pxBr = lr
              pxBg = lg
              pxBb = lb
            }
          }

          if (l.overlay) {
            const ovFrameH = l.overlay.height > l.overlay.width && l.overlay.height % l.overlay.width === 0
              ? l.overlay.width
              : l.overlay.height
            const ox = Math.min(l.overlay.width - 1, Math.floor(u * l.overlay.width))
            const oy = Math.min(ovFrameH - 1, Math.floor(v * ovFrameH))
            const oi = (oy * l.overlay.width + ox) * 4
            const oa = l.overlay.rgba[oi + 3] / 255
            if (oa > 0) {
              const or = l.overlay.rgba[oi]
              const og = l.overlay.rgba[oi + 1]
              const ob = l.overlay.rgba[oi + 2]
              const outA = oa + ca * (1 - oa)
              if (outA > 0) {
                cr = (or * oa + cr * ca * (1 - oa)) / outA
                cg = (og * oa + cg * ca * (1 - oa)) / outA
                cb = (ob * oa + cb * ca * (1 - oa)) / outA
                ca = outA
              }
              if (l.ovIsBloom) {
                pxBloomA = oa
                pxBr = or
                pxBg = og
                pxBb = ob
                pxBloomFromOv = true
              }
            }
          }
        }

        // Accumulate continuous alpha coverage (so semi-transparent glass reports e.g. 0.45, not 1.0)
        if (ca > 0) {
          alphaWeightSum += ca
          sr += cr * ca
          sg += cg * ca
          sb += cb * ca
          sr2 += cr * cr * ca
          sg2 += cg * cg * ca
          sb2 += cb * cb * ca
        }

        if (pxBloomA > 0) {
          bloomWeightSum += pxBloomA
          br += pxBr * pxBloomA
          bg += pxBg * pxBloomA
          bb += pxBb * pxBloomA
          if (pxBloomFromOv) primarySource = 'overlay'
          else if (primarySource === 'none') primarySource = 'base'
        }
      }
    }

    const avgR = alphaWeightSum > 0 ? sr / alphaWeightSum : 0
    const avgG = alphaWeightSum > 0 ? sg / alphaWeightSum : 0
    const avgB = alphaWeightSum > 0 ? sb / alphaWeightSum : 0
    const varR = alphaWeightSum > 0 ? Math.max(0, sr2 / alphaWeightSum - avgR * avgR) : 0
    const varG = alphaWeightSum > 0 ? Math.max(0, sg2 / alphaWeightSum - avgG * avgG) : 0
    const varB = alphaWeightSum > 0 ? Math.max(0, sb2 / alphaWeightSum - avgB * avgB) : 0
    const stdDev = Math.round(Math.sqrt((varR + varG + varB) / 3) * 10) / 10

    const avgRgb: [number, number, number] = [Math.round(avgR), Math.round(avgG), Math.round(avgB)]
    const alphaCoverage = totalPx > 0 ? Math.round((alphaWeightSum / totalPx) * 1000) / 1000 : 0
    const bloomCoverage = totalPx > 0 ? Math.round((bloomWeightSum / totalPx) * 1000) / 1000 : 0
    const bloomRgb: [number, number, number] | null = bloomWeightSum > 0
      ? [Math.round(br / bloomWeightSum), Math.round(bg / bloomWeightSum), Math.round(bb / bloomWeightSum)]
      : null

    const bloomSource: BloomSource = anyBloomLayer && bloomWeightSum > 0
      ? primarySource
      : block.light > 0
        ? 'lightValue'
        : 'none'
    const glowing = bloomSource === 'base' || bloomSource === 'overlay'
    const bloomLight = Math.max(block.light, maxCtmLight)
    const primary = layers[0]

    return {
      blockId      : block.id,
      mod          : block.mod,
      face,
      sprite       : primary.sprite.key,
      uv,
      avgRgb,
      hex          : rgbToHex(avgRgb[0], avgRgb[1], avgRgb[2]),
      hsl          : rgbToHsl(avgRgb[0], avgRgb[1], avgRgb[2]),
      oklab        : rgbToOklab(avgRgb[0], avgRgb[1], avgRgb[2]),
      stdDev,
      alphaCoverage,
      animated     : layers.some(l => l.isAnim),
      tinted       : layers.some(l => l.tinted),
      renderLayer  : block.layer,
      lightValue   : block.light,
      glowing,
      bloomLight,
      bloomCoverage,
      bloomRgb,
      bloomHex     : bloomRgb ? rgbToHex(bloomRgb[0], bloomRgb[1], bloomRgb[2]) : null,
      bloomSource,
      sourcePack   : primary.sprite.source,
      overlaySource: layers.find(l => l.sprite.overlaySource)?.sprite.overlaySource,
      layerCount   : layers.length,
    }
  }

  close(): void {
    for (const z of this.zips) z.close()
    this.zips.length = 0
  }
}

export function loadClientBlockDump(dumpPath = '.cache/lt/client_block_faces.json'): ClientBlockDump {
  return JSON.parse(readFileSync(dumpPath, 'utf8')) as ClientBlockDump
}

export function buildPaletteIndex(
  repoRoot = process.cwd(),
  dumpPath = '.cache/lt/client_block_faces.json',
  outPath = '.cache/lt/block_palette_index.json',
  opts: { vanillaJar?: string } = {}
): PaletteIndex {
  const dump = loadClientBlockDump(dumpPath)
  const atlas = new TextureAtlasIndex(repoRoot, opts)
  const blocks: PaletteIndex['blocks'] = {}
  let bloomBlockCount = 0

  try {
    for (const entry of dump.blocks) {
      const faceResults = {} as PaletteIndex['blocks'][string]['faces']
      let okCount = 0
      let hasBloom = false
      for (const face of FACES) {
        const res = atlas.sampleBlockFace(entry, face)
        if (!res) continue
        okCount++
        if (res.glowing) hasBloom = true
        faceResults[face] = {
          sprite       : res.sprite,
          tint         : entry.faces[face]?.tint ?? '',
          hex          : res.hex,
          rgb          : res.avgRgb,
          hsl          : res.hsl,
          oklab        : res.oklab,
          stdDev       : res.stdDev,
          alphaCoverage: res.alphaCoverage,
          animated     : res.animated,
          glowing      : res.glowing,
          bloomLight   : res.bloomLight,
          bloomCoverage: res.bloomCoverage,
          bloomHex     : res.bloomHex,
          bloomSource  : res.bloomSource,
        }
      }
      if (okCount === 0) continue
      if (hasBloom) bloomBlockCount++
      blocks[entry.id] = {
        id      : entry.id,
        mod     : entry.mod,
        light   : entry.light,
        layer   : entry.layer,
        fullCube: entry.fullCube,
        opaque  : entry.opaque,
        faces   : faceResults,
      }
    }
  }
  finally {
    atlas.close()
  }

  const index: PaletteIndex = {
    generatedAt: new Date().toISOString(),
    blockCount : Object.keys(blocks).length,
    bloomBlockCount,
    blocks,
  }
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(index), 'utf8')
  return index
}

export interface QueryOptions {
  color?     : string
  face?      : Face
  uv?        : UVRect
  grid?      : number
  box?       : [number, number, number, number, number, number]
  glowing?   : boolean
  animated?  : boolean
  fullCube?  : boolean
  mod?       : string
  minBloom?  : number
  minLight?  : number
  maxStddev? : number
  minAlpha?  : number
  minL?      : number
  maxL?      : number
  limit?     : number
  vanillaJar?: string
}

export interface QueryHit {
  blockId      : string
  mod          : string
  face         : Face
  hex          : string
  bloomHex     : string | null
  dist         : number
  hsl          : [number, number, number]
  stdDev       : number
  alphaCoverage: number
  animated     : boolean
  glowing      : boolean
  bloomLight   : number
  bloomCoverage: number
  bloomSource  : BloomSource
  lightValue   : number
  sprite       : string
}

export function queryPalette(
  opts: QueryOptions,
  repoRoot = process.cwd(),
  dumpPath = '.cache/lt/client_block_faces.json',
  indexPath = '.cache/lt/block_palette_index.json'
): QueryHit[] {
  const face: Face = opts.face ?? 'north'
  const grid = opts.grid ?? (opts.box ? 32 : undefined)
  const uv = opts.box && grid ? boxToUV(grid, opts.box, face) : opts.uv
  const useLiveRegion = Boolean(uv && (uv.u0 !== 0 || uv.v0 !== 0 || uv.u1 !== 1 || uv.v1 !== 1))
  const targetLab = opts.color ? rgbToOklab(...hexToRgb(opts.color)) : null
  const hits: QueryHit[] = []

  if (useLiveRegion || !existsSync(indexPath)) {
    const dump = loadClientBlockDump(dumpPath)
    const atlas = new TextureAtlasIndex(repoRoot, { vanillaJar: opts.vanillaJar })
    try {
      for (const entry of dump.blocks) {
        if (opts.mod && entry.mod !== opts.mod) continue
        if (opts.fullCube && !entry.fullCube) continue
        const res = atlas.sampleBlockFace(entry, face, uv ?? { u0: 0, v0: 0, u1: 1, v1: 1 })
        if (!res) continue
        if (opts.minLight !== undefined && res.bloomLight < opts.minLight) continue
        if (opts.glowing && !res.glowing) continue
        if (opts.animated && !res.animated) continue
        if (opts.minBloom !== undefined && res.bloomCoverage < opts.minBloom) continue
        if (opts.maxStddev !== undefined && res.stdDev > opts.maxStddev) continue
        if (res.alphaCoverage < (opts.minAlpha ?? 0.05)) continue
        if (opts.minL !== undefined && res.hsl[2] < opts.minL) continue
        if (opts.maxL !== undefined && res.hsl[2] > opts.maxL) continue
        const compareRgb = opts.glowing && res.bloomRgb ? res.bloomRgb : res.avgRgb
        const dist = targetLab ? oklabDist(rgbToOklab(...compareRgb), targetLab) : 0
        hits.push({
          blockId      : res.blockId,
          mod          : res.mod,
          face,
          hex          : res.hex,
          bloomHex     : res.bloomHex,
          dist         : Math.round(dist * 10000) / 10000,
          hsl          : res.hsl,
          stdDev       : res.stdDev,
          alphaCoverage: res.alphaCoverage,
          animated     : res.animated,
          glowing      : res.glowing,
          bloomLight   : res.bloomLight,
          bloomCoverage: res.bloomCoverage,
          bloomSource  : res.bloomSource,
          lightValue   : res.lightValue,
          sprite       : res.sprite,
        })
      }
    }
    finally {
      atlas.close()
    }
  }
  else {
    const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as PaletteIndex
    for (const entry of Object.values(idx.blocks)) {
      if (opts.mod && entry.mod !== opts.mod) continue
      if (opts.fullCube && !entry.fullCube) continue
      const f = entry.faces[face]
      if (!f) continue
      if (opts.glowing && !f.glowing) continue
      if (opts.animated && !f.animated) continue
      if (opts.minLight !== undefined && f.bloomLight < opts.minLight) continue
      if (opts.minBloom !== undefined && f.bloomCoverage < opts.minBloom) continue
      if (opts.maxStddev !== undefined && f.stdDev > opts.maxStddev) continue
      if (f.alphaCoverage < (opts.minAlpha ?? 0.05)) continue
      if (opts.minL !== undefined && f.hsl[2] < opts.minL) continue
      if (opts.maxL !== undefined && f.hsl[2] > opts.maxL) continue
      const compareLab = opts.glowing && f.bloomHex ? rgbToOklab(...hexToRgb(f.bloomHex)) : f.oklab
      const dist = targetLab ? oklabDist(compareLab, targetLab) : 0
      hits.push({
        blockId      : entry.id,
        mod          : entry.mod,
        face,
        hex          : f.hex,
        bloomHex     : f.bloomHex,
        dist         : Math.round(dist * 10000) / 10000,
        hsl          : f.hsl,
        stdDev       : f.stdDev,
        alphaCoverage: f.alphaCoverage,
        animated     : f.animated,
        glowing      : f.glowing,
        bloomLight   : f.bloomLight,
        bloomCoverage: f.bloomCoverage,
        bloomSource  : f.bloomSource,
        lightValue   : entry.light,
        sprite       : f.sprite,
      })
    }
  }

  hits.sort((a, b) => a.dist - b.dist || a.stdDev - b.stdDev || b.bloomCoverage - a.bloomCoverage)
  return hits.slice(0, opts.limit ?? 20)
}
