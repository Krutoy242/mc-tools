import { afterEach, describe, expect, it } from 'vitest'

process.env.E2EE_AGENT_PORT = '6499'

const {
  clickMouse,
  execCmd,
  getInv,
  giveItem,
  joinWorld,
  lookAt,
  lookUnlock,
  readNbt,
  resetWorld,
  state,
  takeItem,
  takeShot,
  zsCheck,
} = await import('../src/index.ts')
const { createMockAgent } = await import('./mock-server.ts')

let mocks: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  await Promise.all(mocks.map(async m => m.close()))
  mocks = []
})

describe('agent client', () => {
  it('execCmd normalizes slash and drops legacy uuid/reply fields', async () => {
    mocks.push(await createMockAgent())
    const r = await execCmd('time query daytime')
    expect(r.command).toBe('/time query daytime')
    expect(r.ok).toBe(true)
    expect(r.output).toContain('/time query daytime')
    expect('uuid' in r).toBe(false)
    expect('reply' in r).toBe(false)
    expect(typeof r.ms).toBe('number')
  })

  it('state defaults to shot=false and exposes enriched telemetry', async () => {
    mocks.push(await createMockAgent())
    const s = await state()
    expect(s.ok).toBe(true)
    expect(s.inWorld).toBe(true)
    expect(s.playerReady).toBe(true)
    expect(s.world?.folder).toBe('TEST_E2EE_FLAT')
    expect(s.player?.name).toBe('TestPlayer')
    expect(s.crafttweaker?.crafttweakerLoaded).toBe(true)
    expect(s.screenshot).toBeNull()

    const withShot = await state({ shot: true })
    expect(withShot.screenshot).toContain('screen.png')
  })

  it('supports nbt, inv, give, take, reset, look, click, shot, join, zsCheck', async () => {
    mocks.push(await createMockAgent())
    expect((await joinWorld()).world).toBe('TEST_E2EE_FLAT')
    expect((await lookAt({ x: 2, y: 4, z: 0, lock: true })).locked).toBe(true)
    expect((await lookUnlock()).locked).toBe(false)
    expect((await clickMouse({ button: 'right', x: 2, y: 4, z: 0 })).fired).toBe(2)
    expect((await readNbt({ kind: 'block', x: 2, y: 4, z: 0 })).id).toBe('minecraft:chest')
    expect((await getInv()).ok).toBe(true)
    expect((await giveItem({ item: 'minecraft:dirt', count: 5 })).ok).toBe(true)
    expect((await takeItem({ item: 'minecraft:dirt' })).ok).toBe(true)
    expect((await resetWorld({ radius: 16 })).ok).toBe(true)
    expect((await takeShot()).path).toContain('screen.png')
    const zs = await zsCheck()
    expect(zs.ok).toBe(true)
    expect(zs.errorCount).toBe(0)
  })

  it('sendCommand rejects immediately if socket closes before replying', async () => {
    const { createServer } = await import('node:net')
    const srv = createServer(sock => sock.once('data', () => sock.destroy()))
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address() as { port: number }
    const { sendCommand } = await import('../src/client.ts')
    const prevEnv = process.env.E2EE_AGENT_PORT
    delete process.env.E2EE_AGENT_PORT
    try {
      await expect(sendCommand({ cmd: 'ping' }, { port, timeoutMs: 30_000 })).rejects.toThrow(/closed connection|ECONNRESET/i)
    }
    finally {
      if (prevEnv !== undefined) process.env.E2EE_AGENT_PORT = prevEnv
      await new Promise<void>(r => srv.close(() => r()))
    }
  })
})
