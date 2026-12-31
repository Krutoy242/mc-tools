import fs from 'node:fs/promises'
import os from 'node:os'
import process from 'node:process'
import { execa } from 'execa'
import { dirname, join } from 'pathe'

export interface ProcessActivity {
  cpuSeconds : number | null
  ioBytes    : number | null
  windowTitle: string | null
  responding : boolean | null
}

export interface ActivitySample {
  ts        : number
  pid       : number
  cpu       : number | null
  io        : number | null
  logBytes  : number
  tmpBytes  : number
  title     : string | null
  responding: boolean | null
}

export type ActivityVerdict
  = | { kind: 'active', reason: string, sample?: ActivitySample, lowCpu?: boolean }
    | { kind: 'halted', reason: string, detail?: string }
    | { kind: 'wedged', reason: string, detail?: string, sample?: ActivitySample }

export interface JstackResult {
  kind   : 'halted' | 'active' | 'idle-stack' | 'unknown'
  detail?: string
}

const HALTED_STACK_RE = /FMLClientHandler\.haltGame|SplashProgress\.confirm|GuiCustomModLoadingErrorScreen|MissingModsException|GuiFatalError|GuiErrorScreen/
const ACTIVE_STACK_FRAMES: Array<[RegExp, string]> = [
  [/TextureMap|Stitcher|TextureAtlasSprite/i, 'TextureMap/stitching'],
  [/ModelLoader|ModelBakery|VariantLoader/i, 'ModelLoader/baking'],
  [/MixinProcessor|MixinTransformer|org\.spongepowered\.asm/i, 'Mixin transform'],
  [/ClassWriter|ClassReader|org\.objectweb\.asm/i, 'ASM bytecode transform'],
  [/URLConnection|HttpURLConnection|SocketInputStream|sun\.net\./i, 'network download'],
  [/ZipFile|JarFile|InflaterInputStream/i, 'jar/zip scanning'],
  [/CraftTweaker|ZenScript|stanhebben\.zenscript/i, 'CraftTweaker script load'],
]

export function parseActivityCimJson(stdout: string): ProcessActivity | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  }
  catch {
    return null
  }
  const obj = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined
  if (!obj || typeof obj !== 'object') return null

  const user = typeof obj.UserModeTime === 'number' ? obj.UserModeTime : 0
  const kernel = typeof obj.KernelModeTime === 'number' ? obj.KernelModeTime : 0
  const hasCpu = typeof obj.UserModeTime === 'number' || typeof obj.KernelModeTime === 'number'

  const readB = typeof obj.ReadTransferCount === 'number' ? obj.ReadTransferCount : 0
  const writeB = typeof obj.WriteTransferCount === 'number' ? obj.WriteTransferCount : 0
  const hasIo = typeof obj.ReadTransferCount === 'number' || typeof obj.WriteTransferCount === 'number'

  return {
    cpuSeconds : hasCpu ? (user + kernel) / 10_000_000 : null,
    ioBytes    : hasIo ? readB + writeB : null,
    windowTitle: typeof obj.MainWindowTitle === 'string' ? obj.MainWindowTitle : null,
    responding : typeof obj.Responding === 'boolean' ? obj.Responding : null,
  }
}

export function evaluateJstack(stackText: string): JstackResult {
  if (!stackText.trim()) return { kind: 'unknown' }

  // Focus on Client thread / main thread block when present; fall back to full dump.
  const mainMatch = stackText.match(/(?:^|\r?\n)("(?:Client thread|main)"[\s\S]*?)(?=\r?\n\r?\n"|$)/)
  const block = mainMatch ? mainMatch[1] : stackText

  const haltedMatch = mainMatch
    ? block.match(HALTED_STACK_RE)
    : stackText.match(HALTED_STACK_RE)
  if (haltedMatch) {
    const snippet = block.split(/\r?\n/).slice(0, 6).join('\n').trim()
    return { kind: 'halted', detail: snippet || haltedMatch[0] }
  }

  for (const [re, label] of ACTIVE_STACK_FRAMES) {
    if (re.test(block)) {
      return { kind: 'active', detail: label }
    }
  }

  const serverMatch = stackText.match(/(?:^|\r?\n)("Server thread"[\s\S]*?)(?=\r?\n\r?\n"|$)/)
  if (serverMatch && /java\.lang\.Thread\.State:\s*RUNNABLE/.test(serverMatch[1])) {
    return { kind: 'active', detail: 'Server thread RUNNABLE' }
  }

  const waitMatch = block.match(/java\.lang\.Thread\.State:\s*(BLOCKED|WAITING|TIMED_WAITING)/)
  if (waitMatch) {
    const atLines = block.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('at '))
    const caller = atLines.find(l => !/^at (?:jdk\.internal\.|sun\.misc\.|java\.lang\.Object\.wait|java\.lang\.Thread\.sleep|java\.util\.concurrent\.(?:locks\.LockSupport|CompletableFuture|ForkJoinPool))/.test(l))
      ?? atLines[0]
    return { kind: 'idle-stack', detail: caller ? `${waitMatch[1]} ${caller}` : `Client thread ${waitMatch[1]}` }
  }

  return { kind: 'unknown' }
}

async function resolveJstackPath(mcDir?: string): Promise<string | null> {
  const candidates: string[] = []
  if (mcDir) {
    try {
      const relRaw = await fs.readFile(join(mcDir, 'config', 'relauncher.json'), 'utf8')
      const relJson = JSON.parse(relRaw) as { javaPath?: string }
      if (relJson.javaPath) {
        candidates.push(join(dirname(relJson.javaPath), process.platform === 'win32' ? 'jstack.exe' : 'jstack'))
      }
    }
    catch { /* no relauncher.json */ }
  }
  if (process.env.JAVA_HOME) {
    candidates.push(join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'jstack.exe' : 'jstack'))
  }
  for (const c of candidates) {
    if (await fs.stat(c).then(s => s.isFile()).catch(() => false)) return c
  }
  return 'jstack'
}

export async function probeJstack(pid: number, mcDir?: string): Promise<JstackResult | null> {
  const bin = await resolveJstackPath(mcDir)
  if (!bin) return null
  try {
    const { stdout } = await execa(bin, [String(pid)], { timeout: 3000 })
    return evaluateJstack(stdout)
  }
  catch {
    return null
  }
}

async function sumTmpBytes(dirs: string[]): Promise<number> {
  let total = 0
  for (const d of dirs) {
    try {
      const entries = await fs.readdir(d, { withFileTypes: true })
      for (const e of entries) {
        if (!e.isFile()) continue
        if (e.name.endsWith('.tmp') || e.name.endsWith('.part')) {
          const st = await fs.stat(join(d, e.name)).catch(() => null)
          if (st) total += st.size
        }
      }
    }
    catch { /* dir absent */ }
  }
  return total
}

export async function sampleProcessActivity(pid: number, mcDir: string): Promise<ActivitySample | null> {
  const ts = Date.now()
  let proc: ProcessActivity | null = null
  if (process.platform === 'win32') {
    try {
      const script = [
        `$c = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue | Select-Object UserModeTime,KernelModeTime,ReadTransferCount,WriteTransferCount`,
        `$g = Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object MainWindowTitle,Responding`,
        `if (-not $c) { return }`,
        `[PSCustomObject]@{ UserModeTime = $c.UserModeTime; KernelModeTime = $c.KernelModeTime; ReadTransferCount = $c.ReadTransferCount; WriteTransferCount = $c.WriteTransferCount; MainWindowTitle = if ($g) { $g.MainWindowTitle } else { $null }; Responding = if ($g) { $g.Responding } else { $null } } | ConvertTo-Json -Compress`,
      ].join('; ')
      const { stdout } = await execa('powershell', ['-NoProfile', '-Command', script], { timeout: 5000 })
      proc = parseActivityCimJson(stdout)
    }
    catch {
      proc = null
    }
  }
  else {
    try {
      const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8')
      const rparen = stat.lastIndexOf(')')
      if (rparen >= 0) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/)
        const utime = Number(fields[11] ?? 0)
        const stime = Number(fields[12] ?? 0)
        proc = { cpuSeconds: (utime + stime) / 100, ioBytes: null, windowTitle: null, responding: null }
      }
    }
    catch {
      proc = null
    }
  }
  if (!proc) return null

  const logBytes = await fs.stat(join(mcDir, 'logs', 'debug.log')).then(s => s.size).catch(() => 0)
  const tmpBytes = await sumTmpBytes([
    join(os.homedir(), '.cleanroom', 'relauncher'),
    join(mcDir, '.cleanroom'),
  ])

  return {
    ts,
    pid,
    cpu       : proc.cpuSeconds,
    io        : proc.ioBytes,
    logBytes,
    tmpBytes,
    title     : proc.windowTitle,
    responding: proc.responding,
  }
}

export function classifyBootActivity(
  prev: ActivitySample | null,
  curr: ActivitySample,
  opts: { quietMs: number, wedgeMs: number, lastActiveAt: number, stack?: JstackResult | null, stackIdleSince?: number }
): ActivityVerdict {
  if (opts.stack?.kind === 'halted') {
    return {
      kind  : 'halted',
      reason: 'process thread stack is halted on an FML/error display',
      detail: opts.stack.detail,
    }
  }

  if (!prev || prev.pid !== curr.pid) {
    if (opts.stack?.kind === 'active') {
      return { kind: 'active', reason: `active (${opts.stack.detail ?? 'JVM busy'})`, sample: curr }
    }
    return { kind: 'active', reason: 'sampling boot activity', sample: curr }
  }

  const cpuDelta = prev.cpu != null && curr.cpu != null ? Math.max(0, curr.cpu - prev.cpu) : 0
  const ioDelta = prev.io != null && curr.io != null ? Math.max(0, curr.io - prev.io) : 0
  const logDelta = Math.max(0, curr.logBytes - prev.logBytes)
  const tmpDelta = Math.max(0, curr.tmpBytes - prev.tmpBytes)
  const titleChanged = prev.title !== curr.title && Boolean(curr.title)
  // A wedge verdict claims "the JVM is doing nothing"; that is only provable when
  // an OS counter was actually sampled. Without CPU and I/O readings the process
  // may be working fine behind a probe that can't see it (jstack/UAC/CIM failure).
  const countersSampled = (prev.cpu != null && curr.cpu != null) || (prev.io != null && curr.io != null)
  const dtSec = Math.max(0.1, (curr.ts - prev.ts) / 1000)
  const lowCpu = prev.cpu != null && curr.cpu != null && (cpuDelta / dtSec) < 0.25
  const quietCpu = lowCpu && logDelta === 0 && tmpDelta === 0 && !titleChanged

  // Background daemons (e.g. flare ~2% CPU, localhost socket polls) keep process-wide
  // cpuDelta/ioDelta slightly > 0 even when Minecraft's Client thread is deadlocked.
  // A Client thread stuck on the exact same BLOCKED/WAITING frame with zero log/download
  // growth and low CPU for >= wedgeMs is a confirmed wedge regardless of daemon noise.
  if (opts.stack?.kind === 'idle-stack' && opts.stackIdleSince != null
    && curr.ts - opts.stackIdleSince >= opts.wedgeMs && opts.quietMs >= opts.wedgeMs
    && quietCpu) {
    return {
      kind  : 'wedged',
      reason: `wedged (Client thread stuck: ${opts.stack.detail ?? 'WAITING'})`,
      detail: opts.stack.detail,
      sample: curr,
    }
  }

  if (cpuDelta >= 0.05 || ioDelta > 0 || logDelta > 0 || tmpDelta > 0 || titleChanged) {
    const parts: string[] = []
    if (cpuDelta >= 0.05) parts.push(`+${cpuDelta.toFixed(1)}s CPU`)
    if (ioDelta > 0) parts.push(`+${Math.round(ioDelta / 1024)}KB I/O`)
    if (tmpDelta > 0) parts.push(`download +${Math.round(tmpDelta / 1024)}KB`)
    if (opts.stack?.kind === 'active' && opts.stack.detail) parts.push(opts.stack.detail)
    return { kind: 'active', reason: `active (${parts.join(', ') || 'progressing'})`, sample: curr, lowCpu: quietCpu }
  }

  if (countersSampled && curr.ts - opts.lastActiveAt >= opts.wedgeMs && opts.quietMs >= opts.wedgeMs) {
    const windowInfo = curr.title ? `window="${curr.title}"` : 'no window title'
    const respInfo = curr.responding === false ? ', not responding' : ''
    const stackInfo = opts.stack?.detail ? `, stack: ${opts.stack.detail}` : ''
    return {
      kind  : 'wedged',
      reason: `wedged (0% CPU, 0 B/s I/O, ${windowInfo}${respInfo})`,
      detail: [windowInfo + respInfo, stackInfo.replace(/^,\s*/, '')].filter(Boolean).join('; '),
      sample: curr,
    }
  }

  return { kind: 'active', reason: countersSampled ? 'quiet — checking process progress' : 'quiet — no CPU/IO counters to confirm a wedge', sample: curr, lowCpu: quietCpu }
}

export type ActivityProbe = (pid: number, quietMs: number) => Promise<ActivityVerdict | null>

/**
 * Stateful boot-activity monitor that stays silent while logs move and
 * distinguishes genuine silent work (`TextureMap`, Cleanroom downloads) from
 * a wedged JVM when `debug.log` stalls past `wedgeMs`.
 */
export function createActivityMonitor(
  mcDir: string,
  opts: {
    wedgeMs?: number
    sampler?: (pid: number, mcDir: string) => Promise<ActivitySample | null>
    jstack? : (pid: number, mcDir?: string) => Promise<JstackResult | null>
  } = {}
): ActivityProbe {
  const wedgeMs = opts.wedgeMs ?? (() => {
    const v = Number(process.env.REDUCER_MONITOR_WEDGE_MS)
    return Number.isFinite(v) && v > 0 ? v : 90_000
  })()
  const sampler = opts.sampler ?? sampleProcessActivity
  const jstackFn = opts.jstack ?? probeJstack

  let prev: ActivitySample | null = null
  let lastActiveAt = 0
  let lastProbeAt = 0
  let lastStackAt = 0
  let lastStack: JstackResult | null = null
  let stuckStackDetail: string | null = null
  let stuckStackSince = 0

  return async (pid: number, quietMs: number): Promise<ActivityVerdict | null> => {
    const now = Date.now()
    if (lastProbeAt > 0 && now - lastProbeAt < 5000) return null
    lastProbeAt = now

    const curr = await sampler(pid, mcDir)
    if (!curr) return null

    // Re-anchor only after a gap long enough to have lost continuity (2× the wedge
    // window, at least 2 min). Shorter gaps keep the cumulative CPU/I/O/size deltas,
    // which are conservative: work during the gap reads as activity, never as a wedge.
    // The thread dump belongs to the abandoned phase too, so it is dropped with it.
    if (prev && now - prev.ts > Math.max(120_000, wedgeMs * 2)) {
      prev = null
      lastActiveAt = 0
      lastStack = null
      lastStackAt = 0
      stuckStackDetail = null
      stuckStackSince = 0
    }

    // A fresh anchor means "silence starts being measured now": attaching to a
    // boot whose log has already been quiet for a minute proves nothing about
    // CPU/I/O *since*, so it must not be backdated into a wedge verdict.
    if (!prev || prev.pid !== curr.pid) {
      lastActiveAt = now
      lastStack = null
      lastStackAt = 0
      stuckStackDetail = null
      stuckStackSince = 0
    }

    const titleChanged = prev && prev.title !== curr.title && Boolean(curr.title)
    const fileProgress = prev && prev.pid === curr.pid && (curr.logBytes !== prev.logBytes || curr.tmpBytes !== prev.tmpBytes || Boolean(titleChanged))
    if (fileProgress) {
      stuckStackDetail = null
      stuckStackSince = 0
    }
    const hasPrev = Boolean(prev && prev.pid === curr.pid)
    const dtSec = hasPrev ? Math.max(0.1, (curr.ts - prev!.ts) / 1000) : 0
    const sampleLowCpu = hasPrev && prev!.cpu != null && curr.cpu != null && (Math.max(0, curr.cpu - prev!.cpu) / dtSec) < 0.25
    const idleCandidate = prev && prev.pid === curr.pid
      && !titleChanged
      && (prev.cpu == null || curr.cpu == null || curr.cpu - prev.cpu < 0.05)
      && (prev.io == null || curr.io == null || curr.io === prev.io)
      && curr.logBytes === prev.logBytes
      && curr.tmpBytes === prev.tmpBytes

    if ((idleCandidate || (prev && prev.pid === curr.pid && quietMs >= 45_000) || quietMs >= wedgeMs) && now - lastStackAt >= 15_000) {
      lastStackAt = now
      lastStack = await jstackFn(pid, mcDir)
    }

    if (lastStack?.kind === 'idle-stack' && !fileProgress && sampleLowCpu) {
      const detail = lastStack.detail ?? null
      if (!stuckStackSince || detail !== stuckStackDetail) {
        stuckStackDetail = detail
        stuckStackSince = now
      }
    }
    else {
      stuckStackDetail = null
      stuckStackSince = 0
    }

    const verdict = classifyBootActivity(prev, curr, {
      quietMs,
      wedgeMs,
      lastActiveAt  : lastActiveAt || now,
      stack         : lastStack,
      stackIdleSince: stuckStackSince || undefined,
    })

    if (verdict.kind === 'active' && prev && prev.pid === curr.pid && !idleCandidate) {
      lastActiveAt = now
    }
    prev = curr
    return verdict
  }
}
