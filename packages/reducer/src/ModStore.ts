import type { Branch, ReducerConfig } from './config.js'

import type { MCInstance } from './minecraftinstance.js'
import type { ModdedAddon } from './Mod.js'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { naturalSort } from '@mctools/utils/natural-sort'
import levenshtein from 'fast-levenshtein'
import { join, resolve } from 'pathe'
import { glob, globSync } from 'tinyglobby'

import { createReducerCache } from './cache.js'
import { loadJarDeps } from './jarDeps.js'
import { DependencyLevel, Mod, purify } from './Mod.js'

/** Levenshtein gap below which a fuzzy filename match is considered ambiguous. */
const FUZZY_AMBIGUITY_THRESHOLD = 5

export type WarningKind = 'noAddon' | 'noDependencies' | 'missingDependency' | 'multipleMatches'

/**
 * Structured payload attached to a warning. Used by the FixDeps screen to
 * resolve missing dependencies via CurseForge lookup and to inspect orphan
 * jars via `mcmod.info`.
 */
export interface WarningData {
  /** The mod that reported the warning (e.g. the mod whose dep is missing). */
  parent?        : Mod
  /** Filename of the orphan jar (for `noAddon`). */
  fileName?      : string
  /** CurseForge addon id of the missing dependency (for `noDependencies`). */
  missingAddonId?: number
  /** Free-form identifier of the missing custom dependency (for `missingDependency`). */
  missingMod?    : string
}

export interface WarningEntry {
  kind   : WarningKind
  message: string
  /** Stable key used for deduplication across rebuilds. */
  key    : string
  /** Structured payload for downstream tooling (FixDeps, etc.). */
  data?  : WarningData
}

/**
 * Per-session cache used to deduplicate noisy warnings so the user only sees
 * each unique problem once, even across multiple ModStore rebuilds.
 */
export interface WarningCache {
  seen: Set<string>
  all : WarningEntry[]
}

export function createWarningCache(): WarningCache {
  return { seen: new Set(), all: [] }
}

function pushWarning(cache: WarningCache, entry: WarningEntry) {
  if (cache.seen.has(entry.key)) return
  cache.seen.add(entry.key)
  cache.all.push(entry)
}

export interface ModStoreLoadResult {
  mods    : Mod[]
  warnings: WarningEntry[]
}

export class ModStore {
  readonly mods    : Mod[] = []
  /** Warnings generated during this load, before being merged into the shared cache. */
  readonly warnings: WarningEntry[] = []

  private constructor() {}

  /**
   * Build the roster. `mcPath` is the pack (instance manifest, config);
   * `modsPath` is where the jars are — the pack's own `mods/`, unless another
   * game dir built out of this same pack is being driven (`--server`).
   */
  static async load(
    mcPath: string,
    config: ReducerConfig,
    cache: WarningCache = createWarningCache(),
    modsPath: string = join(mcPath, 'mods')
  ): Promise<ModStore> {
    const store = new ModStore()
    await store.init(mcPath, config, cache, modsPath)
    return store
  }

  private async init(mcPath: string, config: ReducerConfig, cache: WarningCache, modsPath: string) {
    const mcInstance = JSON.parse(
      await readFile(join(mcPath, 'minecraftinstance.json'), 'utf8')
    ) as MCInstance

    Mod.modsPath = modsPath
    const fetched = await fetchInModsDirAsync(Mod.modsPath, [
      '*.jar?(.disabled)?(.disabled)?(.disabled)?(.disabled)',
      '*.jar',
    ])

    for (const fileName of new Set(fetched)) {
      const addon = findAddonByFilename(mcInstance.installedAddons, fileName)
      const mod = new Mod(fileName, addon)
      if (addon) {
        addon.mod = mod
      }
      else {
        this.warn(cache, {
          kind   : 'noAddon',
          key    : `noAddon:${fileName}`,
          message: mod.displayRaw,
          data   : { parent: mod, fileName },
        })
      }
      this.mods.push(mod)
    }

    const providedIds = new Set<number>()
    const providedModids = new Set<string>()
    for (const p of config.provided ?? []) {
      if (typeof p === 'number') providedIds.add(p)
      else providedModids.add(p.trim().toLowerCase())
    }
    const hasCleanroomMod = this.mods.some(m => purify(m.fileName)?.toLowerCase().includes('cleanroom-relauncher'))
    const isCleanroom = hasCleanroomMod
      || mcInstance.baseModLoader?.name?.toLowerCase().includes('cleanroom')
      || existsSync(join(mcPath, 'config', 'relauncher.json'))
    if (isCleanroom) {
      providedIds.add(419286) // MixinBooter (built into Cleanroom)
      providedIds.add(357178) // MixinBootstrap (built into Cleanroom)
      providedModids.add('mixinbooter')
      providedModids.add('mixinbootstrap')
    }

    // CF-defined dependencies
    for (const m of this.mods) {
      const cfDependencies = m.addon?.installedFile.dependencies ?? []
      const required = cfDependencies.filter(({ type }) => type === DependencyLevel.Required)
      const deps = required.map((d) => {
        if (providedIds.has(d.addonId)) return undefined
        const r = mcInstance.installedAddons.find(o =>
          o.addonID === d.addonId
          || config.forks[d.addonId]?.includes(o.addonID)
        ) as ModdedAddon
        if (!r) {
          this.warn(cache, {
            kind   : 'noDependencies',
            key    : `noDeps:${m.fileName}:${d.addonId}`,
            message: `${m.addon?.name ?? m.fileNameNoExt} requires id ${d.addonId}`,
            data   : { parent: m, missingAddonId: d.addonId },
          })
        }
        return r?.mod
      })
        .filter((m): m is Mod => !!m)

      m.addDependency(deps)
    }

    // Embedded @Mod / mcmod.info dependencies (cached per jar)
    let jarCache: ReturnType<typeof createReducerCache> | undefined
    try {
      jarCache = createReducerCache(mcPath)
    }
    catch { /* read-only pack */ }
    const byModId = new Map<string, Mod[]>()
    const jarMetaMap = new Map<Mod, NonNullable<Awaited<ReturnType<typeof loadJarDeps>>>>()
    const CONCURRENCY = 16
    for (let i = 0; i < this.mods.length; i += CONCURRENCY) {
      const batch = this.mods.slice(i, i + CONCURRENCY)
      const results = await Promise.all(batch.map(async m => loadJarDeps(modsPath, m.fileName, jarCache).catch(() => null)))
      batch.forEach((m, idx) => {
        const info = results[idx]
        if (!info) return
        jarMetaMap.set(m, info)
        m.modids = info.modids
        for (const id of info.modids) {
          const arr = byModId.get(id) ?? []
          arr.push(m)
          byModId.set(id, arr)
        }
      })
    }
    for (const [m, info] of jarMetaMap) {
      for (const reqId of info.required) {
        if (providedModids.has(reqId)) continue
        const targets = byModId.get(reqId)
        if (targets?.length === 1) m.addDependency(targets[0])
      }
      if (info.needsScala) {
        const scala = byModId.get('scalar')
        if (scala?.length === 1) m.addDependency(scala[0])
      }
    }

    // Custom dependencies
    for (const [mod, dep] of flatTree(config.dependencies)) {
      const m = this.findMod(mod, cache)
      if (!m) continue
      const d = this.findMod(dep, cache)
      if (!d) {
        this.warn(cache, {
          kind   : 'missingDependency',
          key    : `missingDep:${m.fileName}:${dep}`,
          message: `Mod "${m.fileName}" must have dependency [${dep}] but none found`,
          data   : { parent: m, missingMod: dep },
        })
        continue
      }
      m.addDependency(d)
    }

    for (const [mod, dep] of flatTree(config.dependents)) {
      const m = this.findMod(mod, cache)
      if (!m) continue
      const d = this.findMod(dep, cache)
      if (!d) continue
      d.addDependency(m)
    }

    this.mods.sort((a, b) =>
      a.getDepsLevel() - b.getDepsLevel()
      || a.dependents.size - b.dependents.size
      || naturalSort(a.fileName ?? '', b.fileName ?? ''))
  }

  private warn(cache: WarningCache, entry: WarningEntry) {
    if (cache.seen.has(entry.key)) return
    pushWarning(cache, entry)
    this.warnings.push(entry)
  }

  private findMod(modRegexp: string, cache: WarningCache): Mod | undefined {
    let rgx: RegExp
    try {
      rgx = new RegExp(modRegexp, 'i')
    }
    catch {
      this.warn(cache, {
        kind   : 'missingDependency',
        key    : `badRegex:${modRegexp}`,
        message: `Invalid regex in config: "${modRegexp}"`,
      })
      return undefined
    }
    const list = this.mods.filter(m =>
      m.addon?.name === modRegexp
      || m.addon?.name.match(rgx)
      || rgx.test(m.fileName)
    )
    list.sort((a, b) => (a.addon?.name.length ?? 0) - (b.addon?.name.length ?? 0))
    if (list.length > 1) {
      this.warn(cache, {
        kind   : 'multipleMatches',
        key    : `multi:${modRegexp}:${list.map(m => m.fileName).join(',')}`,
        message: `Multiple matches of "${modRegexp}": ${list.map(m => m.addon?.name ?? m.fileName).join(', ')}`,
      })
    }
    return list[0]
  }
}

function flatTree(tree: Branch): [string, string][] {
  const result: [string, string][] = []
  Object.entries(tree).forEach(([trunk, branches]) => {
    for (const branch of [branches].flat()) {
      if (typeof branch === 'object' && branch !== null) {
        for (const b of Object.keys(branch)) result.push([trunk, b])
        result.push(...flatTree(branch))
      }
      else {
        result.push([trunk, branch])
      }
    }
  })
  return result
}

async function fetchInModsDirAsync(modsPath: string, patterns: string[]): Promise<string[]> {
  const all: string[] = []
  for (const p of patterns) {
    const found = await glob(p, { dot: true, cwd: resolve(modsPath) })
    all.push(...found)
  }
  if (!all.length) {
    // Re-check with the canonical pattern: the dir might exist but have no jars.
    const baseline = await glob('*.jar?(.disabled)', { dot: true, cwd: resolve(modsPath) })
    if (!baseline.length)
      throw new Error(`${modsPath} doesn't have mods in it (files ending with .jar and/or .disabled)`)
  }
  return all
}

/** Kept as a sync helper for the smoke test, mirrors the async version above. */
export function getFetchInModsDir(mods: string): (globPattern: string) => string[] {
  function fetchInModsDir(globPattern: string): string[] {
    return globSync(globPattern, { dot: true, cwd: resolve(mods) })
  }
  if (!fetchInModsDir('*.jar?(.disabled)').length)
    throw new Error(`${mods} doesn't have mods in it (files ends with .jar and/or .disabled)`)
  return fetchInModsDir
}

export function findAddonByFilename(addons: ModdedAddon[], fileName: string): ModdedAddon | undefined {
  const pureName = purify(fileName)

  const exact = addons.find(a => purify(a.installedFile.fileNameOnDisk) === pureName)
  if (exact) return exact

  if (addons.length === 0) return undefined

  const levArr = addons
    .map(a => ({
      lev  : levenshtein.get(purify(a.installedFile.fileNameOnDisk) ?? '', pureName ?? ''),
      addon: a,
    }))
    .sort((a, b) => a.lev - b.lev)

  const [best, second] = levArr
  if (second && second.lev - best.lev < FUZZY_AMBIGUITY_THRESHOLD) return undefined
  return best.addon
}

/**
 * Read the modpack name from minecraftinstance.json (preferred) or manifest.json,
 * falling back to the directory basename. Used to seed the theme palette.
 */
export async function readModpackName(mcPath: string): Promise<string> {
  try {
    const raw = await readFile(join(mcPath, 'minecraftinstance.json'), 'utf8')
    const data = JSON.parse(raw) as { name?: string, installedModpack?: { name?: string } }
    if (data.installedModpack?.name) return data.installedModpack.name
    if (data.name) return data.name
  }
  catch { /* fall through */ }
  try {
    const raw = await readFile(join(mcPath, 'manifest.json'), 'utf8')
    const data = JSON.parse(raw) as { name?: string }
    if (data.name) return data.name
  }
  catch { /* fall through */ }
  const parts = resolve(mcPath).split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] ?? 'Modpack'
}
