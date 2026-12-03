#!/usr/bin/env tsx

import type { ArgsDef } from 'citty'
import { realpathSync, statSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { assertPath } from '@mctools/utils/args'
import { defineCommand, runMain } from 'citty'
import consola from 'consola'
import { resolve } from 'pathe'

import pkg from '../package.json' with { type: 'json' }
import { expandQueryTokens, hoistSubcommand, preprocessRestartArgv } from './cliArgs.js'
import { runBinary, runFind, runKill, runReady, runRestart, runStatus } from './core/commands.js'
import { restorePatchCheckFlag, waitUntilBootReadFlag } from './core/patchCheck.js'
import { placeGameWindow } from './launcher/place-window.js'
import { clearSession, readSession } from './session/lock.js'

const { description, name, version } = pkg

// CLI is the robot surface. Humans do fine-grained toggling in the interactive
// TUI (bare `reducer`); the standalone disable/enable/only/except verbs are
// deliberately not exposed here — agents always want the combined `restart --…`.
const SUBCOMMANDS = new Set(['restart', 'ready', 'kill', 'find', 'status', 'binary', 'place-window', 'restore-patch-check'])

/** Flags that consume the following token as their value (for argv scanning). */
const VALUE_FLAGS = new Set(['-m', '--cwd', '-t', '--trusted', '-i', '--ignored', '-W', '--world', '-T', '--timeout', '--pid', '--mc-dir'])

/** First non-flag token in `argv` and its index, or null. */
function firstPositional(argv: string[]): { token: string, index: number } | null {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') return argv[i + 1] !== undefined ? { token: argv[i + 1], index: i + 1 } : null
    if (a.startsWith('-')) {
      if (VALUE_FLAGS.has(a)) i++ // skip this flag's value
      continue
    }
    return { token: a, index: i }
  }
  return null
}

/** Best-effort cwd extraction from argv so we can resolve a config path. */
function cwdFromArgv(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-m' || a === '--cwd') return argv[i + 1] ?? './'
    const eq = a.match(/^--cwd=(.*)$/)
    if (eq) return eq[1]
  }
  return './'
}

/**
 * citty rejects an unknown leading positional, so the documented bare form
 * `mctools-reducer conditions.ts` can't reach our router. Detect a leading
 * positional that is an existing *file* and splice in the `binary` subcommand so
 * citty routes it correctly.
 */
function preprocessArgv(argv: string[]): string[] {
  const hoisted = hoistSubcommand(argv, SUBCOMMANDS)
  const first = firstPositional(hoisted)
  if (!first) return hoisted
  if (SUBCOMMANDS.has(first.token)) {
    return first.token === 'restart' ? preprocessRestartArgv(hoisted) : hoisted
  }
  // Prepend (not splice-in-place) so every flag lands *after* the subcommand and
  // is parsed against the `binary` command — otherwise leading flags like `-y`
  // would be swallowed by the parent and never reach the subcommand.
  if (asConfigFile(cwdFromArgv(hoisted), first.token)) return ['binary', ...hoisted]
  return hoisted
}

/** Positional args parsed by citty/mri. */
function positionals(args: Record<string, unknown>): string[] {
  const raw = (args as { _?: unknown })._
  return Array.isArray(raw) ? raw.map(String) : []
}

/** Normalize a citty string|string[] arg into a clean string[]. */
function listArg(v: unknown): string[] {
  if (v == null) return []
  const arr = Array.isArray(v) ? v : [v]
  return arr.map(String).filter(s => s !== '' && s !== 'true' && s !== 'false')
}

/**
 * Expand `@file` / `@-` mod lists, reporting an unreadable list as a one-line
 * CLI error instead of a Node stack trace (a typo in `@mods.txt` is not a crash).
 */
function expandOrFail(tokens: string[], mcPath: string): string[] | null {
  try {
    return expandQueryTokens(tokens, { cwd: mcPath })
  }
  catch (e) {
    const err = e as NodeJS.ErrnoException
    if (err.code !== 'ENOENT') throw e
    process.exitCode = fail(`cannot read mod list file: ${err.path ?? '(unknown path)'}`)
    return null
  }
}

const cwdArg = {
  cwd: { type: 'string', alias: 'm', default: './', description: 'Minecraft dir with mods/ and minecraftinstance.json' },
} satisfies ArgsDef

const dryArg = {
  dry: { type: 'boolean', alias: 'y', description: 'Dry run: change no files/processes; log status as "assumed"' },
} satisfies ArgsDef

// The pack describes two games; every verb can address either. The server keeps
// its own game dir and mod set, so `--server` never disturbs a running client.
const serverArg = {
  server: { type: 'boolean', alias: 'S', description: 'Act on the dedicated server built from this pack' },
} satisfies ArgsDef

function mcPathOf(args: Record<string, unknown>): string {
  return assertPath(String(args.cwd ?? './'))
}

/** A real, existing config *file* (not a directory) → binary-search mode. */
function asConfigFile(mcPath: string, token: string | undefined): string | undefined {
  if (!token) return undefined
  for (const candidate of [resolve(token), resolve(mcPath, token)]) {
    try {
      if (statSync(candidate).isFile()) return candidate
    }
    catch { /* not here */ }
  }
  return undefined
}

const restartCmd = defineCommand({
  meta: { name: 'restart', description: 'Restart Minecraft; optionally change the mod set first' },
  args: {
    ...cwdArg,
    ...dryArg,
    ...serverArg,
    full     : { type: 'boolean', alias: 'F', description: 'Enable ALL mods before restarting (combine with --disable to leave specific mods off)' },
    disable  : { type: 'string', alias: 'd', description: 'Disable these mods (+dependents); supports multiple values and @file / @-' },
    enable   : { type: 'string', alias: 'e', description: 'Enable these mods (+dependencies); supports multiple values and @file / @-' },
    only     : { type: 'string', alias: 'o', description: 'Enable only these (+deps); disable everything else' },
    continue : { type: 'boolean', alias: 'c', description: 'Resume a mod change left interrupted by a killed run' },
    new      : { type: 'boolean', alias: 'n', description: 'Discard an interrupted session record and start fresh' },
    detach   : { type: 'boolean', alias: 'D', description: 'Launch, verify JVM startup, and return; poll with `reducer ready`' },
    strict   : { type: 'boolean', alias: 's', description: 'Fail (exit 1) on post-load log ERROR/FATAL instead of warning' },
    reinstall: { type: 'boolean', description: '--server: re-run the loader installer (after a loader bump)' },
    force    : { type: 'boolean', alias: 'f', description: 'Take over even if another active agent owns this target' },
    world    : { type: 'string', alias: 'W', description: 'World folder to join (defaults to ephemeral TEST_E2EE_FLAT)' },
    recreate : { type: 'boolean', default: true, description: 'Recreate TEST_* world from scratch (use --no-recreate to keep)' },
    menu     : { type: 'boolean', alias: 'M', description: 'Boot to main menu without joining a world; treat menu as ready' },
  },
  async run({ args }) {
    if ((args as Record<string, unknown>).except !== undefined || (args as Record<string, unknown>).x !== undefined) {
      process.exitCode = fail('--except (-x) was removed; use `--full --disable <mods>` instead')
      return
    }
    const isEmptyFlagVal = (v: unknown) => v === '' || v === true || (Array.isArray(v) && v.some(x => x === '' || x === true))
    for (const flag of ['disable', 'enable', 'only'] as const) {
      if (isEmptyFlagVal(args[flag])) {
        process.exitCode = fail(`--${flag} requires at least one mod query`)
        return
      }
    }
    const mcPath = mcPathOf(args)
    const pos = positionals(args)
    const disable = expandOrFail(listArg(args.disable), mcPath)
    const enable = expandOrFail(listArg(args.enable), mcPath)
    const only = expandOrFail(listArg(args.only), mcPath)
    if (!disable || !enable || !only) return
    const lists: [string, string[]][] = [['disable', disable], ['enable', enable], ['only', only]]
    const present = lists.filter(([, v]) => v.length > 0)

    if (pos.length) {
      if (present.length === 1) {
        const trailing = expandOrFail(pos, mcPath)
        if (!trailing) return
        present[0][1].push(...trailing)
      }
      else if (present.length === 0) {
        process.exitCode = fail('positional mods need a mode flag: --disable/--enable/--only')
        return
      }
      else {
        process.exitCode = fail('cannot attribute trailing positional mods across multiple mode flags')
        return
      }
    }

    process.exitCode = await runRestart({
      mcPath,
      dry      : Boolean(args.dry),
      full     : Boolean(args.full),
      disable,
      enable,
      only,
      continue : Boolean(args.continue),
      new      : Boolean(args.new),
      detach   : Boolean(args.detach),
      strict   : Boolean(args.strict),
      server   : Boolean(args.server),
      reinstall: Boolean(args.reinstall),
      force    : Boolean(args.force),
      world    : args.world ? String(args.world) : undefined,
      recreate : args.recreate !== false,
      menu     : Boolean(args.menu),
    })
  },
})

const readyCmd = defineCommand({
  meta: { name: 'ready', description: 'Is the game loaded & ready for commands right now? (world+player by default; --menu for main menu)' },
  args: {
    ...cwdArg,
    ...serverArg,
    wait   : { type: 'boolean', alias: 'w', description: 'Block until ready (or --timeout) instead of answering once' },
    timeout: { type: 'string', alias: 'T', default: '900000', description: 'Max ms to wait with --wait (default 900000)' },
    menu   : { type: 'boolean', alias: 'M', description: 'Treat main menu as ready (for tests that do not enter a world)' },
  },
  async run({ args }) {
    process.exitCode = await runReady({
      mcPath : mcPathOf(args),
      wait   : Boolean(args.wait),
      timeout: Number(args.timeout) || 900_000,
      server : Boolean(args.server),
      menu   : Boolean(args.menu),
    })
  },
})

const killCmd = defineCommand({
  meta: { name: 'kill', description: 'Kill the running Minecraft process for this instance' },
  args: {
    ...cwdArg,
    ...dryArg,
    ...serverArg,
    force: { type: 'boolean', alias: 'f', description: 'Take over even if another active agent owns this target' },
  },
  async run({ args }) {
    process.exitCode = await runKill(mcPathOf(args), Boolean(args.dry), Boolean(args.server), Boolean(args.force))
  },
})

const placeWindowCmd = defineCommand({
  meta: { name: 'place-window', description: 'Move the game window to the top-right corner of the tallest monitor' },
  args: {
    'timeout': { type: 'string', description: 'Max time to wait for the window, ms (default 120000)' },
    'pid'    : { type: 'string', description: 'Move the window of this PID only' },
    'mc-dir' : { type: 'string', description: 'Game dir fallback used to match the window command line' },
  },
  async run({ args }) {
    const waitMs = Number(args.timeout) > 0 ? Number(args.timeout) : 120_000
    const pid = Number(args.pid) > 0 ? Number(args.pid) : undefined
    const mcDir = typeof args['mc-dir'] === 'string' && args['mc-dir'] ? args['mc-dir'] : undefined
    try {
      const p = await placeGameWindow({ waitMs, pid, mcDir })
      process.stdout.write(`placed ${p.x},${p.y} ${p.w}x${p.h} (screen ${p.screen.x},${p.screen.y} ${p.screen.w}x${p.screen.h})\n`)
    }
    catch (e) {
      consola.error(`place-window: ${(e as Error).message}`)
      process.exitCode = 1
    }
  },
})

const findCmd = defineCommand({
  meta: { name: 'find', description: 'Resolve queries to ./mods/<jar> paths' },
  args: {
    ...cwdArg,
    ...serverArg,
    dependencies: { type: 'boolean', alias: 'd', description: 'Also list each mod\'s dependency closure' },
    dependents  : { type: 'boolean', alias: 'u', description: 'Also list mods that depend on each match' },
    list        : { type: 'boolean', alias: 'l', description: 'List all mods with enabled/disabled state' },
    json        : { type: 'boolean', alias: 'j', description: 'Emit machine-readable JSON output' },
  },
  async run({ args }) {
    const mcPath = mcPathOf(args)
    const queries = expandOrFail(positionals(args), mcPath)
    if (!queries) return
    process.exitCode = await runFind({
      mcPath,
      queries,
      dependencies: Boolean(args.dependencies),
      dependents  : Boolean(args.dependents),
      server      : Boolean(args.server),
      list        : Boolean(args.list),
      json        : Boolean(args.json),
    })
  },
})

const statusCmd = defineCommand({
  meta: { name: 'status', description: 'Print the non-interactive dashboard (roster, diagnostics, weight)' },
  args: {
    ...cwdArg,
    ...serverArg,
    list: { type: 'boolean', alias: 'l', description: 'Include per-mod enabled/disabled roster lines' },
    json: { type: 'boolean', alias: 'j', description: 'Emit structured JSON status output' },
  },
  async run({ args }) {
    process.exitCode = await runStatus(mcPathOf(args), Boolean(args.server), {
      list: Boolean(args.list),
      json: Boolean(args.json),
    })
  },
})

// Internal: the detached `restart --detach` flips B:DISABLE_PATCH_MOD_CHECK
// and returns at once, so this watcher waits for the boot to read the value
// and restores it. Kicked automatically — never run by hand.
const restorePatchCheckCmd = defineCommand({
  meta: { name: 'restore-patch-check', description: 'Wait for the boot to read the patch-mod flag, then restore it to false (internal)' },
  args: {
    ...cwdArg,
    timeout: { type: 'string', description: 'Max time to wait for the boot read, ms (default 300000)' },
  },
  async run({ args }) {
    const gameDir = mcPathOf(args)
    const timeoutMs = Number(args.timeout) > 0 ? Number(args.timeout) : 300_000
    const read = await waitUntilBootReadFlag(gameDir, { timeoutMs })
    if (!read) consola.warn(`restore-patch-check: no boot read seen within ${timeoutMs}ms — restoring anyway.`)
    await restorePatchCheckFlag(gameDir)
  },
})

const binaryArgs = {
  ...cwdArg,
  ...dryArg,
  ...serverArg,
  force   : { type: 'boolean', alias: 'f', description: 'Ignore config validation problems / override active parallel agent lock' },
  continue: { type: 'boolean', alias: 'c', description: 'Resume a previously interrupted session' },
  new     : { type: 'boolean', alias: 'n', description: 'Discard an interrupted session and start fresh' },
  trusted : { type: 'string', alias: 't', description: 'Mods kept disabled (known-good)' },
  ignored : { type: 'string', alias: 'i', description: 'Mods kept enabled (untouched)' },
} satisfies ArgsDef

const binaryCmd = defineCommand({
  meta: { name: 'binary', description: 'Automated binary search via a conditions.{ts,mjs,js} file (also runs as the bare `reducer <config>` form)' },
  args: binaryArgs,
  async run({ args }) {
    const mcPath = mcPathOf(args)
    const config = positionals(args)[0]
    const configFile = config ? asConfigFile(mcPath, config) : undefined
    if (!configFile) {
      process.exitCode = fail(`conditions config not found: "${config ?? '<missing>'}"`)
      return
    }
    process.exitCode = await runBinary({
      mcPath,
      configPath: configFile,
      dry       : Boolean(args.dry),
      force     : Boolean(args.force),
      trusted   : listArg(args.trusted),
      ignored   : listArg(args.ignored),
      continue  : Boolean(args.continue),
      new       : Boolean(args.new),
      server    : Boolean(args.server),
    })
  },
})

const HELP_EXAMPLES = [
  '',
  'AGENT LOOP (the common path)',
  '  reducer restart --only "Mod A"           block-reboot with only Mod A (+deps); reports LOAD + SCRIPTS',
  '  reducer restart --detach                 verify JVM startup then return (for parallel work during boot; pair with `ready --wait`)',
  '  reducer ready --wait                     block until the game is loaded & ready (auto-detects crashes/wedges)',
  '',
  'MORE',
  '  reducer                                  open the interactive TUI (for humans)',
  '  reducer restart --full                   reboot with every mod enabled',
  '  reducer restart --full --disable A B     enable all mods except A, B (+dependents)',
  '  reducer restart --disable A B --enable C combine multi-mod modes inline, or pass @mods.txt / @-',
  '  reducer ready                            answer once: is it ready right now? (exit 0/1)',
  '  reducer status [--list] [--json]         liveness + roster / diagnostics / weight',
  '  reducer find [--json] jei thaum 1234     resolve queries → ./mods/<jar> paths',
  '  reducer kill                             kill the running game and sidecar watchdogs',
  '  reducer place-window                     move the game window to the test corner (non-focus-stealing)',
  '  reducer ./conditions.ts                  automated binary search (see below)',
  '  reducer --continue / --new               resume / discard an interrupted session',
  '',
  'DEDICATED SERVER (--server works on every verb above)',
  '  reducer restart --server --only "ZenUtils"  boot a server with one mod, from this same pack',
  '  reducer status --server                     build/refresh the server game dir, launch nothing',
  '  reducer ./conditions.ts --server            bisect a server-side bug',
  '',
  'The server gets its own game dir (server.dir, default ~server/) with hardlinked',
  'mods and its own session, so a reduced server runs next to a full client.',
  'Configure it under `server:` in reducer.config.yml.',
  '',
  'Readiness requires world+player settled for 2s by default (pass --menu if you specifically want the main menu). Add --dry/-y to log changes as "assumed".',
].join('\n')

const mainCli = defineCommand({
  meta: { name, version, description: `${description}\n${HELP_EXAMPLES}` },
  args: {
    ...cwdArg,
    ...dryArg,
    ...serverArg,
    force   : { type: 'boolean', alias: 'f', description: 'Binary search: ignore config validation problems / override active parallel agent lock' },
    continue: { type: 'boolean', alias: 'c', description: 'Resume a previously interrupted session' },
    new     : { type: 'boolean', alias: 'n', description: 'Discard an interrupted session and start fresh' },
    trusted : { type: 'string', alias: 't', description: 'Binary search: mods kept disabled (known-good)' },
    ignored : { type: 'string', alias: 'i', description: 'Binary search: mods kept enabled (untouched)' },
  },
  subCommands: {
    'restart'            : restartCmd,
    'ready'              : readyCmd,
    'kill'               : killCmd,
    'find'               : findCmd,
    'status'             : statusCmd,
    'binary'             : binaryCmd,
    'place-window'       : placeWindowCmd,
    'restore-patch-check': restorePatchCheckCmd,
  },
  async run({ args }) {
    const pos = positionals(args)
    // citty also invokes this parent `run` when a subcommand matched; bail so we
    // don't re-handle the subcommand's name as a positional.
    if (pos[0] && SUBCOMMANDS.has(pos[0])) return

    const mcPath = mcPathOf(args)

    // `--continue` / `--new` without a config: act on the stored session.
    if (args.continue || args.new) {
      const prev = readSession(mcPath)
      if (args.new) {
        clearSession(mcPath)
        process.stdout.write('session cleared\n')
      }
      if (args.continue && prev?.binary) {
        process.exitCode = await runBinary({
          mcPath,
          configPath: prev.binary.configPath,
          dry       : Boolean(args.dry),
          force     : Boolean(args.force),
          trusted   : listArg(args.trusted),
          ignored   : listArg(args.ignored),
          continue  : true,
          server    : Boolean(args.server),
        })
        return
      }
      if (args.continue) {
        process.stdout.write('nothing to continue\n')
        return
      }
      if (args.new) {
        await launchTui(mcPath)
        return
      }
    }

    // No positionals → interactive TUI (React loaded lazily, never in CLI mode).
    await launchTui(mcPath)
  },
})

function fail(msg: string): number {
  process.stderr.write(`✘ ${msg}\n`)
  return 1
}

async function launchTui(mcPath: string): Promise<void> {
  const { main } = await import('./index.js')
  await main(mcPath)
}

export const main = mainCli

const isMain = process.argv[1] && realpathSync(resolve(fileURLToPath(import.meta.url))) === realpathSync(resolve(process.argv[1]))
if (isMain) {
  void runMain(main, { rawArgs: preprocessArgv(process.argv.slice(2)) })
}
