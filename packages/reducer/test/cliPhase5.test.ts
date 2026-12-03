import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { expandQueryTokens, hoistSubcommand, preprocessRestartArgv } from '../src/cliArgs.js'
import { computeAction } from '../src/core/modActions.js'
import { resolveMod } from '../src/core/resolve.js'
import { Mod } from '../src/Mod.js'

const temps: string[] = []
function mkPack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'reducer-p5-'))
  temps.push(dir)
  mkdirSync(join(dir, 'mods'), { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  copyFileSync(resolve(__dirname, 'fixtures/pack/mods/alpha.jar'), join(dir, 'mods', 'alpha.jar'))
  copyFileSync(resolve(__dirname, 'fixtures/pack/mods/core.jar'), join(dir, 'mods', 'core.jar'))
  writeFileSync(join(dir, 'minecraftinstance.json'), JSON.stringify({
    baseModLoader  : { minecraftVersion: '1.12.2' },
    installedAddons: [
      { addonID: 100, name: 'Core Lib', installedFile: { id: 1, fileNameOnDisk: 'core.jar', fileLength: 100, dependencies: [] } },
      { addonID: 101, name: 'Alpha', installedFile: { id: 2, fileNameOnDisk: 'alpha.jar', fileLength: 100, dependencies: [{ addonId: 100, type: 3 }] } },
    ],
  }))
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('phase 5 CLI, query matching, and plan attribution', () => {
  it('rewrites sequential variadic --disable/--enable/--only flags and hoists subcommands past leading flags', () => {
    const hoisted = hoistSubcommand(['-y', '-m', './pack', 'restart', '--only', 'Alpha', 'Beta'], new Set(['restart', 'status', 'find']))
    expect(hoisted).toEqual(['restart', '-y', '-m', './pack', '--only', 'Alpha', 'Beta'])
    const out = preprocessRestartArgv(['restart', '--disable', 'Alpha', 'Beta', '--enable', 'Gamma', '-y'])
    expect(out).toEqual(['restart', '--disable', 'Alpha', '--disable', 'Beta', '--enable', 'Gamma', '-y'])

    const dangling = preprocessRestartArgv(['restart', '--only', '--dry'])
    expect(dangling).toEqual(['restart', '--only', '--dry'])

    const withLeadingFlag = preprocessRestartArgv(['--cwd', './pack', 'restart', '--only', 'Alpha'])
    expect(withLeadingFlag).toEqual(['--cwd', './pack', 'restart', '--only', 'Alpha'])
  })

  it('expands @file and @- query tokens and strips comments/blanks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-at-'))
    temps.push(dir)
    const listFile = join(dir, 'mods.txt')
    writeFileSync(listFile, '# comment\n\nAlpha\nBeta\n')
    const out = expandQueryTokens([`@${listFile}`, '@-', 'Gamma'], { cwd: dir, readStdin: () => 'Delta\n# skip\nEpsilon\n' })
    expect(out).toEqual(['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma'])
  })

  it('tracks whyDisable/whyEnable attribution in computeAction and resolves by modid', () => {
    const core = new Mod('core.jar', undefined)
    core.modids = ['corelib']
    const alpha = new Mod('alpha.jar', undefined)
    alpha.modids = ['alphamod']
    alpha.addDependency(core)

    expect(resolveMod([core, alpha], 'alphamod')).toMatchObject({ kind: 'ok', mod: alpha })

    const plan = computeAction([core, alpha], 'disable', [core])
    expect(plan.toDisable).toContain(alpha)
    expect(plan.whyDisable?.get(alpha)?.[0]).toBe('dependent of core')
  })

  it('supports --full --disable, writes logs/reducer-enabled.txt, and outputs --json/--list', async () => {
    const dir = mkPack()
    let launched = false
    vi.doMock('../src/launcher/index.js', async () => {
      const actual = await vi.importActual<typeof import('../src/launcher/index.js')>('../src/launcher/index.js')
      return {
        ...actual,
        resolveLauncher: () => ({
          name  : 'fake',
          // The old game (555) is replaced by a new JVM (777) once launch ran.
          getPid: async () => launched ? 777 : 555,
          launch: async () => {
            launched = true
          },
          kill: async () => {},
        }),
      }
    })
    vi.resetModules()
    const mockedCmds = await import('../src/core/commands.js')

    const codeFullDis = await mockedCmds.runRestart({
      mcPath : dir,
      dry    : true,
      full   : true,
      disable: ['Alpha'],
      enable : [],
      only   : [],
    })
    expect(codeFullDis).toBe(0)

    const prevVerify = process.env.REDUCER_DETACH_VERIFY_MS
    process.env.REDUCER_DETACH_VERIFY_MS = '1000'
    try {
      const launchCode = await mockedCmds.runRestart({
        mcPath : dir,
        dry    : false,
        full   : false,
        disable: [],
        enable : [],
        only   : [],
        detach : true,
      })
      expect(launchCode).toBe(0)
      const enabledTxt = readFileSync(join(dir, 'logs', 'reducer-enabled.txt'), 'utf8')
      expect(enabledTxt).toContain('alpha.jar')
      expect(enabledTxt).toContain('core.jar')

      const outChunks: string[] = []
      const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
        outChunks.push(String(c))
        return true
      })
      try {
        await mockedCmds.runStatus(dir, false, { list: true, json: true })
        const parsed = JSON.parse(outChunks.join('')) as { roster: { total: number }, mods: unknown[] }
        expect(parsed.roster.total).toBe(2)
        expect(parsed.mods).toHaveLength(2)

        outChunks.length = 0
        await mockedCmds.runFind({ mcPath: dir, queries: ['Alpha'], dependencies: false, dependents: false, json: true })
        const found = JSON.parse(outChunks.join('')) as { fileName: string }[]
        expect(found[0].fileName).toBe('alpha.jar')
      }
      finally {
        spy.mockRestore()
      }
    }
    finally {
      process.env.REDUCER_DETACH_VERIFY_MS = prevVerify
      vi.doUnmock('../src/launcher/index.js')
    }
  })
})
