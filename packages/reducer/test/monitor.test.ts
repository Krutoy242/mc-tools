import type { Launcher } from '../src/launcher/types.js'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { extractMissingIds, hasReadyAfterDisconnect, lastFatal, probeReadyNow, queryAgentState, scanLogErrors, sliceCurrentAttempt, stallHint, waitUntilReady } from '../src/launcher/monitor.js'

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
  it('running + universal FML-loaded → ready with zero mods (no ProbeZS/CT)', async () => {
    const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
    expect((await probeReadyNow(dir, {}, fakeLauncher(1))).ready).toBe(true)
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

  it('still returns ready when the game loads', async () => {
    const dir = mkMc({ 'logs/debug.log': '[FML]: Forge Mod Loader has successfully loaded 4 mods\n' })
    const v = await waitUntilReady(dir, {}, fakeLauncher(1), opts)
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
    const v1 = await probeReadyNow(dir1, { pattern: /joined the game/i }, fakeLauncher(1))
    expect(v1.ready).toBe(true)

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

  it('probeReadyNow rejects GuiDownloadTerrain, stalled in-world client, and screen none', async () => {
    const { createServer } = await import('node:net')
    let payload: Record<string, unknown> = {
      ok          : true,
      inWorld     : true,
      fmlLoaded   : true,
      screen      : 'GuiDownloadTerrain',
      gameplay    : 'loading',
      ticking     : false,
      paused      : false,
      minimized   : false,
      focused     : true,
      mouseGrabbed: false,
      mouseMode   : 'free',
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

      payload = { ...payload, screen: 'none', gameplay: 'stalled', ticking: false }
      const vStalled = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vStalled.ready).toBe(false)
      expect(vStalled.reason).toContain('stalled')

      payload = { ...payload, inWorld: false, screen: 'none', autoJoin: 'idle', gameplay: 'menu' }
      const vNone = await probeReadyNow(dir, { pattern: /joined the game/i, port }, fakeLauncher(1))
      expect(vNone.ready).toBe(false)
    }
    finally {
      server.close()
    }
  })
})
