import type { AgentOptions } from './client.ts'
import {  sendCommand } from './client.ts'

export interface CmdResult {
  command: string
  // MIGRATION BOUNDARY (advisor review 2026-10-08, item 4): uuid/reply exist
  // only for shape-compat with the old RMI path (run-cmd.ts reads .reply).
  // Switch callers to .output, then delete both fields.
  uuid   : string
  ok     : boolean
  reply  : string
  output : string
  ms     : number
}

export interface AgentPos { x: number, y: number, z: number, yaw: number, pitch: number, health: number }
export interface AgentState {
  ok            : boolean
  inWorld       : boolean
  fmlLoaded     : boolean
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
  inv           : Array<{ id: string, n: number, dmg: number } | null>
}

function shortUuid(): string {
  return Math.random().toString(16).slice(2, 8)
}

/**
 * Run a Minecraft command through the mod (`{"cmd":"cmd"}` on the server
 * thread with captured sender output). Same return shape as the old RMI path.
 */
export async function execCmd(cmd: string, opts: AgentOptions = {}): Promise<CmdResult> {
  const command = cmd.startsWith('/') ? cmd : `/${cmd}`
  if (command.trim() === '/') throw new Error('Empty command')
  const uuid = shortUuid()
  const t0 = performance.now()
  const r = (await sendCommand({ cmd: 'cmd', text: command }, opts)) as Record<string, unknown> | undefined
  const rawOut = r?.output ?? r?.reply
  const output = typeof rawOut === 'string' || typeof rawOut === 'number' || typeof rawOut === 'boolean' ? String(rawOut) : ''
  return {
    command,
    uuid,
    ok   : r?.ok === true,
    reply: output,
    output,
    ms   : performance.now() - t0,
  }
}

function asPos(v: unknown): AgentPos | null {
  if (!v || typeof v !== 'object') return null
  return v as AgentPos
}

/** One snapshot: lock-free telemetry + best-effort pos/inv (safe even outside a world). */
export async function state(opts: AgentOptions & { shot?: boolean } = {}): Promise<AgentState> {
  const { shot = true, ...agentOpts } = opts
  const r = (await sendCommand({ cmd: 'state', shot }, agentOpts)) as Record<string, unknown> | undefined
  // Fail loudly, not with zeroed fields: a silent zero-pos poisons callers
  // (advisor review 2026-10-08, item 3). execCmd keeps ok:false for chains.
  if (r?.ok !== true) {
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
  const inv = r.inv as Array<{ id: string, n: number, dmg: number } | null>
  const mouseGrabbed = Boolean(r.mouseGrabbed ?? false)
  return {
    ok           : true,
    inWorld,
    fmlLoaded    : Boolean(r.fmlLoaded ?? true),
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
    inv,
  }
}
