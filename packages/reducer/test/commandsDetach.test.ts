import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearAgentLease, readAgentLease } from '../src/session/agentLease.js'

const temps: string[] = []
function mkPack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reducer-detach-'))
  temps.push(dir)
  mkdirSync(join(dir, 'mods'), { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  copyFileSync(resolve(__dirname, 'fixtures/pack/mods/alpha.jar'), join(dir, 'mods', 'alpha.jar'))
  writeFileSync(join(dir, 'minecraftinstance.json'), JSON.stringify({ baseModLoader: { minecraftVersion: '1.12.2' }, installedAddons: [] }))
  writeFileSync(join(dir, 'reducer.config.yml'), 'ready:\n  tcpPort: 0\n')
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('verified --detach & sync-first tip', () => {
  it('fails --detach with diagnostics when no JVM spawns', async () => {
    const dir = mkPack()
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name                 : 'fake',
          getPid               : async () => null,
          launch               : async () => {},
          kill                 : async () => {},
          diagnoseLaunchFailure: async () => 'PrismLauncher window: "Network error - Prism Launcher"',
        }),
      }
    })
    vi.resetModules()
    const { runRestart } = await import('../src/core/commands.js')
    const errChunks: string[] = []
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      errChunks.push(String(c))
      return true
    })
    const prevEnv = process.env.REDUCER_DETACH_VERIFY_MS
    process.env.REDUCER_DETACH_VERIFY_MS = '1200'
    try {
      const code = await runRestart({
        mcPath : dir,
        dry    : false,
        full   : false,
        disable: [],
        enable : [],
        only   : [],
        detach : true,
      })
      expect(code).toBe(1)
      expect(errChunks.join('')).toContain('Network error - Prism Launcher')
      expect(readAgentLease(dir)).toBeNull()
    }
    finally {
      process.env.REDUCER_DETACH_VERIFY_MS = prevEnv
      errSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
      clearAgentLease(dir)
    }
  })

  it('verifies JVM start on --detach, records gamePid, and emits sync-first stderr tip', async () => {
    const dir = mkPack()
    let launched = false
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => launched ? 4242 : null,
          launch: async () => {
            launched = true
          },
          kill: async () => {},
        }),
      }
    })
    vi.resetModules()
    const { runRestart, runReady } = await import('../src/core/commands.js')
    const errChunks: string[] = []
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      errChunks.push(String(c))
      return true
    })
    const prevEnv = process.env.REDUCER_DETACH_VERIFY_MS
    process.env.REDUCER_DETACH_VERIFY_MS = '2000'
    try {
      const code = await runRestart({
        mcPath : dir,
        dry    : false,
        full   : false,
        disable: [],
        enable : [],
        only   : [],
        detach : true,
      })
      expect(code).toBe(0)
      expect(readAgentLease(dir)?.gamePid).toBe(4242)
      expect(errChunks.join('')).toContain('prefer blocking')

      errChunks.length = 0
      const readyCode = await runReady({ mcPath: dir, wait: false, timeout: 1000 })
      expect(readyCode).toBe(1)
      expect(errChunks.join('')).toContain('prefer blocking')
    }
    finally {
      process.env.REDUCER_DETACH_VERIFY_MS = prevEnv
      errSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
      clearAgentLease(dir)
    }
  }, 20_000)

  it('hands the detached placer the same timeout the blocking kick uses', async () => {
    const dir = mkPack()
    const spawned: string[][] = []
    let launched = false
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => launched ? 4242 : null,
          launch: async () => {
            launched = true
          },
          kill: async () => {},
        }),
      }
    })
    vi.doMock('node:child_process', async () => {
      const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
      return {
        ...actual,
        spawn: (_cmd: string, argv: string[]) => {
          spawned.push(argv)
          return { unref: () => {}, on: () => {} }
        },
      }
    })
    vi.resetModules()
    const { runRestart } = await import('../src/core/commands.js')
    try {
      const code = await runRestart({ mcPath: dir, dry: false, full: false, disable: [], enable: [], only: [], detach: true }, 20_000)
      expect(code).toBe(0)
      // The kick re-imports child_process asynchronously, so give it a moment.
      for (let i = 0; i < 100 && !spawned.some(a => a.includes('place-window')); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      // Without the flag the placer falls back to its own 120s default while the
      // blocking path waits 180s, so a slow boot loses its window placement.
      const place = spawned.find(a => a.includes('place-window'))
      expect(place).toBeDefined()
      expect(place).toContain('--timeout')
      expect(place![place!.indexOf('--timeout') + 1]).toBe('180000')
    }
    finally {
      vi.doUnmock('node:child_process')
      vi.doUnmock('../src/launcher/index.js')
    }
  }, 30_000)

  it('never accepts the PID it just killed as the newly launched JVM', async () => {
    const dir = mkPack()
    // Before the launch: the old game (555). After it: 555 is still listed for one
    // poll (a dying process), then the real new JVM (777).
    let launched = false
    let afterLaunch = 0
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => {
            if (!launched) return 555
            afterLaunch++
            return afterLaunch === 1 ? 555 : 777
          },
          launch: async () => {
            launched = true
          },
          kill: async () => {},
        }),
      }
    })
    vi.resetModules()
    const { runRestart } = await import('../src/core/commands.js')
    const prevEnv = process.env.REDUCER_DETACH_VERIFY_MS
    process.env.REDUCER_DETACH_VERIFY_MS = '3000'
    try {
      const code = await runRestart({
        mcPath : dir,
        dry    : false,
        full   : false,
        disable: [],
        enable : [],
        only   : [],
        detach : true,
      })
      expect(code).toBe(0)
      expect(readAgentLease(dir)?.gamePid).toBe(777)
    }
    finally {
      process.env.REDUCER_DETACH_VERIFY_MS = prevEnv
      vi.doUnmock('../src/launcher/index.js')
      clearAgentLease(dir)
    }
  }, 20_000)

  it('releases the AgentLease when the launcher throws mid-detach', async () => {
    const dir = mkPack()
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => null,
          launch: async () => {
            throw new Error('prismlauncher is not on PATH')
          },
          kill: async () => {},
        }),
      }
    })
    vi.resetModules()
    const { runRestart } = await import('../src/core/commands.js')
    try {
      await expect(runRestart({
        mcPath : dir,
        dry    : false,
        full   : false,
        disable: [],
        enable : [],
        only   : [],
        detach : true,
      })).rejects.toThrow(/not on PATH/)
      expect(readAgentLease(dir)).toBeNull()
    }
    finally {
      vi.doUnmock('../src/launcher/index.js')
      clearAgentLease(dir)
    }
  }, 20_000)

  it('keeps the session file when a jar rename fails, so --continue can finish it', async () => {
    const dir = mkPack()
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({ name: 'fake', getPid: async () => null, launch: async () => {}, kill: async () => {} }),
      }
    })
    vi.doMock('../src/core/modActions.js', async () => {
      const actual = await vi.importActual<typeof import('../src/core/modActions.js')>('../src/core/modActions.js')
      return {
        ...actual,
        applyPlan: async (_plan: unknown, dry: boolean) => ({
          failed: dry ? [] : [{ mod: { fileName: 'alpha.jar', fileNameNoExt: 'alpha' }, error: 'EPERM: file is locked' }],
        }),
      }
    })
    vi.resetModules()
    const { runAction } = await import('../src/core/commands.js')
    const { clearSession: clear, readSession } = await import('../src/session/lock.js')
    try {
      const code = await runAction({ mcPath: dir, kind: 'disable', queries: ['alpha'], dry: false })
      expect(code).toBe(1)
      expect(readSession(dir)).not.toBeNull()
    }
    finally {
      vi.doUnmock('../src/core/modActions.js')
      vi.doUnmock('../src/launcher/index.js')
      clear(dir)
    }
  }, 20_000)
})
