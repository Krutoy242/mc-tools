import { afterEach, describe, expect, it } from 'vitest'

process.env.E2EE_AGENT_PORT = '6499'

const { execCmd, state } = await import('../src/index.ts')
const { createMockAgent } = await import('./mock-server.ts')

let mocks: Array<{ close: () => Promise<void> }> = []
afterEach(async () => {
  await Promise.all(mocks.map(async m => m.close()))
  mocks = []
})

describe('agent client', () => {
  it('execCmd normalizes slash and keeps shape', async () => {
    mocks.push(await createMockAgent())
    const r = await execCmd('time query daytime')
    expect(r.command).toBe('/time query daytime')
    expect(r.ok).toBe(true)
    expect(r.output).toContain('12345')
    expect(typeof r.uuid).toBe('string')
    expect(typeof r.ms).toBe('number')
  })

  it('state returns pos/screen/inv and telemetry', async () => {
    mocks.push(await createMockAgent())
    const s = await state()
    expect(s.ok).toBe(true)
    expect(s.inWorld).toBe(true)
    expect(s.gameplay).toBe('ticking')
    expect(s.mouseGrabbed).toBe(true)
    expect(s.mouseMode).toBe('grabbed')
    expect(s.screenshot).toContain('screen.png')
    expect(typeof s.pos?.x).toBe('number')
    expect(typeof s.screen).toBe('string')
    expect(Array.isArray(s.inv)).toBe(true)
  })
})
