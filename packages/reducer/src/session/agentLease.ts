import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { dirname, join, resolve } from 'pathe'
import { running } from '../launcher/process.js'
import { hashName } from '../theme.js'

const LEASE_VERSION = 1
const DEFAULT_LEASE_TTL_MS = 30 * 60 * 1000

export interface AgentOwner {
  ownerId : string | null
  reliable: boolean
}

export interface AgentLease {
  version      : number
  isServer     : boolean
  ownerId      : string | null
  ownerReliable: boolean
  cliPid       : number
  gamePid?     : number | null
  command      : string
  launchedAt?  : number
  startedAt    : number
  updatedAt    : number
}

export interface LeaseInspection {
  active         : boolean
  foreign        : boolean
  foreignReliable: boolean
  lease?         : AgentLease
  warning?       : string
  blockReason?   : string
}

/**
 * Identify the calling AI agent or terminal session across separate CLI spawns.
 * Returns `reliable: false` when no session-scoped identifier is present, so a
 * single user/agent in a plain shell is never misclassified as a rival agent.
 */
export function detectAgentOwner(env: NodeJS.ProcessEnv = process.env): AgentOwner {
  const candidates: Array<[string, string | undefined]> = [
    ['custom', env.E2EE_AGENT_OWNER],
    ['antigravity', env.ANTIGRAVITY_CONVERSATION_ID],
    ['claude', env.CLAUDE_SESSION_ID],
    ['opencode', env.OPENCODE_SESSION_ID],
    ['codex', env.CODEX_THREAD_ID],
    ['wt', env.WT_SESSION],
    ['term', env.TERM_SESSION_ID],
  ]
  for (const [kind, val] of candidates) {
    const trimmed = val?.trim()
    if (trimmed) return { ownerId: `${kind}:${trimmed}`, reliable: true }
  }
  return { ownerId: null, reliable: false }
}

export function agentLeasePath(gameDir: string): string {
  const hash = hashName(resolve(gameDir)).toString(16).padStart(8, '0')
  return join(tmpdir(), 'mctools-reducer', hash, 'agent-lease.json')
}

export function readAgentLease(gameDir: string): AgentLease | null {
  try {
    const parsed = JSON.parse(readFileSync(agentLeasePath(gameDir), 'utf8')) as AgentLease
    return parsed?.version === LEASE_VERSION ? parsed : null
  }
  catch {
    return null
  }
}

export function writeAgentLease(gameDir: string, lease: AgentLease): void {
  const path = agentLeasePath(gameDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(lease, null, 2), 'utf8')
    renameSync(tmp, path)
  }
  catch (err) {
    try {
      rmSync(tmp, { force: true })
    }
    catch { /* ignore */ }
    throw err
  }
}

export function clearAgentLease(gameDir: string): void {
  try {
    rmSync(agentLeasePath(gameDir), { force: true })
  }
  catch { /* already gone */ }
}

function fmtAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
  return `${s}s`
}

export interface InspectLeaseOptions {
  gameDir     : string
  isServer    : boolean
  liveGamePid : number | null
  gameRunning?: boolean
  owner?      : AgentOwner
  ttlMs?      : number
  now?        : number
}

/**
 * Inspect whether another agent is currently using this target (`client` or `server`).
 * Never conflicts between client and server because each target has its own `gameDir`.
 */
export function inspectAgentLease(opts: InspectLeaseOptions): LeaseInspection {
  const lease = readAgentLease(opts.gameDir)
  if (!lease) return { active: false, foreign: false, foreignReliable: false }

  const now = opts.now ?? Date.now()
  const ttlMs = opts.ttlMs ?? DEFAULT_LEASE_TTL_MS
  const owner = opts.owner ?? detectAgentOwner()

  const cliAlive = Boolean(lease.cliPid && lease.cliPid !== process.pid && running(lease.cliPid))
  const gameAlive = Boolean(
    opts.gameRunning
    || opts.liveGamePid
    || (lease.gamePid && running(lease.gamePid))
  )
  const fresh = (now - lease.updatedAt) < ttlMs
  const launching = lease.launchedAt != null && lease.gamePid == null && (now - lease.launchedAt) < 60_000

  if (!cliAlive && !launching && !(gameAlive && fresh)) {
    return { active: false, foreign: false, foreignReliable: false }
  }

  const sameOwner = Boolean(
    owner.reliable
    && lease.ownerReliable
    && owner.ownerId
    && lease.ownerId
    && owner.ownerId === lease.ownerId
  )
  if (sameOwner) {
    return { active: true, foreign: false, foreignReliable: false, lease }
  }

  const foreignReliable = Boolean(
    owner.reliable
    && lease.ownerReliable
    && owner.ownerId
    && lease.ownerId
    && owner.ownerId !== lease.ownerId
  )

  // If neither side has a reliable owner ID and the previous CLI process is already
  // gone, avoid false warnings across consecutive commands in a plain shell.
  if (!owner.reliable && !lease.ownerReliable && !cliAlive) {
    return { active: true, foreign: false, foreignReliable: false, lease }
  }

  const targetLabel = opts.isServer ? 'Server' : 'Client'
  const holder = lease.ownerId ?? `pid:${lease.cliPid}`
  const pidNote = opts.liveGamePid ?? lease.gamePid ? ` (game PID ${opts.liveGamePid ?? lease.gamePid})` : ''
  const age = fmtAge(now - lease.updatedAt)
  const warning = `Another agent (${holder}) is currently using ${targetLabel} Minecraft${pidNote} [${lease.command}, ${age} ago]. Waiting/reading is fine — avoid killing or restarting it.`
  const blockReason = foreignReliable
    ? `${targetLabel} Minecraft${pidNote} is owned by another agent (${holder}, last cmd "${lease.command}" ${age} ago). Pass --force to take over and kill/restart it.`
    : undefined

  return {
    active : true,
    foreign: true,
    foreignReliable,
    lease,
    warning,
    blockReason,
  }
}

export function claimAgentLease(opts: {
  gameDir    : string
  isServer   : boolean
  command    : string
  gamePid?   : number | null
  launchedAt?: number
  owner?     : AgentOwner
  fresh?     : boolean
}): AgentLease {
  const prev = readAgentLease(opts.gameDir)
  const owner = opts.owner ?? detectAgentOwner()
  const now = Date.now()
  const sameOwner = Boolean(
    prev != null && (
      (owner.reliable && prev.ownerReliable && owner.ownerId === prev.ownerId)
      || prev.cliPid === process.pid
      || (!owner.reliable && !prev.ownerReliable)
    )
  )
  const inheritPrev = !opts.fresh && sameOwner && prev != null
  const lease: AgentLease = {
    version      : LEASE_VERSION,
    isServer     : opts.isServer,
    ownerId      : owner.ownerId,
    ownerReliable: owner.reliable,
    cliPid       : process.pid,
    gamePid      : opts.gamePid !== undefined ? opts.gamePid : (inheritPrev ? prev.gamePid ?? null : null),
    command      : opts.command,
    launchedAt   : opts.launchedAt !== undefined ? opts.launchedAt : (inheritPrev ? prev.launchedAt : undefined),
    startedAt    : inheritPrev ? prev.startedAt : now,
    updatedAt    : now,
  }
  writeAgentLease(opts.gameDir, lease)
  return lease
}

/** Update lease timestamp/gamePid only if unowned or owned by the same agent. */
export function touchAgentLeaseIfOwned(opts: {
  gameDir : string
  isServer: boolean
  command : string
  gamePid?: number | null
  owner?  : AgentOwner
}): void {
  const owner = opts.owner ?? detectAgentOwner()
  const prev = readAgentLease(opts.gameDir)
  if (!prev) {
    claimAgentLease({ ...opts, gamePid: opts.gamePid ?? null })
    return
  }
  const insp = inspectAgentLease({
    gameDir    : opts.gameDir,
    isServer   : opts.isServer,
    liveGamePid: opts.gamePid ?? null,
    owner,
  })
  if (!insp.active || !insp.foreign) {
    claimAgentLease({
      gameDir : opts.gameDir,
      isServer: opts.isServer,
      command : opts.command,
      owner,
      fresh   : !insp.active,
      ...opts.gamePid != null ? { gamePid: opts.gamePid } : {},
    })
  }
}

/** Clear lease only if no active foreign agent owns it (or `force` is passed). */
export function clearAgentLeaseIfAllowed(opts: {
  gameDir : string
  isServer: boolean
  force?  : boolean
  owner?  : AgentOwner
}): void {
  const insp = inspectAgentLease({ gameDir: opts.gameDir, isServer: opts.isServer, liveGamePid: null, owner: opts.owner })
  if (!insp.active || !insp.foreign || opts.force) {
    clearAgentLease(opts.gameDir)
  }
}
