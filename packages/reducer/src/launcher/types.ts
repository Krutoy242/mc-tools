/**
 * Abstraction over "how do we start/stop Minecraft for this instance".
 * The bundled default is {@link PrismLauncher} (Windows + PrismLauncher), but a
 * modpack can override it via `reducer.config` so the published package is not
 * hard-wired to one launcher.
 */
export interface LaunchOptions {
  world?   : string
  recreate?: boolean
  menu?    : boolean
}

export interface Launcher {
  /** Short name for diagnostics, e.g. `prismlauncher`. */
  readonly name         : string
  /** One-line "what is being booted", e.g. `E2EE · MC 1.12.2 · Forge 14.23.5.2860`. */
  describe?             : () => Promise<string>
  /** PID of the running game process for this instance, or `null` if stopped. */
  getPid                : () => Promise<number | null>
  /** Launch the game detached; resolves once the launch was issued. */
  launch                : (opts?: LaunchOptions) => Promise<void>
  /** Kill the game (graceful close, then force) and any sidecar watchdogs. */
  kill                  : (pid: number) => Promise<void>
  /** Inspect launcher logs/windows to explain why no JVM appeared after launch. */
  diagnoseLaunchFailure?: (sinceTs: number, opts?: { final?: boolean }) => Promise<string | null>
}

/**
 * `describe()` if the launcher offers one, else its bare name — so a log line
 * always says *which* instance/loader booted, never crashing on a launcher that
 * can't tell (a `command` one, say).
 */
export async function describeLauncher(launcher: Launcher): Promise<string> {
  try {
    return await launcher.describe?.() ?? launcher.name
  }
  catch {
    return launcher.name
  }
}

export interface ClientWorldInfo {
  folder        : string
  name?         : string
  dimension     : number
  worldType?    : string
  difficulty?   : string
  gameMode?     : string
  isTestWorld?  : boolean
  doMobSpawning?: boolean
}

export interface ClientPlayerInfo {
  name?     : string
  alive     : boolean
  x         : number
  y         : number
  z         : number
  yaw       : number
  pitch     : number
  health    : number
  gameMode? : string
  dimension?: number
}

export interface ClientCtInfo {
  crafttweakerLoaded: boolean
  zenutilsLoaded    : boolean
  probezsLoaded?    : boolean
  logErrors?        : number
  logWarnings?      : number
}

export interface ClientTelemetry {
  ok                : boolean
  version?          : string
  bootId?           : string
  uptimeMs?         : number
  inWorld           : boolean
  playerReady?      : boolean
  worldSettleMs?    : number
  serverRunning?    : boolean
  fmlLoaded         : boolean
  screen            : string
  buttons?          : string[]
  gameplay          : string
  ticking           : boolean
  paused            : boolean
  minimized         : boolean
  focused           : boolean
  mouseGrabbed      : boolean
  mouseMode         : string
  autoJoin?         : string
  autoJoinWorld?    : string
  notice?           : string | null
  screenshot?       : string | null
  syncStalled?      : boolean
  pos?              : { x: number, y: number, z: number, yaw: number, pitch: number, health: number } | null
  world?            : ClientWorldInfo | null
  player?           : ClientPlayerInfo | null
  crafttweaker?     : ClientCtInfo | null
  lastTickAgeMs?    : number
  lastRenderAgeMs?  : number
  screenAgeMs?      : number
  clientThreadState?: string | null
  clientThreadStack?: string | null
  serverThreadState?: string | null
}
/** Outcome of a monitored launch. */
export type MonitorOutcome
  = | 'idle' // log went quiet → game finished loading
    | 'crash' // a crash report appeared
    | 'exit' // game process died without a crash report
    | 'timeout' // overall ceiling reached
    | 'stalled' // parked on the missing-entries confirm (lastLine carries the cause)
    | 'stopped' // an onTick callback asked to stop

export interface MonitorResult {
  outcome      : MonitorOutcome
  /** For an `idle` outcome: which readiness layer fired (pack line / port / menu). */
  reached?     : 'pattern' | 'port' | 'menu'
  pid?         : number
  crashSummary?: string
  /** Last `debug.log` line seen — names the stage a failed boot froze on. */
  lastLine?    : string
}
