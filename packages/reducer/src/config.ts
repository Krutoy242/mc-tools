import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadConfig } from 'c12'
import { join } from 'pathe'
import * as YAML from 'yaml'
import { z } from 'zod'

/**
 * A mod-dependency tree. Each key is a mod name/regex; the value is either
 * a single dep, a list of deps, or a nested sub-tree for transitive deps.
 */
export interface Branch { [mod: string]: string | Branch | (string | Branch)[] }

const BranchSchema: z.ZodType<Branch> = z.lazy(() =>
  z.record(
    z.string(),
    z.union([
      z.string(),
      z.array(z.union([z.string(), BranchSchema])),
      BranchSchema,
    ])
  )
)

/**
 * Optional launcher override. Defaults to the bundled PrismLauncher (Windows).
 * Set `kind: 'command'` to drive any launcher via shell commands so the
 * published package isn't hard-wired to PrismLauncher.
 */
export const LauncherConfigSchema = z.object({
  kind        : z.enum(['prism', 'command']).default('prism'),
  /** Shell command used to (re)launch the game, for `kind: 'command'`. */
  launch      : z.string().optional(),
  /** Executable name to scan for the running game (default `javaw.exe`). */
  processName : z.string().optional(),
  /** Regex tested against process command lines to identify the game (default: the mc dir). */
  processMatch: z.string().optional(),
})

export type LauncherConfig = z.infer<typeof LauncherConfigSchema>

/**
 * How this pack signals "finished loading". All layers are optional and mod-
 * agnostic: the tool core only knows universal Forge/process signals; a pack
 * declares its own extra signals here (e.g. a world-join log pattern, a
 * companion mod TCP port). Absent layers are simply skipped — a bare Forge
 * launch still works via the universal "FML loaded + log quiet" fallback.
 */
export const ReadyConfigSchema = z.object({
  /** Pack-specific "fully ready" log line (regex), e.g. a world-join message. */
  logPattern: z.string().optional(),
  /** A port that starts accepting connections once the pack is ready (optional; 0 disables an inherited default). */
  tcpPort   : z.number().int().min(0).max(65535).optional(),
  /** Universal fallback: "loaded" if the log stays quiet this long after FML. */
  quietMs   : z.number().int().positive().default(8000),
  /** Absolute ceiling before giving up on a boot. */
  maxMs     : z.number().int().positive().default(900_000),
})

export type ReadyConfig = z.infer<typeof ReadyConfigSchema>

/**
 * A pack capability that only exists while one mod stays enabled. Purely
 * informational, and — like `ready` — declared by the pack so the core stays
 * mod-agnostic: non-interactive runs print a warning when the mod ends up
 * disabled, so an agent learns what it just lost before it tries to use it.
 */
export const CapabilitySchema = z.object({
  /** Free-form mod query (CF id / name / filename), resolved like a CLI arg. */
  mod     : z.string(),
  /** What stops working without it — phrased to follow "… is unavailable". */
  provides: z.string(),
})

export type Capability = z.infer<typeof CapabilitySchema>

/**
 * How to build and boot a dedicated server out of this pack.
 *
 * Every string here may be a literal *or* a reference to a file the pack
 * already maintains (`path/to/file#dotted.path`, see `server/refs.ts`), and
 * every list entry may expand to a whole list — so the loader build, the JVM
 * flags and the client-only projects are read where they are already written
 * down instead of being copied into a second list that goes stale.
 */
export const ServerInstallSchema = z.object({
  /** Loader build the server must match, e.g. `config/relauncher.json#selectedVersion`. */
  version  : z.string().optional(),
  /** Installer jar URL; `{version}` is substituted. */
  installer: z.string().optional(),
  /** Arguments passed to the installer jar (Forge/Cleanroom: `--installServer`). */
  args     : z.array(z.string()).default([]),
})

export type ServerInstallConfig = z.infer<typeof ServerInstallSchema>

export const ServerConfigSchema = z.object({
  /** Game directory of the server, relative to the pack. Disposable. */
  dir           : z.string().default('~server'),
  /** Jar to `java -jar`; `{version}` is substituted. */
  jar           : z.string().optional(),
  install       : ServerInstallSchema.optional(),
  /** Java binary, or a reference to one (a `javaw` path is corrected to `java`). */
  java          : z.string().optional(),
  jvmArgs       : z.array(z.string()).default([]),
  minRam        : z.string().default('2G'),
  maxRam        : z.string().default('4G'),
  /** Pack directories junctioned into the game dir — edits apply on next boot. */
  link          : z.array(z.string()).default([]),
  /** Pack directories copied once, because the server writes into them. */
  seed          : z.array(z.string()).default([]),
  /** Jars that must never reach the server (client-only, dev-only). */
  exclude       : z.array(z.string()).default([]),
  /** `server.properties` template, copied on first provision. */
  propertiesFrom: z.string().optional(),
  /** `server.properties` keys forced on that first write only. */
  properties    : z.record(z.string(), z.string()).default({}),
  /** Write `eula=true` — a local test server the user just asked to start. */
  eula          : z.boolean().default(true),
  /** Player to op; defaults to the one in the pack's `usernamecache.json`. */
  op            : z.string().optional(),
  /** Give the JVM its own console window (default: on Windows). */
  console       : z.boolean().optional(),
  /** Readiness signals; defaults to the universal dedicated-server ones. */
  ready         : ReadyConfigSchema.optional(),
  /** Capabilities lost with a disabled mod *on the server* (the pack's are client-side). */
  capabilities  : z.array(CapabilitySchema).default([]),
})

export type ServerConfig = z.infer<typeof ServerConfigSchema>

export const ReducerConfigSchema = z.object({
  dependencies: BranchSchema.default({}),
  dependents  : BranchSchema.default({}),
  forks       : z.record(z.string(), z.array(z.number())).default({}),
  /** Addon IDs or modids provided natively by the loader (e.g. Cleanroom MixinBooter). */
  provided    : z.array(z.union([z.number(), z.string()])).default([]),
  launcher    : LauncherConfigSchema.default({ kind: 'prism' }),
  ready       : ReadyConfigSchema.default({ quietMs: 8000, maxMs: 900_000 }),
  /** Logs scanned for ERROR/FATAL after load (skipped if absent). Warning-only. */
  scan        : z.array(z.string()).default(['crafttweaker.log']),
  /** Mods whose absence silently limits the harness (warning-only, CLI-only). */
  capabilities: z.array(CapabilitySchema).default([]),
  /** Dedicated server built out of this same pack (`--server`). */
  server      : ServerConfigSchema.default(() => ServerConfigSchema.parse({})),
})

export type ReducerConfig = z.infer<typeof ReducerConfigSchema>

function validate(raw: unknown, source: string): ReducerConfig {
  const res = ReducerConfigSchema.safeParse(raw ?? {})
  if (res.success) return res.data
  const issues = res.error.issues
    .map(i => `  - ${i.path.join('.') || '<root>'}: ${i.message}`)
    .join('\n')
  throw new Error(`Invalid reducer config (${source}):\n${issues}`)
}

const __dirname = dirname(fileURLToPath(import.meta.url))

type AnyConfig = Record<string, unknown>

const BUNDLED_FILENAMES = [
  'reducer.config.yml',
  'reducer.config.yaml',
  'reducer.config.json',
  'reducer.config.ts',
  'reducer.config.mts',
  'reducer.config.js',
  'reducer.config.mjs',
]

function findBundledDir(baseDir: string): string | undefined {
  for (const dir of [baseDir, join(baseDir, '../src')]) {
    if (BUNDLED_FILENAMES.some(name => existsSync(join(dir, name)))) return dir
  }
  return undefined
}

/**
 * Load and validate the bundled default `reducer.config.yml`. Falls back to
 * `../src` when running uncopied from `dist/` and throws explicitly if missing
 * so a broken build never silently drops all forks/dependencies.
 */
export async function loadBundledDefaultConfig(baseDir = __dirname): Promise<ReducerConfig> {
  const dir = findBundledDir(baseDir)
  if (!dir) {
    throw new Error(`Bundled reducer.config not found next to ${baseDir}`)
  }
  const bundled = await loadConfig<AnyConfig>({
    cwd        : dir,
    name       : 'reducer',
    rcFile     : false,
    globalRc   : false,
    packageJson: false,
  })
  return validate(bundled.config, 'bundled default')
}

export async function getConfig(cwd: string): Promise<ReducerConfig> {
  const defaultConfig = await loadBundledDefaultConfig(__dirname)

  const merged = (await loadConfig<AnyConfig>({
    cwd,
    name: 'reducer',
    defaultConfig,
  })).config

  return validate(merged, cwd)
}

/**
 * Append a fork mapping to the user's `<mcPath>/reducer.config.yml`,
 * preserving existing top-level keys, comments, and formatting. Reads the
 * current YAML if it exists, mutates `forks[originalAddonId]` to include
 * `forkAddonId`, and writes the file back. Returns the on-disk path written.
 *
 * Implementation notes:
 *  - Uses yaml v2's `Document` API (not the JS round-trip) so existing
 *    comments stay intact and the `forks:` keys remain numeric (item 4).
 *  - When `originalName` is provided, attaches it as an inline trailing
 *    comment on the entry — matching the `74072: [1242239] # Tinker's
 *    Construct` style used in the bundled config (item 3).
 */
export async function writeForkToConfig(
  mcPath          : string,
  originalAddonId : number,
  forkAddonId     : number,
  originalName?   : string
): Promise<string> {
  const filePath = join(mcPath, 'reducer.config.yml')
  let raw = ''
  try {
    raw = await readFile(filePath, 'utf8')
  }
  catch {
    /* file missing — start fresh */
  }

  const doc = raw ? YAML.parseDocument(raw) : new YAML.Document()
  if (!doc.contents || !YAML.isMap(doc.contents)) {
    doc.contents = new YAML.YAMLMap()
  }
  const root = doc.contents as YAML.YAMLMap

  let forksNode: YAML.YAMLMap
  const existingForks = root.get('forks', true)
  if (existingForks && YAML.isMap(existingForks)) {
    forksNode = existingForks
  }
  else {
    forksNode = new YAML.YAMLMap()
    root.set('forks', forksNode)
  }

  // Look up an existing list for this addon id; migrate any string-form key
  // to a numeric one so the output stays consistent (item 4).
  let listNode: YAML.YAMLSeq | undefined
  for (const candidate of [originalAddonId, String(originalAddonId)] as const) {
    const found = forksNode.get(candidate, true)
    if (found && YAML.isSeq(found)) {
      listNode = found
      if (typeof candidate === 'string') {
        forksNode.delete(candidate)
        forksNode.set(originalAddonId, listNode)
      }
      break
    }
  }
  if (!listNode) {
    listNode = new YAML.YAMLSeq()
    listNode.flow = true
    forksNode.set(originalAddonId, listNode)
  }

  const alreadyHas = listNode.items.some((item) => {
    const v = YAML.isScalar(item) ? item.value : item
    return v === forkAddonId
  })
  if (!alreadyHas) listNode.add(forkAddonId)

  // Attach inline trailing comment with the base mod's name (item 3). yaml
  // renders this as ` # <originalName>` after the value on the same line.
  if (originalName) {
    const pair = forksNode.items.find((p) => {
      const k = YAML.isScalar(p.key) ? p.key.value : p.key
      return Number(k) === originalAddonId
    })
    if (pair && pair.value && typeof pair.value === 'object') {
      (pair.value as YAML.Node).comment = originalName
    }
  }

  await writeFile(filePath, doc.toString(), 'utf8')
  return filePath
}

/**
 * Append a custom dependency `parent → dep` to the user's
 * `<mcPath>/reducer.config.yml`. Used by Fix Deps when the missing dependency is
 * a custom (name/regex) entry rather than a CurseForge addon: forks are keyed by
 * addon id, so a name-based dependency can't be a fork — instead we record the
 * picked mod's exact name as a satisfying dependency. Preserves existing keys,
 * comments and any deps already listed under `parent`.
 */
export async function writeDependencyToConfig(
  mcPath    : string,
  parentName: string,
  depName   : string
): Promise<string> {
  const filePath = join(mcPath, 'reducer.config.yml')
  let raw = ''
  try {
    raw = await readFile(filePath, 'utf8')
  }
  catch { /* file missing — start fresh */ }

  const doc = raw ? YAML.parseDocument(raw) : new YAML.Document()
  if (!doc.contents || !YAML.isMap(doc.contents)) doc.contents = new YAML.YAMLMap()
  const root = doc.contents as YAML.YAMLMap

  let depsNode: YAML.YAMLMap
  const existing = root.get('dependencies', true)
  if (existing && YAML.isMap(existing)) {
    depsNode = existing
  }
  else {
    depsNode = new YAML.YAMLMap()
    root.set('dependencies', depsNode)
  }

  const current = depsNode.get(parentName, true)
  if (current && YAML.isSeq(current)) {
    const has = current.items.some(i => (YAML.isScalar(i) ? i.value : i) === depName)
    if (!has) current.add(depName)
  }
  else if (current && YAML.isScalar(current)) {
    const seq = new YAML.YAMLSeq()
    seq.flow = true
    seq.add(current.value)
    if (current.value !== depName) seq.add(depName)
    depsNode.set(parentName, seq)
  }
  else {
    depsNode.set(parentName, depName)
  }

  await writeFile(filePath, doc.toString(), 'utf8')
  return filePath
}
