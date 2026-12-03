import type { ProcInfo } from './process.js'
import type { Launcher, LaunchOptions } from './types.js'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import process from 'node:process'
import { execa } from 'execa'
import { isAbsolute, join, normalize, resolve } from 'pathe'
import { forceKillTree, killProcess, listProcesses, running } from './process.js'

const IS_WIN = process.platform === 'win32'

/** Canonical, comparable form of a path (case-insensitive on Windows). */
function pathKey(p?: string): string {
  if (!p) return ''
  let s = normalize(p)
    .replace(/\\/g, '/')
    .replace(/^\/\/\?\//, '')
    .replace(/\/+$/, '')
  if (IS_WIN) s = s.toLowerCase()
  return s
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

/** Comparable form of a whole command line (slashes + case only, no normalize). */
function cmdKey(cmd: string): string {
  const s = cmd.replace(/\\/g, '/')
  return IS_WIN ? s.toLowerCase() : s
}

/** A resolved PrismLauncher instance and the roots it was found under. */
interface ResolvedInstance {
  /** Instance id — the folder name, what `--launch` takes. */
  id      : string
  /** Absolute path of the instance folder. */
  dir     : string
  dataDir : string
  /** All instance roots of `dataDir`, used to attribute running processes. */
  roots   : string[]
  /** `lastLaunchTime` from `instance.cfg` (epoch ms, 0 if never launched). */
  launched: number
}

/**
 * Every plausible PrismLauncher data dir, in priority order — *all* of them, so
 * the caller can pick the one that actually holds this pack instead of blindly
 * taking the first that exists (a stale AppData profile has a completely
 * different `InstanceDir` and would silently launch a different pack).
 */
async function findExecutableDir(exe: string): Promise<string | null> {
  try {
    const cmd = IS_WIN ? 'where' : 'which'
    const { stdout } = await execa(cmd, [exe], { timeout: 5000 })
    const first = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean)
    if (first) return normalize(resolve(first, '..'))
  }
  catch { /* not on PATH */ }
  return null
}

async function getPrismDataDirs(): Promise<string[]> {
  if (process.env.PRISMLAUNCHER_DATA_DIR) return [normalize(process.env.PRISMLAUNCHER_DATA_DIR)]
  const dirs: string[] = []
  const seen = new Set<string>()
  const addIfPortable = async (dir: string | null | undefined) => {
    if (!dir) return
    const norm = normalize(dir)
    const key = pathKey(norm)
    if (seen.has(key)) return
    try {
      await fs.access(join(norm, 'portable.txt'), fsConstants.R_OK)
      seen.add(key)
      dirs.push(norm)
    }
    catch { /* not portable here */ }
  }

  await addIfPortable(await findExecutableDir('prismlauncher'))
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (base) await addIfPortable(join(base, 'PrismLauncher'))
  }

  const envPaths = (await import('env-paths')).default
  const appData = envPaths('prismlauncher', { suffix: '' }).data
  const appNorm = normalize(appData)
  if (!seen.has(pathKey(appNorm))) {
    try {
      await fs.access(appData, fsConstants.R_OK)
      seen.add(pathKey(appNorm))
      dirs.push(appNorm)
    }
    catch { /* no roaming profile */ }
  }
  if (!dirs.length) {
    throw new Error('Cannot find PrismLauncher data dir. Set PRISMLAUNCHER_DATA_DIR or install PrismLauncher.')
  }
  return dirs
}

async function getInstanceDirs(dataDir: string): Promise<string[]> {
  const dirs: string[] = []
  try {
    const cfg = await fs.readFile(join(dataDir, 'prismlauncher.cfg'), 'utf-8')
    const match = cfg.match(/^InstanceDir=(.+)$/m)
    if (match) {
      let dir = match[1].trim()
      if (!isAbsolute(dir)) dir = join(dataDir, dir)
      dirs.push(normalize(dir))
    }
  }
  catch { /* ignore */ }
  dirs.push(join(dataDir, 'instances'))
  return dirs
}

/**
 * Game dir an instance folder runs, or `null` if it has none. Both the Prism
 * (`.minecraft`) and MultiMC (`minecraft`) layouts are accepted, as symlink,
 * NTFS junction or plain directory — an instance using the dotless name used to
 * be invisible here, which silently handed the launch to a *different* instance
 * pointing at the same pack.
 */
async function instanceGameDir(instancePath: string): Promise<string | null> {
  for (const name of ['.minecraft', 'minecraft']) {
    const linkPath = join(instancePath, name)
    try {
      const stats = await fs.lstat(linkPath)
      if (stats.isSymbolicLink()) {
        const target = await fs.readlink(linkPath)
        return isAbsolute(target) ? target : resolve(instancePath, target)
      }
      if (stats.isDirectory()) return linkPath
    }
    catch { /* not this layout */ }
  }
  return null
}

/** Every instance under `rootDir` whose game dir is `mcDir` (not just the first). */
async function findInstancesInDir(rootDir: string, mcDir: string): Promise<string[]> {
  let entries
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true })
  }
  catch {
    return []
  }
  const found: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const gameDir = await instanceGameDir(join(rootDir, entry.name))
    if (gameDir && samePath(gameDir, mcDir)) found.push(entry.name)
  }
  return found
}

/** `lastLaunchTime` of an instance (epoch ms); 0 when unknown/never launched. */
async function lastLaunchTime(instanceDir: string): Promise<number> {
  try {
    const cfg = await fs.readFile(join(instanceDir, 'instance.cfg'), 'utf-8')
    return Number(cfg.match(/^lastLaunchTime=(\d+)$/m)?.[1]) || 0
  }
  catch {
    return 0
  }
}

const LOADER_NAMES: Record<string, string> = {
  'com.mumfrey.liteloader'    : 'LiteLoader',
  'net.fabricmc.fabric-loader': 'Fabric',
  'net.minecraftforge'        : 'Forge',
  'net.neoforged'             : 'NeoForge',
  'org.quiltmc.quilt-loader'  : 'Quilt',
}

/**
 * One-line "what am I actually booting" summary from `mmc-pack.json`, e.g.
 * `MC 1.12.2 · Forge 14.23.5.2860`. Two instances can point at the same pack
 * with wildly different loaders/Java, so this goes into the launch log.
 */
async function packSummary(instanceDir: string): Promise<string | null> {
  interface Component { uid?: string, version?: string, cachedName?: string, cachedVersion?: string, dependencyOnly?: boolean }
  let components: Component[]
  try {
    const pack = JSON.parse(await fs.readFile(join(instanceDir, 'mmc-pack.json'), 'utf-8')) as { components?: Component[] }
    components = pack.components ?? []
  }
  catch {
    return null
  }
  const parts: string[] = []
  for (const c of components) {
    if (!c.uid || c.dependencyOnly || c.uid.startsWith('org.lwjgl')) continue
    const version = c.version ?? c.cachedVersion ?? ''
    if (c.uid === 'net.minecraft') parts.unshift(`MC ${version}`)
    else parts.push(`${LOADER_NAMES[c.uid] ?? c.cachedName ?? c.uid} ${version}`.trim())
  }
  return parts.join(' · ') || null
}

/**
 * Instance id a running process belongs to, or `null` if it can't be
 * attributed. PrismLauncher puts the instance's own `natives` dir on the JVM
 * command line, so a process under a known instance root is attributable with
 * certainty — and one attributed to *another* instance must never be treated as
 * ours (it is a different game the user is playing).
 */
function instanceIdInCmd(cmd: string, roots: string[]): string | null {
  const key = cmdKey(cmd)
  for (const root of roots) {
    const prefix = `${pathKey(root)}/`
    const at = key.indexOf(prefix)
    if (at < 0) continue
    const seg = key.slice(at + prefix.length).split(/[/"\s]/)[0]
    if (seg) return seg
  }
  return null
}

/**
 * Auto-join world handoff: the e2ee-agent mod reads `<gameDir>/e2ee-world.json`
 * written atomically before every launch (and consumes it after joining).
 * Default target is the ephemeral flat test world `TEST_E2EE_FLAT` recreated
 * from scratch unless `--no-recreate`, `--world <name>`, or `--menu` is passed.
 */
const WORLD_JSON_FILE = 'e2ee-world.json'
const LEGACY_WORLD_FILE = 'e2ee-world.txt'
export const DEFAULT_TEST_WORLD = 'TEST_E2EE_FLAT'

export interface WorldLaunchDescriptor {
  world        : string | null
  recreate     : boolean
  flat         : boolean
  gameMode     : 'SURVIVAL' | 'CREATIVE'
  difficulty   : 'NORMAL' | 'PEACEFUL' | 'EASY' | 'HARD'
  doMobSpawning: boolean
  menu         : boolean
}

export function resolveWorldLaunchDescriptor(opts: LaunchOptions = {}): WorldLaunchDescriptor {
  if (opts.menu || process.env.E2EE_MENU === '1') {
    return {
      world        : null,
      recreate     : false,
      flat         : true,
      gameMode     : 'SURVIVAL',
      difficulty   : 'NORMAL',
      doMobSpawning: false,
      menu         : true,
    }
  }
  const explicit = (opts.world ?? process.env.E2EE_FORCE_WORLD ?? '').trim()
  const world = explicit || DEFAULT_TEST_WORLD
  const isTestWorld = /^TEST_/i.test(world)
  const noRecreate = opts.recreate === false || process.env.E2EE_NO_RECREATE === '1'
  const recreate = isTestWorld && !noRecreate
  return {
    world,
    recreate,
    flat         : isTestWorld,
    gameMode     : 'SURVIVAL',
    difficulty   : 'NORMAL',
    doMobSpawning: false,
    menu         : false,
  }
}

export async function writeWorldDescriptor(mcDir: string, desc: WorldLaunchDescriptor): Promise<void> {
  const dst = join(mcDir, WORLD_JSON_FILE)
  const tmp = `${dst}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(desc, null, 2)}\n`, 'utf-8')
  await fs.rename(tmp, dst)
  // Remove legacy marker so an older e2ee-world.txt can never interfere.
  await fs.rm(join(mcDir, LEGACY_WORLD_FILE), { force: true }).catch(() => {})
}

/**
 * Windows + PrismLauncher launcher. Picks the most recently launched instance
 * whose game dir resolves to `mcDir`, launches the newest world with `--alive`,
 * and finds the game `javaw` by command-line cwd match (plus its crash-assistant
 * watchdog).
 */
/**
 * Select all running JVM PIDs belonging to `inst`, ordered with child
 * `RelaunchMainWrapper` PIDs first and parent `EntryPoint` PIDs after.
 * Processes attributable to a different instance are skipped outright.
 */
export function selectInstancePids(
  raw: ProcInfo[],
  inst: { roots: string[], id: string, dir: string, mcDir: string }
): number[] {
  const candidates = raw.filter((p) => {
    const lc = p.cmd.toLowerCase()
    if (lc.includes('mctools.reducer.server') || lc.includes('crash_assistant') || lc.includes('crashassistant')) return false
    return p.cmd.includes('EntryPoint') || p.cmd.includes('RelaunchMainWrapper')
  })
  const mcKey = pathKey(inst.mcDir)
  const dirKey = pathKey(inst.dir)
  const idKey = IS_WIN ? inst.id.toLowerCase() : inst.id

  const owned: ProcInfo[] = []
  const unattributed: ProcInfo[] = []
  for (const proc of candidates) {
    const owner = instanceIdInCmd(proc.cmd, inst.roots)
    if (owner !== null) {
      if (owner === idKey) owned.push(proc)
      continue // belongs to another instance
    }
    const cmd = cmdKey(proc.cmd)
    // An empty key would match every command line, i.e. claim another instance's JVM.
    if ((dirKey && cmd.includes(dirKey)) || (mcKey && cmd.includes(mcKey))) owned.push(proc)
    else unattributed.push(proc)
  }

  // Inherit ownership along parent -> child (e.g. EntryPoint -> RelaunchMainWrapper).
  const ownedSet = new Set(owned.map(p => p.pid))
  let grew = true
  while (grew) {
    grew = false
    for (let i = unattributed.length - 1; i >= 0; i--) {
      const p = unattributed[i]
      if (p.ppid !== undefined && ownedSet.has(p.ppid)) {
        owned.push(p)
        ownedSet.add(p.pid)
        unattributed.splice(i, 1)
        grew = true
      }
    }
  }

  if (!owned.length) {
    if (unattributed.length === 1) return [unattributed[0].pid]
    // Single parent+child unattributed relaunch pair.
    if (unattributed.length === 2) {
      const [a, b] = unattributed
      if (b.ppid === a.pid) return [b.pid, a.pid]
      if (a.ppid === b.pid) return [a.pid, b.pid]
    }
    return []
  }

  return owned
    .sort((a, b) => Number(b.cmd.includes('RelaunchMainWrapper')) - Number(a.cmd.includes('RelaunchMainWrapper')))
    .map(p => p.pid)
}

/** Order owned PIDs (RelaunchMainWrapper first) before the fallback gamePid so graceful close targets the game window. */
export function orderKillPids(gamePid: number, owned: number[]): number[] {
  return [...new Set([...owned, gamePid])]
}

/**
 * Every process this kill round must stop: the instance's own JVMs, the PID the
 * caller named, and any child of a PID already killed — a wrapper JVM spawned
 * between the CIM snapshot and the kill is orphaned by it, so parentage is gone
 * by the next round and only the previous round's set can attribute it.
 */
export function collectKillTargets(
  allProcs: ProcInfo[],
  inst: { roots: string[], id: string, dir: string, mcDir: string },
  opts: { gamePid: number, killed: Set<number> }
): number[] {
  const owned = selectInstancePids(allProcs, inst)
  const orphaned = allProcs
    .filter(p => p.ppid !== undefined && opts.killed.has(p.ppid))
    .map(p => p.pid)
  return [...new Set([...orderKillPids(opts.gamePid, owned), ...orphaned])]
    .filter(p => !opts.killed.has(p))
}

/** Find helper/watchdog PIDs (CrashAssistant etc.) tied to `gamePids` by jar path OR ppid. */
export function findRelatedHelperPids(allProcs: ProcInfo[], gamePids: number[]): number[] {
  const gameSet = new Set(gamePids)
  const helpers = new Set<number>()
  for (const proc of allProcs) {
    if (gameSet.has(proc.pid)) continue
    if (proc.ppid !== undefined && gameSet.has(proc.ppid)) {
      helpers.add(proc.pid)
      continue
    }
    for (const pid of gamePids) {
      if (new RegExp(`crash_assistant[\\\\/]${pid}_`, 'i').test(proc.cmd)) {
        helpers.add(proc.pid)
        break
      }
    }
  }
  return [...helpers]
}

/** Format the Windows `schtasks /tr` command string with safely quoted `instanceId`. */
export function formatSchtasksLaunchCmd(instanceId: string): string {
  const clean = instanceId.replace(/"/g, '')
  return `cmd.exe /c "prismlauncher --launch \\"${clean}\\" --alive"`
}

/**
 * Where the current launch attempt starts in `PrismLauncher-0.log`: the legacy
 * MultiMC wording, the modern per-instance "profile in use" warning that is
 * emitted immediately before a launch, or the JVM command line itself.
 */
const PRISM_LAUNCH_ANCHOR_RE = /Launching instance|is now in use|Debug: "-Duser\.language=/

/** A log line *level* that can hide a real launch failure (both old and new formats). */
const PRISM_ERROR_LEVEL_RE = /^\s*\d+(?:\.\d+)?\s+(?:[CF]\b|(?:Error|Critical|Fatal):)/

/** Failure wording that rides on a lower level (e.g. Prism's own MessageBox text). */
const PRISM_FAILURE_PHRASE_RE = /Could(?: not|n't) start java|Unable to start java|process crashed with exit code|exit code -?[1-9]|Instance is locked|unresolved dependencies|Authentication failed|Account[^\n]{0,200}?(?:error|fail\w*|expired|invalid)|(?:^|\W)(?:Invalid|No)\s+account\b/i

/**
 * Failures Prism retries on its own, or that never block a launch: news-feed and
 * metadata downloads, Qt window geometry complaints, and jar-parse noise. A
 * "Critical: launcher.task.net.download ... Failed ... feed.xml" line is routine.
 */
const PRISM_BENIGN_RE = /launcher\.task\.net|qt\.network|Failed to load news|setGeometry|Invalid type SINGLEFILE/i

/**
 * Extract launch-blocking lines from the *current* launch attempt of
 * `PrismLauncher-0.log`. Everything before the last launch anchor belongs to an
 * earlier run (including its `exit code`/`failed` lines), so it is dropped rather
 * than reported as this launch's failure.
 */
export function diagnosePrismLogText(text: string): string | null {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  let start = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PRISM_LAUNCH_ANCHOR_RE.test(lines[i])) {
      start = i
      break
    }
  }
  const bad = lines.slice(start)
    .filter(l => !PRISM_BENIGN_RE.test(l))
    .filter(l => PRISM_ERROR_LEVEL_RE.test(l) || PRISM_FAILURE_PHRASE_RE.test(l))
  if (!bad.length) return null
  return [...new Set(bad)].slice(-6).join('\n')
}

/**
 * Read `filePath` from byte `start` to EOF. Used to look only at what the
 * launcher wrote *after* this launch began: the log is shared with earlier runs
 * (including the one this process just killed), so its tail is not evidence.
 */
async function readFrom(filePath: string, start: number): Promise<string> {
  try {
    const size = (await fs.stat(filePath)).size
    const from = Math.max(0, Math.min(start, size))
    const len = size - from
    if (len <= 0) return ''
    const buffer = Buffer.alloc(len)
    const fd = await fs.open(filePath, 'r')
    try {
      await fd.read(buffer, 0, len, from)
    }
    finally {
      await fd.close()
    }
    return buffer.toString('utf8')
  }
  catch {
    return ''
  }
}

export class PrismLauncher implements Launcher {
  readonly name = 'prismlauncher'
  private instance? : ResolvedInstance
  /** `PrismLauncher-0.log` and the byte offset at which the current launch started. */
  private launchLog?: { path: string, offset: number }

  constructor(private readonly mcDir: string) {}

  /**
   * The instance to drive: of all instances whose game dir is `mcDir`, the one
   * the user launched most recently (`lastLaunchTime` in `instance.cfg`). Several
   * instances routinely point at one pack (a Java-8 and a Java-25 copy, say);
   * "last launched" follows whichever the user actually switched to, instead of
   * depending on readdir order — and renaming pack or instance changes nothing.
   */
  private async resolveInstance(): Promise<ResolvedInstance> {
    if (this.instance) return this.instance
    const searched: string[] = []
    const matches: ResolvedInstance[] = []

    for (const dataDir of await getPrismDataDirs()) {
      const roots = [...new Set(await getInstanceDirs(dataDir))]
      searched.push(...roots)
      for (const root of roots) {
        for (const id of await findInstancesInDir(root, this.mcDir)) {
          const dir = join(root, id)
          matches.push({ dataDir, dir, id, launched: await lastLaunchTime(dir), roots })
        }
      }
    }

    if (!matches.length) {
      throw new Error(`No PrismLauncher instance maps to ${this.mcDir}. Searched:\n  ${searched.join('\n  ')}`)
    }
    matches.sort((a, b) => b.launched - a.launched)
    this.instance = matches[0]
    return this.instance
  }

  /** `E2EE · MC 1.12.2 · Forge 14.23.5.2860` — one line, for the launch log. */
  async describe(): Promise<string> {
    const inst = await this.resolveInstance()
    const summary = await packSummary(inst.dir)
    return summary ? `${inst.id} · ${summary}` : inst.id
  }

  async getPid(): Promise<number | null> {
    const inst = await this.resolveInstance()
    const raw = await listProcesses(['javaw.exe', 'java.exe'])
    const pids = selectInstancePids(raw, {
      roots: inst.roots,
      id   : inst.id,
      dir  : inst.dir,
      mcDir: this.mcDir,
    })
    return pids[0] ?? null
  }

  /**
   * Record where `PrismLauncher-0.log` currently ends, so a later failure check
   * reads only what *this* attempt appends. Must run before the launcher process
   * is spawned; `launch()` calls it itself.
   */
  async markLaunchStart(): Promise<void> {
    const inst = await this.resolveInstance()
    const path = join(inst.dataDir, 'logs', 'PrismLauncher-0.log')
    this.launchLog = { path, offset: await fs.stat(path).then(s => s.size).catch(() => 0) }
  }

  async launch(opts: LaunchOptions = {}): Promise<void> {
    const inst = await this.resolveInstance()
    const { id: instanceId } = inst
    const desc = resolveWorldLaunchDescriptor(opts)
    await writeWorldDescriptor(this.mcDir, desc)
    // Snapshot where this attempt starts. Prism's log is append-only across runs,
    // so a `killed ...` / `exit code 1` line written seconds before this spawn
    // belongs to the previous JVM and must never be read as this launch failing.
    await this.markLaunchStart()
    const isSsh = process.env.SSH_CLIENT || process.env.SSH_CONNECTION || process.env.SSH_TTY
    if (isSsh) {
      const taskName = `PrismLaunch_${Date.now()}`
      await execa('schtasks', [
        '/create',
        '/tn',
        taskName,
        '/tr',
        formatSchtasksLaunchCmd(instanceId),
        '/sc',
        'once',
        '/st',
        '00:00',
        '/it',
        '/f',
      ])
      await execa('schtasks', ['/run', '/tn', taskName])
      await execa('schtasks', ['/delete', '/tn', taskName, '/f'])
      return
    }
    const args = ['--launch', instanceId, '--alive']
    spawn('prismlauncher', args, { detached: true, stdio: 'ignore' }).unref()
  }

  async kill(gamePid: number): Promise<void> {
    const inst = await this.resolveInstance()
    // A relauncher wrapper can spawn *after* the first snapshot (`EntryPoint` →
    // `RelaunchMainWrapper`), and killing its parent leaves it loading a whole pack
    // with nothing left to stop it. Keep re-listing: whoever is still standing is
    // either a fresh instance JVM or a child of one already killed in this round.
    const killed = new Set<number>()
    for (let round = 0; round < 3; round++) {
      const list = await listProcesses(['javaw.exe', 'java.exe'])
      const targets = collectKillTargets(list, {
        roots: inst.roots,
        id   : inst.id,
        dir  : inst.dir,
        mcDir: this.mcDir,
      }, { gamePid, killed })
      const alive = targets.filter(p => running(p))
      if (!alive.length) break
      for (const [i, pid] of alive.entries()) {
        // The first target gets a graceful window-close so Minecraft can flush saves.
        if (i === 0) await killProcess(pid)
        else await forceKillTree(pid)
        killed.add(pid)
      }
      for (const helper of findRelatedHelperPids(list, alive)) {
        if (running(helper)) {
          await forceKillTree(helper)
          killed.add(helper)
        }
      }
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }

  async diagnoseLaunchFailure(sinceTs: number, opts: { final?: boolean } = {}): Promise<string | null> {
    const parts: string[] = []
    const inst = await this.resolveInstance().catch(() => null)
    if (inst) {
      // `.lock` is PrismLauncher's normal mid-launch state: it exists from the
      // moment a launch starts until the instance is loaded, so it only says
      // "failed" once a final (timed-out) check has given up on the JVM.
      if (opts.final) {
        const lockPath = join(inst.dir, '.lock')
        const lockExists = await fs.stat(lockPath).then(() => true).catch(() => false)
        if (lockExists) parts.push(`PrismLauncher instance lock present: ${lockPath}`)
      }

      const logPath = this.launchLog?.path ?? join(inst.dataDir, 'logs', 'PrismLauncher-0.log')
      const st = await fs.stat(logPath).catch(() => null)
      if (st && st.mtimeMs >= sinceTs - 10_000) {
        // Only bytes appended since `launch()` are this attempt's output; fall back
        // to the tail when the file was never snapshotted (e.g. a manual launch).
        const offset = this.launchLog && this.launchLog.path === logPath && st.size >= this.launchLog.offset
          ? this.launchLog.offset
          : Math.max(0, st.size - 128 * 1024)
        const slice = await readFrom(logPath, offset)
        const logDiag = diagnosePrismLogText(slice)
        if (logDiag) parts.push(`PrismLauncher-0.log:\n${logDiag}`)
      }
    }
    if (IS_WIN) {
      try {
        const { stdout } = await execa('powershell', [
          '-NoProfile',
          '-Command',
          `Get-Process prismlauncher -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty MainWindowTitle`,
        ], { timeout: 5000 })
        for (const title of stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
          if (/error|fail|locked|crash|expired|invalid/i.test(title)) {
            parts.push(`PrismLauncher window: "${title}"`)
          }
        }
      }
      catch { /* best effort */ }
    }
    return parts.length ? parts.join('\n') : null
  }
}
