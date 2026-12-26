import type { Server } from 'node:net'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import process from 'node:process'

export type MockReply = Record<string, unknown> | ((req: Record<string, unknown>) => Record<string, unknown>)

// Minimal in-test mock of the e2ee-agent socket (line-JSON, one cmd/conn).
export async function createMockAgent(
  overrides: Record<string, MockReply> = {},
  port: number = Number(process.env.E2EE_AGENT_PORT ?? 6499)
): Promise<{ port: number, close: () => Promise<void> }> {
  const shotPath = join(tmpdir(), 'screen.png').replace(/\\/g, '/')
  const server: Server = createServer((socket) => {
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (!buf.includes('\n')) return
      const line = buf.slice(0, buf.indexOf('\n'))
      buf = buf.slice(buf.indexOf('\n') + 1)
      let req: Record<string, unknown> = {}
      try {
        req = JSON.parse(line) as Record<string, unknown>
      }
      catch {
        // keep {}
      }
      const cmd = typeof req.cmd === 'string' ? req.cmd : ''
      const ov = overrides[cmd]
      let reply: Record<string, unknown> = typeof ov === 'function' ? ov(req) : ov ?? { ok: false, err: 'unknown cmd' }
      if (!(cmd in overrides)) {
        switch (req.cmd) {
          case 'ping':
            reply = { ok: true }
            break
          case 'cmd': {
            const text = String(req.text ?? '').trim()
            if (text.startsWith('/goto') || text.startsWith('/b ')) {
              reply = {
                ok      : true,
                engine  : 'baritone',
                success : 1,
                output  : 'Goal: GoalBlock{x=10,y=4,z=20}',
                baritone: { loaded: true, active: true, pathing: true, process: 'CustomGoalProcess', goal: 'GoalBlock{x=10,y=4,z=20}' },
              }
            }
            else {
              reply = { ok: true, engine: 'server', success: 1, output: `Command ran: ${String(req.text ?? '')}` }
            }
            break
          }
          case 'state':
            reply = {
              ok           : true,
              version      : '0.3.0',
              bootId       : 'testboot',
              uptimeMs     : 12_000,
              inWorld      : true,
              fmlLoaded    : true,
              serverRunning: true,
              playerReady  : true,
              worldSettleMs: 3500,
              lookLocked   : false,
              pos          : { x: 1, y: 4, z: 3, yaw: 0, pitch: 0, health: 20 },
              player       : { name: 'TestPlayer', alive: true, x: 1, y: 4, z: 3, yaw: 0, pitch: 0, health: 20, dimension: 0 },
              world        : { folder: 'TEST_E2EE_FLAT', dimension: 0, worldType: 'flat', difficulty: 'NORMAL', gameMode: 'SURVIVAL', isTestWorld: true, doMobSpawning: false },
              crafttweaker : { crafttweakerLoaded: true, zenutilsLoaded: true, probezsLoaded: false, logErrors: 0, logWarnings: 0 },
              screen       : 'none',
              buttons      : [],
              gameplay     : 'ticking',
              ticking      : true,
              paused       : false,
              minimized    : false,
              focused      : false,
              mouseGrabbed : true,
              mouseMode    : 'grabbed',
              notice       : null,
              screenshot   : req.shot === true ? shotPath : null,
              baritone     : { loaded: true, active: false, pathing: false, process: null, goal: null },
              inv          : [],
            }
            break
          case 'join':
            reply = { ok: true, world: req.world ?? 'TEST_E2EE_FLAT', state: 'loaded' }
            break
          case 'look':
            reply = { ok: true, yaw: 0, pitch: 0, locked: req.lock === true, hover: 'block@(2,4,0)' }
            break
          case 'lookunlock':
            reply = { ok: true, locked: false, armed: false }
            break
          case 'click':
            reply = { ok: true, button: req.button ?? 'right', holdTicks: req.holdTicks ?? 1, fired: 2, screen: 'none', hover: 'block@(2,4,0)' }
            break
          case 'nbt':
            reply = req.kind === 'entity'
              ? { ok: true, kind: 'entity', count: 1, entities: [{ id: 'minecraft:zombie', name: 'Zombie', uuid: '0000', x: 1, y: 4, z: 2, nbt: {}, snbt: '{}' }] }
              : req.kind === 'item'
                ? { ok: true, kind: 'item', slot: req.slot ?? 'hand', empty: false, id: 'minecraft:chest', count: 1, dmg: 0, tag: null, tagSnbt: null, nbt: {}, snbt: '{id:"minecraft:chest",Count:1b}' }
                : { ok: true, kind: 'block', x: req.x ?? 2, y: req.y ?? 4, z: req.z ?? 0, id: 'minecraft:chest', meta: 0, hasTileEntity: true, snbt: '{}', nbt: {} }
            break
          case 'inv':
            reply = { ok: true, player: 'TestPlayer', selectedSlot: 0, items: [] }
            break
          case 'give':
            reply = { ok: true, item: req.item, meta: req.meta ?? 0, requested: req.count ?? 1, given: req.count ?? 1, dropped: 0, items: [] }
            break
          case 'take':
            reply = { ok: true, removed: req.count ?? 1, items: [] }
            break
          case 'reset':
            reply = { ok: true, mode: req.recreate ? 'recreate' : 'inplace', radius: req.radius ?? 32, entitiesRemoved: 0, blocksChanged: 0, player: 'TestPlayer', spawnX: 0.5, spawnY: 4, spawnZ: 0.5 }
            break
          case 'shot':
            reply = { ok: true, path: shotPath }
            break
          case 'zscheck':
            reply = { ok: true, errorCount: 0, warningCount: 0, filesScanned: 10, errors: [], warnings: [], syntax: { loadersChecked: ['crafttweaker'], compiledClasses: 10, verifiedClasses: 10, mixinScriptsChecked: 2 } }
            break
          case 'perf':
            reply = {
              ok  : true,
              perf: {
                cpu     : 'p12/s30 4c',
                heap    : '1000/2500M 40%',
                tps     : '20.0/1.5ms',
                windowMs: req.deep === true ? Number(req.sampleMs ?? 1000) : 1000,
              },
            }
            break
          case 'studio': {
            const action = String(req.action ?? 'render')
            const hasLt = req.lt && typeof req.lt === 'object'
            const hasStruct = req.structure && typeof req.structure === 'object'
            reply = {
              ok                 : true,
              action,
              kind               : hasLt ? 'littletiles' : (hasStruct ? 'blocks' : 'empty'),
              stage              : [0, 80, 0, 9, 9, 9],
              bounds             : [0, 80, 0, 9, 9, 9],
              blocksPlaced       : hasStruct ? (req.structure as { blocks?: number[] }).blocks?.filter(b => b > 0).length ?? 0 : 0,
              tileEntitiesApplied: 0,
              ...hasLt ? { ltGrid: 32, ltTiles: 873 } : {},
              ...action === 'clear' ? { cleared: true } : {},
              ...action === 'render' || action === 'shot'
                ? { path: String(req.out ?? shotPath), width: Number(req.tileSize ?? 512) * 2, height: Number(req.tileSize ?? 512) * 2, tileSize: Number(req.tileSize ?? 512) }
                : {},
            }
            break
          }
        }
      }
      socket.write(`${JSON.stringify(reply)}\n`)
      socket.end()
    })
  })
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve))
  return {
    port,
    close: async () => new Promise<void>((resolve, reject) =>
      server.close(e => e ? reject(e) : resolve())),
  }
}
