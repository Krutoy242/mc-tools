import type { LauncherConfig } from '../config.js'
import type { Launcher } from './types.js'
import process from 'node:process'
import { CommandLauncher } from './command.js'
import { PrismLauncher } from './prism.js'

export type { ActivityProbe, ActivitySample, ActivityVerdict, JstackResult, ProcessActivity } from './activity.js'
export { classifyBootActivity, createActivityMonitor, evaluateJstack, parseActivityCimJson, probeJstack, sampleProcessActivity } from './activity.js'
export type { LogFreshnessEntry, MonitorOptions, MonitorTick, ProbeOptions, ReadySignals, ReadyVerdict, WaitOptions, WaitVerdict } from './monitor.js'
export { collectLogFreshness, deathReport, extractMissingIds, FATAL_BOOT_LOG_RE, FATAL_SCREEN_RE, hasFatalBootLine, hasReadyAfterDisconnect, lastFatal, latestLogPath, probeReadyNow, queryAgentState, readCraftTweakerErrors, restartAndMonitor, scanLogErrors, sliceCurrentAttempt, stallHint, tcpOpen, waitUntilReady } from './monitor.js'
export { DEFAULT_TEST_WORLD, resolveWorldLaunchDescriptor, type WorldLaunchDescriptor, writeWorldDescriptor } from './prism.js'
export type { ClientCtInfo, ClientPlayerInfo, ClientTelemetry, ClientWorldInfo, Launcher, LaunchOptions, MonitorOutcome, MonitorResult } from './types.js'
export { describeLauncher } from './types.js'

/**
 * Build the {@link Launcher} for this modpack. `REDUCER_LAUNCHER=command|prism`
 * overrides the config; otherwise `config.launcher.kind` decides (default
 * `prism`). `command` is the portable, fully config-driven option.
 */
export function resolveLauncher(mcPath: string, config: LauncherConfig): Launcher {
  const kind = (process.env.REDUCER_LAUNCHER as LauncherConfig['kind'] | undefined) ?? config.kind
  if (kind === 'command') return new CommandLauncher(mcPath, config)
  return new PrismLauncher(mcPath)
}
