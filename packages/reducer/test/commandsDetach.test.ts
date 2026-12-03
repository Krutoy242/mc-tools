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
    let polls = 0
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => ++polls >= 2 ? 4242 : null,
          launch: async () => {},
          kill  : async () => {},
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
  })
})
