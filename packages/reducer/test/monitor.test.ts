import type { Launcher } from '../src/launcher/types.js'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { collectLogFreshness, extractMissingIds, FATAL_SCREEN_RE, hasFatalBootLine, hasReadyAfterDisconnect, lastFatal, probeReadyNow, queryAgentState, resolveWorldLaunchDescriptor, restartAndMonitor, scanLogErrors, sliceCurrentAttempt, stallHint, waitUntilReady } from '../src/launcher/index.js'

function mkMc(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'reducer-mon-'))
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content)
  }
  return dir
}

function fakeLauncher(pid: number | null): Launcher {
  return {
    name  : 'fake',
    getPid: async () => pid,
    launch: async () => {},
    kill  : async () => {},
  }
}

describe('scanLogErrors (mod-agnostic, skips missing)', () => {
  it('collects ERROR/FATAL and skips absent files', async () => {
    const dir = mkMc({ 'crafttweaker.log': 'ok\n[ERROR] boom\n[FATAL] bad\ninfo\n' })
    const r = await scanLogErrors(dir, ['crafttweaker.log', 'not-here.log'])
    expect(r.count).toBe(2)
  })
  it('is empty when the configured log is absent (e.g. no CraftTweaker)', async () => {
    expect((await scanLogErrors(mkMc({}), ['crafttweaker.log'])).count).toBe(0)
  })
})

describe('probeReadyNow readiness cascade', () => {
  it('not running → not ready', async () => {
    const v = await probeReadyNow(mkMc({}), {}, fakeLauncher(null))
    expect(v.ready).toBe(false)
  })
  it('running + universal FML-loaded at menu → ready ONLY with menuOnly (--menu), never by default', async () => {
    const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
    const old = new Date(Date.now() - 12_000)
    utimesSync(join(dir, 'logs/debug.log'), old, old)
    expect((await probeReadyNow(dir, {}, fakeLauncher(1))).ready).toBe(false)
    expect((await probeReadyNow(dir, {}, fakeLauncher(1), { menuOnly: true })).ready).toBe(true)
  })
  it('running but pre-FML → not ready (still booting)', async () => {
    const dir = mkMc({ 'logs/debug.log': 'booting...\n' })
    expect((await probeReadyNow(dir, {}, fakeLauncher(1))).ready).toBe(false)
  })
  it('pack-declared ready line wins even before quiet', async () => {
    const dir = mkMc({ 'logs/debug.log': 'Player joined the game\n' })
    const v = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v.ready).toBe(true)
  })
  it('missing-mods + stale log + pending pattern → stalled, never ready-by-port', async () => {
    const dir = mkMc({ 'logs/debug.log': '[Server thread/ERROR] [FML.ModTracker]: This world was saved with mod foo which appears to be missing, things may not work well\n' })
    const old = new Date(Date.now() - 120_000)
    utimesSync(join(dir, 'logs/debug.log'), old, old)
    // A genuinely open port: proves the stall diagnosis overrules it.
    const { createServer } = await import('node:net')
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const v = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(v.ready).toBe(false)
      expect(v.reason).toMatch(/stalled at the missing-registry-entries confirmation/)
    }
    finally {
      server.close()
    }
  })
})

describe('stallHint', () => {
  it('names the missing-registry confirmation stall and its remedy', () => {
    expect(stallHint('This world was saved with mod foo which appears to be missing, things may not work well')).toMatch(/confirmation/)
  })
})

/** Launcher whose pid follows a scripted sequence, one step per `getPid` call. */
function scriptedLauncher(pids: (number | null)[]): Launcher {
  let i = 0
  return {
    name  : 'scripted',
    getPid: async () => pids[Math.min(i++, pids.length - 1)],
    launch: async () => {},
    kill  : async () => {},
  }
}

const FATAL_LOG = `[19:20:16] [Client thread/INFO] [FML]: still loading
[19:20:17] [Client thread/FATAL] [Foundation]: Unable to launch
java.lang.NoSuchMethodError: 'void net.minecraftforge.fml.common.FMLCommonHandler.enhanceCrashReport()'
\tat net.minecraft.crash.CrashReport.populateEnvironment(CrashReport.java:119)
`

describe('lastFatal', () => {
  it('returns the FATAL line with its throwable', async () => {
    const dir = mkMc({ 'logs/debug.log': FATAL_LOG })
    const block = await lastFatal(dir)
    expect(block).toContain('Unable to launch')
    expect(block).toContain('NoSuchMethodError')
    expect(block).toContain('populateEnvironment')
    expect(block).not.toContain('still loading')
  })
  it('is null when nothing fatal was logged', async () => {
    expect(await lastFatal(mkMc({ 'logs/debug.log': 'all good\n' }))).toBeNull()
  })
})

describe('waitUntilReady fails fast instead of waiting out the timeout', () => {
  const opts = { timeoutMs: 60_000, pollMs: 1, strikes: 2, launchMs: 5 }

  it('reports a mid-boot death as soon as the process is gone', async () => {
    const dir = mkMc({ 'logs/debug.log': FATAL_LOG })
    const started = Date.now()
    const v = await waitUntilReady(dir, {}, scriptedLauncher([1, 1, null]), opts)
    expect(v.outcome).toBe('dead')
    expect(v.reason).toMatch(/died while loading/)
    expect(v.diagnostics).toContain('Unable to launch')
    expect(Date.now() - started).toBeLessThan(opts.timeoutMs)
  })

  it('tolerates a single missing poll (a relauncher swapping the JVM)', async () => {
    const dir = mkMc({ 'logs/debug.log': 'booting…\n' })
    const launcher = scriptedLauncher([1, null, 1, 1])
    const v = await waitUntilReady(dir, {}, launcher, { ...opts, timeoutMs: 20 })
    expect(v.outcome).toBe('timeout')
  })

  it('reports a launch that never produced a process', async () => {
    const v = await waitUntilReady(mkMc({}), {}, fakeLauncher(null), opts)
    expect(v.outcome).toBe('dead')
    expect(v.reason).toMatch(/no game process appeared/)
  })

  it('still returns ready when the game loads in --menu mode', async () => {
    const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
    const old = new Date(Date.now() - 12_000)
    utimesSync(join(dir, 'logs/debug.log'), old, old)
    const v = await waitUntilReady(dir, {}, fakeLauncher(1), { ...opts, menuOnly: true })
    expect(v.outcome).toBe('ready')
  })
})

describe('stall reporting (a frozen boot must not read as progress)', () => {
  it('names the Cleanroom relauncher download stage', () => {
    const hint = stallHint('[22:06:14] [main/INFO] [CleanroomRelauncher]: Preparing Cleanroom v0.6.11-alpha and its libraries...')
    expect(hint).toMatch(/download|fetching/i)
    expect(hint).toMatch(/PROXY/i)
  })
  it('has no opinion about an unknown stage', () => {
    expect(stallHint('[22:06:14] [main/INFO] [FML]: Processing ObjectHolder annotations')).toBeNull()
  })

  it('a pre-FML boot whose log stopped moving is reported as silent, with the hint', async () => {
    const dir = mkMc({ 'logs/debug.log': '[22:06:14] [main/INFO] [CleanroomRelauncher]: Preparing Cleanroom and its libraries...\n' })
    const stale = new Date(Date.now() - 5 * 60_000)
    utimesSync(join(dir, 'logs', 'debug.log'), stale, stale)
    const v = await probeReadyNow(dir, {}, fakeLauncher(1))
    expect(v.ready).toBe(false)
    expect(v.running).toBe(true)
    expect(v.reason).toMatch(/silent for 5m00s/)
    expect(v.reason).toMatch(/CleanroomRelauncher/)
  })

  it('a boot that is still writing stays a plain "still loading"', async () => {
    const dir = mkMc({ 'logs/debug.log': '[22:06:14] [main/INFO] [FML]: Processing ObjectHolder annotations\n' })
    const v = await probeReadyNow(dir, {}, fakeLauncher(1))
    expect(v.reason).toBe('still loading (no FML-loaded line yet)')
  })

  it('detects real missing registry IDs (Found a missing id / Unidentified mapping) and ignores open port', async () => {
    const log = [
      '[14:55:05] [Client thread/INFO] [FML]: Forge Mod Loader has successfully loaded 491 mods',
      '[14:55:17] [Server thread/INFO] [FML]: Registry Block: Found a missing id from the world villagenames:lunaringoldbrick',
      '[14:55:17] [Server thread/ERROR] [FML]: Unidentified mapping from registry minecraft:blocks',
      '[14:55:17] [Server thread/ERROR] [FML]:     requious:adv_bee_analyzer: 6244',
    ].join('\n')
    const dir = mkMc({ 'logs/debug.log': log })
    const old = new Date(Date.now() - 120_000)
    utimesSync(join(dir, 'logs/debug.log'), old, old)
    const { createServer } = await import('node:net')
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const v = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(v.ready).toBe(false)
      expect(v.reason).toContain('villagenames:lunaringoldbrick')
      expect(v.reason).toContain('requious:adv_bee_analyzer')
    }
    finally {
      server.close()
    }
  })

  it('extractMissingIds collects both FML formats without duplicates', () => {
    const ids = extractMissingIds([
      'Registry Block: Found a missing id from the world villagenames:lunaringoldbrick',
      '[14:55:17] [Server thread/ERROR] [FML]: Unidentified mapping from registry minecraft:items',
      '[14:55:17] [Server thread/ERROR] [FML]:     requious:adv_bee_analyzer: 6244',
      '[14:55:17] [Server thread/ERROR] [FML]:     villagenames:lunaringoldbrick: 6001',
    ].join('\n'))
    expect(ids).toEqual(['villagenames:lunaringoldbrick', 'requious:adv_bee_analyzer'])
  })

  it('hasReadyAfterDisconnect invalidates joined the game after ServerStopping / GuiDisconnected / lost connection', () => {
    const disconnectedLog = [
      '[14:28:32] [Server thread/INFO] [MinecraftServer]: Krutoy242 joined the game',
      '[14:28:48] [Server thread/INFO] [NetHandlerPlayServer]: Krutoy242 lost connection: Timed out',
      '[14:29:16] [Client thread/DEBUG] [mousetweaks]: You have just opened GuiDisconnected.',
    ].join('\n')
    expect(hasReadyAfterDisconnect(disconnectedLog, /joined the game/)).toBe(false)

    const rejoinedLog = [
      disconnectedLog,
      '[14:35:00] [Server thread/INFO] [MinecraftServer]: Krutoy242 joined the game',
    ].join('\n')
    expect(hasReadyAfterDisconnect(rejoinedLog, /joined the game/)).toBe(true)
  })

  it('extractMissingIds ignores unrelated indented ns:id: <num> lines outside Unidentified mapping', () => {
    const ids = extractMissingIds([
      '[14:55:00] [main/DEBUG] [SomeMod]: biome counts:',
      '    minecraft:plains: 42',
      '[14:55:17] [Server thread/ERROR] [FML]: Unidentified mapping from registry minecraft:blocks',
      '[14:55:17] [Server thread/ERROR] [FML]:     requious:adv_bee_analyzer: 6244',
      '[14:55:17] [Server thread/INFO] [FML]: done',
      '    unrelated:entry: 99',
    ].join('\n'))
    expect(ids).toEqual(['requious:adv_bee_analyzer'])
  })

  it('detects missing registry IDs between 8s and 45s instead of falsely returning FML_LOADED ready', async () => {
    const log = [
      '[14:55:05] [Client thread/INFO] [FML]: Forge Mod Loader has successfully loaded 491 mods',
      '[14:55:17] [Server thread/INFO] [FML]: Registry Block: Found a missing id from the world villagenames:lunaringoldbrick',
    ].join('\n')
    const dir = mkdtempSync(join(tmpdir(), 'reducer-mon-8s-'))
    mkdirSync(join(dir, 'logs'), { recursive: true })
    writeFileSync(join(dir, 'logs/debug.log'), log)
    const old12s = new Date(Date.now() - 12_000)
    utimesSync(join(dir, 'logs/debug.log'), old12s, old12s)

    const v = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v.ready).toBe(false)
    expect(v.stalled).toBe(true)
    expect(v.reason).toContain('villagenames:lunaringoldbrick')
  })

  it('sliceCurrentAttempt ignores earlier auto-confirmed missing IDs after a clean rejoin', () => {
    const text = [
      '[14:50:00] [Server thread/INFO] [FML]: Found a missing id from the world old:id',
      '[14:51:00] [Server thread/INFO] [MinecraftServer]: Krutoy242 joined the game',
      '[14:52:00] [Server thread/INFO] [NetHandlerPlayServer]: Krutoy242 lost connection: Timed out',
    ].join('\n')
    const sliced = sliceCurrentAttempt(text, /joined the game/i)
    expect(sliced).not.toContain('old:id')
  })

  it('readRecentAgentLogState scopes to latest boot and waitUntilReady fast-fails on mock GuiConfirmation/GuiDisconnected', async () => {
    const { createServer } = await import('node:net')
    let mockPayload: Record<string, unknown> = {
      ok          : true,
      inWorld     : false,
      fmlLoaded   : true,
      screen      : 'GuiConfirmation',
      gameplay    : 'modal',
      ticking     : false,
      paused      : false,
      minimized   : false,
      focused     : true,
      mouseGrabbed: false,
      mouseMode   : 'free',
      notice      : 'Missing blocks: foo:bar',
      screenshot  : null,
    }
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (!buf.includes('\n')) return
        socket.write(`${JSON.stringify(mockPayload)}\n`)
        socket.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const st = await queryAgentState(port, 1500, false)
      expect(st?.screen).toBe('GuiConfirmation')

      const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
      const w1 = await waitUntilReady(dir, { pattern: /joined the game/i, port }, fakeLauncher(1), {
        timeoutMs: 10_000,
        pollMs   : 5,
      })
      expect(w1.outcome).toBe('stalled')
      expect(w1.reason).toContain('GuiConfirmation')

      mockPayload = { ...mockPayload, screen: 'GuiDisconnected', gameplay: 'disconnected', notice: null }
      const w2 = await waitUntilReady(dir, { pattern: /joined the game/i, port }, fakeLauncher(1), {
        timeoutMs: 10_000,
        pollMs   : 5,
      })
      expect(w2.outcome).toBe('stalled')
      expect(w2.reason).toContain('GuiDisconnected')
    }
    finally {
      server.close()
    }
  })

  it('probeReadyNow falls back to current-boot e2ee-agent.jsonl and ignores pre-boot gui_confirm_blocked', async () => {
    const staleLog = [
      JSON.stringify({ ts: '2026-11-27T10:00:00Z', event: 'gui_confirm_blocked', summary: 'old stall' }),
      JSON.stringify({ ts: '2026-11-27T11:00:00Z', event: 'boot', version: '0.2' }),
    ].join('\n')
    const dir1 = mkMc({
      'logs/debug.log'       : '[FML]: Forge Mod Loader has successfully loaded 4 mods\n',
      'logs/e2ee-agent.jsonl': staleLog,
    })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir1, 'logs/debug.log'), old, old)
    const v1 = await probeReadyNow(dir1, { pattern: /joined the game/i }, fakeLauncher(1), { menuOnly: true })
    expect(v1.ready).toBe(true)
    const v1Strict = await probeReadyNow(dir1, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v1Strict.ready).toBe(false)

    const currentLog = [
      JSON.stringify({ ts: '2026-11-27T11:00:00Z', event: 'boot', version: '0.2' }),
      JSON.stringify({ ts: '2026-11-27T11:01:00Z', event: 'gui_confirm_blocked', summary: 'real stall foo:bar' }),
    ].join('\n')
    const dir2 = mkMc({
      'logs/debug.log'       : '[FML]: Forge Mod Loader has successfully loaded 4 mods\n',
      'logs/e2ee-agent.jsonl': currentLog,
    })
    utimesSync(join(dir2, 'logs/debug.log'), old, old)
    const v2 = await probeReadyNow(dir2, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v2.ready).toBe(false)
    expect(v2.stalled).toBe(true)
    expect(v2.reason).toContain('real stall foo:bar')
  })

  it('probeReadyNow uses the screen from a current-boot perf event for stall diagnosis', async () => {
    const log = [
      JSON.stringify({ ts: '2026-11-27T11:00:00Z', event: 'boot', version: '0.3' }),
      JSON.stringify({ ts: '2026-11-27T11:01:00Z', event: 'perf', screen: 'GuiConfirmation' }),
    ].join('\n')
    const dir = mkMc({
      'logs/debug.log'       : '[FML]: Forge Mod Loader has successfully loaded 4 mods\n',
      'logs/e2ee-agent.jsonl': log,
    })
    const old = new Date(Date.now() - 60_000)
    utimesSync(join(dir, 'logs/debug.log'), old, old)
    const v = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v.ready).toBe(false)
    expect(v.stalled).toBe(true)
    expect(v.reason).toContain('GuiConfirmation')
  })

  it('probeReadyNow ignores stale debug.log predating AgentLease.launchedAt after detached restart', async () => {
    const { claimAgentLease, clearAgentLease } = await import('../src/session/agentLease.js')
    const dir = mkMc({
      'logs/debug.log': '[14:28:32] [Server thread/INFO] [MinecraftServer]: Krutoy242 joined the game\n',
    })
    const past = new Date(Date.now() - 10_000)
    utimesSync(join(dir, 'logs/debug.log'), past, past)
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: null, launchedAt: Date.now() })
    try {
      const v = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
      expect(v.ready).toBe(false)
      expect(v.running).toBe(true)
      expect(v.reason).toContain('predates current launch')
    }
    finally {
      clearAgentLease(dir)
    }
  })

  it('probeReadyNow rejects GuiDownloadTerrain, stalled/settling/paused/menu client, and requires playerReady + 2s settle', async () => {
    const { createServer } = await import('node:net')
    let payload: Record<string, unknown> = {
      ok           : true,
      inWorld      : true,
      playerReady  : true,
      worldSettleMs: 2500,
      fmlLoaded    : true,
      screen       : 'GuiDownloadTerrain',
      gameplay     : 'loading',
      ticking      : false,
      paused       : false,
      minimized    : false,
      focused      : true,
      mouseGrabbed : false,
      mouseMode    : 'free',
      pos          : { x: 0, y: 4, z: 0, yaw: 0, pitch: 0, health: 20 },
    }
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (c) => {
        buf += c.toString('utf8')
        if (!buf.includes('\n')) return
        socket.write(`${JSON.stringify(payload)}\n`)
        socket.end()
      })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    try {
      const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
      const old = new Date(Date.now() - 12_000)
      utimesSync(join(dir, 'logs/debug.log'), old, old)

      const vLoad = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vLoad.ready).toBe(false)
      expect(vLoad.reason).toContain('loading world')

      payload = { ...payload, screen: 'none', gameplay: 'stalled', ticking: false, playerReady: false }
      const vStalled = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vStalled.ready).toBe(false)
      expect(vStalled.reason).toContain('stalled')

      // World just loaded (< 2s settle): must NOT be ready yet.
      payload = { ...payload, screen: 'none', gameplay: 'ticking', ticking: true, playerReady: false, worldSettleMs: 500 }
      const vSettling = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vSettling.ready).toBe(false)
      expect(vSettling.reason).toContain('500/2000ms')

      // Settled in world: ready (unless --menu specifically expected main menu).
      payload = { ...payload, playerReady: true, worldSettleMs: 2500 }
      const vReady = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vReady.ready).toBe(true)
      const vInWorldMenu = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1), { menuOnly: true })
      expect(vInWorldMenu.ready).toBe(false)
      expect(vInWorldMenu.reason).toContain('expected main menu')

      // Fatal FML init screen stalls immediately instead of spinning to ceiling.
      payload = { ...payload, inWorld: false, playerReady: false, screen: 'GuiInitErrorScreen', gameplay: 'menu' }
      const vInitErr = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vInitErr.ready).toBe(false)
      expect(vInitErr.stalled).toBe(true)

      // At main menu (GuiCustom) even after 12s quiet: NOT ready unless --menu!
      payload = { ...payload, inWorld: false, playerReady: false, screen: 'GuiCustom', autoJoin: 'idle', gameplay: 'menu' }
      const vMenuDefault = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vMenuDefault.ready).toBe(false)
      expect(vMenuDefault.reason).toContain('--menu')

      const vMenuAllowed = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1), { menuOnly: true })
      expect(vMenuAllowed.ready).toBe(true)

      payload = { ...payload, inWorld: false, screen: 'none', autoJoin: 'idle', gameplay: 'menu' }
      const vNone = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vNone.ready).toBe(false)
    }
    finally {
      server.close()
    }
  })

  it('resolveWorldLaunchDescriptor honors default TEST_E2EE_FLAT, --world, --no-recreate, and --menu', () => {
    expect(resolveWorldLaunchDescriptor()).toEqual({
      world        : 'TEST_E2EE_FLAT',
      recreate     : true,
      flat         : true,
      gameMode     : 'SURVIVAL',
      difficulty   : 'NORMAL',
      doMobSpawning: false,
      menu         : false,
    })
    expect(resolveWorldLaunchDescriptor({ recreate: false })).toMatchObject({
      world   : 'TEST_E2EE_FLAT',
      recreate: false,
      flat    : true,
    })
    expect(resolveWorldLaunchDescriptor({ world: 'MyRealSave' })).toMatchObject({
      world   : 'MyRealSave',
      recreate: false,
      flat    : false,
    })
    expect(resolveWorldLaunchDescriptor({ menu: true })).toMatchObject({
      world: null,
      menu : true,
    })
  })

  it('restartAndMonitor detects GuiInitErrorScreen stalled and skips closed readyPort on readyPattern', async () => {
    const dir = mkMc({ 'logs/debug.log': '' })
    const { writeFileSync } = await import('node:fs')

    // Case 1: no agent listening on readyPort -> debug.log readyPattern resolves cleanly.
    const rPattern = await restartAndMonitor(
      dir,
      {
        name  : 'fake',
        getPid: async () => 1,
        launch: async () => {
          writeFileSync(join(dir, 'logs/debug.log'), '[Server thread/INFO]: Player joined the game\n', 'utf-8')
        },
        kill: async () => {},
      },
      { readyPattern: /joined the game/i, readyPort: 6498, maxMs: 10_000 }
    )
    expect(rPattern.outcome).toBe('idle')
    expect(rPattern.reached).toBe('pattern')

    // Case 2: socket returns GuiInitErrorScreen even BEFORE FML_LOADED -> stalled immediately.
    const dir2 = mkMc({ 'logs/debug.log': '' })
    const { createServer } = await import('node:net')
    const server = createServer((sock) => {
      sock.on('data', () => {
        sock.write(`${JSON.stringify({ ok: true, inWorld: false, fmlLoaded: false, screen: 'GuiInitErrorScreen', gameplay: 'menu' })}\n`)
        sock.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const rErr = await restartAndMonitor(
        dir2,
        {
          name  : 'fake',
          getPid: async () => 1,
          launch: async () => {
            writeFileSync(join(dir2, 'logs/debug.log'), '[Client thread/INFO]: Initializing mods\n', 'utf-8')
          },
          kill: async () => {},
        },
        { readyPattern: /joined the game/i, readyPort: port, menuOnly: true, maxMs: 10_000 }
      )
      expect(rErr.outcome).toBe('stalled')
      expect(rErr.lastLine).toContain('GuiInitErrorScreen')
    }
    finally {
      server.close()
    }
  }, 25_000)

  it('collectLogFreshness marks 20m-old logs stale when stopped and never marks --server ready on FML_LOADED alone', async () => {
    const dir = mkMc({ 'logs/debug.log': '[Server thread/INFO]: Forge Mod Loader has successfully loaded 4 mods\n' })
    const oldMs = Date.now() - 20 * 60_000
    const oldDate = new Date(oldMs)
    utimesSync(join(dir, 'logs/debug.log'), oldDate, oldDate)

    const logs = await collectLogFreshness(dir, 0, 0)
    expect(logs.find(l => l.name === 'debug.log')?.fresh).toBe(false)

    const vSrv = await probeReadyNow(
      dir,
      { pattern: /Done \([^)]+\)! For help/ },
      fakeLauncher(1),
      { isServer: true }
    )
    expect(vSrv.ready).toBe(false)
    expect(vSrv.reason).toContain('waiting for server ready line')

    // Case: parked at main menu (autoJoin=idle) with quiet >= quietMs stalls with --menu hint instead of timing out.
    const dir3 = mkMc({ 'logs/debug.log': '' })
    const { createServer } = await import('node:net')
    const srv3 = createServer((sock) => {
      sock.on('data', () => {
        sock.write(`${JSON.stringify({ ok: true, inWorld: false, fmlLoaded: true, screen: 'GuiCustom', autoJoin: 'idle', gameplay: 'menu' })}\n`)
        sock.end()
      })
    })
    await new Promise<void>(resolve => srv3.listen(0, '127.0.0.1', resolve))
    const port3 = (srv3.address() as { port: number }).port
    try {
      const rMenu = await restartAndMonitor(
        dir3,
        {
          name  : 'fake',
          getPid: async () => 1,
          launch: async () => {
            writeFileSync(join(dir3, 'logs/debug.log'), '[FML]: Forge Mod Loader has successfully loaded 4 mods\n', 'utf-8')
          },
          kill: async () => {},
        },
        { readyPattern: /joined the game/i, readyPort: port3, quietMs: 500, maxMs: 10_000 }
      )
      expect(rMenu.outcome).toBe('stalled')
      expect(rMenu.lastLine).toContain('--menu')
    }
    finally {
      srv3.close()
    }
  }, 15_000)

  it('restartAndMonitor resolves --server on readyPattern even with open readyPort, and rejects client --menu in world', async () => {
    const { createServer } = await import('node:net')
    const srv = createServer(sock => sock.end())
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as { port: number }).port
    try {
      const dir = mkMc({ 'logs/debug.log': '' })
      const res = await restartAndMonitor(
        dir,
        {
          name  : 'fake',
          getPid: async () => 1,
          launch: async () => {
            writeFileSync(join(dir, 'logs/debug.log'), '[Server thread/INFO]: Done (1.234s)! For help, type "help"\n', 'utf-8')
          },
          kill: async () => {},
        },
        { isServer: true, readyPattern: /Done \([^)]*\)! For help/, readyPort: port, maxMs: 5000 }
      )
      expect(res.outcome).toBe('idle')
      expect(res.reached).toBe('pattern')

      const dirInWorld = mkMc({ 'logs/debug.log': '[Server thread/INFO]: Player joined the game\n' })
      const vInWorldMenu = await probeReadyNow(dirInWorld, { pattern: /joined the game/i }, fakeLauncher(1), { menuOnly: true })
      expect(vInWorldMenu.ready).toBe(false)
      expect(vInWorldMenu.reason).toContain('--menu')

      const dirInWorldMon = mkMc({ 'logs/debug.log': '' })
      const rInWorldMenu = await restartAndMonitor(
        dirInWorldMon,
        {
          name  : 'fake',
          getPid: async () => 1,
          launch: async () => {
            writeFileSync(join(dirInWorldMon, 'logs/debug.log'), '[Client thread/INFO] [FML]: Forge Mod Loader has successfully loaded 4 mods\n[Server thread/INFO]: Player joined the game\n', 'utf-8')
          },
          kill: async () => {},
        },
        { menuOnly: true, readyPattern: /joined the game/i, quietMs: 200, maxMs: 5000 }
      )
      expect(rInWorldMenu.outcome).toBe('stalled')
      expect(rInWorldMenu.lastLine).toContain('--menu')
    }
    finally {
      srv.close()
    }
  }, 15_000)

  it('restartAndMonitor Layer 3 stalls cleanly when reduced boot omits e2ee-agent', async () => {
    const dirNoAgent = mkMc({ 'logs/debug.log': '' })
    const realNow = Date.now
    let clock = realNow()
    Date.now = () => {
      clock += 10_000
      return clock
    }
    try {
      const rNoAgent = await restartAndMonitor(
        dirNoAgent,
        {
          name  : 'fake',
          getPid: async () => 1,
          launch: async () => {
            writeFileSync(join(dirNoAgent, 'logs/debug.log'), '[Client thread/INFO] [FML]: Forge Mod Loader has successfully loaded 4 mods\n', 'utf-8')
          },
          kill: async () => {},
        },
        { readyPattern: /joined the game/i, quietMs: 200, maxMs: 600_000 }
      )
      expect(rNoAgent.outcome).toBe('stalled')
      expect(rNoAgent.lastLine).toContain('e2ee-agent')
    }
    finally {
      Date.now = realNow
    }
  }, 20_000)

  it('probeReadyNow treats GuiCustomModLoadingErrorScreen and GuiCrashScreen (even while autoJoin=joining) as stalled with diagnostics', async () => {
    const dir = mkMc({
      'logs/debug.log': '[00:01:00] [Client thread/FATAL] [FML]: Caught exception from TestMod (java.lang.RuntimeException: boom)\n\tat test.Mod.init(Mod.java:10)\n',
    })
    const { createServer } = await import('node:net')
    let payload: Record<string, unknown> = {
      ok          : true,
      inWorld     : false,
      fmlLoaded   : false,
      screen      : 'GuiCustomModLoadingErrorScreen',
      gameplay    : 'loading',
      ticking     : false,
      paused      : false,
      minimized   : false,
      focused     : true,
      mouseGrabbed: false,
      mouseMode   : 'free',
    }
    const server = createServer((socket) => {
      socket.once('data', () => socket.end(`${JSON.stringify(payload)}\n`))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const v1 = await probeReadyNow(dir, { port }, fakeLauncher(1))
      expect(v1.ready).toBe(false)
      expect(v1.stalled).toBe(true)
      expect(v1.reason).toContain('GuiCustomModLoadingErrorScreen')
      expect(v1.diagnostics).toContain('Caught exception from TestMod')

      payload = {
        ...payload,
        fmlLoaded    : true,
        screen       : 'GuiCrashScreen',
        paused       : true,
        autoJoin     : 'joining',
        autoJoinWorld: 'TEST_E2EE_FLAT',
      }
      const v2 = await probeReadyNow(dir, { port }, fakeLauncher(1))
      expect(v2.ready).toBe(false)
      expect(v2.stalled).toBe(true)
      expect(v2.reason).toContain('GuiCrashScreen')
      expect(v2.diagnostics).toContain('Caught exception from TestMod')
    }
    finally {
      server.close()
    }
  })

  it('ignores CleanMix class-metadata traces that merely name FML failure classes', async () => {
    // A healthy full boot logs these during mixin transform; none of them is a failure.
    const noise = [
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/client/CustomModLoadingErrorDisplayException to metadata cache',
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/common/MultipleModsErrored to metadata cache',
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/common/toposort/ModSortingException to metadata cache',
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/common/MissingModsException to metadata cache',
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/common/WrongMinecraftVersionException to metadata cache',
      '[18:13:14] [Client thread/TRACE] [CleanMix]: Added class metadata for net/minecraftforge/fml/common/DuplicateModsFoundException to metadata cache',
      '[18:13:20] [Client thread/INFO] [FML]: Max texture size: 16384',
    ].join('\n')
    expect(hasFatalBootLine(noise)).toBe(false)

    const dir = mkMc({ 'logs/debug.log': noise })
    const v = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v.stalled).toBeFalsy()

    // The thrown form (class name + `: message`) is still fatal.
    expect(hasFatalBootLine('net.minecraftforge.fml.common.MissingModsException: Missing mods: foo')).toBe(true)
    expect(hasFatalBootLine('[18:13:14] [Client thread/ERROR] [FML]: There was a severe problem during mod loading')).toBe(true)
  })

  it('treats a colonless exception name as fatal but a slash-delimited descriptor as noise', () => {
    // `Throwable.toString()` omits the colon when the message is null — this is the
    // normal shape of MultipleModsErrored and custom FML subclasses.
    expect(hasFatalBootLine('[Client thread/ERROR] [FML]: net.minecraftforge.fml.common.MultipleModsErrored')).toBe(true)
    expect(hasFatalBootLine('[Client thread/ERROR] [FML]: net.minecraftforge.fml.common.MissingModsException')).toBe(true)
    expect(hasFatalBootLine('MultipleModsErrored')).toBe(true)
    // A CleanMix line that carries a real failure phrase is still a failure: the
    // transformer's own ERROR output must not be filtered away with its traces.
    expect(hasFatalBootLine('[Client thread/ERROR] [CleanMix]: There was a severe problem during mod loading')).toBe(true)
    // A JVM descriptor printed by a classpath walk is not a throw.
    expect(hasFatalBootLine('[Client thread/TRACE] [CleanMix]: Scanning net/minecraftforge/fml/common/MissingModsException')).toBe(false)
  })

  it('recognises the Forge 1.12.2 fatal GUI class names in FATAL_SCREEN_RE', () => {
    for (const screen of ['GuiWrongMinecraft', 'GuiDupesFound', 'GuiSortingProblem', 'GuiModsMissing', 'GuiCustomModLoadingErrorScreen']) {
      expect(FATAL_SCREEN_RE.test(screen)).toBe(true)
    }
    expect(FATAL_SCREEN_RE.test('GuiConfigErrors')).toBe(false)
  })

  it('keeps watching for fatal boot lines on a server after FML_LOADED', async () => {
    // FML_LOADED is emitted before FMLServerAboutToStart, so a server can still die
    // during startup; only its own ready line proves otherwise.
    const dir = mkMc({
      'logs/debug.log': '[Server thread/INFO] [FML]: Forge Mod Loader has successfully loaded 4 mods\n[Server thread/ERROR] [FML]: net.minecraftforge.fml.common.MultipleModsErrored\n',
    })
    const v = await probeReadyNow(dir, { pattern: /Done \(/ }, fakeLauncher(1), { isServer: true })
    expect(v.stalled).toBe(true)
    expect(v.reason).toContain('fatal mod-loading error')

    // With the ready line present the boot survived; the earlier error must not veto it.
    const ok = mkMc({
      'logs/debug.log': '[Server thread/INFO] [FML]: Forge Mod Loader has successfully loaded 4 mods\n[Server thread/ERROR] [FML]: net.minecraftforge.fml.common.MultipleModsErrored\n[Server thread/INFO]: Done (12.3s)! For help, type "help"\n',
    })
    expect((await probeReadyNow(ok, { pattern: /Done \(/ }, fakeLauncher(1), { isServer: true })).ready).toBe(true)
  })

  it('prefers the boot-failure line over an unrelated earlier FATAL marker in diagnostics', async () => {
    const dir = mkMc({
      'logs/debug.log': [
        '[18:00:01] [Client thread/FATAL] [SomeMod]: unrelated background fatal',
        '[18:00:05] [Client thread/INFO] [FML]: Forge Mod Loader version 14.23.5.2860 loading',
        '[18:00:09] [Client thread/ERROR] [FML]: There was a severe problem during mod loading',
        'net.minecraftforge.fml.common.MultipleModsErrored',
      ].join('\n'),
    })
    const v = await probeReadyNow(dir, {}, fakeLauncher(1))
    expect(v.stalled).toBe(true)
    expect(v.diagnostics).toContain('severe problem during mod loading')
  })

  it('probeReadyNow and waitUntilReady fail fast on FATAL_BOOT_LOG_RE in latest.log or behind 3MB debug.log noise', async () => {
    const dirLatest = mkMc({
      'logs/debug.log' : '[00:00:01] [Client thread/INFO]: Starting\n',
      'logs/latest.log': '[00:00:02] [Client thread/ERROR] [FML]: There was a severe problem during mod loading that has caused the game to fail\nnet.minecraftforge.fml.common.LoaderExceptionModCrash: Caught exception from BadMod\n',
    })
    const stale = new Date(Date.now() - 5000)
    utimesSync(join(dirLatest, 'logs', 'debug.log'), stale, stale)
    const vLatest = await probeReadyNow(dirLatest, {}, fakeLauncher(1))
    expect(vLatest.stalled).toBe(true)
    expect(vLatest.diagnostics).toContain('LoaderExceptionModCrash')

    const padding = `${'x'.repeat(200)}\n`.repeat(16_000) // ~3.2 MB after the fatal block
    const dirBig = mkMc({
      'logs/debug.log': `[00:00:01] [Client thread/INFO] [FML]: Forge Mod Loader version 14.23.5.2860 loading\n[00:00:02] [Client thread/FATAL] [FML]: MultipleModsErrored: missing dependency foo\n${padding}`,
    })
    utimesSync(join(dirBig, 'logs', 'debug.log'), stale, stale)
    const vBig = await probeReadyNow(dirBig, {}, fakeLauncher(1))
    expect(vBig.stalled).toBe(true)
    expect(vBig.diagnostics).toContain('MultipleModsErrored')

    const wv = await waitUntilReady(dirBig, {}, fakeLauncher(1), { timeoutMs: 30_000, pollMs: 20 })
    expect(wv.outcome).toBe('stalled')
  })

  it('probeReadyNow catches fresh crash report while JVM is alive and ignores pre-launch reports', async () => {
    const dir = mkMc({
      'logs/debug.log'                      : '[00:00:01] [Client thread/INFO]: loading\n',
      'crash-reports/crash-old-client.txt'  : '// Old\nDescription: Old crash\njava.lang.RuntimeException: old\n',
      'crash-reports/crash-fresh-client.txt': '// Fresh\nDescription: Fresh crash\njava.lang.IllegalStateException: boom\n',
    })
    const oldTs = Date.now() - 120_000
    utimesSync(join(dir, 'crash-reports', 'crash-old-client.txt'), new Date(oldTs), new Date(oldTs))
    const launchTs = Date.now() - 10_000
    utimesSync(join(dir, 'logs', 'debug.log'), new Date(launchTs + 1000), new Date(launchTs + 1000))
    utimesSync(join(dir, 'crash-reports', 'crash-fresh-client.txt'), new Date(launchTs + 2000), new Date(launchTs + 2000))

    const { claimAgentLease, clearAgentLease } = await import('../src/session/agentLease.js')
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart', gamePid: 1, launchedAt: launchTs })
    try {
      const v = await probeReadyNow(dir, {}, fakeLauncher(1))
      expect(v.stalled).toBe(true)
      expect(v.diagnostics).toContain('IllegalStateException: boom')
      expect(v.diagnostics).not.toContain('old')
    }
    finally {
      clearAgentLease(dir)
    }

    const dirOnlyOld = mkMc({
      'logs/debug.log'                    : '[00:00:01] [Client thread/INFO]: loading\n',
      'crash-reports/crash-old-client.txt': '// Old\nDescription: Old crash\njava.lang.RuntimeException: old\n',
    })
    utimesSync(join(dirOnlyOld, 'crash-reports', 'crash-old-client.txt'), new Date(oldTs), new Date(oldTs))
    claimAgentLease({ gameDir: dirOnlyOld, isServer: false, command: 'restart', gamePid: 1, launchedAt: launchTs })
    try {
      const vOld = await probeReadyNow(dirOnlyOld, {}, fakeLauncher(1))
      expect(vOld.stalled).toBeUndefined()
    }
    finally {
      clearAgentLease(dirOnlyOld)
    }
  })

  it('waitUntilReady fast-fails when activity probe confirms wedged and keeps waiting when active', async () => {
    const dir = mkMc({ 'logs/debug.log': '[00:00:01] [Worker-Main-3/DEBUG]: shutdown\n' })
    const old = new Date(Date.now() - 100_000)
    utimesSync(join(dir, 'logs', 'debug.log'), old, old)

    let activeCalls = 0
    const activeProbe = async () => {
      activeCalls++
      if (activeCalls >= 3) {
        const dbg = join(dir, 'logs', 'debug.log')
        writeFileSync(dbg, '[00:02:00] [Client thread/INFO] [FML]: Forge Mod Loader has successfully loaded 4 mods\n')
        const settled = new Date(Date.now() - 10_000)
        utimesSync(dbg, settled, settled)
      }
      return { kind: 'active' as const, reason: 'TextureMap stitching (+3.1s CPU)' }
    }
    const ok = await waitUntilReady(dir, {}, fakeLauncher(1), {
      timeoutMs    : 5_000,
      pollMs       : 20,
      menuOnly     : true,
      activityProbe: activeProbe,
    })
    expect(ok.outcome).toBe('ready')

    const dirWedged = mkMc({ 'logs/debug.log': '[00:00:01] [Worker-Main-3/DEBUG]: shutdown\n' })
    utimesSync(join(dirWedged, 'logs', 'debug.log'), old, old)
    const wedged = await waitUntilReady(dirWedged, {}, fakeLauncher(1), {
      timeoutMs    : 30_000,
      pollMs       : 20,
      activityProbe: async () => ({ kind: 'wedged' as const, reason: 'wedged: 0% CPU, 0 B/s I/O', detail: 'Client thread WAITING' }),
    })
    expect(wedged.outcome).toBe('stalled')
    expect(wedged.reason).toContain('wedged')
  })

  it('restartAndMonitor populates crashSummary on Layer 2 GuiCustomModLoadingErrorScreen and catches FATAL_BOOT_LOG_RE in latest.log', async () => {
    const dir = mkMc({
      'logs/debug.log' : '[00:00:01] [Client thread/FATAL] [FML]: Caught exception from BadMod\n\tat bad.Mod.init(Mod.java:1)\n',
      'logs/latest.log': '',
    })
    const { createServer } = await import('node:net')
    const srv = createServer((socket) => {
      socket.once('data', () => socket.end(`${JSON.stringify({
        ok          : true,
        inWorld     : false,
        fmlLoaded   : false,
        screen      : 'GuiCustomModLoadingErrorScreen',
        gameplay    : 'error',
        ticking     : false,
        paused      : false,
        minimized   : false,
        focused     : true,
        mouseGrabbed: false,
        mouseMode   : 'free',
      })}\n`))
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    const port = (srv.address() as { port: number }).port
    try {
      const r2 = await restartAndMonitor(dir, fakeLauncher(1), { readyPort: port, maxMs: 15_000 })
      expect(r2.outcome).toBe('stalled')
      expect(r2.crashSummary).toContain('Caught exception from BadMod')
    }
    finally {
      srv.close()
    }

    const dirLatest = mkMc({
      'logs/debug.log' : '[00:00:01] [Client thread/INFO]: booting\n',
      'logs/latest.log': '',
    })
    const rLatest = await restartAndMonitor(dirLatest, {
      name  : 'fake',
      getPid: async () => 1,
      launch: async () => {
        writeFileSync(join(dirLatest, 'logs', 'latest.log'), '[00:00:02] [Client thread/ERROR] [FML]: There was a severe problem during mod loading\nMissingModsException: need foo\n')
      },
      kill: async () => {},
    }, { maxMs: 15_000 })
    expect(rLatest.outcome).toBe('stalled')
    expect(rLatest.crashSummary).toContain('MissingModsException')
  }, 15_000)

  it('waitUntilReady and restartAndMonitor surface diagnoseLaunchFailure when no JVM spawns', async () => {
    const dir = mkMc({ 'logs/debug.log': '' })
    const failingLauncher: Launcher = {
      name                 : 'fake-prism',
      getPid               : async () => null,
      launch               : async () => {},
      kill                 : async () => {},
      diagnoseLaunchFailure: async () => 'PrismLauncher window: "Network error - Prism Launcher"',
    }
    const wv = await waitUntilReady(dir, {}, failingLauncher, { timeoutMs: 2_000, pollMs: 10, launchMs: 0, strikes: 1 })
    expect(wv.outcome).toBe('dead')
    expect(wv.diagnostics).toContain('Network error - Prism Launcher')

    const rm = await restartAndMonitor(dir, failingLauncher, { launchMs: 100, maxMs: 5_000 })
    expect(rm.outcome).toBe('exit')
    expect(rm.crashSummary).toContain('Network error - Prism Launcher')
  }, 10_000)

  it('restartAndMonitor follows the RelaunchMainWrapper PID instead of keeping the idle EntryPoint one', async () => {
    const dir = mkMc({ 'logs/debug.log': '' })
    // Cleanroom: `EntryPoint` (100) spawns first and idles; the child that does the
    // loading (`RelaunchMainWrapper`, 200) appears a few seconds later.
    let launchedAt = 0
    const launcher: Launcher = {
      name  : 'scripted',
      getPid: async () => {
        if (!launchedAt) return null
        // Health checks run every 3s, so the handoff must land before the first one
        // for the assertion to be about code, not about scheduling.
        return Date.now() - launchedAt > 1_000 ? 200 : 100
      },
      launch: async () => {
        launchedAt = Date.now()
      },
      kill: async () => {},
    }
    const r = await restartAndMonitor(dir, launcher, {
      maxMs        : 25_000,
      activityProbe: async () => ({ kind: 'active', reason: 'busy' }),
      onTick       : tick => tick.elapsed > 9_000 ? 'stop' : undefined,
    })
    expect(r.outcome).toBe('stopped')
    expect(r.pid).toBe(200)
  }, 25_000)

  it('probeReadyNow still fails fast before the new debug.log exists (crash report, wedged JVM)', async () => {
    const { claimAgentLease, clearAgentLease } = await import('../src/session/agentLease.js')
    const dir = mkMc({
      'logs/debug.log'     : 'previous boot\n',
      'crash-reports/c.txt': 'java.lang.RuntimeException: boom\n',
    })
    const oldLog = new Date(Date.now() - 120_000)
    utimesSync(join(dir, 'logs/debug.log'), oldLog, oldLog)
    const crashAt = new Date(Date.now() - 30_000)
    utimesSync(join(dir, 'crash-reports/c.txt'), crashAt, crashAt)
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: null, launchedAt: Date.now() - 60_000 })
    try {
      const crash = await probeReadyNow(dir, { pattern: /joined the game/i }, fakeLauncher(1))
      expect(crash.stalled).toBe(true)
      expect(crash.reason).toContain('crash report written while running')
    }
    finally {
      clearAgentLease(dir)
    }

    const dir2 = mkMc({ 'logs/debug.log': 'previous boot\n' })
    const oldLog2 = new Date(Date.now() - 120_000)
    utimesSync(join(dir2, 'logs/debug.log'), oldLog2, oldLog2)
    claimAgentLease({ gameDir: dir2, isServer: false, command: 'restart --detach', gamePid: null, launchedAt: Date.now() - 60_000 })
    try {
      const waiting = await probeReadyNow(dir2, { pattern: /joined the game/i }, fakeLauncher(1))
      expect(waiting.reason).toContain('predates current launch')

      let probed: number | null = null
      const wedged = await probeReadyNow(dir2, { pattern: /joined the game/i }, fakeLauncher(77), {
        activityProbe: async (pid) => {
          probed = pid
          return { kind: 'wedged', reason: 'wedged (0% CPU, 0 B/s I/O)' }
        },
      })
      expect(probed).toBe(77)
      expect(wedged.stalled).toBe(true)
      expect(wedged.reason).toContain('before the new boot wrote debug.log')
    }
    finally {
      clearAgentLease(dir2)
    }
  }, 15_000)
})
