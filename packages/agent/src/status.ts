import type { AgentOptions } from './client.ts'
import type { AgentState } from './cmd.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { freemem, totalmem } from 'node:os'
import process from 'node:process'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'
import { dirname, join, resolve } from 'pathe'
import { agentPort, sendCommand } from './client.ts'
import { state } from './cmd.ts'

const execFileAsync = promisify(execFile)

export interface ClientProcessInfo {
  pid    : number
  cmd    : string
  wsMb?  : number
  privMb?: number
  cpuSec?: number
}

export interface LogFileStatus {
  name     : string
  path     : string
  exists   : boolean
  sizeBytes: number
  mtimeIso : string | null
  ageMs    : number | null
  fresh    : boolean
  note?    : string
}

export interface CraftTweakerLogSummary {
  exists      : boolean
  sizeBytes   : number
  errors      : string[]
  warningCount: number
}

export interface FullAgentStatus {
  gameDir      : string
  clientRunning: boolean
  pids         : ClientProcessInfo[]
  agent        : {
    reachable: boolean
    port     : number
    latencyMs: number | null
    error?   : string
  }
  telemetry      : AgentState | null
  crafttweakerLog: CraftTweakerLogSummary
  logs           : LogFileStatus[]
}

/** Locate the active Minecraft game directory from cwd (walks up looking for mods/scripts). */
export function findGameDir(startDir: string = process.cwd()): string {
  let cur = resolve(startDir)
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, 'mods')) && (existsSync(join(cur, 'scripts')) || existsSync(join(cur, 'logs')))) {
      return cur
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return resolve(startDir)
}

const MAX_MC_LOG_BYTES = 100 * 1024 * 1024
const TRIM_MC_LOG_BYTES = 25 * 1024 * 1024
let mcLogWrites = 0

function trimLogHeadIfOversized(filePath: string): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  let fd: number | undefined
  let outFd: number | undefined
  try {
    if (statSync(filePath).size <= MAX_MC_LOG_BYTES) return
    fd = openSync(filePath, 'r')
    const actualSize = fstatSync(fd).size
    if (actualSize <= MAX_MC_LOG_BYTES) return

    const offset = Math.min(TRIM_MC_LOG_BYTES, actualSize)
    const buf = Buffer.alloc(64 * 1024)
    let cutAt = actualSize
    let cursor = offset
    while (cursor < actualSize) {
      const n = readSync(fd, buf, 0, buf.length, cursor)
      if (n <= 0) break
      const nl = buf.subarray(0, n).indexOf(0x0A)
      if (nl >= 0) {
        cutAt = cursor + nl + 1
        break
      }
      cursor += n
    }
    outFd = openSync(tmpPath, 'w')
    let copyPos = cutAt
    while (copyPos < actualSize) {
      const n = readSync(fd, buf, 0, buf.length, copyPos)
      if (n <= 0) break
      let written = 0
      while (written < n) {
        written += writeSync(outFd, buf, written, n - written)
      }
      copyPos += n
    }
    closeSync(outFd)
    outFd = undefined
    closeSync(fd)
    fd = undefined
    try {
      renameSync(tmpPath, filePath)
    }
    catch {
      writeFileSync(filePath, readFileSync(tmpPath))
    }
  }
  catch {
    // Best-effort log trim; ignore errors.
  }
  finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      }
      catch { /* ignore */ }
    }
    if (outFd !== undefined) {
      try {
        closeSync(outFd)
      }
      catch { /* ignore */ }
    }
    try {
      rmSync(tmpPath, { force: true })
    }
    catch { /* ignore */ }
  }
}

/** Append one CLI automation event into `<gameDir>/logs/reducer-agent.jsonl` (self-trimming). */
export function appendMcLog(
  gameDir: string,
  event: string,
  fields: Record<string, unknown> = {}
): void {
  try {
    const filePath = join(gameDir, 'logs', 'reducer-agent.jsonl')
    mkdirSync(dirname(filePath), { recursive: true })
    const entry = {
      ts    : new Date().toISOString(),
      source: 'mc-cli',
      event,
      ...hostQuickPerf(),
      ...fields,
    }
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
    if (mcLogWrites === 0 || (mcLogWrites % 50 === 0)) {
      trimLogHeadIfOversized(filePath)
    }
    mcLogWrites++
  }
  catch {
    // Logging must never break CLI actions.
  }
}

export function stripMcFormatting(text: string): string {
  return text.replace(/§[0-9a-fk-or]/gi, '')
}

/** Cheap host gauge for automation logs: used/total RAM (CPU is reported by the JVM perf block). */
export function hostQuickPerf(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    const total = totalmem()
    const free = freemem()
    out.hostRam = `${((total - free) / 2 ** 30).toFixed(1)}/${(total / 2 ** 30).toFixed(1)}G`
  }
  catch { /* ignore */ }
  return out
}

export function formatAge(ms: number | null): string {
  if (ms == null || ms < 0) return 'n/a'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m${sec % 60}s`
  const hr = Math.floor(min / 60)
  return `${hr}h${min % 60}m`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function normPathKey(p: string): string {
  try {
    return realpathSync(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
  catch {
    return resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  }
}

function extractGameDirArg(cmd: string): string | null {
  const m = cmd.match(/--gameDir\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i)
    ?? cmd.match(/-Dminecraft\.applet\.TargetDirectory=(?:"([^"]+)"|(\S+))/i)
  const raw = m?.[1] ?? m?.[2] ?? m?.[3]
  return raw ? raw.trim() : null
}

function isMatchingClientCmd(cmd: string, targetGameDirKey: string | null): boolean {
  const lc = cmd.toLowerCase()
  if (
    lc.includes('mctools.reducer.server')
    || lc.includes('crashassistant')
    || lc.includes('crash_assistant')
    || lc.includes('builddaemon')
    || lc.includes('gradle')
  ) {
    return false
  }
  const isGame = lc.includes('prismlauncher.entrypoint')
    || lc.includes('relaunchmainwrapper')
    || lc.includes('launchwrapper')
    || lc.includes('fmltweaker')
    || lc.includes('net.minecraft.client')
  if (!isGame) return false
  if (!targetGameDirKey) return true
  const argDir = extractGameDirArg(cmd)
  if (argDir) return normPathKey(argDir) === targetGameDirKey
  const libMatch = cmd.match(/-Djava\.library\.path=(?:"([^"]+)"|'([^']+)'|(\S+))/i)
  const libRaw = libMatch?.[1] ?? libMatch?.[2] ?? libMatch?.[3]
  if (libRaw) {
    const instDir = dirname(libRaw.trim())
    for (const sub of ['.minecraft', 'minecraft']) {
      const candidate = join(instDir, sub)
      if (existsSync(candidate) && normPathKey(candidate) === targetGameDirKey) return true
    }
  }
  return cmd.replace(/\\/g, '/').toLowerCase().includes(targetGameDirKey)
}

function numOr(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function redactCmd(cmd: string): string {
  return cmd.replace(/(?<=--(?:accessToken|clientToken)[\s=])(?:"[^"]*"|'[^']*'|\S+)/gi, '<redacted>')
}

/** Win32_Process: WorkingSetSize is bytes, PageFileUsage is kilobytes. */
export function parseWinProcess(p: Record<string, unknown>): ClientProcessInfo | null {
  const pid = p?.ProcessId
  if (typeof pid !== 'number') return null
  const ws = numOr(p.WorkingSetSize)
  const priv = numOr(p.PageFileUsage)
  const km = numOr(p.KernelModeTime)
  const um = numOr(p.UserModeTime)
  return {
    pid,
    cmd   : typeof p.CommandLine === 'string' ? redactCmd(p.CommandLine) : '',
    wsMb  : ws != null ? Math.round(ws / 2 ** 20) : undefined,
    privMb: priv != null ? Math.round(priv / 1024) : undefined,
    cpuSec: km != null || um != null ? Math.round(((km ?? 0) + (um ?? 0)) / 1e7) : undefined,
  }
}

export async function detectClientProcesses(gameDir?: string): Promise<ClientProcessInfo[]> {
  const targetKey = gameDir ? normPathKey(gameDir) : null
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('powershell', [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "Name='javaw.exe' OR Name='java.exe'" | Select-Object ProcessId,CommandLine,WorkingSetSize,PageFileUsage,KernelModeTime,UserModeTime | ConvertTo-Json -Compress`,
      ], { timeout: 25_000, maxBuffer: 16 * 1024 * 1024 })
      const trimmed = stdout.trim()
      if (!trimmed) return []
      const parsed: unknown = JSON.parse(trimmed)
      const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>
      return list
        .map(parseWinProcess)
        .filter((p): p is ClientProcessInfo => p != null)
        .filter(p => isMatchingClientCmd(p.cmd, targetKey))
    }
    catch {
      return []
    }
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], { timeout: 5000 })
    const out: ClientProcessInfo[] = []
    for (const raw of stdout.split('\n')) {
      const line = raw.trim()
      const sp = line.search(/\s/)
      if (sp < 0) continue
      const pid = Number(line.slice(0, sp))
      const cmd = line.slice(sp + 1).trim()
      if (!Number.isInteger(pid) || !cmd.includes('java')) continue
      if (isMatchingClientCmd(cmd, targetKey)) {
        out.push({ pid, cmd: redactCmd(cmd) })
      }
    }
    return out
  }
  catch {
    return []
  }
}

export function craftTweakerLogSize(gameDir: string): number {
  try {
    return statSync(join(gameDir, 'crafttweaker.log')).size
  }
  catch {
    return 0
  }
}

export function scanCraftTweakerLog(gameDir: string, fromByte: number = 0): CraftTweakerLogSummary {
  const path = join(gameDir, 'crafttweaker.log')
  if (!existsSync(path)) {
    return { exists: false, sizeBytes: 0, errors: [], warningCount: 0 }
  }
  let fd: number | undefined
  try {
    const sizeBytes = statSync(path).size
    const start = fromByte > sizeBytes ? 0 : Math.max(0, fromByte)
    const errors: string[] = []
    let warningCount = 0
    const decoder = new StringDecoder('utf8')
    const chunk = Buffer.alloc(1024 * 1024)
    let carry = ''
    let pos = start
    fd = openSync(path, 'r')
    const visit = (raw: string): void => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.includes('[ERROR]') || line.includes('[FATAL]')) {
        errors.push(line.trim())
      }
      else if (line.includes('[WARNING]')) {
        warningCount++
      }
    }
    while (pos < sizeBytes) {
      const n = readSync(fd, chunk, 0, Math.min(chunk.length, sizeBytes - pos), pos)
      if (n <= 0) break
      pos += n
      const parts = (carry + decoder.write(chunk.subarray(0, n))).split('\n')
      carry = parts.pop() ?? ''
      for (const part of parts) visit(part)
    }
    const tail = carry + decoder.end()
    if (tail.length > 0) visit(tail)
    return { exists: true, sizeBytes, errors, warningCount }
  }
  catch {
    return { exists: true, sizeBytes: 0, errors: [], warningCount: 0 }
  }
  finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      }
      catch { /* ignore */ }
    }
  }
}

function newestFileIn(dir: string, ext: string): string | null {
  if (!existsSync(dir)) return null
  try {
    let bestPath: string | null = null
    let bestMtime = 0
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(ext)) continue
      const full = join(dir, name)
      const st = statSync(full)
      if (st.isFile() && st.mtimeMs > bestMtime) {
        bestMtime = st.mtimeMs
        bestPath = full
      }
    }
    return bestPath
  }
  catch {
    return null
  }
}

export function inspectLogs(gameDir: string, bootAtMs?: number): LogFileStatus[] {
  const now = Date.now()
  const cutoff = bootAtMs != null ? bootAtMs - 10_000 : now - 15 * 60_000
  const candidates: Array<{ name: string, rel: string, note?: string }> = [
    { name: 'debug.log', rel: 'logs/debug.log' },
    { name: 'latest.log', rel: 'logs/latest.log' },
    { name: 'crafttweaker.log', rel: 'crafttweaker.log' },
    { name: 'e2ee-agent.jsonl', rel: 'logs/e2ee-agent.jsonl' },
    { name: 'reducer-agent.jsonl', rel: 'logs/reducer-agent.jsonl' },
  ]
  const out: LogFileStatus[] = candidates.map((c) => {
    const full = join(gameDir, c.rel)
    if (!existsSync(full)) {
      return { name: c.name, path: full, exists: false, sizeBytes: 0, mtimeIso: null, ageMs: null, fresh: false }
    }
    const st = statSync(full)
    const ageMs = Math.max(0, now - st.mtimeMs)
    return {
      name     : c.name,
      path     : full,
      exists   : true,
      sizeBytes: st.size,
      mtimeIso : new Date(st.mtimeMs).toISOString(),
      ageMs,
      fresh    : st.mtimeMs >= cutoff,
      note     : c.note,
    }
  })

  const latestCrash = newestFileIn(join(gameDir, 'crash-reports'), '.txt')
  if (latestCrash) {
    const st = statSync(latestCrash)
    const ageMs = Math.max(0, now - st.mtimeMs)
    out.push({
      name     : `crash-reports/${latestCrash.split('/').pop()}`,
      path     : latestCrash,
      exists   : true,
      sizeBytes: st.size,
      mtimeIso : new Date(st.mtimeMs).toISOString(),
      ageMs,
      fresh    : st.mtimeMs >= cutoff,
    })
  }
  return out
}

export async function collectFullStatus(
  gameDir: string,
  opts: AgentOptions = {}
): Promise<FullAgentStatus> {
  const port = agentPort(opts.port)
  const [pids, pingResult] = await Promise.all([
    detectClientProcesses(gameDir),
    (async () => {
      const t0 = performance.now()
      try {
        const r = (await sendCommand({ cmd: 'ping' }, { ...opts, timeoutMs: opts.timeoutMs ?? 2000 })) as { ok?: unknown } | undefined
        return { ok: r?.ok === true, latencyMs: Math.round(performance.now() - t0) }
      }
      catch (e) {
        return { ok: false, latencyMs: null as number | null, error: (e as Error).message }
      }
    })(),
  ])

  let telemetry: AgentState | null = null
  if (pingResult.ok) {
    try {
      telemetry = await state({ ...opts, shot: false, timeoutMs: opts.timeoutMs ?? 4000 })
    }
    catch (e) {
      pingResult.error = (e as Error).message
    }
  }

  const bootAtMs = telemetry?.uptimeMs != null ? Date.now() - telemetry.uptimeMs : undefined
  const crafttweakerLog = telemetry?.crafttweaker?.logErrors === 0 && existsSync(join(gameDir, 'crafttweaker.log'))
    ? { exists: true, sizeBytes: craftTweakerLogSize(gameDir), errors: [], warningCount: telemetry.crafttweaker.logWarnings ?? 0 }
    : scanCraftTweakerLog(gameDir)
  const logs = inspectLogs(gameDir, bootAtMs)

  return {
    gameDir,
    clientRunning: pids.length > 0 || pingResult.ok,
    pids,
    agent        : {
      reachable: pingResult.ok,
      port,
      latencyMs: pingResult.latencyMs,
      error    : pingResult.error,
    },
    telemetry,
    crafttweakerLog,
    logs,
  }
}
