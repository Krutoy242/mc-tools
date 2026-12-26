import { Buffer } from 'node:buffer'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

process.env.E2EE_AGENT_PORT = '6501'

const { preprocessArgv, runCli } = await import('../src/cli.ts')
const { createMockAgent } = await import('./mock-server.ts')

let mocks: Array<{ close: () => Promise<void>, setOverride?: (cmd: string, reply: Record<string, unknown>) => void }> = []
const temps: string[] = []

function makeGameDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-cli-'))
  mkdirSync(join(dir, 'mods'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  temps.push(dir)
  return dir
}

afterEach(async () => {
  process.exitCode = undefined
  vi.restoreAllMocks()
  await Promise.all(mocks.map(async m => m.close()))
  mocks = []
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('agent cli', () => {
  it('preprocessArgv preserves negative coordinates, angles, and trailing flags', () => {
    expect(preprocessArgv(['nbt', 'block', '-10', '4', '-5', '--json'])).toEqual([
      'nbt',
      '--json',
      '--',
      'block',
      '-10',
      '4',
      '-5',
    ])
    expect(preprocessArgv(['look', '--yaw', '-90', '--pitch', '-30', '--lock'])).toEqual([
      'look',
      '--yaw=-90',
      '--pitch=-30',
      '--lock',
    ])
    expect(preprocessArgv(['cmd', '/tp', '@p', '-10', '64', '-5', '--timeout', '5000'])).toEqual([
      'cmd',
      '--timeout=5000',
      '--',
      '/tp',
      '@p',
      '-10',
      '64',
      '-5',
    ])
    expect(preprocessArgv(['cmd', '/say', '--count', '5', '-hello', '--timeout', '5000'])).toEqual([
      'cmd',
      '--timeout=5000',
      '--',
      '/say',
      '--count',
      '5',
      '-hello',
    ])
    expect(preprocessArgv(['cmd', '/goto', '-10', '4', '-5', '--wait'])).toEqual([
      'cmd',
      '--wait',
      '--',
      '/goto',
      '-10',
      '4',
      '-5',
    ])
    expect(preprocessArgv(['zs', 'check', '--no-mixins', '--json'])).toEqual([
      'zs',
      'check',
      '--no-mixins',
      '--json',
    ])
    expect(preprocessArgv(['perf', '--deep', '--sample', '2000', '--json'])).toEqual([
      'perf',
      '--deep',
      '--sample=2000',
      '--json',
    ])
  })

  it('executes nbt block, nbt item head, look, and cmd with negative values against mock agent', async () => {
    mocks.push(await createMockAgent())
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    await runCli(['nbt', 'block', '-10', '4', '-5', '--json', '--cwd', cwd])
    const nbtParsed = JSON.parse(out.join('')) as { x: number, y: number, z: number }
    expect(nbtParsed.x).toBe(-10)
    expect(nbtParsed.y).toBe(4)
    expect(nbtParsed.z).toBe(-5)
    expect(process.exitCode).toBeUndefined()

    out.length = 0
    await runCli(['nbt', 'item', 'head', '--json', '--cwd', cwd])
    const itemParsed = JSON.parse(out.join('')) as { slot: string }
    expect(itemParsed.slot).toBe('head')
    expect(process.exitCode).toBeUndefined()

    out.length = 0
    await runCli(['look', '--yaw', '-90', '--pitch', '-30', '--cwd', cwd])
    expect(out.join('')).toContain('LOOK yaw=')
    expect(process.exitCode).toBeUndefined()

    out.length = 0
    await runCli(['cmd', '/tp', '@p', '-10', '64', '-5', '--cwd', cwd])
    expect(out.join('')).toContain('Command ran: /tp @p -10 64 -5')
    const cmdLogLines = readFileSync(join(cwd, 'logs', 'reducer-agent.jsonl'), 'utf8').trim().split('\n')
    expect(JSON.parse(cmdLogLines[cmdLogLines.length - 1] ?? '{}')).toMatchObject({ event: 'mc.cmd', command: '/tp @p -10 64 -5', ok: true })
    expect(process.exitCode).toBeUndefined()
  })

  it('runs perf fast/deep and zs perf flows, logging perf payloads', async () => {
    mocks.push(await createMockAgent({
      zscheck: {
        ok          : true,
        errorCount  : 0,
        warningCount: 0,
        filesScanned: 3,
        errors      : [],
        warnings    : [],
        syntax      : { loadersChecked: ['crafttweaker'], compiledClasses: 3, verifiedClasses: 3, mixinScriptsChecked: 0 },
        perf        : { cpu: 'p50/s60 4c', heap: '2000/2500M 80%' },
      },
      cmd: { ok: true, success: 1, output: 'reloaded', ms: 42, perf: { cpu: 'p60/s70 4c' } },
    }))
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    await runCli(['perf', '--json', '--cwd', cwd])
    const fast = JSON.parse(out.join('')) as { ok: boolean, perf: { cpu: string } }
    expect(fast.ok).toBe(true)
    expect(fast.perf.cpu).toBe('p12/s30 4c')

    out.length = 0
    await runCli(['perf', '--deep', '--sample=1500', '--json', '--cwd', cwd])
    const deep = JSON.parse(out.join('')) as { perf: { windowMs: number } }
    expect(deep.perf.windowMs).toBe(1500)

    out.length = 0
    await runCli(['zs', 'check', '--perf', '--cwd', cwd])
    expect(out.join('')).toContain('PERF: cpu=p50/s60 4c')

    out.length = 0
    await runCli(['zs', 'reload', '--perf', '--cwd', cwd])
    expect(out.join('')).toContain('PERF check : cpu=p50/s60 4c')
    expect(out.join('')).toContain('PERF reload: cpu=p60/s70 4c')

    const lines = readFileSync(join(cwd, 'logs', 'reducer-agent.jsonl'), 'utf8').trim().split('\n')
    const events = lines.map(l => JSON.parse(l) as { event: string, stage?: string, perf?: { cpu?: string, windowMs?: number } })
    expect(events.some(e => e.event === 'mc.perf' && e.perf?.windowMs === 1500)).toBe(true)
    expect(events.some(e => e.event === 'mc.zs.check' && e.perf?.cpu === 'p50/s60 4c')).toBe(true)
    expect(events.some(e => e.event === 'mc.zs.reload' && e.stage === 'reload' && e.perf?.cpu === 'p60/s70 4c')).toBe(true)
    expect(process.exitCode).toBeUndefined()
  })

  it('converts Win32_Process bytes and kilobytes correctly', async () => {
    const { parseWinProcess } = await import('../src/status.ts')
    const p = parseWinProcess({
      ProcessId     : 42,
      CommandLine   : 'javaw.exe -Xmx2500m',
      WorkingSetSize: 4288602112,
      PageFileUsage : 5317500,
      KernelModeTime: 10_000_000,
      UserModeTime  : 20_000_000,
    })
    expect(p).toMatchObject({ pid: 42, wsMb: 4090, privMb: 5193, cpuSec: 3 })
    expect(parseWinProcess({ ProcessId: '42' })).toBeNull()
  })

  it('reads crafttweaker.log incrementally from a byte offset', async () => {
    const { craftTweakerLogSize, scanCraftTweakerLog } = await import('../src/status.ts')
    const cwd = makeGameDir()
    const log = join(cwd, 'crafttweaker.log')
    writeFileSync(log, '[ERROR] one\r\n[WARNING] two\r\n', 'utf8')
    const firstSize = craftTweakerLogSize(cwd)
    const first = scanCraftTweakerLog(cwd)
    expect(first).toMatchObject({ exists: true, sizeBytes: firstSize, warningCount: 1 })
    expect(first.errors).toEqual(['[ERROR] one'])

    appendFileSync(log, '[FATAL] three\n[WARNING] four\n', 'utf8')
    const delta = scanCraftTweakerLog(cwd, firstSize)
    expect(delta.sizeBytes).toBe(craftTweakerLogSize(cwd))
    expect(delta.warningCount).toBe(1)
    expect(delta.errors).toEqual(['[FATAL] three'])
  })

  it('surfaces a state() failure while the agent still answers ping', async () => {
    mocks.push(await createMockAgent({ state: { ok: false, err: 'telemetry timeout' } }))
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    await runCli(['status', '--cwd', cwd])
    expect(out.join('')).toContain('REACHABLE')
    expect(out.join('')).toContain('state error:')
    expect(out.join('')).toContain('telemetry timeout')
  })

  it('fails shot when window returns no path and propagates zscheck errors', async () => {
    const m = await createMockAgent({
      shot   : { ok: true, minimized: true, path: null },
      zscheck: { ok: false, err: 'crafttweaker and zenutils must be loaded' },
    })
    mocks.push(m)
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    await runCli(['shot', '--cwd', cwd])
    expect(out.join('')).not.toContain('null')
    expect(process.exitCode).toBe(1)
    const logLines = readFileSync(join(cwd, 'logs', 'reducer-agent.jsonl'), 'utf8').trim().split('\n')
    expect(JSON.parse(logLines[logLines.length - 1] ?? '{}')).toMatchObject({ event: 'mc.shot', ok: false, path: null })

    process.exitCode = undefined
    out.length = 0
    await runCli(['zs', 'check', '--json', '--cwd', cwd])
    const parsed = JSON.parse(out.join('')) as { ok: boolean, err?: string }
    expect(parsed.ok).toBe(false)
    expect(parsed.err).toBe('crafttweaker and zenutils must be loaded')
    expect(process.exitCode).toBe(1)

    process.exitCode = undefined
    out.length = 0
    await runCli(['join', 'TEST_E2EE_FLAT', '--no-recreate', '--json', '--cwd', cwd])
    const joinWait = JSON.parse(out.join('')) as { ok: boolean, world?: string, state?: string, settleMs?: number }
    expect(joinWait.ok).toBe(true)
    expect(joinWait.world).toBe('TEST_E2EE_FLAT')
    expect(joinWait.state).toBe('loaded')
    expect(joinWait.settleMs).toBe(3500)
    expect(process.exitCode).toBeUndefined()

    out.length = 0
    await runCli(['join', 'TEST_E2EE_FLAT', '--no-wait', '--json', '--cwd', cwd])
    const joinNoWait = JSON.parse(out.join('')) as { ok: boolean, world?: string }
    expect(joinNoWait.ok).toBe(true)
    expect(joinNoWait.world).toBe('TEST_E2EE_FLAT')
  })

  it('skips the redundant pre-reload zs check with --skip-check', async () => {
    mocks.push(await createMockAgent())
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    await runCli(['zs', 'reload', '--skip-check', '--json', '--cwd', cwd])
    const parsed = JSON.parse(out.join('')) as { ok: boolean, check: unknown }
    expect(parsed.ok).toBe(true)
    expect(parsed.check).toBeNull()
    expect(process.exitCode).toBeUndefined()
  })

  it('renders BARITONE status, surfaces edge-case hints, and fails cleanly when baritone is absent', async () => {
    mocks.push(await createMockAgent({
      click: {
        ok       : true,
        button   : 'left',
        holdTicks: 1,
        fired    : 2,
        screen   : 'none',
        hover    : 'BLOCK (2,4,0) minecraft:dirt',
        hint     : 'Use Baritone (/mine <block_id> or /sel + /sel cleararea) instead of manual click-mining.',
      },
      look: {
        ok    : true,
        yaw   : 0,
        pitch : 0,
        locked: false,
        hover : 'MISS',
        hint  : 'Target is 20.0 blocks away; use Baritone /goto 20 4 0 to navigate there.',
      },
    }))
    const cwd = makeGameDir()
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    await runCli(['status', '--cwd', cwd])
    expect(out.join('')).toContain('BARITONE     : IDLE')

    out.length = 0
    await runCli(['click', 'left', '--cwd', cwd])
    expect(out.join('')).toContain('HINT: Use Baritone (/mine')

    out.length = 0
    await runCli(['look', '20', '4', '0', '--json', '--cwd', cwd])
    const lookJson = JSON.parse(out.join('')) as { hint?: string }
    expect(lookJson.hint).toContain('Baritone /goto 20 4 0')

    await Promise.all(mocks.map(async m => m.close()))
    mocks = []
    mocks.push(await createMockAgent({
      cmd: { ok: false, engine: 'baritone', err: 'baritone not loaded' },
    }))
    out.length = 0
    await runCli(['cmd', '/goto', '10', '4', '20', '--cwd', cwd])
    expect(out.join('')).toContain('baritone not loaded')
    expect(process.exitCode).toBe(1)

    process.exitCode = undefined
    await Promise.all(mocks.map(async m => m.close()))
    mocks = []
    mocks.push(await createMockAgent({
      state: {
        ok      : true,
        inWorld : false,
        screen  : 'GuiCustom',
        inv     : [],
        baritone: { loaded: false, active: false, pathing: false, initError: 'java.lang.NoSuchMethodError' },
      },
    }))
    out.length = 0
    await runCli(['status', '--cwd', cwd])
    expect(out.join('')).toContain('INIT ERROR (java.lang.NoSuchMethodError)')
  }, 15_000)

  it('supports studio subcommands, preprocessArgv flags, blocks normalization, and studioScreenshot', async () => {
    expect(preprocessArgv(['studio', 'render', '--size', '9', '--origin', '-5,80,-5', '--tile-size', '256', '--no-labels', '--json'])).toEqual([
      'studio',
      'render',
      '--size=9',
      '--origin=-5,80,-5',
      '--tile-size=256',
      '--no-labels',
      '--json',
    ])

    const { nbtTagToSnbt, normalizeBlocksArray, studioScreenshot } = await import('../src/studio.ts')
    const payload = normalizeBlocksArray([
      [['minecraft:stone', null], ['wool:5', { id: 'minecraft:chest', meta: 2, nbt: '{CustomName:"Box"}' }]],
    ])
    expect(payload.size).toEqual([2, 1, 2])
    expect(payload.palette).toEqual(['minecraft:air', 'minecraft:stone', 'minecraft:wool', 'minecraft:chest'])
    expect(payload.blocks).toEqual([1, 0, 2, 3])
    expect(payload.metadata).toEqual([0, 0, 5, 2])
    expect(payload.tileEntities).toEqual([{ x: 1, y: 0, z: 1, snbt: '{CustomName:"Box"}' }])

    expect(nbtTagToSnbt({
      type : 'compound',
      value: {
        id   : { type: 'string', value: 'minecraft:chest' },
        x    : { type: 'int', value: 3 },
        flag : { type: 'byte', value: 1 },
        bytes: { type: 'byteArray', value: [1, 2] },
        items: { type: 'list', value: { type: 'compound', value: [] } },
        note : { type: 'string', value: 'a\nb\t"q"\\e' },
      },
    })).toBe('{id:"minecraft:chest",x:3,flag:1b,bytes:[B;1B,2B],items:[],note:"a\nb\t\\"q\\"\\\\e"}')

    const { loadRcstStudioPayload } = await import('../src/studio.ts')
    const { serializeRcst } = await import('@mctools/utils/reccomplex')
    const rcBuf = serializeRcst({
      info   : {},
      infoRaw: Buffer.from('{}', 'utf8'),
      root   : {
        type : 'compound',
        name : '',
        value: {
          blockCollection: {
            type : 'compound',
            value: {
              width   : { type: 'int', value: 2 },
              height  : { type: 'int', value: 1 },
              length  : { type: 'int', value: 2 },
              mapping : { type: 'list', value: { type: 'string', value: ['minecraft:air', 'reccomplex:generic_space', 'minecraft:chest'] } },
              metadata: { type: 'byteArray', value: [0, 0, 0, 0] },
              blocks  : { type: 'compound', value: { blockBytes: { type: 'byteArray', value: [1, 2, 0, 0] } } },
            },
          },
          tileEntities: { type: 'list', value: { type: 'compound', value: [] } },
        },
      },
      width       : 2,
      height      : 1,
      length      : 2,
      palette     : ['minecraft:air', 'reccomplex:generic_space', 'minecraft:chest'],
      blocks      : [1, 2, 0, 0],
      metadata    : [0, 0, 0, 0],
      tileEntities: [{
        id  : { type: 'string', value: 'Chest' },
        x   : { type: 'int', value: 1 },
        y   : { type: 'int', value: 0 },
        z   : { type: 'int', value: 0 },
        Name: { type: 'string', value: 'Line1\n"Line2"' },
      }],
      entities: [],
    })
    const cwd = makeGameDir()
    const rcPath = join(cwd, 'fixture.rcst')
    writeFileSync(rcPath, rcBuf)
    const rcPayload = await loadRcstStudioPayload(rcPath)
    expect(rcPayload.palette).toEqual(['minecraft:air', 'minecraft:air', 'minecraft:chest'])
    expect(rcPayload.tileEntities).toEqual([{
      x   : 1,
      y   : 0,
      z   : 0,
      snbt: '{id:"minecraft:chest",x:1,y:0,z:0,Name:"Line1\n\\"Line2\\""}',
    }])

    mocks.push(await createMockAgent())
    const out: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })

    const res = await studioScreenshot([[['minecraft:stone']]], { tileSize: 256, out: 'out/test.png' })
    expect(res).toMatchObject({ ok: true, action: 'render', kind: 'blocks', blocksPlaced: 1, width: 512, height: 512 })

    await runCli(['studio', 'setup', '--size', '9', '--origin', '0,80,0', '--cwd', cwd])
    expect(out.join('')).toContain('STUDIO SETUP')

    out.length = 0
    await runCli(['studio', 'render', '--json', '--cwd', cwd])
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: true, action: 'render', kind: 'empty', width: 1024, height: 1024 })

    out.length = 0
    const ltPath = join(cwd, 'cube.snbt')
    writeFileSync(ltPath, '{grid:32,size:[I;32,32,32],tiles:[]}', 'utf8')
    await runCli(['studio', 'render', '--lt', ltPath, '--tile-size', '256', '--json', '--cwd', cwd])
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: true, action: 'render', kind: 'littletiles', ltGrid: 32, width: 512 })

    out.length = 0
    await runCli(['studio', 'clear', '--cwd', cwd])
    expect(out.join('')).toContain('STUDIO CLEAR')
    expect(process.exitCode).toBeUndefined()
  })
})
