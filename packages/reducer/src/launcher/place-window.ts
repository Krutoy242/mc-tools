import process from 'node:process'
import { execa } from 'execa'
import { normalize } from 'pathe'

export interface ScreenRect { x: number, y: number, w: number, h: number }
export interface WinRect extends ScreenRect { hwnd: number, pid: number, ppid?: number, cmd?: string }

/** SWP_NOSIZE (0x0001) | SWP_NOZORDER (0x0004) | SWP_NOACTIVATE (0x0010). */
export const SET_WINDOW_POS_FLAGS = 0x0001 | 0x0004 | 0x0010

const HELPER_CMD_RE = /crash_assistant|crashassistant|mctools\.reducer\.server/i

function pathKey(p: string): string {
  const s = normalize(p).replace(/\\/g, '/').replace(/^\/\/\?\//, '').replace(/\/+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/** The screen whose top edge is highest (smallest y). Null when empty. */
export function tallestTop(screens: ScreenRect[]): ScreenRect | null {
  let best: ScreenRect | null = null
  for (const s of screens) {
    if (!best || s.y < best.y || (s.y === best.y && s.x < best.x)) best = s
  }
  return best
}

/** Top-right corner of `screen` for a window of (winW, winH), clamped inside. */
export function topRightCorner(screen: ScreenRect, winW: number, winH: number): { x: number, y: number } {
  void winH
  return { x: Math.max(screen.x, screen.x + screen.w - winW), y: screen.y }
}

/**
 * Pick which window to move: the one with `pid` (or child `ppid`) when given,
 * falling back to `mcDir` command-line match or the largest non-helper window.
 */
export function pickWindow(wins: WinRect[], pid?: number, mcDir?: string): WinRect | null {
  const eligible = wins.filter(w => !w.cmd || !HELPER_CMD_RE.test(w.cmd))
  if (!eligible.length) return null
  if (pid !== undefined) {
    const byPid = eligible.find(w => w.pid === pid) ?? eligible.find(w => w.ppid === pid)
    if (byPid) return byPid
    if (mcDir) {
      const key = pathKey(mcDir)
      const byDir = eligible.find(w => w.cmd && pathKey(w.cmd).includes(key))
      if (byDir) return byDir
    }
    return null
  }
  if (mcDir) {
    const key = pathKey(mcDir)
    const byDir = eligible.find(w => w.cmd && pathKey(w.cmd).includes(key))
    if (byDir) return byDir
  }
  return eligible.reduce((a, b) => b.w * b.h > a.w * a.h ? b : a)
}

const PS_PREAMBLE = `
Add-Type -Namespace Win32 -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
public struct RECT { public int L; public int T; public int R; public int B; }
'@
Add-Type -AssemblyName System.Windows.Forms
`

const PS_PROBE = `
$screens = [System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
  $b = $_.Bounds
  [pscustomobject]@{ x=$b.X; y=$b.Y; w=$b.Width; h=$b.Height }
}
$procs = @{}
Get-CimInstance Win32_Process -Filter "Name='java.exe' OR Name='javaw.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
  $procs[[int]$_.ProcessId] = @{ ppid=[int]$_.ParentProcessId; cmd=$_.CommandLine }
}
$wins = Get-Process javaw,java -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
  $r = New-Object "Win32.Native+RECT"
  $ok = [Win32.Native]::GetWindowRect($_.MainWindowHandle, [ref]$r)
  if ($ok) {
    $info = $procs[[int]$_.Id]
    $pp = if ($info) { $info.ppid } else { 0 }
    $cmd = if ($info) { [string]$info.cmd } else { '' }
    if ($cmd -notmatch 'crash_assistant|crashassistant|mctools\\.reducer\\.server') {
      [pscustomobject]@{ hwnd=[int64]$_.MainWindowHandle; pid=$_.Id; ppid=$pp; cmd=$cmd; x=$r.L; y=$r.T; w=$r.R-$r.L; h=$r.B-$r.T }
    }
  }
}
[pscustomobject]@{ screens=@($screens); wins=@($wins) } | ConvertTo-Json -Compress -Depth 4
`

async function ps(script: string, timeoutMs: number): Promise<string> {
  return execa('powershell', ['-NoProfile', '-Command', `${PS_PREAMBLE}\n${script}`], { timeout: timeoutMs })
    .then(r => r.stdout)
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0)
    return true
  }
  catch {
    return false
  }
}

export interface PlacedWindow { x: number, y: number, w: number, h: number, screen: ScreenRect }

export interface PlaceOptions {
  waitMs?: number
  /** PID of the just-launched game. Aborts early if it dies; selects its window. */
  pid?   : number
  /** Instance game dir used as fallback attribution when PID changes mid-relaunch. */
  mcDir? : string
}

/**
 * Move the game window to the top-right corner of the tallest monitor without
 * stealing focus (`SWP_NOACTIVATE`). Waits up to `waitMs` for the window.
 */
export async function placeGameWindow(opts: PlaceOptions = {}): Promise<PlacedWindow> {
  if (process.platform !== 'win32') throw new Error('place-window is Windows-only')
  const waitMs = opts.waitMs ?? 120_000
  const deadline = Date.now() + waitMs
  for (;;) {
    const snap = JSON.parse(await ps(PS_PROBE, 15_000)) as { screens: ScreenRect[], wins: WinRect[] }
    const screen = tallestTop(snap.screens ?? [])
    const win = pickWindow(snap.wins ?? [], opts.pid, opts.mcDir)
    if (screen && win && win.w > 0) {
      const { x, y } = topRightCorner(screen, win.w, win.h)
      const moved = Boolean(JSON.parse(await ps(
        `$ok = [Win32.Native]::SetWindowPos([IntPtr]${win.hwnd}, [IntPtr]0, ${x}, ${y}, 0, 0, ${SET_WINDOW_POS_FLAGS}); if ($ok) { 'true' } else { 'false' }`,
        15_000
      )) as unknown)
      if (!moved) throw new Error('SetWindowPos refused the move')
      const check = JSON.parse(await ps(PS_PROBE, 15_000)) as { wins: WinRect[] }
      const actual = pickWindow(check.wins ?? [], opts.pid ?? win.pid, opts.mcDir)
      if (!actual || actual.x !== x || actual.y !== y) {
        throw new Error(`window did not land at ${x},${y} (got ${actual ? `${actual.x},${actual.y}` : 'no window'})`)
      }
      return { x: actual.x, y: actual.y, w: actual.w, h: actual.h, screen }
    }
    if (opts.pid !== undefined && !opts.mcDir && !await processAlive(opts.pid)) {
      throw new Error(`game process ${opts.pid} died while waiting for its window`)
    }
    if (Date.now() >= deadline) {
      throw new Error(`game window did not appear within ${waitMs}ms`)
    }
    await new Promise(r => setTimeout(r, 1000))
  }
}
