import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { collectKillTargets, diagnosePrismLogText, findRelatedHelperPids, formatSchtasksLaunchCmd, orderKillPids, selectInstancePids } from '../src/launcher/prism.js'
import { buildCimProcessFilter, parseCimJson } from '../src/launcher/process.js'

describe('process & PrismLauncher attribution helpers', () => {
  it('batches CIM executable filters and parses ParentProcessId (ppid)', () => {
    expect(buildCimProcessFilter(['javaw.exe', 'java.exe']))
      .toBe('Name=\'javaw.exe\' OR Name=\'java.exe\'')
    const parsed = parseCimJson(JSON.stringify([
      { ProcessId: 100, ParentProcessId: 10, CommandLine: 'javaw EntryPoint' },
      { ProcessId: 200, ParentProcessId: 100, CommandLine: 'javaw RelaunchMainWrapper' },
    ]))
    expect(parsed).toEqual([
      { pid: 100, ppid: 10, cmd: 'javaw EntryPoint' },
      { pid: 200, ppid: 100, cmd: 'javaw RelaunchMainWrapper' },
    ])
  })

  it('prefers child RelaunchMainWrapper over parent EntryPoint and matches via ppid', () => {
    const procs = [
      { pid: 999, ppid: 50, cmd: 'javaw.exe -Djava.library.path="C:/Prism/instances/OtherPack/natives" org.prismlauncher.EntryPoint' },
      { pid: 100, ppid: 60, cmd: 'javaw.exe -Djava.library.path="C:/Prism/instances/E2EE/natives" org.prismlauncher.EntryPoint' },
      { pid: 200, ppid: 100, cmd: 'javaw.exe com.cleanroommc.relauncher.RelaunchMainWrapper' },
    ]
    const pids = selectInstancePids(procs, {
      roots: ['C:/Prism/instances'],
      id   : 'E2EE',
      dir  : 'C:/Prism/instances/E2EE',
      mcDir: 'D:/mc/E2E-E',
    })
    expect(pids).toEqual([200, 100])
  })

  it('finds crash_assistant helpers by jar reference OR child ppid', () => {
    const all = [
      { pid: 200, ppid: 100, cmd: 'javaw.exe RelaunchMainWrapper' },
      { pid: 300, ppid: 200, cmd: 'javaw.exe -cp local/crash_assistant/other_app.jar Main' },
      { pid: 301, ppid: 999, cmd: 'javaw.exe -cp mods/crash_assistant\\200_helper.jar Main' },
      { pid: 400, ppid: 999, cmd: 'javaw.exe -Dunrelated=1 EntryPoint' },
    ]
    expect(findRelatedHelperPids(all, [200, 100])).toEqual([300, 301])
  })

  it('quotes instanceId in schtasks /tr commands and summarizes PrismLauncher errors', () => {
    expect(formatSchtasksLaunchCmd('E2E - E')).toContain('\\"E2E - E\\"')
    const diag = diagnosePrismLogText([
      '12.345 I Launching instance "E2EE"',
      '12.900 W Something minor',
      '13.001 C Task "Launch" failed: Could not start java: process crashed with exit code 1',
      '13.002 D Network error: Host not found',
    ].join('\n'))
    expect(diag).toContain('Could not start java')
    expect(diag).not.toContain('Host not found')
  })

  it('ignores benign account/startup lines and their modern log format', () => {
    // A healthy boot logs plenty of routine "Account" noise; none of it is a failure.
    expect(diagnosePrismLogText([
      '    0.130 D AccountList: Queued default account with internal ID  "ba0c679e"  to refresh first',
      '    0.778 D <> Accounts loaded.',
      '  204.964 Warning: Profile "e23a4a76" is now in use.',
      ' 89467.411 Debug: Writing account list to "accounts.json"',
      ' 89469.706 Debug: Env: ignoring "JAVA_HOME" "D:\\\\Program Files\\\\Java\\\\zulu-24\\\\"',
      ' 89472.395 Debug: "E2EE" | Component list save performed now',
    ].join('\n'))).toBeNull()

    // Real failures still surface in the modern `time Level: message` format.
    expect(diagnosePrismLogText([
      '  204.964 Warning: Profile "e23a4a76" is now in use.',
      '  205.100 Critical: [launcher.task.net.download] "abc" Failed "https://piston-meta.mojang.com/1.12.json" with error QNetworkReply::RemoteHostClosedError',
      '  205.200 Critical: [launcher.task.launch] "E2EE" Could not start java: process crashed with exit code 1',
    ].join('\n'))).toContain('Could not start java')
  })

  it('reports only the current launch attempt, not failures from a previous run', () => {
    const older = diagnosePrismLogText([
      ' 12.345 C Task "Launch" failed: Could not start java: process crashed with exit code 1',
      ' 13.000 D exit code 1',
      ' 20.000 W Profile "e23a4a76" is now in use.',
      ' 21.000 D Downloading "https://meta.prismlauncher.org/v1/net.minecraft/index.json"',
    ].join('\n'))
    expect(older).toBeNull()
  })

  it('never reports the normal mid-launch .lock unless the check is final', async () => {
    const { PrismLauncher } = await import('../src/launcher/prism.js')
    const tmp = mkdtempSync(join(tmpdir(), 'prism-diag-'))
    const dataDir = join(tmp, 'data')
    const instDir = join(dataDir, 'instances', 'E2EE')
    const mcDir = join(instDir, '.minecraft')
    mkdirSync(join(dataDir, 'logs'), { recursive: true })
    mkdirSync(mcDir, { recursive: true })
    mkdirSync(join(dataDir, 'instances', 'E2EE'), { recursive: true })
    writeFileSync(join(dataDir, 'prismlauncher.cfg'), 'InstanceDir=instances\n')
    writeFileSync(join(instDir, '.lock'), 'locked\n')
    writeFileSync(
      join(dataDir, 'logs', 'PrismLauncher-0.log'),
      `${new Date().toISOString()} Debug: "E2EE" | Component list save performed now\n`
    )
    const prevEnv = process.env.PRISMLAUNCHER_DATA_DIR
    process.env.PRISMLAUNCHER_DATA_DIR = dataDir
    try {
      const launcher = new PrismLauncher(mcDir)
      expect(await launcher.diagnoseLaunchFailure(Date.now())).toBeNull()
      const finalDiag = await launcher.diagnoseLaunchFailure(Date.now(), { final: true })
      expect(finalDiag).toContain('instance lock present')
    }
    finally {
      if (prevEnv === undefined) delete process.env.PRISMLAUNCHER_DATA_DIR
      else process.env.PRISMLAUNCHER_DATA_DIR = prevEnv
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('ignores the previous JVM exit line that the reducer itself just caused', async () => {
    const { PrismLauncher } = await import('../src/launcher/prism.js')
    const { appendFileSync } = await import('node:fs')
    const tmp = mkdtempSync(join(tmpdir(), 'prism-offset-'))
    const dataDir = join(tmp, 'data')
    const instDir = join(dataDir, 'instances', 'E2EE')
    const mcDir = join(instDir, '.minecraft')
    const logPath = join(dataDir, 'logs', 'PrismLauncher-0.log')
    mkdirSync(join(dataDir, 'logs'), { recursive: true })
    mkdirSync(mcDir, { recursive: true })
    writeFileSync(join(dataDir, 'prismlauncher.cfg'), 'InstanceDir=instances\n')
    // The boot the reducer just killed: Prism logged its exit a second ago, so the
    // file mtime is fresh even though the *next* launch has not started yet.
    writeFileSync(logPath, [
      ' 10.000 D Launching instance: E2EE',
      ' 11.000 D Process exited with exit code 1',
      '',
    ].join('\n'))
    const prevEnv = process.env.PRISMLAUNCHER_DATA_DIR
    process.env.PRISMLAUNCHER_DATA_DIR = dataDir
    try {
      const launcher = new PrismLauncher(mcDir)
      await launcher.markLaunchStart()
      expect(await launcher.diagnoseLaunchFailure(Date.now())).toBeNull()

      // A failure written after the snapshot is still reported.
      appendFileSync(logPath, ' 12.000 C Task "Launch" failed: process crashed with exit code 1\n')
      expect(await launcher.diagnoseLaunchFailure(Date.now())).toContain('exit code 1')
    }
    finally {
      if (prevEnv === undefined) delete process.env.PRISMLAUNCHER_DATA_DIR
      else process.env.PRISMLAUNCHER_DATA_DIR = prevEnv
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('orders RelaunchMainWrapper child PIDs before parent EntryPoint gamePid when killing', () => {
    expect(orderKillPids(100, [200, 100])).toEqual([200, 100])
  })

  it('also targets a wrapper JVM that appeared after the snapshot, via its killed parent', () => {
    const inst = { roots: ['C:/Prism/instances'], id: 'E2EE', dir: 'C:/Prism/instances/E2EE', mcDir: 'C:/Prism/instances/E2EE/.minecraft' }
    const procs = [
      { pid: 21220, ppid: 16988, cmd: 'javaw -cp ... com.cleanroommc.relauncher.wrapper.RelaunchMainWrapper' },
      { pid: 400, ppid: 1, cmd: 'javaw -cp ... com.cleanroommc.relauncher.EntryPoint' },
    ]
    // The EntryPoint (16988) was killed a moment ago; its child carries the load.
    expect(collectKillTargets(procs, inst, { gamePid: 16988, killed: new Set([16988]) })).toEqual([21220])
    // Already-killed PIDs are never targeted again.
    expect(collectKillTargets(procs, inst, { gamePid: 16988, killed: new Set([16988, 21220]) })).toEqual([])
  })
})
