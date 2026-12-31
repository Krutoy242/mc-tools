import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { claimAgentLease, clearAgentLease } from '../src/session/agentLease.js'

const temps: string[] = []
function mkPack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reducer-cmd-rs-'))
  temps.push(dir)
  mkdirSync(join(dir, 'mods'), { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  mkdirSync(join(dir, 'crash-reports'), { recursive: true })
  copyFileSync(resolve(__dirname, 'fixtures/pack/mods/alpha.jar'), join(dir, 'mods', 'alpha.jar'))
  writeFileSync(join(dir, 'minecraftinstance.json'), JSON.stringify({ baseModLoader: { minecraftVersion: '1.12.2' }, installedAddons: [] }))
  writeFileSync(join(dir, 'reducer.config.yml'), 'ready:\n  tcpPort: 0\n')
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('runReady & runStatus diagnostics integration', () => {
  it('runReady --wait anchors since to AgentLease.launchedAt', async () => {
    const dir = mkPack()
    const launchAt = Date.now() - 240_000
    claimAgentLease({ gameDir: dir, isServer: false, command: 'restart --detach', gamePid: 1, launchedAt: launchAt })
    writeFileSync(join(dir, 'logs', 'debug.log'), '[00:00:01] [Client thread/INFO]: loading\n')
    const crashPath = join(dir, 'crash-reports', 'crash-detached-client.txt')
    writeFileSync(crashPath, '// Crash\nDescription: Detached boot crash\njava.lang.RuntimeException: detached boom\n')
    utimesSync(crashPath, new Date(launchAt + 5000), new Date(launchAt + 5000))

    let capturedSince = 0
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({ name: 'fake', getPid: async () => 1, launch: async () => {}, kill: async () => {} }),
        waitUntilReady : async (mcDir: string, signals: Parameters<typeof actual.waitUntilReady>[1], launcher: Parameters<typeof actual.waitUntilReady>[2], opts: Parameters<typeof actual.waitUntilReady>[3]) => {
          capturedSince = opts.since ?? 0
          return actual.waitUntilReady(mcDir, signals, {
            name  : 'fake',
            getPid: async () => null,
            launch: async () => {},
            kill  : async () => {},
          }, { ...opts, pollMs: 10, launchMs: 0, strikes: 1 })
        },
      }
    })
    vi.resetModules()
    const { runReady } = await import('../src/core/commands.js')
    const errChunks: string[] = []
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errChunks.push(String(chunk))
      return true
    })
    try {
      const code = await runReady({ mcPath: dir, wait: true, timeout: 5000 })
      expect(code).toBe(1)
      expect(capturedSince).toBe(launchAt)
      expect(errChunks.join('')).toContain('detached boom')
    }
    finally {
      errSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
      clearAgentLease(dir)
    }
  })

  it('runStatus prints v.diagnostics when a fatal error screen is detected', async () => {
    const dir = mkPack()
    writeFileSync(
      join(dir, 'logs', 'debug.log'),
      '[00:01:00] [Client thread/FATAL] [FML]: Fatal boot error\njava.lang.IllegalStateException: custom mod screen\n'
    )
    const server = createServer((socket) => {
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
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    writeFileSync(join(dir, 'reducer.config.yml'), `ready:\n  tcpPort: ${port}\n`)

    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({ name: 'fake', getPid: async () => 1, launch: async () => {}, kill: async () => {} }),
      }
    })
    vi.resetModules()
    const { runStatus } = await import('../src/core/commands.js')
    const outChunks: string[] = []
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      outChunks.push(String(chunk))
      return true
    })
    try {
      const code = await runStatus(dir, false)
      expect(code).toBe(0)
      const printed = outChunks.join('')
      expect(printed).toContain('GuiCustomModLoadingErrorScreen')
      expect(printed).toContain('IllegalStateException: custom mod screen')
    }
    finally {
      outSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
      server.close()
    }
  })

  it('blocking runRestart writes crashSummary on stalled, runStatus queries getPid once, and runFind --list --json handles duplicate names', async () => {
    const dir = mkPack()
    copyFileSync(resolve(__dirname, 'fixtures/pack/mods/alpha.jar'), join(dir, 'mods', 'alpha-copy.jar'))
    writeFileSync(join(dir, 'minecraftinstance.json'), JSON.stringify({
      baseModLoader  : { minecraftVersion: '1.12.2' },
      installedAddons: [
        { addonID: 1, name: 'Twin', installedFile: { id: 1, fileNameOnDisk: 'alpha.jar', fileLength: 10, dependencies: [] } },
        { addonID: 2, name: 'Twin', installedFile: { id: 2, fileNameOnDisk: 'alpha-copy.jar', fileLength: 10, dependencies: [] } },
      ],
    }))

    let pidCalls = 0
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          getPid: async () => {
            pidCalls++
            return 123
          },
          launch: async () => {},
          kill  : async () => {},
        }),
        restartAndMonitor: async () => ({
          outcome     : 'stalled' as const,
          pid         : 123,
          lastLine    : 'fatal mod-loading error in debug.log',
          crashSummary: 'java.lang.RuntimeException: simulated stall trace',
        }),
      }
    })
    vi.resetModules()
    const { runFind, runRestart, runStatus } = await import('../src/core/commands.js')

    const errChunks: string[] = []
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      errChunks.push(String(c))
      return true
    })
    const outChunks: string[] = []
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      outChunks.push(String(c))
      return true
    })
    try {
      const code = await runRestart({ mcPath: dir, dry: false, full: false, disable: [], enable: [], only: [] })
      expect(code).toBe(1)
      expect(errChunks.join('')).toContain('simulated stall trace')

      pidCalls = 0
      await runStatus(dir, false)
      expect(pidCalls).toBe(1)

      outChunks.length = 0
      const findCode = await runFind({ mcPath: dir, queries: [], dependencies: false, dependents: false, list: true, json: true })
      expect(findCode).toBe(0)
      const listParsed = JSON.parse(outChunks.join('')) as Array<{ fileName: string }>
      expect(listParsed.map(i => i.fileName).sort()).toEqual(['alpha-copy.jar', 'alpha.jar'])
    }
    finally {
      errSpy.mockRestore()
      outSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
    }
  })

  it('runReady --wait logs progress updates via onPoll instead of hanging silently', async () => {
    const dir = mkPack()
    const logs: string[] = []
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({ name: 'fake', getPid: async () => 1, launch: async () => {}, kill: async () => {} }),
        waitUntilReady : async (_mcDir: string, _signals: Parameters<typeof actual.waitUntilReady>[1], _launcher: Parameters<typeof actual.waitUntilReady>[2], opts: Parameters<typeof actual.waitUntilReady>[3]) => {
          opts.onPoll?.({ ready: false, running: true, reason: 'still loading' }, 0)
          opts.onPoll?.({ ready: false, running: true, reason: 'still loading' }, 2000)
          opts.onPoll?.({ ready: false, running: true, reason: 'loading world (GuiScreenWorking)' }, 4000)
          opts.onPoll?.({ ready: false, running: true, reason: 'loading world (GuiScreenWorking)' }, 15_000)
          return { outcome: 'timeout' as const, ready: false, running: true, reason: 'loading world (GuiScreenWorking)', diagnostics: 'stack trace line' }
        },
      }
    })
    vi.resetModules()
    const consolaMod = (await import('consola')).default
    const startSpy = vi.spyOn(consolaMod, 'start').mockImplementation((...a) => {
      logs.push(a.join(' '))
    })
    const logSpy = vi.spyOn(consolaMod, 'log').mockImplementation((...a) => {
      logs.push(a.join(' '))
    })
    const errChunks: string[] = []
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((c) => {
      errChunks.push(String(c))
      return true
    })
    try {
      const { runReady } = await import('../src/core/commands.js')
      const code = await runReady({ mcPath: dir, wait: true, timeout: 20_000 })
      expect(code).toBe(1)
      expect(logs.some(l => l.includes('waiting for Minecraft'))).toBe(true)
      expect(logs.filter(l => l.includes('still loading')).length).toBe(1)
      expect(logs.filter(l => l.includes('GuiScreenWorking')).length).toBe(2)
      expect(errChunks.join('')).toContain('stack trace line')
    }
    finally {
      startSpy.mockRestore()
      logSpy.mockRestore()
      errSpy.mockRestore()
      vi.doUnmock('../src/launcher/index.js')
    }
  })
})
