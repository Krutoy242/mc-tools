import process from 'node:process'
import { execa } from 'execa'
import kill from 'tree-kill'

const sleep = async (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export interface ProcInfo {
  pid  : number
  ppid?: number
  cmd  : string
}

/** Build a CIM `Win32_Process` `-Filter` expression for one or more executable names. */
export function buildCimProcessFilter(exeNames: string | string[]): string {
  const list = Array.isArray(exeNames) ? exeNames : [exeNames]
  return list.map(n => `Name='${n.replace(/'/g, '')}'`).join(' OR ')
}

/**
 * List running processes whose executable name(s) match `exeNames`
 * (e.g. `['javaw.exe', 'java.exe']`). Batches into a single CIM/ps invocation so
 * callers never spawn redundant shells.
 */
export async function listProcesses(exeNames: string | string[]): Promise<ProcInfo[]> {
  const names = Array.isArray(exeNames) ? exeNames : [exeNames]
  if (!names.length) return []
  if (process.platform === 'win32') {
    try {
      const filter = buildCimProcessFilter(names)
      const { stdout } = await execa('powershell', [
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`,
      ], { timeout: 30_000 })
      return parseCimJson(stdout)
    }
    catch {
      return []
    }
  }
  try {
    const { stdout } = await execa('ps', ['-eo', 'pid=,ppid=,args='])
    const out: ProcInfo[] = []
    const bare = names.map(n => n.replace(/\.exe$/i, ''))
    for (const line of stdout.split('\n')) {
      const t = line.trim()
      const sp1 = t.search(/\s/)
      if (sp1 < 0) continue
      const pid = Number(t.slice(0, sp1))
      if (!Number.isInteger(pid)) continue
      const rest = t.slice(sp1 + 1).trimStart()
      const sp2 = rest.search(/\s/)
      if (sp2 < 0) continue
      const ppid = Number(rest.slice(0, sp2))
      const cmd = rest.slice(sp2 + 1).trim()
      if (names.some(n => cmd.includes(n)) || bare.some(b => cmd.includes(b))) {
        out.push({ pid, ...Number.isInteger(ppid) ? { ppid } : {}, cmd })
      }
    }
    return out
  }
  catch {
    return []
  }
}

export function parseCimJson(stdout: string): ProcInfo[] {
  const trimmed = stdout.trim()
  if (!trimmed) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  }
  catch {
    return []
  }
  const arr = Array.isArray(parsed) ? parsed : [parsed]
  const out: ProcInfo[] = []
  for (const o of arr as { ProcessId?: number, ParentProcessId?: number, CommandLine?: string | null }[]) {
    if (typeof o?.ProcessId === 'number') {
      out.push({
        pid: o.ProcessId,
        ...typeof o.ParentProcessId === 'number' ? { ppid: o.ParentProcessId } : {},
        cmd: o.CommandLine ?? '',
      })
    }
  }
  return out
}

/** Cheap liveness probe — no child process spawned. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err: unknown) {
    return (err as { code?: string })?.code === 'EPERM'
  }
}

export async function forceKillTree(pid: number): Promise<void> {
  return new Promise(resolve => kill(pid, 'SIGKILL', () => resolve()))
}

/**
 * Stop a process gracefully when it actually owns a main window on Windows
 * (so Minecraft can flush world saves), then force-kill the tree if it lingers
 * or has no window to close.
 */
export async function killProcess(pid: number): Promise<void> {
  if (!running(pid)) return
  let gracefulRequested = false
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execa('powershell', [
        '-NoProfile',
        '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0 -and $p.CloseMainWindow()) { 'graceful' }`,
      ], { timeout: 10_000 })
      gracefulRequested = stdout.includes('graceful')
    }
    catch { /* fall through to force kill */ }
  }
  if (gracefulRequested) {
    for (let waited = 0; waited < 5_000 && running(pid); waited += 250) await sleep(250)
  }
  if (!running(pid)) return

  await forceKillTree(pid)
  for (let waited = 0; waited < 5_000 && running(pid); waited += 250) await sleep(250)
}
