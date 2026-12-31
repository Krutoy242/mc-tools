import type { ActivityProbe, ActivityVerdict } from './activity.js'
import type { ClientTelemetry, Launcher, LaunchOptions, MonitorResult } from './types.js'
import { Buffer } from 'node:buffer'
import fs from 'node:fs/promises'
import net from 'node:net'
import process from 'node:process'
import { StringDecoder } from 'node:string_decoder'
import { join, relative } from 'pathe'
import { readAgentLease } from '../session/agentLease.js'
import { createActivityMonitor } from './activity.js'
import { describeLauncher } from './types.js'

const TICK_MS = 1000
const HEALTH_MS = 3000
// Full-pack boots can take well over 5 min; a short ceiling was the main cause of
// false "timeout" reports. Overridable via REDUCER_MONITOR_MAX_MS.
const DEFAULT_MAX_MS = 900_000
const DEFAULT_QUIET_MS = 8000
const DEFAULT_LAUNCH_MS = 120_000
const PORT_PROBE_MS = 2000 // don't hammer the socket every tick
// Universal Forge signal, present in EVERY Forge launch even with zero extra mods.
// Marks "mods finished loading / main menu imminent" — the mod-agnostic anchor for
// the readiness fallbacks. NOT a mod-specific line.
const FML_LOADED = /Forge Mod Loader has successfully loaded/i
// A boot that writes nothing for this long is worth calling out: the progress
// heartbeat repeats the same stale line, so without this a frozen launch and a
// slow one look identical.
const STALL_MS = 45_000

/**
 * Boot stages that legitimately go silent for minutes, and what the operator
 * needs to know while staring at a frozen progress line. Matched against the
 * last `debug.log` line — the only evidence there is while nothing is written.
 */
const STALL_HINTS: { match: RegExp, hint: string }[] = [
  {
    match: /CleanroomRelauncher|Preparing Cleanroom|JavaProvisioner/i,
    hint : 'the Cleanroom relauncher is fetching Cleanroom and its libraries. That is a download, not a hang — but the JVM ignores HTTP(S)_PROXY, so behind a proxy-only connection it stalls here forever. Watch ~/.cleanroom/relauncher for a growing *.tmp; if it never grows, add -Dhttps.proxyHost/-Dhttps.proxyPort to the launcher JVM args.',
  },
  {
    match: /saved with mod .* appears to be missing|Unidentified mapping from registry|Registry (?:Block|Item): Found a missing id from the world|Forge Mod Loader detected (?:missing|that the backup level\.dat)/i,
    hint : 'the world has missing mods or registry entries, so FML is sitting on the missing-registry-entries confirmation (GuiConfirmation) awaiting a click. Load a TEST_* world (auto-confirmed) or resolve the missing IDs — confirming on a real save DELETES those entries.',
  },
]

/** A `debug.log` line showing the world needs mods or registry entries this set lacks. */
const MISSING_MODS_RE = /saved with mod .* appears to be missing|Unidentified mapping from registry|Registry (?:Block|Item): Found a missing id from the world/i
const AUTO_CONFIRM_RE = /E2EE-AGENT Auto-confirmed GuiConfirmation/i

const DISCONNECT_RE = /lost connection:|ServerStopping|Stopping server|Stopping singleplayer server|Unloading dimension 0\b|You have just opened GuiDisconnected/i
const JOIN_START_RE = /Starting integrated minecraft server|E2EE-AGENT auto-joining/i
const BOOT_START_RE = /Forge Mod Loader version .* loading|Preparing Cleanroom|Launching minecraft/i
const LOADING_SCREENS = new Set(['GuiScreenWorking', 'GuiDownloadTerrain', 'GuiConnecting'])
export const FATAL_SCREEN_RE = /(?:InitError|MemoryError|FatalError|ErrorScreen|CrashScreen|CustomModLoadingError|ModsMissing|MissingMods|WrongMinecraft|DupesFound|DuplicateMods|SortingProblem|SortingException)/i
/**
 * Forge/FML lines that end a boot. The exception names carry no mandatory colon:
 * `Throwable.toString()` omits it when the message is null, which is normal for
 * `MultipleModsErrored` and custom subclasses. A `/`-delimited JVM descriptor
 * (`net/minecraftforge/.../MissingModsException`) is a classpath walk, not a
 * throw, hence the lookbehind.
 */
export const FATAL_BOOT_LOG_RE = /(?:There was a severe problem during mod loading|The state engine was in incorrect state|Errors? occurred during mod loading|(?<![/\w])(?:MissingModsException|MultipleModsErrored|CustomModLoadingErrorDisplayException|WrongMinecraftVersionException|DuplicateModsFoundException|ModSortingException)(?=[:\s]|$)|A problem occurred running the Server launcher|An exception was thrown, the game will display an error screen|Fatal FML error)/im

/**
 * Lines that merely *name* an FML failure class without being one: CleanMix
 * metadata cache walks (any level) and TRACE/DEBUG transform logs. Genuine
 * `[ERROR]`/`[FATAL]` lines from the same transformer are still inspected.
 */
const FATAL_CLASS_MENTION_RE = /Added class metadata|to metadata cache|\/(?:TRACE|DEBUG)\][^\n]*\[CleanMix\]|Mixins? (?:List|Config)/i

/**
 * Does this log text contain a genuine "mod loading failed" line? Class names
 * printed by mixin transforms are skipped — see `FATAL_CLASS_MENTION_RE`.
 */
export function hasFatalBootLine(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    if (FATAL_CLASS_MENTION_RE.test(line)) continue
    if (FATAL_BOOT_LOG_RE.test(line)) return true
  }
  return false
}

/** Extract missing registry IDs (e.g. `villagenames:lunaringoldbrick`) from debug.log text. */
export function extractMissingIds(text: string): string[] {
  const ids = new Set<string>()
  let inUnidentified = false
  for (const line of text.split(/\r?\n/)) {
    if (/Unidentified mapping from registry/i.test(line)) {
      inUnidentified = true
      continue
    }
    const m1 = line.match(/Found a missing id from the world\s+([\w.-]+:[\w./-]+)/i)
    if (m1) ids.add(m1[1])
    if (inUnidentified) {
      const m2 = line.match(/^(?:\s+(?:\[\d{2}:\d{2}:\d{2}\].*?:\s+)?|\[\d{2}:\d{2}:\d{2}\].*?:\s+)([a-z0-9_.-]+:[a-z0-9_./-]+):\s+\d+\s*$/)
      if (m2) ids.add(m2[1])
      else inUnidentified = false
    }
  }
  return [...ids]
}

/** Slice `text` to lines starting at the latest boot reset or `pattern` boundary. */
export function sliceCurrentAttempt(text: string, pattern?: RegExp): string {
  const lines = text.split(/\r?\n/)
  let start = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOOT_START_RE.test(lines[i]) || (pattern && pattern.test(lines[i]))) {
      start = i
      break
    }
  }
  return lines.slice(start).join('\n')
}

/**
 * True only if `pattern` occurred in `text` MORE RECENTLY than any boot reset,
 * disconnect, or integrated-server stop line.
 */
export function hasReadyAfterDisconnect(text: string, pattern: RegExp): boolean {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    if (pattern.test(line)) return true
    if (DISCONNECT_RE.test(line) || BOOT_START_RE.test(line)) return false
  }
  return false
}

/**
 * True if a disconnect/server-stop occurred more recently than the latest boot or
 * world-join start — proves an in-progress join aborted even if the GUI stayed on
 * GuiScreenWorking/GuiDownloadTerrain.
 */
export function hasDisconnectAfterJoinStart(text: string): boolean {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    if (DISCONNECT_RE.test(line)) return true
    if (JOIN_START_RE.test(line) || BOOT_START_RE.test(line)) return false
  }
  return false
}

/**
 * True if a missing-mods/registry line occurred more recently than any
 * `E2EE-AGENT Auto-confirmed GuiConfirmation`, join start, or boot reset.
 */
export function hasUnconfirmedMissingMods(text: string): boolean {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line) continue
    if (AUTO_CONFIRM_RE.test(line) || JOIN_START_RE.test(line) || BOOT_START_RE.test(line)) return false
    if (MISSING_MODS_RE.test(line)) return true
  }
  return false
}

/** Read latest automation state from `logs/e2ee-agent.jsonl` within the current boot. */
async function readRecentAgentLogState(mcDir: string, sinceMs = 0): Promise<{ screen?: string, stalled?: boolean, summary?: string } | null> {
  const p = join(mcDir, 'logs', 'e2ee-agent.jsonl')
  const txt = await tailText(p, 32 * 1024)
  if (!txt) return null
  const lines = txt.trim().split(/\r?\n/)
  let screen: string | undefined
  let stalled = false
  let summary: string | undefined
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim()
    if (!raw) continue
    try {
      const ev = JSON.parse(raw) as { ts?: string, event?: string, to?: string, screen?: string, summary?: string }
      if (sinceMs > 0 && typeof ev.ts === 'string') {
        const evTs = Date.parse(ev.ts)
        if (Number.isFinite(evTs) && evTs < sinceMs) break
      }
      if (ev.event === 'boot') break
      if (ev.event === 'tick_resume') {
        stalled = false
        if (!screen && typeof ev.screen === 'string') screen = ev.screen
      }
      else if (ev.event === 'tick_stall') {
        if (!screen) stalled = true
        if (!screen && typeof ev.screen === 'string') screen = ev.screen
      }
      else if (ev.event === 'gui_confirm_blocked' && (!screen || screen === 'GuiConfirmation')) {
        return { screen: 'GuiConfirmation', summary: ev.summary }
      }
      else if (ev.event === 'gui_confirm_auto' && !summary) {
        summary = ev.summary
      }
      else if (ev.event === 'screen' && !screen && typeof ev.to === 'string') {
        screen = ev.to
      }
      else if (ev.event === 'perf' && !screen && typeof ev.screen === 'string') {
        screen = ev.screen
      }
    }
    catch { /* skip partial line */ }
  }
  return screen || stalled ? { screen, stalled, summary } : null
}

/** Known cause for a boot frozen on `lastLine`, or `null` if we have no idea. */
export function stallHint(lastLine: string): string | null {
  return STALL_HINTS.find(h => h.match.test(lastLine))?.hint ?? null
}

function fmtDur(ms: number): string {
  const s = Math.round(ms / 1000)
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`
}

async function dbgMtimeMs(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).mtimeMs
  }
  catch {
    return 0
  }
}

/** Last non-empty line of a text blob, trimmed. */
function lastLineOf(text: string): string {
  const lines = text.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim()
    if (t) return t
  }
  return ''
}

const sleep = async (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function envInt(name: string, fallback: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}

/** True if something accepts a TCP connection on `port` (mod-agnostic liveness probe). */
export async function tcpOpen(port: number, host = '127.0.0.1', timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/** Query live telemetry from the e2ee-agent socket (`127.0.0.1:<port>`). Returns null on error/non-JSON. */
export async function queryAgentState(
  port = 6488,
  timeoutMs = 1500,
  shot = false
): Promise<ClientTelemetry | null> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    let buf = ''
    let settled = false
    const finish = (val: ClientTelemetry | null) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(val)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ cmd: 'state', shot })}\n`)
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try {
        const parsed = JSON.parse(buf.slice(0, nl)) as ClientTelemetry
        if (parsed && parsed.ok === true && typeof parsed.screen === 'string') {
          finish(parsed)
          return
        }
      }
      catch { /* non-JSON or dummy port */ }
      finish(null)
    })
    socket.once('timeout', () => finish(null))
    socket.once('error', () => finish(null))
  })
}

export function dbgLogPath(mcDir: string): string {
  return join(mcDir, 'logs', 'debug.log')
}

export function latestLogPath(mcDir: string): string {
  return join(mcDir, 'logs', 'latest.log')
}

export function ctLogPath(mcDir: string): string {
  return join(mcDir, 'crafttweaker.log')
}

interface LogTail {
  pos    : number
  pending: string
  decoder: StringDecoder
}

function createTail(startPos = 0): LogTail {
  return { pos: startPos, pending: '', decoder: new StringDecoder('utf8') }
}

/** Read newly appended, newline-terminated lines. Handles truncation/rotation. */
async function readNewLines(filePath: string, tail: LogTail): Promise<string[]> {
  let size: number
  try {
    size = (await fs.stat(filePath)).size
  }
  catch {
    return []
  }
  if (size < tail.pos) {
    tail.pos = 0
    tail.pending = ''
    tail.decoder = new StringDecoder('utf8')
  }
  if (size <= tail.pos) return []

  const len = size - tail.pos
  const buffer = Buffer.alloc(len)
  let bytesRead = 0
  const fd = await fs.open(filePath, 'r')
  try {
    ;({ bytesRead } = await fd.read(buffer, 0, len, tail.pos))
  }
  finally {
    await fd.close()
  }
  tail.pos += bytesRead

  const text = tail.pending + tail.decoder.write(buffer.subarray(0, bytesRead))
  const parts = text.split('\n')
  tail.pending = parts.pop() ?? ''
  return parts.map(l => l.endsWith('\r') ? l.slice(0, -1) : l)
}

async function sizeOf(p: string): Promise<number> {
  try {
    return (await fs.stat(p)).size
  }
  catch {
    return 0
  }
}

export async function readCraftTweakerErrors(mcDir: string): Promise<{ lines: string[], count: number }> {
  return scanLogErrors(mcDir, ['crafttweaker.log'])
}

/**
 * Scan the given log files (relative to `mcDir`) for ERROR/FATAL lines. Missing
 * files are silently skipped, so a pack without e.g. CraftTweaker just yields
 * nothing — the scan list is mod-agnostic and warning-only.
 */
export async function scanLogErrors(mcDir: string, files: string[]): Promise<{ lines: string[], count: number }> {
  const lines: string[] = []
  for (const rel of files) {
    try {
      const content = await fs.readFile(join(mcDir, rel), 'utf-8')
      for (const line of content.split('\n')) {
        if (/\b(?:ERROR|FATAL)\b/.test(line)) {
          const t = line.trim()
          if (t) lines.push(t)
        }
      }
    }
    catch { /* file absent — skip */ }
  }
  return { lines, count: lines.length }
}

/** Read the last `bytes` of a file as UTF-8 (best-effort, '' on any error). */
async function tailText(filePath: string, bytes: number): Promise<string> {
  try {
    const size = (await fs.stat(filePath)).size
    const start = Math.max(0, size - bytes)
    const len = size - start
    if (len <= 0) return ''
    const buffer = Buffer.alloc(len)
    const fd = await fs.open(filePath, 'r')
    try {
      await fd.read(buffer, 0, len, start)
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

/** Config-derived readiness signals a pack can declare (all optional). */
export interface ReadySignals {
  /** Pack "fully ready" line, e.g. a world-join message. */
  pattern?: RegExp
  /** Port that accepts connections once ready. */
  port?   : number
}

export interface ReadyVerdict {
  ready       : boolean
  /** How readiness was (or was not) decided. */
  reason      : string
  /** Is a game process alive at all? A dead game never becomes ready. */
  running     : boolean
  /** Observed live process PID when running. */
  pid?        : number | null
  /** True when the boot/client is stuck on a modal/disconnect and will not become ready on its own. */
  stalled?    : boolean
  /** Crash report / last FATAL block when an init-error screen or fatal state is detected. */
  diagnostics?: string
  /** Live telemetry from e2ee-agent when available. */
  telemetry?  : ClientTelemetry
}

export interface ProbeOptions {
  isServer?     : boolean
  shot?         : boolean
  /** Return ready at the main menu (only when the caller explicitly passes --menu). */
  menuOnly?     : boolean
  /** Lower bound timestamp for associating crash reports/logs with the current boot. */
  since?        : number
  /** Pre-resolved PID (e.g. from guardParallelAgent) to avoid duplicate process queries. */
  pid?          : number | null
  /** Optional activity monitor used when debug.log stalls pre-FML. */
  activityProbe?: ActivityProbe
}

export interface LogFreshnessEntry {
  name     : string
  relPath  : string
  exists   : boolean
  fresh    : boolean
  mtimeMs  : number
  ageMs    : number
  sizeBytes: number
  errors?  : number
  warnings?: number
}

/** Summarize freshness and error/warning counts for the pack's automation & game logs. */
export async function collectLogFreshness(mcDir: string, launchAt = 0, bootAtMs = 0): Promise<LogFreshnessEntry[]> {
  const now = Date.now()
  const anchorMs = launchAt > 0
    ? launchAt
    : (bootAtMs > 0 ? bootAtMs - 10_000 : now - 15 * 60_000)

  const targets: Array<{ name: string, relPath: string, countLevels?: boolean }> = [
    { name: 'debug.log', relPath: 'logs/debug.log', countLevels: true },
    { name: 'latest.log', relPath: 'logs/latest.log' },
    { name: 'crafttweaker.log', relPath: 'crafttweaker.log', countLevels: true },
    { name: 'e2ee-agent.jsonl', relPath: 'logs/e2ee-agent.jsonl' },
    { name: 'reducer-agent.jsonl', relPath: 'logs/reducer-agent.jsonl' },
  ]

  const newestCrash = await findNewestCrashReport(mcDir, 0)
  if (newestCrash) {
    targets.push({ name: 'crash-report', relPath: relative(mcDir, newestCrash) })
  }

  const out: LogFreshnessEntry[] = []
  for (const t of targets) {
    const full = join(mcDir, t.relPath)
    const st = await fs.stat(full).catch(() => null)
    if (!st) {
      out.push({ name: t.name, relPath: t.relPath, exists: false, fresh: false, mtimeMs: 0, ageMs: 0, sizeBytes: 0 })
      continue
    }
    const entry: LogFreshnessEntry = {
      name     : t.name,
      relPath  : t.relPath,
      exists   : true,
      fresh    : anchorMs > 0 ? st.mtimeMs >= anchorMs : true,
      mtimeMs  : st.mtimeMs,
      ageMs    : Math.max(0, now - st.mtimeMs),
      sizeBytes: st.size,
    }
    if (t.countLevels) {
      const slice = st.size <= 4 * 1024 * 1024 ? await fs.readFile(full, 'utf8').catch(() => '') : await tailText(full, 2 * 1024 * 1024)
      let errors = 0
      let warnings = 0
      for (const line of slice.split('\n')) {
        if (/\[(?:ERROR|FATAL)\]|\/(?:ERROR|FATAL)\]/.test(line)) errors++
        else if (/\[WARNING\]|\/WARN\]/.test(line)) warnings++
      }
      entry.errors = errors
      entry.warnings = warnings
    }
    out.push(entry)
  }
  return out
}

function evaluateAgentTelemetry(
  st: ClientTelemetry,
  opts: { menuOnly?: boolean, hasPattern?: boolean }
): { ready: boolean, stalled?: boolean, reason: string } {
  if (FATAL_SCREEN_RE.test(st.screen)) {
    return { ready: false, stalled: true, reason: `Minecraft initialization failed at ${st.screen}` }
  }
  if (st.screen === 'GuiConfirmation' || st.screen === 'GuiNotification') {
    const msg = st.notice ? ` — ${st.notice.replace(/\s+/g, ' ').slice(0, 140)}` : ''
    return { ready: false, stalled: true, reason: `stalled at ${st.screen}${msg}` }
  }
  if (st.screen === 'GuiDisconnected') {
    return { ready: false, stalled: true, reason: 'client disconnected (GuiDisconnected)' }
  }
  if (LOADING_SCREENS.has(st.screen)) {
    return { ready: false, reason: `loading world (${st.screen})` }
  }
  if (st.inWorld) {
    if (opts.menuOnly) {
      const worldTag = st.world?.folder ? ` (${st.world.folder})` : ''
      return { ready: false, stalled: true, reason: `in world${worldTag} — expected main menu (--menu)` }
    }
    if (st.screen === 'GuiGameOver') {
      return { ready: false, stalled: true, reason: 'player is dead (GuiGameOver)' }
    }
    if (st.paused || st.screen === 'GuiIngameMenu') {
      return { ready: false, reason: `in world but paused (${st.screen})` }
    }
    if (st.gameplay === 'stalled' || st.syncStalled) {
      return { ready: false, reason: `in world but client thread stalled (${st.screen})` }
    }
    if (st.playerReady === false) {
      const settle = st.worldSettleMs ?? 0
      return {
        ready : false,
        reason: settle < 2000 ? `world loaded, settling (${settle}/2000ms)` : `in world but player/server not ready (${st.gameplay}, screen=${st.screen})`,
      }
    }
    if (st.playerReady === undefined && !st.pos && !st.player) {
      return { ready: false, reason: 'in world but player snapshot unavailable' }
    }
    const worldTag = st.world?.folder ? ` ${st.world.folder}` : ''
    const playerTag = st.player?.name ? `, player=${st.player.name}` : ''
    return { ready: true, reason: `in world${worldTag} (${st.gameplay}${playerTag}, mouse=${st.mouseMode})` }
  }
  if (st.fmlLoaded) {
    if (opts.menuOnly) {
      if (st.screen === 'none') {
        return { ready: false, reason: 'mods loaded (FML) — waiting for menu' }
      }
      return { ready: true, reason: `mods loaded (FML), at main menu (${st.screen})` }
    }
    if (st.autoJoin === 'pending' || st.autoJoin === 'joining') {
      return { ready: false, reason: `auto-joining world${st.autoJoinWorld ? ` ${st.autoJoinWorld}` : ''} (${st.autoJoin})` }
    }
    if (st.autoJoin === 'failed' && opts.hasPattern !== false) {
      return { ready: false, stalled: true, reason: `auto-join failed at ${st.screen}` }
    }
    if (st.screen === 'none') {
      return { ready: false, reason: 'mods loaded (FML) — waiting for menu' }
    }
    return { ready: false, reason: `at main menu (${st.screen}) — world not loaded (pass --menu if you specifically want the main menu)` }
  }
  return { ready: false, reason: `still loading (${st.gameplay}, screen=${st.screen})` }
}

/**
 * Judge whether the game is loaded & ready *right now*, from current state only
 * (no launch). Requires world loaded + player alive & settled (>= 2s) unless
 * `opts.menuOnly` (--menu) is explicitly set.
 */
export async function probeReadyNow(
  mcDir   : string,
  signals : ReadySignals,
  launcher: Launcher,
  opts    : ProbeOptions = {}
): Promise<ReadyVerdict> {
  const pid = opts.pid !== undefined ? opts.pid : await launcher.getPid()
  const lease = readAgentLease(mcDir)
  const launchAt = lease?.launchedAt ?? 0
  // The agent port is global, so ask it on behalf of a missing PID only while our
  // own boot is in progress (a lease exists); otherwise another pack instance
  // answering on 6488 would be reported as ours.
  const preSt = !pid && !opts.isServer && signals.port && launchAt > 0
    ? await queryAgentState(signals.port, 1500, opts.shot ?? false)
    : null
  if (!pid && !preSt) return { ready: false, running: false, pid: null, reason: 'game is not running' }

  const dbgPath = dbgLogPath(mcDir)
  const dbgMtime = await dbgMtimeMs(dbgPath)
  const quiet = dbgMtime > 0 ? Math.max(0, Date.now() - dbgMtime) : 0

  const crashAnchor = opts.since ?? (launchAt > 0 ? launchAt : (dbgMtime > 0 ? dbgMtime - 30_000 : Date.now() - 60_000))
  const liveCrash = await findNewestCrashReport(mcDir, crashAnchor)
  const crashDiag = liveCrash
    ? { stalled: true, reason: 'crash report written while running', diagnostics: await deathReport(mcDir, crashAnchor) ?? undefined }
    : null

  // After `restart`/`restart --detach`, ignore debug.log from the previous boot until
  // the newly spawned JVM opens/writes it (fixes false ready right after launch).
  // A crash before the new debug.log exists and a JVM that never writes it (wedged,
  // or downloading in the Cleanroom relauncher slot) are still visible now, so those
  // two probes run first instead of answering "waiting" until the timeout.
  const freshLog = !(launchAt > 0 && dbgMtime < launchAt)
  const wedgeMs = envInt('REDUCER_MONITOR_WEDGE_MS', 90_000)

  if (!opts.isServer && signals.port) {
    const st = preSt ?? await queryAgentState(signals.port, 1500, opts.shot ?? false)
    if (st) {
      const ev = evaluateAgentTelemetry(st, { menuOnly: opts.menuOnly, hasPattern: Boolean(signals.pattern) })
      // A crash report is proof even while the socket still answers: an async or
      // integrated-server crash leaves a live client on a non-fatal screen.
      if (crashDiag && !ev.ready) {
        return { ready: false, running: true, pid: pid ?? null, ...crashDiag, reason: crashDiag.reason, telemetry: st }
      }
      if (ev.ready || ev.stalled) {
        return {
          ready  : ev.ready,
          running: true,
          pid    : pid ?? null,
          ...ev.stalled ? { stalled: true } : {},
          ...FATAL_SCREEN_RE.test(st.screen)
            ? { diagnostics: await deathReport(mcDir, crashAnchor) ?? undefined }
            : {},
          reason   : ev.reason,
          telemetry: st,
        }
      }

      // Agent socket answers on its own daemon thread even when the Minecraft Client
      // thread is deadlocked or the integrated server already disconnected/stopped.
      // Never skip fatal-log, disconnect, client-thread freeze, or wedge checks.
      const inLoadingScreen = LOADING_SCREENS.has(st.screen) || st.autoJoin === 'joining'
      let probedAct: ActivityVerdict | null | undefined
      const clientFrozenCandidate = st.fmlLoaded
        && st.serverThreadState !== 'RUNNABLE'
        && typeof st.lastTickAgeMs === 'number'
        && typeof st.lastRenderAgeMs === 'number'
        && st.lastTickAgeMs >= wedgeMs
        && st.lastRenderAgeMs >= wedgeMs
        && (dbgMtime === 0 ? launchAt === 0 : freshLog && quiet >= STALL_MS)
      if (clientFrozenCandidate) {
        let confirmed = !(opts.activityProbe && pid)
        if (opts.activityProbe && pid) {
          probedAct = await opts.activityProbe(pid, quiet)
          confirmed = Boolean(probedAct && (probedAct.kind === 'wedged' || probedAct.kind === 'halted' || probedAct.lowCpu === true))
        }
        if (confirmed) {
          const stateTag = st.clientThreadState ? ` (${st.clientThreadState})` : ''
          return {
            ready      : false,
            running    : true,
            pid        : pid ?? null,
            stalled    : true,
            reason     : `client thread frozen at ${st.screen}${stateTag} — no tick/render for ${fmtDur(Math.min(st.lastTickAgeMs!, st.lastRenderAgeMs!))}`,
            diagnostics: st.clientThreadStack || undefined,
            telemetry  : st,
          }
        }
      }

      if (freshLog) {
        const tail = await tailText(dbgPath, 256 * 1024)
        if (!st.fmlLoaded) {
          const fatalLog = await detectFatalBootLog(mcDir, opts.since ?? launchAt, tail, signals.pattern)
          if (fatalLog) {
            return { ready: false, running: true, pid: pid ?? null, stalled: true, reason: fatalLog.reason, diagnostics: fatalLog.diagnostics, telemetry: st }
          }
        }
        if (inLoadingScreen && quiet >= DEFAULT_QUIET_MS) {
          const wide = sliceCurrentAttempt(await tailText(dbgPath, 2 * 1024 * 1024), signals.pattern)
          if (hasDisconnectAfterJoinStart(wide)) {
            const last = lastLineOf(tail)
            return {
              ready      : false,
              running    : true,
              pid        : pid ?? null,
              stalled    : true,
              reason     : `world join aborted/disconnected while stuck on ${st.screen} (log silent for ${fmtDur(quiet)})`,
              diagnostics: [st.clientThreadStack, last ? `last debug.log line: ${last}` : ''].filter(Boolean).join('\n') || undefined,
              telemetry  : st,
            }
          }
          if (quiet >= STALL_MS && hasUnconfirmedMissingMods(wide)) {
            const ids = extractMissingIds(wide)
            const detail = ids.length ? `missing IDs: ${ids.slice(0, 8).join(', ')}` : 'the save needs mods this set lacks'
            return { ready: false, running: true, pid: pid ?? null, stalled: true, reason: `stalled at the missing-registry-entries confirmation (log silent for ${fmtDur(quiet)}) — ${detail}`, telemetry: st }
          }
        }
      }

      if (!opts.menuOnly && st.fmlLoaded && !st.inWorld && !inLoadingScreen && st.screen !== 'none'
        && (st.autoJoin === 'idle' || st.autoJoin === undefined) && freshLog && quiet >= Math.max(DEFAULT_QUIET_MS, 15_000)) {
        return { ready: false, running: true, pid: pid ?? null, stalled: true, reason: ev.reason, telemetry: st }
      }

      if (opts.activityProbe && pid && (!st.fmlLoaded || inLoadingScreen || (!st.inWorld && st.screen === 'none')) && quiet >= STALL_MS) {
        const act = probedAct !== undefined ? probedAct : await opts.activityProbe(pid, quiet)
        if (act && (act.kind === 'wedged' || act.kind === 'halted')) {
          return {
            ready      : false,
            running    : true,
            pid        : pid ?? null,
            stalled    : true,
            reason     : `${act.reason} at ${st.screen} — silent for ${fmtDur(quiet)}`,
            diagnostics: [act.detail, st.clientThreadStack].filter(Boolean).join('\n') || undefined,
            telemetry  : st,
          }
        }
      }

      return {
        ready    : false,
        running  : true,
        pid      : pid ?? null,
        reason   : ev.reason,
        telemetry: st,
      }
    }
  }

  if (crashDiag) {
    return { ready: false, running: true, pid: pid ?? null, ...crashDiag }
  }

  if (!freshLog) {
    const sinceLaunch = Date.now() - launchAt
    if (opts.activityProbe && !opts.isServer && pid && sinceLaunch >= STALL_MS) {
      const act = await opts.activityProbe(pid, sinceLaunch)
      if (act && (act.kind === 'wedged' || act.kind === 'halted')) {
        return {
          ready      : false,
          running    : true,
          pid        : pid ?? null,
          stalled    : true,
          reason     : `${act.reason} before the new boot wrote debug.log (${fmtDur(sinceLaunch)} since launch)`,
          diagnostics: act.detail,
        }
      }
    }
    return { ready: false, running: true, pid: pid ?? null, reason: 'waiting for new boot log (debug.log predates current launch)' }
  }

  const tail = await tailText(dbgPath, 256 * 1024)
  const readyInLog = Boolean(signals.pattern && hasReadyAfterDisconnect(tail, signals.pattern))
  // `FML_LOADED` precedes FMLServerAboutToStart/FMLServerStarting, so a server can
  // still die after it — only its own ready line proves it survived startup.
  const fatalCheckAllowed = !readyInLog && (!FML_LOADED.test(tail) || (opts.isServer && Boolean(signals.pattern)))
  if (fatalCheckAllowed) {
    const fatalLog = await detectFatalBootLog(mcDir, opts.since ?? launchAt, tail, signals.pattern)
    if (fatalLog) {
      return {
        ready      : false,
        running    : true,
        pid        : pid ?? null,
        stalled    : true,
        reason     : fatalLog.reason,
        diagnostics: fatalLog.diagnostics,
      }
    }
  }
  if (signals.pattern && !readyInLog && quiet >= DEFAULT_QUIET_MS) {
    const wide = sliceCurrentAttempt(await tailText(dbgPath, 2 * 1024 * 1024), signals.pattern)
    if (hasUnconfirmedMissingMods(wide)) {
      const ids = extractMissingIds(wide)
      const detail = ids.length ? `missing IDs: ${ids.slice(0, 8).join(', ')}` : 'the save needs mods this set lacks'
      return { ready: false, running: true, pid: pid ?? null, stalled: true, reason: `stalled at the missing-registry-entries confirmation (blank window, log silent for ${fmtDur(quiet)}) — ${detail}` }
    }
    if (!opts.isServer && quiet >= STALL_MS) {
      const agentLog = await readRecentAgentLogState(mcDir, launchAt)
      if (agentLog?.screen === 'GuiConfirmation') {
        return { ready: false, running: true, pid: pid ?? null, stalled: true, reason: `stalled at GuiConfirmation (log silent for ${fmtDur(quiet)})${agentLog.summary ? ` — ${agentLog.summary}` : ''}` }
      }
    }
  }
  if (opts.isServer && !signals.pattern && signals.port && await tcpOpen(signals.port)) {
    return { ready: true, running: true, pid: pid ?? null, reason: `port ${signals.port} is accepting connections` }
  }
  if (readyInLog) {
    if (!opts.isServer && opts.menuOnly) {
      return { ready: false, running: true, pid: pid ?? null, reason: 'in world (debug.log) — expected main menu (--menu)' }
    }
    // Only *our* agent answering means there is more to wait for; a foreign
    // listener on the port would otherwise defer readiness until the timeout.
    if (!opts.isServer && signals.port && await queryAgentState(signals.port, 400, false)) {
      return { ready: false, running: true, pid: pid ?? null, reason: 'joined world in log — waiting for e2ee-agent world/player readiness' }
    }
    return { ready: true, running: true, pid: pid ?? null, reason: 'ready line present in debug.log' }
  }
  if (FML_LOADED.test(tail)) {
    if (opts.isServer) {
      if (signals.pattern) {
        return { ready: false, running: true, pid: pid ?? null, reason: 'mods loaded (FML) — waiting for server ready line' }
      }
      return { ready: true, running: true, pid: pid ?? null, reason: 'mods loaded (FML), server ready' }
    }
    if (opts.menuOnly) {
      if (quiet < DEFAULT_QUIET_MS) {
        return { ready: false, running: true, pid: pid ?? null, reason: 'mods loaded (FML) — settling main menu' }
      }
      return { ready: true, running: true, pid: pid ?? null, reason: 'mods loaded (FML), at main menu' }
    }
    return {
      ready  : false,
      running: true,
      pid    : pid ?? null,
      reason : quiet < DEFAULT_QUIET_MS
        ? 'mods loaded (FML) — joining/loading world'
        : 'at main menu — world not loaded (pass --menu if you specifically want the main menu)',
    }
  }
  // Alive but pre-FML. Say whether it is *moving*: a silent debug.log is the only
  // way to tell a wedged boot from a slow one, and both look "still loading".
  if (quiet < STALL_MS) return { ready: false, running: true, pid: pid ?? null, reason: 'still loading (no FML-loaded line yet)' }
  const last = lastLineOf(tail)
  const hint = stallHint(last)
  if (opts.activityProbe && !opts.isServer && pid) {
    const act = await opts.activityProbe(pid, quiet)
    if (act && (act.kind === 'wedged' || act.kind === 'halted')) {
      return {
        ready      : false,
        running    : true,
        stalled    : true,
        reason     : `${act.reason} — silent for ${fmtDur(quiet)} — last line: ${last}${hint ? ` — ${hint}` : ''}`,
        diagnostics: act.detail,
      }
    }
    if (act && act.kind === 'active') {
      return {
        ready  : false,
        running: true,
        pid    : pid ?? null,
        reason : `still loading (${act.reason}), debug.log silent for ${fmtDur(quiet)} — last line: ${last}${hint ? ` — ${hint}` : ''}`,
      }
    }
  }
  return {
    ready  : false,
    running: true,
    pid    : pid ?? null,
    reason : `still loading, but debug.log has been silent for ${fmtDur(quiet)} — last line: ${last}${hint ? ` — ${hint}` : ''}`,
  }
}

export interface WaitOptions {
  /** Give up after this long with the game still loading. */
  timeoutMs     : number
  /** Poll period (default 2s). */
  pollMs?       : number
  /** How long the process may stay invisible right after a launch (default 60s). */
  launchMs?     : number
  /** Consecutive process-less polls before the game counts as dead (default 3). */
  strikes?      : number
  /** Only crash reports newer than this belong to this boot (default: now). */
  since?        : number
  isServer?     : boolean
  shot?         : boolean
  menuOnly?     : boolean
  activityProbe?: ActivityProbe
  onPoll?       : (verdict: ReadyVerdict, elapsed: number) => void
}

export interface WaitVerdict extends ReadyVerdict {
  outcome     : 'ready' | 'stalled' | 'dead' | 'timeout'
  /** Crash report / last FATAL block, when the game died. */
  diagnostics?: string
}

/**
 * Block until the game is ready — or until it is *provably never going to be*.
 * A dead game cannot become ready, so waiting out the timeout after the process
 * is gone only delays the report by minutes; `dead` is returned as soon as the
 * process has been missing for `strikes` polls (a few seconds of slack, because
 * a relauncher legitimately swaps the JVM mid-boot).
 */
export async function waitUntilReady(
  mcDir   : string,
  signals : ReadySignals,
  launcher: Launcher,
  opts    : WaitOptions
): Promise<WaitVerdict> {
  const pollMs = opts.pollMs ?? 2000
  const launchMs = opts.launchMs ?? DEFAULT_LAUNCH_MS / 2
  const strikes = opts.strikes ?? 3
  const start = Date.now()
  const since = opts.since ?? start
  const activityProbe = opts.activityProbe ?? (!opts.isServer ? createActivityMonitor(mcDir) : undefined)
  let everRan = false
  let misses = 0

  for (;;) {
    const verdict = await probeReadyNow(mcDir, signals, launcher, {
      isServer: opts.isServer,
      shot    : false,
      menuOnly: opts.menuOnly,
      since,
      activityProbe,
    })
    const elapsed = Date.now() - start
    if (verdict.ready) {
      if (opts.shot && !opts.isServer && signals.port) {
        const fresh = await queryAgentState(signals.port, 1500, true)
        if (fresh) verdict.telemetry = fresh
      }
      return { ...verdict, outcome: 'ready' }
    }
    if (verdict.stalled) {
      if (opts.shot && !opts.isServer && signals.port) {
        const fresh = await queryAgentState(signals.port, 1500, true)
        if (fresh) verdict.telemetry = fresh
      }
      return { ...verdict, outcome: 'stalled' }
    }
    if (verdict.running) {
      everRan = true
      misses = 0
    }
    else {
      misses++
    }
    opts.onPoll?.(verdict, elapsed)

    // Gone for good: it either died mid-boot or never started at all.
    if (misses >= strikes && (everRan || elapsed >= launchMs)) {
      const launchDiag = !everRan
        ? await launcher.diagnoseLaunchFailure?.(since, { final: true }).catch(() => null) ?? null
        : null
      return {
        ready  : false,
        running: false,
        outcome: 'dead',
        reason : everRan
          ? 'the game process died while loading'
          : `no game process appeared within ${Math.round(launchMs / 1000)}s of waiting`,
        diagnostics: [launchDiag, await deathReport(mcDir, since)].filter(Boolean).join('\n') || undefined,
      }
    }
    if (elapsed >= opts.timeoutMs) {
      if (verdict.running && opts.shot && !opts.isServer && signals.port) {
        const fresh = await queryAgentState(signals.port, 1500, true)
        if (fresh) verdict.telemetry = fresh
      }
      return { ...verdict, outcome: 'timeout' }
    }
    await sleep(pollMs)
  }
}

async function findNewestCrashReport(mcDir: string, afterTs: number): Promise<string | null> {
  const crashDir = join(mcDir, 'crash-reports')
  try {
    const entries = await fs.readdir(crashDir, { withFileTypes: true })
    const files = await Promise.all(
      entries
        .filter(e => e.isFile() && e.name.endsWith('.txt'))
        .map(async (e) => {
          const path = join(crashDir, e.name)
          const stat = await fs.stat(path)
          return { path, mtime: stat.mtimeMs }
        })
    )
    const recent = files.filter(f => f.mtime >= afterTs).sort((a, b) => b.mtime - a.mtime)
    return recent[0]?.path ?? null
  }
  catch {
    return null
  }
}

function extractFatalBlock(text: string, maxLines = 12, opts: { preferBootPattern?: boolean } = {}): string | null {
  const lines = text.split('\n')
  const bootIdx = (first: boolean) => first
    ? lines.findIndex(l => !FATAL_CLASS_MENTION_RE.test(l) && FATAL_BOOT_LOG_RE.test(l))
    : lines.findLastIndex(l => !FATAL_CLASS_MENTION_RE.test(l) && FATAL_BOOT_LOG_RE.test(l))
  // The boot-failure sentence is the closest thing to the cause and it precedes the
  // exception it names, so it wins over both an unrelated FATAL marker and the
  // throwable line further down (which is appended by the block anyway).
  let at = opts.preferBootPattern ? bootIdx(true) : -1
  if (at < 0) at = lines.findLastIndex(l => /\/FATAL\]/.test(l))
  if (at < 0) at = bootIdx(false)
  if (at < 0) return null
  const block = [lines[at].trim()]
  for (let i = at + 1; i < lines.length && block.length < maxLines; i++) {
    if (/^\[\d\d:\d\d:\d\d\]/.test(lines[i])) break // next log entry — throwable ended
    if (lines[i].trim()) block.push(lines[i].trimEnd())
  }
  return block.join('\n')
}

async function detectFatalBootLog(
  mcDir   : string,
  launchAt: number,
  dbgTail : string,
  pattern?: RegExp
): Promise<{ reason: string, diagnostics: string } | null> {
  const dbgPath = dbgLogPath(mcDir)
  let dbgSlice = sliceCurrentAttempt(dbgTail, pattern)
  if (!hasFatalBootLine(dbgSlice)) {
    const wide = await tailText(dbgPath, 4 * 1024 * 1024)
    dbgSlice = sliceCurrentAttempt(wide, pattern)
  }
  if (hasFatalBootLine(dbgSlice)) {
    const block = extractFatalBlock(dbgSlice, 16, { preferBootPattern: true })
    return { reason: 'fatal mod-loading error in debug.log', diagnostics: block ?? dbgSlice.match(FATAL_BOOT_LOG_RE)![0] }
  }

  const latest = latestLogPath(mcDir)
  const latestMtime = await dbgMtimeMs(latest)
  if (latestMtime > 0 && (launchAt <= 0 || latestMtime >= launchAt)) {
    const latestSlice = sliceCurrentAttempt(await tailText(latest, 512 * 1024), pattern)
    if (hasFatalBootLine(latestSlice)) {
      const block = extractFatalBlock(latestSlice, 16, { preferBootPattern: true })
      return { reason: 'fatal mod-loading error in latest.log', diagnostics: block ?? latestSlice.match(FATAL_BOOT_LOG_RE)![0] }
    }
  }
  return null
}

/**
 * Last FATAL entry of `debug.log` (up to 4MB back) or `latest.log` — the message
 * line plus the throwable printed under it.
 */
export async function lastFatal(mcDir: string, maxLines = 12): Promise<string | null> {
  const dbgPath = dbgLogPath(mcDir)
  const tail256 = await tailText(dbgPath, 256 * 1024)
  const hit1 = extractFatalBlock(tail256, maxLines)
  if (hit1) return hit1

  const size = await sizeOf(dbgPath)
  if (size > 256 * 1024) {
    const tail4m = sliceCurrentAttempt(await tailText(dbgPath, 4 * 1024 * 1024))
    const hit2 = extractFatalBlock(tail4m, maxLines)
    if (hit2) return hit2
  }

  const latest = await tailText(latestLogPath(mcDir), 512 * 1024)
  return extractFatalBlock(sliceCurrentAttempt(latest), maxLines)
}

/**
 * Why the game died: its crash report if one was written after `afterTs`,
 * otherwise the last FATAL block. `null` when the log says nothing at all.
 */
export async function deathReport(mcDir: string, afterTs: number): Promise<string | null> {
  const crash = await findNewestCrashReport(mcDir, afterTs)
  if (crash) return `${crash}\n${await readCrashSummary(crash)}`
  return lastFatal(mcDir)
}

async function readCrashSummary(crashPath: string): Promise<string> {
  const content = await fs.readFile(crashPath, 'utf-8')
  const lines = content.split('\n')
  const title = lines.find(l => l.startsWith('// ')) ?? ''
  const desc = lines.find(l => l.startsWith('Description:')) ?? ''
  const causeStart = lines.findIndex(l => /^[\w.]+(?:Exception|Error)/.test(l))
  const cause = causeStart >= 0 ? lines.slice(causeStart, causeStart + 6).join('\n') : ''
  return [title, desc, cause].filter(Boolean).join('\n')
}

/** Accumulated, read-only view of the running session passed to {@link MonitorOptions.onTick}. */
export interface MonitorTick {
  /** Every debug.log line since launch. */
  debugLog       : string[]
  /** Every crafttweaker.log line since launch. */
  craftTweakerLog: string[]
  /** ms since launch. */
  elapsed        : number
  /** True once a crash report has appeared. */
  crashed        : boolean
}

export interface MonitorOptions {
  /** Called every tick (~1s). Return `'stop'` to end monitoring early. */
  onTick?       : (tick: MonitorTick) => 'stop' | void | Promise<'stop' | void>
  /**
   * Heartbeat (~every few s) so a long boot shows progress instead of silence.
   * `stalledMs` is how long `debug.log` has gone unwritten — without it a frozen
   * launch prints the same line as a healthy one, only with a bigger clock.
   */
  onProgress?   : (info: { elapsed: number, lastLine: string, stalledMs: number, activity?: string }) => void
  /** Layer 1: pack "fully ready" line — matching it ends monitoring immediately. */
  readyPattern? : RegExp
  /** Layer 2: pack port that starts accepting connections once ready. */
  readyPort?    : number
  /** Layer 3: universal fallback — "loaded" if the log is quiet this long after FML. */
  quietMs?      : number
  maxMs?        : number
  launchMs?     : number
  /** Invoked right before launcher.launch() with the pre-launch epoch timestamp. */
  onLaunched?   : (launchTs: number) => void | Promise<void>
  /** Options forwarded to `launcher.launch(opts)`. */
  launchOpts?   : LaunchOptions
  /** Return `idle` at the main menu (only when `--menu` is explicitly set). */
  menuOnly?     : boolean
  /** True when monitoring a dedicated server rather than the client. */
  isServer?     : boolean
  /** Boot-activity probe override (tests, or a pack-specific sampler). */
  activityProbe?: ActivityProbe
  /** Diagnostic sink (stderr). */
  log?          : (msg: string) => void
}

const PROGRESS_MS = 5000

/**
 * Kill any running instance, launch a fresh one, and tail the logs until the
 * game goes idle / crashes / dies / times out — or until `onTick` returns
 * `'stop'`. Returns a structured outcome; never throws on a normal game crash.
 */
export async function restartAndMonitor(
  mcDir   : string,
  launcher: Launcher,
  opts    : MonitorOptions = {}
): Promise<MonitorResult> {
  const quietMs = opts.quietMs ?? envInt('REDUCER_MONITOR_QUIET_MS', DEFAULT_QUIET_MS)
  const maxMs = opts.maxMs ?? envInt('REDUCER_MONITOR_MAX_MS', DEFAULT_MAX_MS)
  const launchMs = opts.launchMs ?? DEFAULT_LAUNCH_MS
  const wedgeMs = envInt('REDUCER_MONITOR_WEDGE_MS', 90_000)
  const readyPattern = opts.readyPattern
  const readyPort = opts.readyPort
  const log = opts.log ?? (() => {})

  const dbg = dbgLogPath(mcDir)
  const latest = latestLogPath(mcDir)
  const ct = ctLogPath(mcDir)
  const activityProbe = opts.activityProbe ?? (!opts.isServer ? createActivityMonitor(mcDir) : undefined)

  const initialDbg = await sizeOf(dbg)
  const initialLatest = await sizeOf(latest)
  const initialCt = await sizeOf(ct)

  const existing = await launcher.getPid()
  if (existing) {
    await launcher.kill(existing)
    log(`killed existing ${launcher.name} PID ${existing}`)
    await sleep(1500) // let the OS release file handles before relaunch
  }

  const launchTs = Date.now()
  await opts.onLaunched?.(launchTs)
  await launcher.launch(opts.launchOpts)
  log(`launched via ${launcher.name}: ${await describeLauncher(launcher)}`)

  const debugTail = createTail(initialDbg)
  const latestTail = createTail(initialLatest)
  const ctTail = createTail(initialCt)
  const debugLog: string[] = []
  const craftTweakerLog: string[] = []

  let pid: number | null = null
  let lastChange = launchTs
  let lastHealth = launchTs
  let lastProgress = launchTs
  let lastPortProbe = 0
  let lastLaunchDiagAt = 0
  let fmlAt = 0 // when FML finished loading mods (0 = not yet)
  let fatalLogAt = 0 // when FATAL_BOOT_LOG_RE was seen in boot logs
  let lastActivityReason: string | undefined
  let lastActVerdict: ActivityVerdict | null = null
  let portAt = 0 // when the ready port first accepted connections (0 = not yet)
  let worldJoinedSeen = false
  let joinDisconnectedAt = 0
  let missingModsSeen = false // this boot's world needs mods the set lacks
  let missingLine = '' // last such line — doubles as the stall diagnosis
  let autoJoining = false
  let lastSt: ClientTelemetry | null = null
  let misses = 0 // consecutive health checks that found no process
  let crashed = false
  let crashSummary: string | undefined

  const resolvePid = async () => pid ?? await launcher.getPid() ?? undefined
  const lastLine = () => debugLog[debugLog.length - 1] ?? ''

  for (;;) {
    await sleep(TICK_MS)
    const now = Date.now()

    if (!pid) pid = await launcher.getPid()

    const newDebug = await readNewLines(dbg, debugTail)
    if (newDebug.length) {
      debugLog.push(...newDebug)
      lastChange = now
      lastActivityReason = undefined
      lastActVerdict = null
      const text = newDebug.join('\n')
      // Layer 1: pack-declared ready line is authoritative (e.g. a world-join),
      // and in-world log spam never goes "quiet" so the fallbacks can't fire.
      for (const line of newDebug) {
        if (MISSING_MODS_RE.test(line)) {
          missingModsSeen = true
          missingLine = line
        }
        else if (AUTO_CONFIRM_RE.test(line)) {
          missingModsSeen = false
        }
        if (JOIN_START_RE.test(line)) {
          joinDisconnectedAt = 0
          missingModsSeen = false
        }
        else if (DISCONNECT_RE.test(line)) {
          joinDisconnectedAt = now
        }
      }
      // FML_LOADED is emitted before FMLServerAboutToStart/FMLServerStarting, so a
      // dedicated server can still die after it — keep watching until its own
      // ready line (or an exit) proves otherwise.
      const fatalStillPossible = !fmlAt || (opts.isServer && !worldJoinedSeen)
      if (!fatalLogAt && fatalStillPossible && hasFatalBootLine(text)) {
        fatalLogAt = now
      }
      if (readyPattern && hasReadyAfterDisconnect(text, readyPattern)) {
        worldJoinedSeen = true
        joinDisconnectedAt = 0
        if (opts.isServer || !opts.menuOnly) {
          if (opts.isServer || !readyPort || !await queryAgentState(readyPort, 400, false)) {
            return { outcome: 'idle', reached: 'pattern', pid: await resolvePid() }
          }
        }
      }
      if (!fmlAt && FML_LOADED.test(text)) fmlAt = now
    }
    const newLatest = await readNewLines(latest, latestTail)
    if (newLatest.length && !fatalLogAt && (!fmlAt || (opts.isServer && !worldJoinedSeen)) && hasFatalBootLine(newLatest.join('\n'))) {
      fatalLogAt = now
    }
    const newCt = await readNewLines(ct, ctTail)
    if (newCt.length) craftTweakerLog.push(...newCt)

    const crash = await findNewestCrashReport(mcDir, launchTs)
    if (crash && !crashed) {
      crashed = true
      crashSummary = await readCrashSummary(crash)
    }

    if (opts.onProgress && now - lastProgress >= PROGRESS_MS) {
      lastProgress = now
      opts.onProgress({
        elapsed  : now - launchTs,
        lastLine : lastLine(),
        stalledMs: now - lastChange,
        activity : lastActivityReason,
      })
    }

    if (opts.onTick) {
      const directive = await opts.onTick({ debugLog, craftTweakerLog, elapsed: now - launchTs, crashed })
      if (directive === 'stop') return { outcome: 'stopped', pid: pid ?? undefined, crashSummary }
    }

    if (crashed) return { outcome: 'crash', pid: pid ?? undefined, crashSummary }

    if (fatalLogAt && (!fmlAt || opts.isServer) && now - fatalLogAt >= 2000) {
      return {
        outcome     : 'stalled',
        pid         : await resolvePid(),
        lastLine    : 'fatal mod-loading error in boot log',
        crashSummary: await lastFatal(mcDir, 16) ?? undefined,
      }
    }

    let tickAct: ActivityVerdict | null | undefined
    if (activityProbe && (!fmlAt || autoJoining || LOADING_SCREENS.has(lastSt?.screen ?? '')) && pid && now - lastChange >= STALL_MS) {
      tickAct = await activityProbe(pid, now - lastChange)
      if (tickAct) lastActVerdict = tickAct
      if (tickAct && (tickAct.kind === 'wedged' || tickAct.kind === 'halted')) {
        return {
          outcome     : 'stalled',
          pid         : await resolvePid(),
          lastLine    : tickAct.reason,
          crashSummary: tickAct.detail ?? (await lastFatal(mcDir, 16) ?? undefined),
        }
      }
      if (tickAct?.kind === 'active') lastActivityReason = tickAct.reason
    }

    if (!opts.isServer && joinDisconnectedAt && now - lastChange >= quietMs && (autoJoining || LOADING_SCREENS.has(lastSt?.screen ?? ''))) {
      const screenTag = lastSt?.screen ? ` while stuck on ${lastSt.screen}` : ''
      const last = lastLine()
      return {
        outcome     : 'stalled',
        pid         : await resolvePid(),
        lastLine    : `world join aborted/disconnected${screenTag} (log silent for ${fmtDur(now - lastChange)})`,
        crashSummary: [lastSt?.clientThreadStack, last ? `last debug.log line: ${last}` : ''].filter(Boolean).join('\n') || undefined,
      }
    }

    // Layer 2: poll e2ee-agent telemetry on a client port even before FML_LOADED (so
    // early GuiInitErrorScreen / GuiErrorScreen fast-fail without waiting), or once
    // FML has loaded on a server without a readyPattern.
    if (readyPort && (!opts.isServer || fmlAt) && now - lastPortProbe >= PORT_PROBE_MS) {
      lastPortProbe = now
      if (!opts.isServer) {
        const st = await queryAgentState(readyPort, 1000, false)
        if (st) {
          lastSt = st
          autoJoining = st.autoJoin === 'pending' || st.autoJoin === 'joining' || LOADING_SCREENS.has(st.screen) || (!st.inWorld && st.screen === 'none')
          const ev = evaluateAgentTelemetry(st, { menuOnly: opts.menuOnly, hasPattern: Boolean(readyPattern) })
          if (ev.stalled) {
            return {
              outcome     : 'stalled',
              pid         : await resolvePid(),
              lastLine    : ev.reason,
              crashSummary: FATAL_SCREEN_RE.test(st.screen) ? await deathReport(mcDir, launchTs) ?? undefined : undefined,
            }
          }
          if (ev.ready) {
            return { outcome: 'idle', reached: st.inWorld ? 'pattern' : 'menu', pid: await resolvePid() }
          }
          const clientFrozenCandidate = st.fmlLoaded
            && st.serverThreadState !== 'RUNNABLE'
            && typeof st.lastTickAgeMs === 'number'
            && typeof st.lastRenderAgeMs === 'number'
            && st.lastTickAgeMs >= wedgeMs
            && st.lastRenderAgeMs >= wedgeMs
            && now - lastChange >= STALL_MS
          if (clientFrozenCandidate) {
            let confirmed = !(activityProbe && pid)
            if (activityProbe && pid) {
              let effAct: ActivityVerdict | null = tickAct ?? lastActVerdict
              if (effAct === null) effAct = await activityProbe(pid, now - lastChange)
              if (effAct) lastActVerdict = effAct
              confirmed = Boolean(effAct && (effAct.kind === 'wedged' || effAct.kind === 'halted' || effAct.lowCpu === true))
            }
            if (confirmed) {
              const stateTag = st.clientThreadState ? ` (${st.clientThreadState})` : ''
              return {
                outcome     : 'stalled',
                pid         : await resolvePid(),
                lastLine    : `client thread frozen at ${st.screen}${stateTag} — no tick/render for ${fmtDur(Math.min(st.lastTickAgeMs!, st.lastRenderAgeMs!))}`,
                crashSummary: st.clientThreadStack || undefined,
              }
            }
          }
          if (!portAt) {
            portAt = now
            log(`ready port ${readyPort} open (${st.screen}) — ${ev.reason}`)
          }
        }
        else if (await tcpOpen(readyPort) && !portAt) {
          portAt = now
          log(`ready port ${readyPort} open — still waiting for world+player`)
        }
      }
      else if ((opts.menuOnly || !readyPattern) && await tcpOpen(readyPort)) {
        return { outcome: 'idle', reached: 'port', pid: await resolvePid() }
      }
    }

    // Layer 3 (menu fallback): allowed only when --menu is set on client, or for servers without readyPattern.
    if (fmlAt && now - lastChange >= quietMs && !(missingModsSeen && readyPattern) && !autoJoining) {
      if (!opts.isServer && opts.menuOnly && worldJoinedSeen) {
        return { outcome: 'stalled', pid: await resolvePid(), lastLine: 'in world (debug.log) — expected main menu (--menu)' }
      }
      if (opts.menuOnly || (opts.isServer && !readyPattern)) {
        return { outcome: 'idle', reached: 'menu', pid: await resolvePid() }
      }
      if (!opts.isServer && lastSt && lastSt.fmlLoaded && !lastSt.inWorld && lastSt.screen !== 'none' && (lastSt.autoJoin === 'idle' || lastSt.autoJoin === undefined)) {
        return { outcome: 'stalled', pid: await resolvePid(), lastLine: `at main menu (${lastSt.screen}) — world not loaded (pass --menu if you specifically want the main menu)` }
      }
      if (!opts.isServer && !opts.menuOnly && !readyPattern) {
        return { outcome: 'stalled', pid: await resolvePid(), lastLine: 'at main menu — world not loaded (pass --menu if you specifically want the main menu)' }
      }
      if (!opts.isServer && !opts.menuOnly && !lastSt && !worldJoinedSeen && !missingModsSeen && now - lastChange >= Math.max(quietMs, STALL_MS)) {
        return { outcome: 'stalled', pid: await resolvePid(), lastLine: 'at main menu (no e2ee-agent / world not loaded — include e2ee-agent or pass --menu)' }
      }
    }

    // Confirmed stall, fail fast: the world needs mods this set lacks, so the
    // boot is parked on the missing-entries confirmation (blank window, dead
    // log) that no unattended run clicks through. The missing-mod line rides
    // along as lastLine so the stall hint names the cause and the remedies.
    if (missingModsSeen && readyPattern && fmlAt && now - lastChange >= STALL_MS) {
      const ids = extractMissingIds(debugLog.join('\n'))
      const diag = ids.length ? `${missingLine} [missing IDs: ${ids.slice(0, 8).join(', ')}]` : missingLine
      return { outcome: 'stalled', pid: await resolvePid(), lastLine: diag }
    }

    if (now - lastHealth >= HEALTH_MS) {
      lastHealth = now
      // Follow the PID the launcher reports now. On Cleanroom the first JVM
      // (`EntryPoint`) sits idle while its child `RelaunchMainWrapper` does the
      // loading, so keeping the initial PID would feed the activity probe a
      // process at 0% CPU and report a wedged boot; two consecutive misses,
      // conversely, because a relauncher legitimately swaps the JVM mid-boot.
      const livePid = await launcher.getPid()
      if (livePid) {
        pid = livePid
        misses = 0
      }
      else if (pid) {
        misses++
      }
      if (misses >= 2) {
        return { outcome: 'exit', pid: pid ?? undefined, lastLine: lastLine(), crashSummary: await lastFatal(mcDir) ?? undefined }
      }
    }

    if (!pid && now - launchTs >= 5_000 && now - lastLaunchDiagAt >= 5_000) {
      lastLaunchDiagAt = now
      const launchDiag = await launcher.diagnoseLaunchFailure?.(launchTs).catch(() => null) ?? null
      if (launchDiag) {
        return { outcome: 'exit', lastLine: 'launcher failed to spawn JVM', crashSummary: launchDiag }
      }
    }

    if (!pid && now - launchTs >= launchMs) {
      const launchDiag = await launcher.diagnoseLaunchFailure?.(launchTs, { final: true }).catch(() => null) ?? null
      return { outcome: 'exit', lastLine: lastLine(), crashSummary: launchDiag ?? undefined }
    }
    if (now - launchTs >= maxMs) {
      return { outcome: 'timeout', pid: pid ?? undefined, lastLine: lastLine() }
    }
  }
}
