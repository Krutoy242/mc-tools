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
const VALUE_FLAGS = new Set(['-m', '--cwd', '-t', '--trusted', '-i', '--ignored'])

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
  const first = firstPositional(argv)
  if (!first || SUBCOMMANDS.has(first.token)) return argv
  // Prepend (not splice-in-place) so every flag lands *after* the subcommand and
  // is parsed against the `binary` command — otherwise leading flags like `-y`
  // would be swallowed by the parent and never reach the subcommand.
  if (asConfigFile(cwdFromArgv(argv), first.token)) return ['binary', ...argv]
  return argv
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
    full     : { type: 'boolean', alias: 'F', description: 'Enable ALL mods before restarting' },
    disable  : { type: 'string', alias: 'd', description: 'Disable these mods (+dependents); rest untouched' },
    enable   : { type: 'string', alias: 'e', description: 'Enable these mods (+dependencies); rest untouched' },
    only     : { type: 'string', alias: 'o', description: 'Enable only these (+deps); disable everything else' },
    except   : { type: 'string', alias: 'x', description: 'Disable these (+dependents); enable everything else' },
    continue : { type: 'boolean', alias: 'c', description: 'Resume a mod change left interrupted by a killed run' },
    new      : { type: 'boolean', alias: 'n', description: 'Discard an interrupted session record and start fresh' },
    detach   : { type: 'boolean', alias: 'D', description: 'Launch and return immediately; poll with `reducer ready`' },
    strict   : { type: 'boolean', alias: 's', description: 'Fail (exit 1) on post-load log ERROR/FATAL instead of warning' },
    reinstall: { type: 'boolean', description: '--server: re-run the loader installer (after a loader bump)' },
    force    : { type: 'boolean', alias: 'f', description: 'Take over even if another active agent owns this target' },
    world    : { type: 'string', alias: 'W', description: 'World folder to join (defaults to ephemeral TEST_E2EE_FLAT)' },
    recreate : { type: 'boolean', default: true, description: 'Recreate TEST_* world from scratch (use --no-recreate to keep)' },
    menu     : { type: 'boolean', alias: 'M', description: 'Boot to main menu without joining a world; treat menu as ready' },
  },
  async run({ args }) {
    const mcPath = mcPathOf(args)
    const pos = positionals(args)
    const disable = listArg(args.disable)
    const enable = listArg(args.enable)
    const only = listArg(args.only)
    const except = listArg(args.except)
    const lists: [string, string[]][] = [['disable', disable], ['enable', enable], ['only', only], ['except', except]]
    const present = lists.filter(([, v]) => v.length > 0)

    // Fold trailing positionals into the single active mode (the documented
    // `restart --disable A B C` space form).
    if (!args.full && pos.length) {
      if (present.length === 1) {
        present[0][1].push(...pos)
      }
      else if (present.length === 0) {
        process.exitCode = fail('positional mods need a mode flag: --disable/--enable/--only/--except')
        return
      }
      else {
        process.exitCode = fail('cannot attribute positional mods to multiple mode flags — pass values inline (e.g. --disable A --enable B)')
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
      except,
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
    timeout: { type: 'string', description: 'Max time to wait for the window, ms (default 120000)' },
    pid    : { type: 'string', description: 'Move the window of this PID only (default: largest javaw window)' },
  },
  async run({ args }) {
    const waitMs = Number(args.timeout) > 0 ? Number(args.timeout) : 120_000
    const pid = Number(args.pid) > 0 ? Number(args.pid) : undefined
    try {
      const p = await placeGameWindow({ waitMs, pid })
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
  },
  async run({ args }) {
    process.exitCode = await runFind({
      mcPath      : mcPathOf(args),
      queries     : positionals(args),
      dependencies: Boolean(args.dependencies),
      dependents  : Boolean(args.dependents),
      server      : Boolean(args.server),
    })
  },
})

const statusCmd = defineCommand({
  meta: { name: 'status', description: 'Print the non-interactive dashboard (roster, diagnostics, weight)' },
  args: { ...cwdArg, ...serverArg },
  async run({ args }) {
    process.exitCode = await runStatus(mcPathOf(args), Boolean(args.server))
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
  '  reducer restart --detach                 reboot (change mods first if you like), return at once',
  '  reducer ready --wait                      block until the game is loaded & ready for commands',
  '  reducer restart --only "Mod A"           block-reboot with only Mod A (+deps); reports LOAD + SCRIPTS',
  '',
  'MORE',
  '  reducer                                  open the interactive TUI (for humans)',
  '  reducer restart --full                   reboot with every mod enabled',
  '  reducer restart --disable A --enable B   combined; refuses self-excluding requests',
  '  reducer ready                            answer once: is it ready right now? (exit 0/1)',
  '  reducer status                           liveness + roster / diagnostics / weight',
  '  reducer find jei thaum 1234              resolve queries → ./mods/<jar> paths',
  '  reducer kill                             kill the running game',
  '  reducer place-window                     move the game window to the test corner',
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
