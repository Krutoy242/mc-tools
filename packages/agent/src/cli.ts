#!/usr/bin/env node
import type { Face, UVRect } from './lt/index.ts'
import type { StudioBlocksArray, StudioStructurePayload } from './studio.ts'
import { readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import chalk from 'chalk'
import { defineCommand, runMain } from 'citty'
import consola from 'consola'
import {
  clickMouse,
  execCmd,
  getInv,
  getPerf,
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
} from './cmd.ts'
import {
  boxToUV,
  buildFromSpecFile,
  buildPaletteIndex,
  loadClientBlockDump,
  ltDump,
  ltVerify,
  queryPalette,
  TextureAtlasIndex,
  withItemDisplayName,
} from './lt/index.ts'
import {
  appendMcLog,
  collectFullStatus,
  craftTweakerLogSize,
  findGameDir,
  formatAge,
  formatBytes,
  scanCraftTweakerLog,
  stripMcFormatting,
} from './status.ts'
import {
  loadLtSnbtFile,
  loadRcstStudioPayload,

  studioClear,
  studioRender,
  studioSetup,
  studioShot,

} from './studio.ts'

function out(line: string): void {
  process.stdout.write(`${line}\n`)
}

function str(v: unknown, fallback: string = ''): string {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return String(v)
  }
  return fallback
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

const PERF_KEY_ORDER = ['cpu', 'heap', 'meta', 'ccs', 'buf', 'proc', 'ram', 'gc', 'cls', 'jit', 'thr', 'jvmCpu', 'tps', 'lg', 'windowMs']

function formatPerf(perf: Record<string, unknown> | undefined): string {
  if (!perf) return 'n/a'
  const parts: string[] = []
  const seen = new Set<string>()
  for (const k of PERF_KEY_ORDER) {
    const v = perf[k]
    if (typeof v === 'string' || typeof v === 'number') {
      parts.push(`${k}=${String(v)}`)
      seen.add(k)
    }
  }
  for (const [k, v] of Object.entries(perf)) {
    if (!seen.has(k) && (typeof v === 'string' || typeof v === 'number')) {
      parts.push(`${k}=${String(v)}`)
    }
  }
  return parts.join(' | ')
}

function parseBoolArg(v: unknown, fallback: boolean): boolean {
  if (v === undefined) return fallback
  if (typeof v === 'boolean') return v
  if (v === 'false' || v === '0') return false
  if (v === 'true' || v === '1') return true
  return fallback
}

function parseNum(raw: unknown, label: string): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) throw new TypeError(`Invalid number for ${label}: ${String(raw)}`)
  return n
}

function parseCoordTriple(raw: string): [number, number, number] {
  const parts = raw.trim().split(/[\s,]+/).filter(Boolean).map(Number)
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) {
    throw new Error(`Invalid coordinate triple "${raw}" — expected x,y,z`)
  }
  return [parts[0], parts[1], parts[2]]
}

function formatInvSlot(slot: Record<string, unknown>): string {
  const idx = slot.slot ?? '?'
  const id = String(slot.id ?? '')
  const count = Number(slot.n ?? 0)
  const meta = Number(slot.dmg ?? 0)
  const metaSuffix = meta !== 0 ? `@${meta}` : ''
  const name = typeof slot.name === 'string' && slot.name ? ` (${stripMcFormatting(slot.name)})` : ''
  const nbt = slot.hasNbt ? ' [NBT]' : ''
  return `  [${String(idx).padStart(2)}] ${id}${metaSuffix} x${count}${name}${nbt}`
}

function printInvList(title: string, items: unknown): void {
  const arr = Array.isArray(items) ? (items as Array<Record<string, unknown>>) : []
  if (arr.length === 0) {
    out(`${title}: (empty)`)
    return
  }
  out(`${title} (${arr.length} stacks):`)
  for (const s of arr) out(formatInvSlot(s))
}

const statusCmd = defineCommand({
  meta: { name: 'status', description: 'Show Minecraft client, e2ee-agent, world, CraftTweaker, and log status' },
  args: {
    json: { type: 'boolean', description: 'Output JSON', default: false },
    cwd : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const report = await collectFullStatus(gameDir)
    appendMcLog(gameDir, 'mc.status', {
      clientRunning: report.clientRunning,
      agent        : report.agent.reachable,
      world        : report.telemetry?.world?.folder ?? null,
      playerReady  : report.telemetry?.playerReady ?? false,
      pids         : report.pids.map(({ pid, wsMb, privMb, cpuSec }) => ({ pid, wsMb, privMb, cpuSec })),
      perf         : report.telemetry?.perf,
    })

    if (args.json) {
      out(JSON.stringify(report, null, 2))
      return
    }

    const pidText = report.pids.length > 0
      ? report.pids.map((p) => {
          const mem = p.wsMb != null ? ` rss=${p.wsMb}MB` : ''
          const priv = p.privMb != null ? ` priv=${p.privMb}MB` : ''
          const cpu = p.cpuSec != null ? ` cpu=${p.cpuSec}s` : ''
          return `${p.pid}${mem}${priv}${cpu}`
        }).join('; ')
      : (report.agent.reachable ? 'detected via socket' : 'none')
    out(`CLIENT       : ${report.clientRunning ? chalk.green('RUNNING') : chalk.red('STOPPED')} (PID: ${pidText})`)

    if (report.agent.reachable) {
      const ver = report.telemetry?.version ? `v${report.telemetry.version}` : 'connected'
      const up = report.telemetry?.uptimeMs != null ? `, uptime ${formatAge(report.telemetry.uptimeMs)}` : ''
      const boot = report.telemetry?.bootId ? `, boot ${report.telemetry.bootId}` : ''
      const errNote = !report.telemetry && report.agent.error ? `, ${chalk.yellow(`state error: ${report.agent.error}`)}` : ''
      out(`E2EE-AGENT   : ${chalk.green('REACHABLE')} on :${report.agent.port} (${report.agent.latencyMs}ms, ${ver}${up}${boot}${errNote})`)
    }
    else {
      out(`E2EE-AGENT   : ${chalk.red('UNREACHABLE')} on :${report.agent.port} (${report.agent.error ?? 'offline'})`)
    }

    const t = report.telemetry
    if (t) {
      if (t.inWorld && t.world) {
        const readyLabel = t.playerReady
          ? chalk.green('READY (2s settle passed)')
          : chalk.yellow(`NOT READY (settle ${t.worldSettleMs ?? 0}ms, screen=${t.screen}, paused=${t.paused})`)
        const flags = [
          t.world.worldType ?? 'unknown',
          t.world.gameMode ?? '?',
          t.world.difficulty ?? '?',
          `mobs=${t.world.doMobSpawning === false ? 'off' : 'on'}`,
          `dim=${t.world.dimension}`,
          t.world.isTestWorld ? 'test' : 'save',
        ].join(', ')
        out(`WORLD        : ${chalk.cyan(t.world.folder ?? '(unknown)')} [${flags}] -> ${readyLabel}`)
      }
      else {
        out(`WORLD        : ${chalk.yellow('NONE')} (screen=${t.screen}, autoJoin=${t.autoJoin ?? 'idle'}${t.autoJoinWorld ? `:${t.autoJoinWorld}` : ''})`)
      }
      if (t.player) {
        const p = t.player
        const lock = t.lookLocked ? chalk.magenta(' [LOOK LOCKED]') : ''
        out(`PLAYER       : ${p.name} @ (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}) yaw=${p.yaw.toFixed(1)} pitch=${p.pitch.toFixed(1)} hp=${p.health.toFixed(1)}${lock}`)
      }
      if (t.crafttweaker) {
        const ct = t.crafttweaker
        const ctTag = ct.crafttweakerLoaded ? chalk.green('CT:on') : chalk.red('CT:off')
        const zuTag = ct.zenutilsLoaded ? chalk.green('ZU:on') : chalk.red('ZU:off')
        const pzsTag = ct.probezsLoaded ? chalk.gray('ProbeZS:loaded') : chalk.gray('ProbeZS:off')
        const logInfo = ct.logErrors != null ? ` | crafttweaker.log: ${ct.logErrors} errors, ${ct.logWarnings ?? 0} warnings` : ''
        out(`CRAFTTWEAKER : ${ctTag} ${zuTag} ${pzsTag}${logInfo}`)
      }
      if (t.perf) {
        out(`PERF         : ${chalk.gray(formatPerf(t.perf))}`)
      }
      if (t.baritone) {
        const b = t.baritone
        const bText = !b.loaded
          ? (b.initError ? chalk.red(`INIT ERROR (${b.initError})`) : chalk.gray('not loaded'))
          : b.active
            ? chalk.cyan(`ACTIVE (${b.process ?? 'running'}${b.goal ? `, ${b.goal}` : ''})`)
            : chalk.green('IDLE')
        out(`BARITONE     : ${bText}`)
      }
    }
    else {
      const ct = report.crafttweakerLog
      out(`CRAFTTWEAKER : ${ct.exists ? `log has ${ct.errors.length} errors, ${ct.warningCount} warnings` : 'no crafttweaker.log yet'}`)
    }

    out('LOGS:')
    for (const l of report.logs) {
      if (!l.exists) {
        out(`  ${l.name.padEnd(22)} ${chalk.gray('missing')}`)
      }
      else {
        const badge = l.fresh ? chalk.green('fresh') : chalk.yellow('stale')
        out(`  ${l.name.padEnd(22)} ${badge} (${formatAge(l.ageMs)} ago, ${formatBytes(l.sizeBytes)})`)
      }
    }
    if (report.crafttweakerLog.errors.length > 0) {
      out(chalk.red(`LAST CT ERRORS (${report.crafttweakerLog.errors.length} total):`))
      for (const e of report.crafttweakerLog.errors.slice(-5)) {
        out(`  ${e}`)
      }
    }
  },
})

const joinCmd = defineCommand({
  meta: { name: 'join', description: 'Join or recreate a world without restarting the client' },
  args: {
    world   : { type: 'positional', required: false, description: 'World folder (default TEST_E2EE_FLAT)' },
    recreate: { type: 'boolean', default: true, description: 'Recreate TEST_* world from scratch (pass --no-recreate to keep)' },
    wait    : { type: 'boolean', description: 'Wait for world + 2s settle (pass --no-wait to skip)', default: true },
    json    : { type: 'boolean', description: 'Output JSON', default: false },
    cwd     : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const recreateOpt = parseBoolArg(args.recreate, true)
    const expectedWorld = args.world?.trim()
    const r = await joinWorld(args.world, { recreate: recreateOpt })
    appendMcLog(gameDir, 'mc.join', { world: expectedWorld || r.world, recreate: recreateOpt, ok: r.ok === true, perf: r.perf })
    if (r.ok !== true) {
      if (args.json) out(JSON.stringify(r, null, 2))
      else consola.error(`join failed: ${String(r.err ?? JSON.stringify(r))}`)
      process.exitCode = 1
      return
    }
    if (args.wait) {
      const deadline = Date.now() + 120_000
      while (Date.now() < deadline) {
        try {
          const s = await state({ shot: false })
          const worldMatches = !expectedWorld || s.world?.folder === expectedWorld
          if (s.playerReady && worldMatches) {
            if (args.json) out(JSON.stringify({ ok: true, world: s.world?.folder ?? r.world, settleMs: s.worldSettleMs ?? 0, state: 'loaded' }, null, 2))
            else out(`READY world=${str(s.world?.folder ?? r.world)} (settle=${s.worldSettleMs ?? 0}ms)`)
            return
          }
          if (s.screen === 'GuiInitErrorScreen' || s.screen === 'GuiMemoryErrorScreen' || s.screen === 'GuiErrorScreen' || s.screen === 'GuiFatalError' || s.screen === 'GuiConfirmation' || s.screen === 'GuiDisconnected' || s.autoJoin === 'failed') {
            if (args.json) out(JSON.stringify({ ok: false, screen: s.screen, autoJoin: s.autoJoin ?? null, notice: s.notice ?? null }, null, 2))
            else consola.error(`join stalled/failed (screen=${s.screen}, autoJoin=${s.autoJoin ?? '?'})${s.notice ? `: ${s.notice}` : ''}`)
            process.exitCode = 1
            return
          }
        }
        catch {
          // Transient socket timeout while the integrated server/world restarts — keep polling until deadline.
        }
        await new Promise(res => setTimeout(res, 1000))
      }
      if (args.json) out(JSON.stringify({ ok: false, err: 'Timed out waiting for world + 2s settle after join' }, null, 2))
      else consola.error('Timed out waiting for world + 2s settle after join')
      process.exitCode = 1
      return
    }
    out(args.json ? JSON.stringify(r, null, 2) : `JOIN ${str(r.world)} (state=${str(r.state)})`)
  },
})

const cmdSub = defineCommand({
  meta: { name: 'cmd', description: 'Run a server or Baritone command via e2ee-agent' },
  args: {
    command: { type: 'positional', required: false, description: 'Command string' },
    timeout: { type: 'string', description: 'Timeout in ms (default 60000)' },
    wait   : { type: 'boolean', description: 'Wait for Baritone task completion', default: false },
    json   : { type: 'boolean', description: 'Output JSON', default: false },
    cwd    : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const parts = args._.length > 0
      ? args._.map(v => String(v))
      : (typeof args.command === 'string' && args.command.length > 0 ? [args.command] : [])
    const fullCmd = parts.join(' ').trim()
    if (!fullCmd) {
      consola.error('Usage: pnpm mc cmd <command...>')
      process.exitCode = 2
      return
    }
    const timeoutMs = args.timeout ? parseNum(args.timeout, '--timeout') : 60_000
    const res = await execCmd(fullCmd, { timeoutMs, wait: args.wait })
    const cleanOutput = stripMcFormatting(res.output)
    appendMcLog(gameDir, 'mc.cmd', {
      command: res.command,
      engine : res.engine ?? null,
      ok     : res.ok,
      ms     : Math.round(res.ms),
      output : cleanOutput.slice(0, 300),
      hint   : res.hint ?? null,
      perf   : res.perf,
    })
    if (args.json) {
      out(JSON.stringify({ ...res, output: cleanOutput }, null, 2))
    }
    else {
      if (cleanOutput) {
        out(cleanOutput)
      }
      if (!res.ok && res.err && !cleanOutput.includes(res.err)) {
        out(res.err)
      }
      else if (!res.ok && !cleanOutput) {
        out('(command failed with no output)')
      }
      if (res.hint) {
        out(chalk.yellow(`HINT: ${res.hint}`))
      }
    }
    if (!res.ok) process.exitCode = 1
  },
})

const nbtCmd = defineCommand({
  meta: { name: 'nbt', description: 'Inspect NBT of a block/TileEntity, entity, or player item' },
  args: {
    kind  : { type: 'positional', required: true, description: 'block | entity | item' },
    a     : { type: 'positional', required: false, description: 'x (for block) or slot (for item)' },
    b     : { type: 'positional', required: false, description: 'y (for block)' },
    c     : { type: 'positional', required: false, description: 'z (for block)' },
    at    : { type: 'string', description: 'Block coordinates x,y,z (alternative to positional x y z)' },
    target: { type: 'boolean', description: 'Inspect the block or entity currently under crosshair', default: false },
    uuid  : { type: 'string', description: 'Entity UUID filter' },
    type  : { type: 'string', description: 'Entity type substring filter' },
    radius: { type: 'string', description: 'Entity search radius (default 16)' },
    slot  : { type: 'string', description: 'Item slot: hand|offhand|head|chest|legs|feet|0..35' },
    json  : { type: 'boolean', description: 'Output JSON', default: false },
    cwd   : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const kind = String(args.kind).toLowerCase()
    let payload: Parameters<typeof readNbt>[0]
    if (kind === 'block') {
      if (args.at) {
        const [x, y, z] = parseCoordTriple(args.at)
        payload = { kind: 'block', x, y, z }
      }
      else if (args.target || (args.a === undefined && args.b === undefined && args.c === undefined)) {
        payload = { kind: 'block', target: true }
      }
      else {
        payload = {
          kind: 'block',
          x   : parseNum(args.a, 'x'),
          y   : parseNum(args.b, 'y'),
          z   : parseNum(args.c, 'z'),
        }
      }
    }
    else if (kind === 'entity') {
      payload = {
        kind  : 'entity',
        uuid  : args.uuid,
        type  : args.type ?? (args.a !== undefined ? String(args.a) : undefined),
        radius: args.radius !== undefined ? parseNum(args.radius, '--radius') : 16,
        target: args.target,
      }
    }
    else if (kind === 'item') {
      payload = {
        kind: 'item',
        slot: args.slot ?? (args.a !== undefined ? String(args.a) : 'hand'),
      }
    }
    else {
      throw new Error(`Unknown nbt kind "${kind}" — expected block, entity, or item`)
    }

    const r = await readNbt(payload)
    appendMcLog(gameDir, 'mc.nbt', { kind, ok: r.ok === true })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    if (kind === 'block') {
      out(`BLOCK (${str(r.x)}, ${str(r.y)}, ${str(r.z)}) ${str(r.id)} meta=${str(r.meta)}`)
      if (r.hasTileEntity) {
        out(`TILE ENTITY SNBT: ${str(r.snbt)}`)
      }
      else {
        out('TILE ENTITY: none')
      }
    }
    else if (kind === 'entity') {
      const entities = Array.isArray(r.entities) ? (r.entities as Array<Record<string, unknown>>) : []
      if (entities.length === 0) {
        out('ENTITY: none found')
      }
      else {
        for (const e of entities) {
          out(`ENTITY ${str(e.id)} "${str(e.name)}" (${str(e.uuid)}) @ (${Number(e.x).toFixed(2)}, ${Number(e.y).toFixed(2)}, ${Number(e.z).toFixed(2)})`)
          out(`SNBT: ${str(e.snbt)}`)
        }
      }
    }
    else {
      if (r.empty) {
        out(`SLOT ${str(r.slot)}: empty`)
      }
      else {
        out(`SLOT ${str(r.slot)}: ${str(r.id)}@${str(r.dmg)} x${str(r.count)} (${stripMcFormatting(str(r.name))})`)
        if (typeof r.tagSnbt === 'string' && r.tagSnbt) out(`TAG SNBT: ${r.tagSnbt}`)
        out(`FULL SNBT: ${str(r.snbt)}`)
      }
    }
  },
})

const invCmd = defineCommand({
  meta: { name: 'inv', description: 'Show concise player inventory summary' },
  args: {
    json: { type: 'boolean', description: 'Output JSON', default: false },
    cwd : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await getInv()
    const items = Array.isArray(r.items) ? r.items : []
    appendMcLog(gameDir, 'mc.inv', { ok: r.ok === true, itemCount: items.length })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    printInvList(`INVENTORY (${str(r.player, 'player')}, selected hotbar ${str(r.selectedSlot)})`, items)
  },
})

const giveCmd = defineCommand({
  meta: { name: 'give', description: 'Give an item (or --lt LittleTiles .snbt/.json) to the player with concise inventory logging' },
  args: {
    item : { type: 'positional', required: false, description: 'Registry ID (default littletiles:multitiles when --lt is set)' },
    count: { type: 'positional', required: false, description: 'Stack count (default 1)' },
    meta : { type: 'positional', required: false, description: 'Damage/meta value (default 0)' },
    nbt  : { type: 'string', description: 'Optional SNBT tag compound' },
    lt   : { type: 'string', description: 'Path to LittleTiles .snbt or .json spec file (avoids shell SNBT escaping)' },
    name : { type: 'string', description: 'Optional display name for --lt item' },
    json : { type: 'boolean', description: 'Output JSON', default: false },
    cwd  : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const count = args.count !== undefined ? parseNum(args.count, 'count') : 1
    const meta = args.meta !== undefined ? parseNum(args.meta, 'meta') : 0
    let item = args.item
    let nbt = args.nbt
    if (args.name && !args.lt) {
      throw new Error('--name is only supported with --lt')
    }
    if (args.lt) {
      if (nbt) throw new Error('Pass either --lt or --nbt, not both')
      const ltPath = resolve(gameDir, args.lt)
      item = item ?? 'littletiles:multitiles'
      if (extname(ltPath).toLowerCase() === '.json') {
        const built = buildFromSpecFile(ltPath, { name: args.name })
        nbt = withItemDisplayName(built.snbt, args.name ?? built.name)
      }
      else {
        const rawSnbt = readFileSync(ltPath, 'utf8').trim()
        nbt = args.name ? withItemDisplayName(rawSnbt, args.name) : rawSnbt
      }
    }
    if (!item) {
      throw new Error('Usage: pnpm mc give <item> [count] [meta] [--nbt ...] | pnpm mc give --lt <file> [--name "..."]')
    }
    const r = await giveItem({ item, count, meta, nbt })
    appendMcLog(gameDir, 'mc.give', { item, count, meta, given: r.given, ok: r.ok === true, items: r.items })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    const droppedNote = Number(r.dropped ?? 0) > 0 ? ` dropped=${str(r.dropped)}` : ''
    out(`GAVE ${str(r.given)}/${str(r.requested)} -> ${str(r.item)}@${str(r.meta)}${droppedNote}`)
    printInvList('INVENTORY AFTER', r.items)
  },
})

const takeCmd = defineCommand({
  meta: { name: 'take', description: 'Remove item(s) from the player inventory with concise logging' },
  args: {
    item : { type: 'positional', required: false, description: 'Registry ID to remove' },
    slot : { type: 'string', description: 'Specific slot index 0..35 to remove from' },
    count: { type: 'string', description: 'Max amount to remove (default all)' },
    meta : { type: 'string', description: 'Metadata filter' },
    json : { type: 'boolean', description: 'Output JSON', default: false },
    cwd  : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const slot = args.slot !== undefined ? parseNum(args.slot, '--slot') : undefined
    const count = args.count !== undefined ? parseNum(args.count, '--count') : undefined
    const meta = args.meta !== undefined ? parseNum(args.meta, '--meta') : undefined
    const r = await takeItem({ item: args.item, slot, count, meta })
    appendMcLog(gameDir, 'mc.take', { item: args.item, slot, count, meta, removed: r.removed, ok: r.ok === true, items: r.items })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    out(`TOOK ${str(r.removed)} item(s)`)
    printInvList('INVENTORY AFTER', r.items)
  },
})

const resetCmd = defineCommand({
  meta: { name: 'reset', description: 'Fast in-place flat world reset (or --recreate full wipe without JVM restart)' },
  args: {
    radius  : { type: 'string', description: 'Block restore radius around player/origin (default 32)' },
    recreate: { type: 'boolean', description: 'Save-wipe and recreate world cleanly instead of in-place block reset', default: false },
    world   : { type: 'string', description: 'Target world folder for --recreate (default current/TEST_E2EE_FLAT)' },
    json    : { type: 'boolean', description: 'Output JSON', default: false },
    cwd     : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const radius = args.radius !== undefined ? parseNum(args.radius, '--radius') : 32
    const r = await resetWorld({ radius, recreate: args.recreate, world: args.world })
    appendMcLog(gameDir, 'mc.reset', { mode: args.recreate ? 'recreate' : 'inplace', radius, world: args.world ?? null, ok: r.ok === true, perf: r.perf })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    if (args.recreate) {
      out(`RESET (recreate) world=${str(r.world)} state=${str(r.state)} playerReady=${str(r.playerReady)}`)
    }
    else {
      out(`RESET (in-place r=${str(r.radius)}) entitiesRemoved=${str(r.entitiesRemoved)} blocksChanged=${str(r.blocksChanged)} player=${str(r.player)} pos=(${str(r.spawnX)}, ${str(r.spawnY)}, ${str(r.spawnZ)})`)
    }
    if (typeof r.warning === 'string' && r.warning) {
      consola.warn(r.warning)
    }
  },
})

const lookCmd = defineCommand({
  meta: { name: 'look', description: 'Aim player gaze at a block/angles, optionally locking every tick' },
  args: {
    x     : { type: 'positional', required: false, description: 'Target block X' },
    y     : { type: 'positional', required: false, description: 'Target block Y' },
    z     : { type: 'positional', required: false, description: 'Target block Z' },
    at    : { type: 'string', description: 'Target block coordinates x,y,z (alternative to positional x y z)' },
    yaw   : { type: 'string', description: 'Explicit yaw' },
    pitch : { type: 'string', description: 'Explicit pitch' },
    face  : { type: 'string', description: 'Block face offset: center|exact|up|down|north|south|west|east (omitted: exact for fractional coords, center for integer block coords)' },
    lock  : { type: 'boolean', description: 'Persist gaze lock onto this block every client tick', default: false },
    unlock: { type: 'boolean', description: 'Clear persistent per-tick gaze lock', default: false },
    json  : { type: 'boolean', description: 'Output JSON', default: false },
    cwd   : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    if (args.unlock) {
      const r = await lookUnlock()
      appendMcLog(gameDir, 'mc.look', { unlock: true, ok: r.ok === true })
      out(args.json ? JSON.stringify(r, null, 2) : `LOOK UNLOCKED (locked=${str(r.locked)})`)
      return
    }
    const req: Parameters<typeof lookAt>[0] = { lock: args.lock }
    if (args.face) req.face = args.face
    if (args.at) {
      const [x, y, z] = parseCoordTriple(args.at)
      req.x = x
      req.y = y
      req.z = z
    }
    else if (args.x !== undefined && args.y !== undefined && args.z !== undefined) {
      req.x = parseNum(args.x, 'x')
      req.y = parseNum(args.y, 'y')
      req.z = parseNum(args.z, 'z')
    }
    else if (args.yaw !== undefined && args.pitch !== undefined) {
      req.yaw = parseNum(args.yaw, '--yaw')
      req.pitch = parseNum(args.pitch, '--pitch')
    }
    else {
      throw new Error('Usage: pnpm mc look <x> <y> <z> [--face ...] [--lock] | --at x,y,z | --yaw Y --pitch P | --unlock')
    }
    const r = await lookAt(req)
    appendMcLog(gameDir, 'mc.look', { ...req, ok: r.ok === true, hint: typeof r.hint === 'string' ? r.hint : null })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    out(`LOOK yaw=${Number(r.yaw).toFixed(2)} pitch=${Number(r.pitch).toFixed(2)} locked=${str(r.locked)} hover=${str(r.hover)}`)
    if (typeof r.hint === 'string' && r.hint) {
      out(chalk.yellow(`HINT: ${r.hint}`))
    }
  },
})

const clickCmd = defineCommand({
  meta: { name: 'click', description: 'Perform genuine LWJGL left/right mouse click (optionally aiming at x,y,z)' },
  args: {
    button: { type: 'positional', required: true, description: 'left | right | 0 | 1' },
    hold  : { type: 'string', description: 'Hold duration in ticks (default 1)' },
    at    : { type: 'string', description: 'Optional block coordinates x,y,z to aim at before clicking' },
    face  : { type: 'string', description: 'Block face offset if --at is set (center|exact|up|down|north|south|west|east)' },
    sneak : { type: 'boolean', description: 'Hold sneak while clicking', default: false },
    json  : { type: 'boolean', description: 'Output JSON', default: false },
    cwd   : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const rawBtn = String(args.button).toLowerCase()
    if (!['left', 'right', 'lmb', 'rmb', '0', '1'].includes(rawBtn)) {
      throw new Error(`Invalid button "${args.button}" — expected left or right`)
    }
    const req: Parameters<typeof clickMouse>[0] = {
      button   : rawBtn === '0' || rawBtn === 'left' || rawBtn === 'lmb' ? 'left' : 'right',
      holdTicks: args.hold ? parseNum(args.hold, '--hold') : 1,
      sneak    : args.sneak,
    }
    if (args.face) req.face = args.face
    if (args.at) {
      const [x, y, z] = parseCoordTriple(args.at)
      req.x = x
      req.y = y
      req.z = z
    }
    const r = await clickMouse(req)
    appendMcLog(gameDir, 'mc.click', { ...req, ok: r.ok === true, screen: r.screen, hint: typeof r.hint === 'string' ? r.hint : null })
    if (r.ok !== true) {
      consola.error(String(r.err ?? JSON.stringify(r)))
      process.exitCode = 1
      return
    }
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      return
    }
    out(`CLICK ${str(r.button)} holdTicks=${str(r.holdTicks)} fired=${str(r.fired)} screen=${str(r.screen)} hover=${str(r.hover)}`)
    if (typeof r.hint === 'string' && r.hint) {
      out(chalk.yellow(`HINT: ${r.hint}`))
    }
  },
})

const shotCmd = defineCommand({
  meta: { name: 'shot', description: 'Capture client screenshot via e2ee-agent' },
  args: {
    json: { type: 'boolean', description: 'Output JSON', default: false },
    cwd : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await takeShot({ temp: true })
    const shotPath = typeof r.path === 'string' ? r.path : ''
    const ok = r.ok === true && shotPath.length > 0
    appendMcLog(gameDir, 'mc.shot', { ok, path: r.path ?? null })
    if (!ok) {
      const reason = typeof r.err === 'string' && r.err
        ? r.err
        : (r.minimized ? 'Minecraft window is minimized or not rendering' : 'screenshot capture returned no file')
      consola.error(reason)
      process.exitCode = 1
      return
    }
    out(args.json ? JSON.stringify(r, null, 2) : shotPath)
  },
})

const zsCheckSub = defineCommand({
  meta: { name: 'check', description: 'Run live ZenScript + #modloaded + #loader mixin + ASM bytecode verification' },
  args: {
    loader   : { type: 'string', description: 'Optional CraftTweaker loader filter (e.g. crafttweaker, preinit, postinit)' },
    mixins   : { type: 'boolean', description: 'Validate #loader mixin scripts (pass --no-mixins to skip)', default: true },
    modloaded: { type: 'boolean', description: 'Validate #modloaded headers (pass --no-modloaded to skip)', default: true },
    perf     : { type: 'boolean', description: 'Print JVM/host perf delta', default: false },
    json     : { type: 'boolean', description: 'Output JSON', default: false },
    cwd      : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const res = await zsCheck({
      loader   : args.loader,
      mixins   : parseBoolArg(args.mixins, true),
      modloaded: parseBoolArg(args.modloaded, true),
    })
    appendMcLog(gameDir, 'mc.zs.check', {
      ok          : res.ok,
      err         : res.err ?? null,
      filesScanned: res.filesScanned,
      errorCount  : res.errorCount,
      warningCount: res.warningCount,
      perf        : res.perf,
    })
    if (args.json) {
      out(JSON.stringify(res, null, 2))
      if (!res.ok || res.errorCount > 0) process.exitCode = 1
      return
    }
    if (res.err) {
      consola.error(`zs check failed: ${res.err}`)
    }
    out(`ZS CHECK: ${res.filesScanned} file(s), ${res.errorCount} error(s), ${res.warningCount} warning(s)`)
    if (args.perf && res.perf) {
      out(chalk.gray(`PERF: ${formatPerf(res.perf)}`))
    }
    if (res.syntax) {
      const s = res.syntax
      out(`  syntax: loaders=${JSON.stringify(s.loadersChecked ?? [])}, mixins=${str(s.mixinScriptsChecked, '0')}, compiledClasses=${str(s.compiledClasses, '0')}, verifiedClasses=${str(s.verifiedClasses, '0')}`)
    }
    for (const w of res.warnings) {
      out(chalk.yellow(`  [WARN] ${w.file}${w.line ? `:${w.line}` : ''}: ${w.message}`))
    }
    for (const e of res.errors) {
      out(chalk.red(`  [ERROR] ${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`))
    }
    if (!res.ok || res.errorCount > 0) process.exitCode = 1
  },
})

const zsReloadSub = defineCommand({
  meta: { name: 'reload', description: 'Run /ct reload (optionally pre-check with zs check) and report log errors' },
  args: {
    loader   : { type: 'string', description: 'Optional CraftTweaker loader filter' },
    skipCheck: { type: 'boolean', description: 'Skip the pre-reload zs check (use after a separate zs check)', default: false },
    mixins   : { type: 'boolean', description: 'Validate #loader mixin scripts (pass --no-mixins to skip)', default: true },
    modloaded: { type: 'boolean', description: 'Validate #modloaded headers (pass --no-modloaded to skip)', default: true },
    timeout  : { type: 'string', description: '/ct reload timeout in ms (default 120000)' },
    perf     : { type: 'boolean', description: 'Print JVM/host perf deltas', default: false },
    json     : { type: 'boolean', description: 'Output JSON', default: false },
    cwd      : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const check = parseBoolArg(args.skipCheck, false)
      ? null
      : await zsCheck({
          loader   : args.loader,
          mixins   : parseBoolArg(args.mixins, true),
          modloaded: parseBoolArg(args.modloaded, true),
        })
    if (check && (!check.ok || check.errorCount > 0)) {
      appendMcLog(gameDir, 'mc.zs.reload', { stage: 'check', ok: false, err: check.err ?? null, errorCount: check.errorCount, perf: check.perf })
      if (args.json) {
        out(JSON.stringify({ ok: false, stage: 'check', check }, null, 2))
      }
      else {
        consola.error(check.err ? `zs check failed: ${check.err} — aborting /ct reload` : `zs check found ${check.errorCount} error(s) — aborting /ct reload:`)
        for (const e of check.errors) {
          out(chalk.red(`  ${e.file}${e.line ? `:${e.line}` : ''}: ${e.message}`))
        }
      }
      process.exitCode = 1
      return
    }

    const beforeLogSize = craftTweakerLogSize(gameDir)
    const timeoutMs = args.timeout ? parseNum(args.timeout, '--timeout') : 120_000
    const cmdRes = await execCmd('/ct reload', { timeoutMs })
    const afterDelta = scanCraftTweakerLog(gameDir, beforeLogSize)
    const cleanOutput = stripMcFormatting(cmdRes.output)
    const ok = cmdRes.ok && afterDelta.errors.length === 0
    appendMcLog(gameDir, 'mc.zs.reload', {
      stage       : 'reload',
      ok,
      ms          : Math.round(cmdRes.ms),
      newLogErrors: afterDelta.errors.length,
      newWarnings : afterDelta.warningCount,
      checkPerf   : check?.perf,
      perf        : cmdRes.perf,
    })

    if (args.json) {
      out(JSON.stringify({ ok, check, reload: { ...cmdRes, output: cleanOutput }, logDelta: afterDelta }, null, 2))
      if (!ok) process.exitCode = 1
      return
    }
    out(check ? `ZS CHECK: OK (${check.filesScanned} files, ${check.warningCount} warnings)` : 'ZS CHECK: SKIPPED')
    out(`/ct reload (${Math.round(cmdRes.ms)}ms): ${cleanOutput || (cmdRes.ok ? 'done' : 'failed')}`)
    if (args.perf) {
      if (check?.perf) out(chalk.gray(`PERF check : ${formatPerf(check.perf)}`))
      if (cmdRes.perf) out(chalk.gray(`PERF reload: ${formatPerf(cmdRes.perf)}`))
    }
    if (afterDelta.errors.length > 0) {
      out(chalk.red(`NEW CRAFTTWEAKER.LOG ERRORS (${afterDelta.errors.length}):`))
      for (const e of afterDelta.errors) out(`  ${e}`)
      process.exitCode = 1
    }
    else if (!cmdRes.ok) {
      process.exitCode = 1
    }
  },
})

const perfCmd = defineCommand({
  meta: { name: 'perf', description: 'JVM/host performance snapshot from e2ee-agent' },
  args: {
    deep  : { type: 'boolean', description: 'Sample window: per-thread CPU, per-collector GC, memory pools', default: false },
    sample: { type: 'string', description: 'Deep sample window in ms (250-1500, default 1000)' },
    json  : { type: 'boolean', description: 'Output JSON', default: false },
    cwd   : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const sampleMs = args.sample ? parseNum(args.sample, '--sample') : undefined
    const r = await getPerf({ deep: args.deep, sampleMs })
    appendMcLog(gameDir, 'mc.perf', { deep: args.deep, ok: r.ok, perf: r.perf })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      if (!r.ok) process.exitCode = 1
      return
    }
    if (!r.ok) {
      consola.error(`perf failed: ${r.err ?? 'unknown error'}`)
      process.exitCode = 1
      return
    }
    out(`PERF: ${formatPerf(r.perf)}`)
    if (r.perf) {
      const top = r.perf.top
      if (Array.isArray(top) && top.length > 0) {
        out(`  top: ${top.map(v => String(v)).join(' ')}`)
      }
      const gc = r.perf.gcByCollector
      if (gc && typeof gc === 'object') {
        const parts = Object.entries(gc as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`)
        if (parts.length > 0) out(`  gc : ${parts.join(' | ')}`)
      }
      const pools = r.perf.pools
      if (pools && typeof pools === 'object') {
        const parts = Object.entries(pools as Record<string, unknown>).map(([k, v]) => `${k}=${String(v)}`)
        if (parts.length > 0) out(`  mem: ${parts.join(' | ')}`)
      }
    }
  },
})

const zsCmd = defineCommand({
  meta       : { name: 'zs', description: 'Live ZenScript verification and reloading' },
  subCommands: {
    check : zsCheckSub,
    reload: zsReloadSub,
  },
})

function parseStudioSize(raw: unknown): number | [number, number, number] | undefined {
  if (raw === undefined || raw === '') return undefined
  const s = String(raw).trim()
  if (/[x,]/i.test(s)) {
    const parts = s.split(/[\sx,]+/).filter(Boolean).map(Number)
    if (parts.length !== 3 || parts.some(n => !Number.isFinite(n) || n < 1)) {
      throw new Error(`Invalid --size "${s}" — expected N or WxHxL or W,H,L`)
    }
    return [Math.floor(parts[0]), Math.floor(parts[1]), Math.floor(parts[2])]
  }
  const n = Number(s)
  if (!Number.isFinite(n) || n < 1) throw new Error(`Invalid --size "${s}"`)
  return Math.floor(n)
}

function formatStudioSummary(r: Record<string, unknown>): string {
  const parts = [`STUDIO ${str(r.action, 'ok').toUpperCase()}`]
  if (r.kind) parts.push(`kind=${str(r.kind)}`)
  if (Array.isArray(r.stage) && r.stage.length === 6) {
    parts.push(`stage=${r.stage[3]}x${r.stage[4]}x${r.stage[5]}@(${r.stage[0]},${r.stage[1]},${r.stage[2]})`)
  }
  if (typeof r.blocksPlaced === 'number' && r.blocksPlaced > 0) parts.push(`blocks=${r.blocksPlaced}`)
  if (typeof r.tileEntitiesApplied === 'number' && r.tileEntitiesApplied > 0) parts.push(`tes=${r.tileEntitiesApplied}`)
  if (typeof r.ltTiles === 'number' && r.ltTiles > 0) parts.push(`lt=${r.ltTiles}@grid${str(r.ltGrid)}`)
  if (r.cleared !== undefined) parts.push(`cleared=${String(r.cleared)}`)
  if (r.path) parts.push(`out=${str(r.path)} (${str(r.width)}x${str(r.height)})`)
  return parts.join(' | ')
}

const studioSetupSub = defineCommand({
  meta: { name: 'setup', description: 'Build an empty checkerboard studio stage (default 9x9x9) and enable flight' },
  args: {
    size  : { type: 'string', description: 'Stage interior size: N or WxHxL (default 9)' },
    origin: { type: 'string', description: 'Origin corner x,y,z (default 0,80,0)' },
    pad   : { type: 'string', description: 'Padding around placed object' },
    force : { type: 'boolean', description: 'Allow modifying non-TEST_ worlds', default: false },
    json  : { type: 'boolean', description: 'Output JSON', default: false },
    cwd   : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await studioSetup({
      size  : parseStudioSize(args.size),
      origin: args.origin ? parseCoordTriple(args.origin) : undefined,
      pad   : args.pad !== undefined ? parseNum(args.pad, '--pad') : undefined,
      force : args.force,
    })
    appendMcLog(gameDir, 'mc.studio.setup', { ok: r.ok, stage: r.stage, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      if (!r.ok) process.exitCode = 1
      return
    }
    if (!r.ok) {
      consola.error(`studio setup failed: ${r.err ?? 'unknown error'}`)
      process.exitCode = 1
      return
    }
    out(formatStudioSummary(r as unknown as Record<string, unknown>))
  },
})

const studioShotSub = defineCommand({
  meta: { name: 'shot', description: 'Capture Front/Side/Top/Iso views of the active studio into a 2x2 PNG' },
  args: {
    'out'      : { type: 'string', description: 'Output PNG path (default .cache/e2ee-agent/studio.png)' },
    'tile-size': { type: 'string', description: 'Per-quadrant square tile size in px (default 512)' },
    'fov'      : { type: 'string', description: 'Target ortho FOV in degrees (default 20)' },
    'iso-fov'  : { type: 'string', description: 'Target isometric FOV in degrees (default 35)' },
    'margin'   : { type: 'string', description: 'Framing margin multiplier (default 1.15)' },
    'labels'   : { type: 'boolean', description: 'Draw quadrant labels', default: true },
    'json'     : { type: 'boolean', description: 'Output JSON', default: false },
    'cwd'      : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await studioShot({
      out     : args.out ? resolve(args.out) : undefined,
      tileSize: args['tile-size'] !== undefined ? parseNum(args['tile-size'], '--tile-size') : undefined,
      fov     : args.fov !== undefined ? parseNum(args.fov, '--fov') : undefined,
      isoFov  : args['iso-fov'] !== undefined ? parseNum(args['iso-fov'], '--iso-fov') : undefined,
      margin  : args.margin !== undefined ? parseNum(args.margin, '--margin') : undefined,
      labels  : parseBoolArg(args.labels, true),
    })
    appendMcLog(gameDir, 'mc.studio.shot', { ok: r.ok, path: r.path, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      if (!r.ok) process.exitCode = 1
      return
    }
    if (!r.ok) {
      consola.error(`studio shot failed: ${r.err ?? 'unknown error'}`)
      process.exitCode = 1
      return
    }
    out(formatStudioSummary(r as unknown as Record<string, unknown>))
  },
})

const studioRenderSub = defineCommand({
  meta: { name: 'render', description: 'Build studio, optionally place --rcst/--lt/--blocks, and capture 2x2 PNG' },
  args: {
    'rcst'     : { type: 'string', description: 'Path to Recurrent Complex .rcst file' },
    'lt'       : { type: 'string', description: 'Path to LittleTiles SNBT file' },
    'blocks'   : { type: 'string', description: 'Path to JSON file containing blocks[y][z][x] or compact structure' },
    'size'     : { type: 'string', description: 'Minimum/empty stage interior size: N or WxHxL (default 9)' },
    'origin'   : { type: 'string', description: 'Origin corner x,y,z (default 0,80,0)' },
    'pad'      : { type: 'string', description: 'Padding around placed object' },
    'out'      : { type: 'string', description: 'Output PNG path (default .cache/e2ee-agent/studio.png)' },
    'tile-size': { type: 'string', description: 'Per-quadrant square tile size in px (default 512)' },
    'fov'      : { type: 'string', description: 'Target ortho FOV in degrees (default 20)' },
    'iso-fov'  : { type: 'string', description: 'Target isometric FOV in degrees (default 35)' },
    'margin'   : { type: 'string', description: 'Framing margin multiplier' },
    'labels'   : { type: 'boolean', description: 'Draw quadrant labels', default: true },
    'force'    : { type: 'boolean', description: 'Allow modifying non-TEST_ worlds', default: false },
    'json'     : { type: 'boolean', description: 'Output JSON', default: false },
    'cwd'      : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const sources = [args.rcst, args.lt, args.blocks].filter(Boolean).length
    if (sources > 1) {
      throw new Error('Pass at most one of --rcst, --lt, or --blocks')
    }
    let structure: StudioStructurePayload | undefined
    let blocks: StudioBlocksArray | undefined
    let ltSnbt: string | undefined
    if (args.rcst) {
      structure = await loadRcstStudioPayload(args.rcst)
    }
    else if (args.lt) {
      ltSnbt = loadLtSnbtFile(args.lt)
    }
    else if (args.blocks) {
      const parsed = JSON.parse(readFileSync(args.blocks, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        blocks = parsed as StudioBlocksArray
      }
      else if (parsed && typeof parsed === 'object' && 'palette' in parsed && 'blocks' in parsed) {
        structure = parsed as StudioStructurePayload
      }
      else {
        throw new Error(`Invalid --blocks JSON in ${args.blocks}: expected 3D array or {size,palette,blocks}`)
      }
    }

    const r = await studioRender({
      structure,
      blocks,
      ltSnbt,
      size    : parseStudioSize(args.size),
      origin  : args.origin ? parseCoordTriple(args.origin) : undefined,
      pad     : args.pad !== undefined ? parseNum(args.pad, '--pad') : undefined,
      out     : args.out ? resolve(args.out) : undefined,
      tileSize: args['tile-size'] !== undefined ? parseNum(args['tile-size'], '--tile-size') : undefined,
      fov     : args.fov !== undefined ? parseNum(args.fov, '--fov') : undefined,
      isoFov  : args['iso-fov'] !== undefined ? parseNum(args['iso-fov'], '--iso-fov') : undefined,
      margin  : args.margin !== undefined ? parseNum(args.margin, '--margin') : undefined,
      labels  : parseBoolArg(args.labels, true),
      force   : args.force,
    })
    appendMcLog(gameDir, 'mc.studio.render', { ok: r.ok, kind: r.kind, path: r.path, blocksPlaced: r.blocksPlaced, ltTiles: r.ltTiles, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      if (!r.ok) process.exitCode = 1
      return
    }
    if (!r.ok) {
      consola.error(`studio render failed: ${r.err ?? 'unknown error'}`)
      process.exitCode = 1
      return
    }
    out(formatStudioSummary(r as unknown as Record<string, unknown>))
  },
})

const studioClearSub = defineCommand({
  meta: { name: 'clear', description: 'Erase the last built studio stage and its contents' },
  args: {
    force: { type: 'boolean', description: 'Allow modifying non-TEST_ worlds', default: false },
    json : { type: 'boolean', description: 'Output JSON', default: false },
    cwd  : { type: 'string', description: 'Game directory override' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await studioClear({ force: args.force })
    appendMcLog(gameDir, 'mc.studio.clear', { ok: r.ok, cleared: r.cleared, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
      if (!r.ok) process.exitCode = 1
      return
    }
    if (!r.ok) {
      consola.error(`studio clear failed: ${r.err ?? 'unknown error'}`)
      process.exitCode = 1
      return
    }
    out(formatStudioSummary(r as unknown as Record<string, unknown>))
  },
})

const studioCmd = defineCommand({
  meta       : { name: 'studio', description: '3D workbench studio stage and 2x2 multi-view screenshots' },
  subCommands: {
    setup : studioSetupSub,
    shot  : studioShotSub,
    render: studioRenderSub,
    clear : studioClearSub,
  },
})

function parseLtUv(raw?: string): UVRect | undefined {
  if (!raw) return undefined
  const nums = raw.split(',').map(Number)
  if (nums.length !== 4 || nums.some(Number.isNaN)) throw new Error(`Invalid --uv=${raw}`)
  return { u0: nums[0], v0: nums[1], u1: nums[2], v1: nums[3] }
}

function parseLtBox(raw?: string): [number, number, number, number, number, number] | undefined {
  if (!raw) return undefined
  const nums = raw.split(',').map(Number)
  if (nums.length !== 6 || nums.some(Number.isNaN)) throw new Error(`Invalid --box=${raw}`)
  return nums as [number, number, number, number, number, number]
}

const ltDumpSub = defineCommand({
  meta: { name: 'dump', description: 'Dump all valid LittleTiles blocks & multi-layer face sprites to .cache/lt/client_block_faces.json' },
  args: {
    mod : { type: 'string', description: 'Optional modid filter (default all)' },
    out : { type: 'string', description: 'Output JSON path (default .cache/lt/client_block_faces.json)' },
    json: { type: 'boolean', description: 'Output raw JSON' },
    cwd : { type: 'string', description: 'Game directory' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const r = await ltDump({ mod: args.mod, out: args.out })
    appendMcLog(gameDir, 'mc.lt.dump', { ok: r.ok, dumped: r.dumped, skipped: r.skipped, path: r.path, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
    }
    else if (r.ok) {
      out(`LT DUMP OK: ${r.dumped} blocks (skipped ${r.skipped}) -> ${r.path}`)
    }
    else {
      consola.error(`lt dump failed: ${r.err ?? 'unknown error'}`)
    }
    if (!r.ok) process.exitCode = 1
  },
})

const ltPaletteBuildSub = defineCommand({
  meta: { name: 'build', description: 'Build .cache/lt/block_palette_index.json from client_block_faces.json + textures/BloomTech' },
  args: {
    'dump'       : { type: 'string', description: 'Input dump JSON (default .cache/lt/client_block_faces.json)' },
    'out'        : { type: 'string', description: 'Output index JSON (default .cache/lt/block_palette_index.json)' },
    'vanilla-jar': { type: 'string', description: 'Explicit path to Minecraft 1.12.2 client JAR' },
    'json'       : { type: 'boolean', description: 'Output raw JSON summary' },
    'cwd'        : { type: 'string', description: 'Game directory' },
  },
  run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const dumpPath = args.dump ? resolve(gameDir, args.dump) : resolve(gameDir, '.cache/lt/client_block_faces.json')
    const outPath = args.out ? resolve(gameDir, args.out) : resolve(gameDir, '.cache/lt/block_palette_index.json')
    const idx = buildPaletteIndex(gameDir, dumpPath, outPath, { vanillaJar: args['vanilla-jar'] })
    if (args.json) {
      out(JSON.stringify({ ok: true, out: outPath, blockCount: idx.blockCount, bloomBlockCount: idx.bloomBlockCount }, null, 2))
    }
    else {
      out(`Built ${outPath}: ${idx.blockCount} blocks (${idx.bloomBlockCount} BloomTech glowing)`)
    }
  },
})

const ltPaletteQuerySub = defineCommand({
  meta: { name: 'query', description: 'Search LittleTiles-valid blocks by color, face/UV/box sub-region, and BloomTech glow' },
  args: {
    'color'      : { type: 'string', description: 'Target hex color (#RRGGBB)' },
    'face'       : { type: 'string', description: 'Face: north|south|east|west|up|down (default north)' },
    'uv'         : { type: 'string', description: 'UV rect u0,v0,u1,v1' },
    'grid'       : { type: 'string', description: 'LittleTiles grid size for --box (default 32 when --box given)' },
    'box'        : { type: 'string', description: 'LittleTiles box x0,y0,z0,x1,y1,z1' },
    'glowing'    : { type: 'boolean', description: 'Only BloomTech glowing blocks' },
    'animated'   : { type: 'boolean', description: 'Only animated blocks' },
    'full-cube'  : { type: 'boolean', description: 'Only fullCube blocks' },
    'mod'        : { type: 'string', description: 'Filter by modid' },
    'min-bloom'  : { type: 'string', description: 'Minimum bloom coverage (0..1)' },
    'min-light'  : { type: 'string', description: 'Minimum bloom/block light level' },
    'max-stddev' : { type: 'string', description: 'Maximum RGB stdDev' },
    'min-alpha'  : { type: 'string', description: 'Minimum alpha coverage (default 0.05)' },
    'min-l'      : { type: 'string', description: 'Minimum HSL lightness (0..100)' },
    'max-l'      : { type: 'string', description: 'Maximum HSL lightness (0..100)' },
    'limit'      : { type: 'string', description: 'Max results (default 20)' },
    'dump'       : { type: 'string', description: 'Input dump JSON' },
    'index'      : { type: 'string', description: 'Input palette index JSON' },
    'vanilla-jar': { type: 'string', description: 'Explicit path to Minecraft 1.12.2 client JAR' },
    'compact'    : { type: 'boolean', description: 'Compact one-line output: id | hex | bloom' },
    'json'       : { type: 'boolean', description: 'Output raw JSON' },
    'cwd'        : { type: 'string', description: 'Game directory' },
  },
  run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const dumpPath = args.dump ? resolve(gameDir, args.dump) : resolve(gameDir, '.cache/lt/client_block_faces.json')
    const indexPath = args.index ? resolve(gameDir, args.index) : resolve(gameDir, '.cache/lt/block_palette_index.json')
    const hits = queryPalette({
      color     : args.color,
      face      : (args.face as Face | undefined) ?? 'north',
      uv        : parseLtUv(args.uv),
      grid      : args.grid ? Number(args.grid) : (args.box ? 32 : undefined),
      box       : parseLtBox(args.box),
      glowing   : args.glowing,
      animated  : args.animated,
      fullCube  : args['full-cube'],
      mod       : args.mod,
      minBloom  : args['min-bloom'] ? Number(args['min-bloom']) : undefined,
      minLight  : args['min-light'] ? Number(args['min-light']) : undefined,
      maxStddev : args['max-stddev'] ? Number(args['max-stddev']) : undefined,
      minAlpha  : args['min-alpha'] ? Number(args['min-alpha']) : undefined,
      minL      : args['min-l'] ? Number(args['min-l']) : undefined,
      maxL      : args['max-l'] ? Number(args['max-l']) : undefined,
      limit     : args.limit ? Number(args.limit) : 20,
      vanillaJar: args['vanilla-jar'],
    }, gameDir, dumpPath, indexPath)
    if (args.json) {
      out(JSON.stringify(hits, null, 2))
    }
    else if (args.compact) {
      for (const h of hits) {
        const bloom = h.glowing
          ? `L${h.bloomLight} ${Math.round(h.bloomCoverage * 100)}%${h.bloomHex ? ` ${h.bloomHex}` : ''}${h.animated ? ' ANIM' : ''}`
          : h.lightValue > 0
            ? `LIGHT:${h.lightValue}${h.animated ? ' ANIM' : ''}`
            : (h.animated ? 'ANIM' : '-')
        out(`${h.blockId} | ${h.hex} | ${bloom}`)
      }
    }
    else {
      for (const h of hits) {
        const tag = h.glowing
          ? `[BLOOM:${h.bloomSource} L${h.bloomLight} cov=${Math.round(h.bloomCoverage * 100)}% ${h.bloomHex ?? ''}]`
          : h.lightValue > 0 ? `[LIGHT:${h.lightValue}]` : ''
        const anim = h.animated ? ' [ANIM]' : ''
        out(`${h.blockId.padEnd(38)} ${h.hex} dE=${h.dist.toFixed(4)} L=${h.hsl[2].toFixed(1).padStart(5)} sd=${h.stdDev.toFixed(1).padStart(4)} a=${h.alphaCoverage.toFixed(2)} ${tag}${anim} (${h.sprite})`)
      }
    }
  },
})

const ltPaletteInspectSub = defineCommand({
  meta: { name: 'inspect', description: 'Inspect average color, alphaCoverage, and BloomTech overlay for one block/face/UV' },
  args: {
    'block'      : { type: 'positional', required: true, description: 'Block ID (<modid:block[:meta]>)' },
    'face'       : { type: 'string', description: 'Face: north|south|east|west|up|down (default north)' },
    'uv'         : { type: 'string', description: 'UV rect u0,v0,u1,v1' },
    'grid'       : { type: 'string', description: 'LittleTiles grid size for --box (default 32)' },
    'box'        : { type: 'string', description: 'LittleTiles box x0,y0,z0,x1,y1,z1' },
    'dump'       : { type: 'string', description: 'Input dump JSON' },
    'vanilla-jar': { type: 'string', description: 'Explicit path to Minecraft 1.12.2 client JAR' },
    'cwd'        : { type: 'string', description: 'Game directory' },
  },
  run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const dumpPath = args.dump ? resolve(gameDir, args.dump) : resolve(gameDir, '.cache/lt/client_block_faces.json')
    const dump = loadClientBlockDump(dumpPath)
    const entry = dump.blocks.find(b => b.id === args.block)
    if (!entry) throw new Error(`Block "${args.block}" not found in ${dumpPath}`)
    const face = (args.face as Face | undefined) ?? 'north'
    const box = parseLtBox(args.box)
    const grid = args.grid ? Number(args.grid) : 32
    const uv = box ? boxToUV(grid, box, face) : parseLtUv(args.uv) ?? { u0: 0, v0: 0, u1: 1, v1: 1 }
    const atlas = new TextureAtlasIndex(gameDir, { vanillaJar: args['vanilla-jar'] })
    try {
      out(JSON.stringify(atlas.sampleBlockFace(entry, face, uv), null, 2))
    }
    finally {
      atlas.close()
    }
  },
})

const ltPaletteCmd = defineCommand({
  meta       : { name: 'palette', description: 'Build and query LittleTiles block color & BloomTech palettes' },
  subCommands: {
    build  : ltPaletteBuildSub,
    query  : ltPaletteQuerySub,
    inspect: ltPaletteInspectSub,
  },
})

const ltVerifySub = defineCommand({
  meta: { name: 'verify', description: 'Headlessly verify a LittleTiles SNBT file and compute bag-dissolve yields' },
  args: {
    'file'     : { type: 'positional', required: true, description: 'Path to .snbt file' },
    'max-boxes': { type: 'string', description: 'Optional max tile count budget' },
    'snbt'     : { type: 'boolean', description: 'Include canonical SNBT in text output' },
    'json'     : { type: 'boolean', description: 'Output raw JSON' },
    'cwd'      : { type: 'string', description: 'Game directory' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const filePath = resolve(gameDir, args.file)
    const snbtText = readFileSync(filePath, 'utf8').trim()
    const maxBoxes = args['max-boxes'] ? Number(args['max-boxes']) : 0
    const r = await ltVerify(snbtText, { maxBoxes })
    appendMcLog(gameDir, 'mc.lt.verify', { ok: r.ok, file: args.file, tiles: r.tiles, maxPerBlock: r.maxPerBlock, err: r.err })
    if (args.json) {
      out(JSON.stringify(r, null, 2))
    }
    else if (r.err) {
      consola.error(`lt verify failed: ${r.err}`)
    }
    else {
      out(`[LT verify] ${r.ok ? 'OK' : 'WARN'} (density=${r.densityOk} budget=${r.budgetOk} blocks=${r.blocksOk} disjoint=${r.disjointOk} vol<=512=${r.volOk} opaque=${r.opaqueOk})`)
      out(`[LT bag] "${r.name}" grid=${r.grid} tiles=${r.tiles}${(r.slopes ?? 0) > 0 ? ` (slopes=${r.slopes})` : ''} maxPerBlock=${r.maxPerBlock}/${r.maxAllowedDensity} totalVol=${(r.totalVol ?? 0).toFixed(4)} blk`)
      if ((r.slopes ?? 0) > 0) out('  note: sloped LittleTransformableBox dissolves as FULL AABB volume in LittleTiles')
      if (r.blocks && r.blocks.length > 0) {
        out('  blocks:')
        for (const b of r.blocks) {
          const ratio = b.volume >= 1
            ? `1 pc = ${b.volume.toFixed(3)} blk`
            : b.piecesPerBlock !== null
              ? `1 blk = ${b.piecesPerBlock.toFixed(3)} pcs (ceil ${b.ceilPiecesPerBlock})`
              : ''
          const flags = `${b.belowBagMin ? ' [below bag min!]' : ''}${b.overBagMaxStack ? ` [> bag maxStack ${r.bagMaxStack}!]` : ''}`
          out(`    - ${b.id}: vol=${b.volume.toFixed(6)} blk (${b.px16.toFixed(2)} px@16) | ${ratio}${flags}`)
        }
      }
      else {
        out('  blocks: none')
      }
      if (r.dye) {
        out(`  dye (pureCMYKUnit=${r.pureCMYKUnit}): black=${r.dye.black} cyan=${r.dye.cyan} magenta=${r.dye.magenta} yellow=${r.dye.yellow}`)
      }
      else {
        out('  dye: none')
      }
      if (r.invalidBlocks && r.invalidBlocks.length > 0) {
        out(`  invalidBlocks: ${r.invalidBlocks.join(', ')}`)
      }
      if (args.snbt && r.snbt) {
        out(`[LT snbt] ${r.snbt}`)
      }
    }
    if (!r.ok || r.err) process.exitCode = 1
  },
})

const ltBuildSub = defineCommand({
  meta: { name: 'build', description: 'Compile a declarative LittleTiles JSON spec to SNBT, with optional --verify, --render, and --give' },
  args: {
    spec  : { type: 'positional', required: true, description: 'Path to .json LT spec file' },
    out   : { type: 'string', description: 'Output .snbt path (default <specDir>/<specName>.snbt)' },
    name  : { type: 'string', description: 'Override model/item display name' },
    verify: { type: 'boolean', description: 'Run live headless ltverify after building', default: false },
    render: { type: 'string', description: 'Run studio 2x2 render to this PNG path after building' },
    give  : { type: 'boolean', description: 'Give the built littletiles:multitiles item to the player', default: false },
    json  : { type: 'boolean', description: 'Output JSON summary', default: false },
    cwd   : { type: 'string', description: 'Game directory' },
  },
  async run({ args }) {
    const gameDir = findGameDir(args.cwd)
    const specPath = resolve(gameDir, args.spec)
    const outPath = args.out
      ? resolve(gameDir, args.out)
      : resolve(dirname(specPath), `${basename(specPath, extname(specPath))}.snbt`)
    const built = buildFromSpecFile(specPath, { name: args.name, out: outPath })
    const summary: Record<string, unknown> = {
      ok              : true,
      name            : built.name,
      grid            : built.grid,
      out             : outPath,
      totalTiles      : built.totalTiles,
      totalWedges     : built.totalWedges,
      maxTilesPerBlock: built.maxTilesPerBlock,
      min             : built.min,
      size            : built.size,
      materials       : built.materials,
    }
    let failed = false

    if (args.verify) {
      const v = await ltVerify(built.snbt, { maxBoxes: built.spec.checks?.maxTiles ?? 0 })
      summary.verify = v
      appendMcLog(gameDir, 'mc.lt.verify', { ok: v.ok, file: outPath, tiles: v.tiles, maxPerBlock: v.maxPerBlock, err: v.err })
      if (!v.ok || v.err) failed = true
    }

    if (!failed && args.render) {
      const pngPath = resolve(gameDir, args.render)
      const sr = await studioRender({ ltSnbt: built.snbt, out: pngPath })
      summary.render = sr
      appendMcLog(gameDir, 'mc.studio.render', { ok: sr.ok, kind: sr.kind, path: sr.path, ltTiles: sr.ltTiles, err: sr.err })
      if (!sr.ok) failed = true
    }

    if (!failed && args.give) {
      const itemTag = withItemDisplayName(built.snbt, args.name ?? built.name)
      const g = await giveItem({ item: 'littletiles:multitiles', count: 1, meta: 0, nbt: itemTag })
      summary.give = g
      appendMcLog(gameDir, 'mc.give', { item: 'littletiles:multitiles', count: 1, meta: 0, given: g.given, ok: g.ok === true, items: g.items })
      if (g.ok !== true) failed = true
    }

    summary.ok = !failed
    if (args.json) {
      out(JSON.stringify(summary, null, 2))
    }
    else {
      out(`LT BUILD ${failed ? 'FAIL' : 'OK'}: "${built.name}" grid=${built.grid} tiles=${built.totalTiles} wedges=${built.totalWedges} maxPerBlock=${built.maxTilesPerBlock} -> ${outPath}`)
      for (const m of built.materials) {
        out(`  - ${m.key} (${m.blockId}): ${m.totalDissolveVoxels} vox (${m.blocks.toFixed(4)} blk, ${m.tileCount} tiles)`)
      }
      if (args.verify && summary.verify) {
        const v = summary.verify as Awaited<ReturnType<typeof ltVerify>>
        if (v.err) {
          consola.error(`  verify error: ${v.err}`)
        }
        else {
          out(`  verify: ${v.ok ? 'OK' : 'WARN'} (density=${v.densityOk} budget=${v.budgetOk} blocks=${v.blocksOk} disjoint=${v.disjointOk} vol<=512=${v.volOk} opaque=${v.opaqueOk})`)
          if (v.invalidBlocks && v.invalidBlocks.length > 0) {
            out(`  invalidBlocks: ${v.invalidBlocks.join(', ')}`)
          }
          if ((v.overlaps ?? 0) > 0) {
            out(`  overlaps: ${v.overlaps}`)
          }
        }
      }
      if (args.render && summary.render) {
        const sr = summary.render as Awaited<ReturnType<typeof studioRender>>
        if (!sr.ok) consola.error(`  render error: ${sr.err ?? 'unknown error'}`)
        else out(`  render: ${sr.path ?? args.render} (${sr.width ?? '?'}x${sr.height ?? '?'})`)
      }
      if (args.give && summary.give) {
        const g = summary.give as Record<string, unknown>
        if (g.ok !== true) consola.error(`  give error: ${str(g.err, 'unknown error')}`)
        else out(`  give: ${str(g.given)}/${str(g.requested)} -> littletiles:multitiles ("${args.name ?? built.name}")`)
      }
    }
    if (failed) process.exitCode = 1
  },
})

const ltCmd = defineCommand({
  meta       : { name: 'lt', description: 'LittleTiles spec compilation, block dumping, BloomTech/color palette queries, and headless SNBT verification' },
  subCommands: {
    build  : ltBuildSub,
    dump   : ltDumpSub,
    palette: ltPaletteCmd,
    verify : ltVerifySub,
  },
})

export const mcMain = defineCommand({
  meta: {
    name       : 'mc',
    version    : '0.3.0',
    description: 'Control & inspect the live Minecraft client via e2ee-agent',
  },
  subCommands: {
    status: statusCmd,
    join  : joinCmd,
    cmd   : cmdSub,
    nbt   : nbtCmd,
    inv   : invCmd,
    give  : giveCmd,
    take  : takeCmd,
    reset : resetCmd,
    look  : lookCmd,
    click : clickCmd,
    shot  : shotCmd,
    zs    : zsCmd,
    studio: studioCmd,
    lt    : ltCmd,
    perf  : perfCmd,
  },
})

const VALUE_FLAGS = new Set([
  '--cwd',
  '--world',
  '--timeout',
  '--uuid',
  '--type',
  '--radius',
  '--slot',
  '--nbt',
  '--count',
  '--meta',
  '--yaw',
  '--pitch',
  '--face',
  '--hold',
  '--at',
  '--loader',
  '--sample',
  '--size',
  '--origin',
  '--pad',
  '--fov',
  '--iso-fov',
  '--margin',
  '--tile-size',
  '--out',
  '--rcst',
  '--lt',
  '--blocks',
  '--mod',
  '--dump',
  '--index',
  '--vanilla-jar',
  '--color',
  '--uv',
  '--grid',
  '--box',
  '--min-bloom',
  '--min-light',
  '--max-stddev',
  '--min-alpha',
  '--min-l',
  '--max-l',
  '--limit',
  '--max-boxes',
  '--name',
  '--render',
])

const CMD_VALUE_FLAGS = new Set(['--timeout', '--cwd'])
const CMD_BOOL_FLAGS = new Set(['--json', '--wait', '--help', '-h'])

export function preprocessArgv(rawArgv: string[]): string[] {
  const args = [...rawArgv]
  const head: string[] = []
  let idx = 0
  if (idx < args.length && !args[idx].startsWith('-')) {
    head.push(args[idx++])
    if ((head[0] === 'zs' || head[0] === 'studio' || head[0] === 'lt') && idx < args.length && !args[idx].startsWith('-')) {
      head.push(args[idx++])
      if (head[0] === 'lt' && head[1] === 'palette' && idx < args.length && !args[idx].startsWith('-')) {
        head.push(args[idx++])
      }
    }
  }
  const isCmd = head[0] === 'cmd'
  const opts: string[] = []
  const pos: string[] = []
  while (idx < args.length) {
    const cur = args[idx]
    if (cur === '--') {
      pos.push(...args.slice(idx + 1))
      break
    }
    if (isCmd) {
      if (CMD_VALUE_FLAGS.has(cur) && idx + 1 < args.length) {
        opts.push(`${cur}=${args[idx + 1]}`)
        idx += 2
        continue
      }
      if (CMD_BOOL_FLAGS.has(cur) || cur.startsWith('--timeout=') || cur.startsWith('--cwd=')) {
        opts.push(cur)
        idx++
        continue
      }
      pos.push(cur)
      idx++
      continue
    }
    if (VALUE_FLAGS.has(cur) && idx + 1 < args.length) {
      opts.push(`${cur}=${args[idx + 1]}`)
      idx += 2
      continue
    }
    if (cur.startsWith('--') || (cur.startsWith('-') && !/^-\d+(?:\.\d+)?$/.test(cur))) {
      opts.push(cur)
    }
    else {
      pos.push(cur)
    }
    idx++
  }
  return pos.some(p => p.startsWith('-')) ? [...head, ...opts, '--', ...pos] : [...head, ...opts, ...pos]
}

export async function runCli(rawArgv: string[] = process.argv.slice(2)): Promise<void> {
  await runMain(mcMain, { rawArgs: preprocessArgv(rawArgv) })
}

const isEntry = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  }
  catch {
    return false
  }
})()

if (isEntry) {
  runCli().catch((e) => {
    consola.error(errMsg(e))
    process.exitCode = 1
  })
}
