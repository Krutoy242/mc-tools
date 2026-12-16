import type { AgentOptions } from './client.ts'
import { sendCommand } from './client.ts'

export interface AgentBaritoneInfo {
  loaded    : boolean
  active    : boolean
  pathing   : boolean
  process?  : string | null
  goal?     : string | null
  lastEvent?: string | null
  eventSeq? : number
  initError?: string
}

export interface CmdResult {
  command  : string
  ok       : boolean
  engine?  : 'baritone' | 'server'
  success? : number
  output   : string
  err?     : string
  hint?    : string
  baritone?: AgentBaritoneInfo
  ms       : number
  perf?    : Record<string, unknown>
}

export interface AgentPos {
  x     : number
  y     : number
  z     : number
  yaw   : number
  pitch : number
  health: number
}

export interface AgentWorldInfo {
  folder?       : string
  dimension     : number
  worldType?    : string
  difficulty?   : string
  gameMode?     : string
  isTestWorld?  : boolean
  doMobSpawning?: boolean
}

export interface AgentPlayerInfo {
  name     : string
  alive    : boolean
  x        : number
  y        : number
  z        : number
  yaw      : number
  pitch    : number
  health   : number
  dimension: number
}

export interface AgentCtInfo {
  crafttweakerLoaded: boolean
  zenutilsLoaded    : boolean
  probezsLoaded?    : boolean
  logErrors?        : number
  logWarnings?      : number
}

export interface AgentInvSlot {
  slot?  : string | number
  id     : string
  n      : number
  dmg    : number
  name?  : string
  hasNbt?: boolean
}

export interface AgentState {
  ok            : boolean
  version?      : string
  bootId?       : string
  uptimeMs?     : number
  inWorld       : boolean
  fmlLoaded     : boolean
  serverRunning?: boolean
  playerReady?  : boolean
  worldSettleMs?: number
  lookLocked?   : boolean
  screen        : string
  buttons       : string[]
  gameplay      : string
  ticking       : boolean
  paused        : boolean
  minimized     : boolean
  focused       : boolean
  mouseGrabbed  : boolean
  mouseMode     : 'grabbed' | 'free'
  autoJoin?     : string
  autoJoinWorld?: string
  notice?       : string | null
  screenshot?   : string | null
  syncStalled?  : boolean
  pos           : AgentPos | null
  player?       : AgentPlayerInfo | null
  world?        : AgentWorldInfo | null
  crafttweaker? : AgentCtInfo | null
  perf?         : Record<string, unknown>
  baritone?     : AgentBaritoneInfo | null
  inv           : Array<AgentInvSlot | null>
}

export type NbtRequest
  = | { kind: 'block', x?: number, y?: number, z?: number, target?: boolean }
    | { kind: 'entity', uuid?: string, type?: string, radius?: number, target?: boolean }
    | { kind: 'item', slot?: string }

export interface LookRequest {
  x?     : number
  y?     : number
  z?     : number
  yaw?   : number
  pitch? : number
  face?  : string
  lock?  : boolean
  unlock?: boolean
}

export interface ClickRequest {
  button    : 'left' | 'right' | 0 | 1
  holdTicks?: number
  x?        : number
  y?        : number
  z?        : number
  face?     : string
  sneak?    : boolean
}

export interface ZsDiagnostic {
  kind   : string
  file   : string
  line?  : number
  message: string
}

export interface ZsCheckResult {
  ok          : boolean
  err?        : string
  errorCount  : number
  warningCount: number
  filesScanned: number
  syntax?     : Record<string, unknown>
  errors      : ZsDiagnostic[]
  warnings    : ZsDiagnostic[]
  perf?       : Record<string, unknown>
}

async function callChecked(
  payload: Record<string, unknown>,
  opts: AgentOptions = {}
): Promise<Record<string, unknown>> {
  const r = (await sendCommand(payload, opts)) as Record<string, unknown> | undefined
  if (!r || typeof r !== 'object') {
    throw new Error(`e2ee-agent ${String(payload.cmd)} returned empty reply`)
  }
  return r
}

function asPos(v: unknown): AgentPos | null {
  if (!v || typeof v !== 'object') return null
  return v as AgentPos
}

/**
 * Run a Minecraft server or Baritone command through e2ee-agent (`{"cmd":"cmd"}`).
 * Preserves `ok: false` when Minecraft or Baritone reports failure.
 */
export async function execCmd(
  cmd: string,
  opts: AgentOptions & { wait?: boolean } = {}
): Promise<CmdResult> {
  const command = cmd.startsWith('/') ? cmd : `/${cmd}`
  if (command.trim() === '/') throw new Error('Empty command')
  const t0 = performance.now()
  const timeoutMs = opts.timeoutMs ?? 60_000
  const r = await callChecked(
    { cmd: 'cmd', text: command, timeoutMs },
    { ...opts, timeoutMs: Math.max(timeoutMs + 2000, 15_000) }
  )
  const rawOut = r.output
  let output = typeof rawOut === 'string' || typeof rawOut === 'number' || typeof rawOut === 'boolean'
    ? String(rawOut)
    : ''
  let ok = r.ok === true
  let err = typeof r.err === 'string' ? r.err : undefined
  const engine = r.engine === 'baritone' || r.engine === 'server' ? r.engine : undefined
  let baritone = r.baritone && typeof r.baritone === 'object' ? (r.baritone as AgentBaritoneInfo) : undefined

  if (opts.wait && engine === 'baritone' && ok && baritone?.active !== false) {
    const initBaritone = baritone
    const deadline = Date.now() + timeoutMs
    let consecutiveErrs = 0
    await new Promise(res => setTimeout(res, Math.min(250, Math.max(0, timeoutMs / 2))))
    while (Date.now() < deadline) {
      let s: AgentState | null = null
      try {
        s = await state({ host: opts.host, port: opts.port, timeoutMs: Math.min(timeoutMs, 10_000), shot: false })
        consecutiveErrs = 0
      }
      catch (e) {
        consecutiveErrs++
        if (consecutiveErrs >= 5) throw e
        await new Promise(res => setTimeout(res, 250))
        continue
      }
      if (s.syncStalled) {
        await new Promise(res => setTimeout(res, 250))
        continue
      }
      if (s.baritone) baritone = s.baritone
      if (
        !s.inWorld
        || s.paused
        || s.screen === 'GuiGameOver'
        || s.screen === 'GuiConfirmation'
        || s.screen === 'GuiNotification'
        || s.screen === 'GuiDisconnected'
      ) {
        ok = false
        err = `Baritone interrupted (inWorld=${s.inWorld}, screen=${s.screen}, paused=${s.paused})`
        output = output ? `${output}\n${err}` : err
        break
      }
      if (!s.baritone?.active) {
        const ev = s.baritone?.lastEvent
        const seqChanged = s.baritone?.eventSeq !== initBaritone?.eventSeq
        if (ev === 'CALC_FAILED' && (initBaritone?.active || seqChanged)) {
          ok = false
          err = `Baritone ended with ${ev}`
          output = output ? `${output}\n${err}` : err
        }
        break
      }
      await new Promise(res => setTimeout(res, 250))
    }
    if (ok && baritone?.active) {
      ok = false
      err = `Timed out waiting for Baritone task after ${timeoutMs}ms`
      output = output ? `${output}\n${err}` : err
    }
  }

  return {
    command,
    ok,
    engine,
    success: typeof r.success === 'number' ? r.success : undefined,
    output,
    err,
    hint   : typeof r.hint === 'string' ? r.hint : undefined,
    baritone,
    ms     : performance.now() - t0,
    perf   : r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
  }
}

/** One snapshot: lock-free telemetry + best-effort pos/player/world/inv (screenshot opt-in). */
export async function state(opts: AgentOptions & { shot?: boolean } = {}): Promise<AgentState> {
  const { shot = false, ...agentOpts } = opts
  const r = await callChecked({ cmd: 'state', shot }, agentOpts)
  if (r.ok !== true) {
    throw new Error(`e2ee-agent state failed: ${JSON.stringify(r).slice(0, 200)}`)
  }
  if (typeof r.screen !== 'string' || !Array.isArray(r.inv)) {
    throw new TypeError(`e2ee-agent state malformed: ${JSON.stringify(r).slice(0, 200)}`)
  }
  const inWorld = Boolean(r.inWorld ?? r.pos != null)
  const pos = asPos(r.pos)
  if (inWorld && pos != null && typeof pos.x !== 'number') {
    throw new Error(`e2ee-agent state malformed pos: ${JSON.stringify(r).slice(0, 200)}`)
  }
  const buttons = Array.isArray(r.buttons)
    ? r.buttons.filter((b): b is string => typeof b === 'string')
    : []
  const inv = r.inv as Array<AgentInvSlot | null>
  const mouseGrabbed = Boolean(r.mouseGrabbed ?? false)
  return {
    ok           : true,
    version      : typeof r.version === 'string' ? r.version : undefined,
    bootId       : typeof r.bootId === 'string' ? r.bootId : undefined,
    uptimeMs     : typeof r.uptimeMs === 'number' ? r.uptimeMs : undefined,
    inWorld,
    fmlLoaded    : Boolean(r.fmlLoaded ?? true),
    serverRunning: typeof r.serverRunning === 'boolean' ? r.serverRunning : undefined,
    playerReady  : typeof r.playerReady === 'boolean' ? r.playerReady : undefined,
    worldSettleMs: typeof r.worldSettleMs === 'number' ? r.worldSettleMs : undefined,
    lookLocked   : typeof r.lookLocked === 'boolean' ? r.lookLocked : undefined,
    screen       : r.screen,
    buttons,
    gameplay     : typeof r.gameplay === 'string' ? r.gameplay : (inWorld ? 'ticking' : 'menu'),
    ticking      : Boolean(r.ticking ?? inWorld),
    paused       : Boolean(r.paused ?? false),
    minimized    : Boolean(r.minimized ?? false),
    focused      : Boolean(r.focused ?? false),
    mouseGrabbed,
    mouseMode    : mouseGrabbed ? 'grabbed' : 'free',
    autoJoin     : typeof r.autoJoin === 'string' ? r.autoJoin : undefined,
    autoJoinWorld: typeof r.autoJoinWorld === 'string' ? r.autoJoinWorld : undefined,
    notice       : typeof r.notice === 'string' ? r.notice : null,
    screenshot   : typeof r.screenshot === 'string' ? r.screenshot : null,
    syncStalled  : r.syncStalled === true ? true : undefined,
    pos,
    player       : r.player && typeof r.player === 'object' ? (r.player as AgentPlayerInfo) : null,
    world        : r.world && typeof r.world === 'object' ? (r.world as AgentWorldInfo) : null,
    crafttweaker : r.crafttweaker && typeof r.crafttweaker === 'object' ? (r.crafttweaker as AgentCtInfo) : null,
    perf         : r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
    baritone     : r.baritone && typeof r.baritone === 'object' ? (r.baritone as AgentBaritoneInfo) : undefined,
    inv,
  }
}

export async function joinWorld(
  world?: string,
  opts: AgentOptions & { recreate?: boolean } = {}
): Promise<Record<string, unknown>> {
  const { recreate, ...agentOpts } = opts
  return callChecked({
    cmd: 'join',
    ...world ? { world } : {},
    ...recreate !== undefined ? { recreate } : {},
  }, { ...agentOpts, timeoutMs: agentOpts.timeoutMs ?? 60_000 })
}

export async function lookAt(req: LookRequest, opts: AgentOptions = {}): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'look', ...req }, opts)
}

export async function lookUnlock(opts: AgentOptions = {}): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'lookunlock' }, opts)
}

export async function clickMouse(req: ClickRequest, opts: AgentOptions = {}): Promise<Record<string, unknown>> {
  const defaultTimeout = Math.max(20_000, (req.holdTicks ?? 1) * 100 + 10_000)
  return callChecked({ cmd: 'click', ...req }, { ...opts, timeoutMs: opts.timeoutMs ?? defaultTimeout })
}

export async function readNbt(req: NbtRequest, opts: AgentOptions = {}): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'nbt', ...req }, opts)
}

export async function getInv(opts: AgentOptions = {}): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'inv' }, opts)
}

export async function giveItem(
  req: { item: string, count?: number, meta?: number, nbt?: string },
  opts: AgentOptions = {}
): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'give', ...req }, opts)
}

export async function takeItem(
  req: { item?: string, slot?: number, count?: number, meta?: number },
  opts: AgentOptions = {}
): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'take', ...req }, opts)
}

export async function resetWorld(
  req: { radius?: number, recreate?: boolean, world?: string } = {},
  opts: AgentOptions = {}
): Promise<Record<string, unknown>> {
  return callChecked({ cmd: 'reset', ...req }, { ...opts, timeoutMs: opts.timeoutMs ?? (req.recreate ? 150_000 : 120_000) })
}

export async function takeShot(opts: AgentOptions & { temp?: boolean } = {}): Promise<Record<string, unknown>> {
  const { temp = true, ...agentOpts } = opts
  return callChecked({ cmd: 'shot', temp }, agentOpts)
}

export async function zsCheck(
  req: { loader?: string, mixins?: boolean, modloaded?: boolean } = {},
  opts: AgentOptions = {}
): Promise<ZsCheckResult> {
  const r = await callChecked({ cmd: 'zscheck', ...req }, { ...opts, timeoutMs: opts.timeoutMs ?? 125_000 })
  return {
    ok          : r.ok === true,
    err         : typeof r.err === 'string' ? r.err : undefined,
    errorCount  : typeof r.errorCount === 'number' ? r.errorCount : 0,
    warningCount: typeof r.warningCount === 'number' ? r.warningCount : 0,
    filesScanned: typeof r.filesScanned === 'number' ? r.filesScanned : 0,
    syntax      : r.syntax && typeof r.syntax === 'object' ? (r.syntax as Record<string, unknown>) : undefined,
    errors      : Array.isArray(r.errors) ? (r.errors as ZsDiagnostic[]) : [],
    warnings    : Array.isArray(r.warnings) ? (r.warnings as ZsDiagnostic[]) : [],
    perf        : r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
  }
}

export async function getPerf(
  req: { deep?: boolean, sampleMs?: number } = {},
  opts: AgentOptions = {}
): Promise<{ ok: boolean, perf?: Record<string, unknown>, err?: string }> {
  const sampleMs = req.sampleMs ?? 1000
  const timeoutMs = req.deep ? Math.max(sampleMs + 4000, 8000) : 5000
  const r = await callChecked(
    { cmd: 'perf', deep: req.deep === true, sampleMs },
    { ...opts, timeoutMs: opts.timeoutMs ?? timeoutMs }
  )
  return {
    ok  : r.ok === true,
    perf: r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
    err : typeof r.err === 'string' ? r.err : undefined,
  }
}
