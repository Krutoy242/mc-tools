import type { AgentOptions } from '../client.ts'
import { sendCommand } from '../client.ts'

export interface LtDumpResult {
  ok     : boolean
  err?   : string
  path?  : string
  dumped : number
  skipped: number
  mod?   : string
  perf?  : Record<string, unknown>
}

export interface LtVerifyBlockEntry {
  id                : string
  meta              : number
  volume            : number
  px16              : number
  piecesPerBlock    : number | null
  ceilPiecesPerBlock: number | null
  belowBagMin?      : boolean
  overBagMaxStack?  : boolean
}

export interface LtVerifyDye {
  black       : number
  cyan        : number
  magenta     : number
  yellow      : number
  pureCMYKUnit: number
}

export interface LtVerifyResult {
  ok                : boolean
  err?              : string
  name?             : string
  grid?             : number
  tiles?            : number
  slopes?           : number
  maxPerBlock?      : number
  maxAllowedDensity?: number
  totalVol?         : number
  densityOk?        : boolean
  budgetOk?         : boolean
  blocksOk?         : boolean
  disjointOk?       : boolean
  volOk?            : boolean
  opaqueOk?         : boolean
  overlaps?         : number
  invalidBlocks?    : string[]
  bagSlots?         : number
  bagMaxStack?      : number
  dyeMax?           : number
  pureCMYKUnit?     : number
  blocks?           : LtVerifyBlockEntry[]
  dye?              : LtVerifyDye | null
  snbt?             : string
  perf?             : Record<string, unknown>
}

/**
 * Dump all `LittleAction.isBlockValid` blocks, multi-layer face sprites, and `IBlockColor`
 * tints directly from the live client thread to `<gameDir>/.cache/lt/client_block_faces.json`.
 */
export async function ltDump(
  req: { mod?: string, out?: string } = {},
  opts: AgentOptions = {}
): Promise<LtDumpResult> {
  const r = await sendCommand(
    {
      cmd: 'ltdump',
      ...req.mod ? { mod: req.mod } : {},
      ...req.out ? { out: req.out } : {},
    },
    { ...opts, timeoutMs: opts.timeoutMs ?? 120_000 }
  ) as Record<string, unknown>
  return {
    ok     : r.ok === true,
    err    : typeof r.err === 'string' ? r.err : undefined,
    path   : typeof r.path === 'string' ? r.path : undefined,
    dumped : typeof r.dumped === 'number' ? r.dumped : 0,
    skipped: typeof r.skipped === 'number' ? r.skipped : 0,
    mod    : typeof r.mod === 'string' ? r.mod : undefined,
    perf   : r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
  }
}

/**
 * Headlessly verify a LittleTiles SNBT string against the live LittleTiles runtime:
 * checks density, box budget, `isBlockValid`, overlaps, survival caps (512 blk / alpha=255),
 * exact `<littletiles:container>` bag-dissolve yields, and returns canonical SNBT.
 */
export async function ltVerify(
  snbt: string,
  req: { maxBoxes?: number } = {},
  opts: AgentOptions = {}
): Promise<LtVerifyResult> {
  const r = await sendCommand(
    {
      cmd: 'ltverify',
      snbt,
      ...req.maxBoxes !== undefined ? { maxBoxes: req.maxBoxes } : {},
    },
    { ...opts, timeoutMs: opts.timeoutMs ?? 30_000 }
  ) as Record<string, unknown>
  return {
    ok               : r.ok === true,
    err              : typeof r.err === 'string' ? r.err : undefined,
    name             : typeof r.name === 'string' ? r.name : undefined,
    grid             : typeof r.grid === 'number' ? r.grid : undefined,
    tiles            : typeof r.tiles === 'number' ? r.tiles : undefined,
    slopes           : typeof r.slopes === 'number' ? r.slopes : undefined,
    maxPerBlock      : typeof r.maxPerBlock === 'number' ? r.maxPerBlock : undefined,
    maxAllowedDensity: typeof r.maxAllowedDensity === 'number' ? r.maxAllowedDensity : undefined,
    totalVol         : typeof r.totalVol === 'number' ? r.totalVol : undefined,
    densityOk        : typeof r.densityOk === 'boolean' ? r.densityOk : undefined,
    budgetOk         : typeof r.budgetOk === 'boolean' ? r.budgetOk : undefined,
    blocksOk         : typeof r.blocksOk === 'boolean' ? r.blocksOk : undefined,
    disjointOk       : typeof r.disjointOk === 'boolean' ? r.disjointOk : undefined,
    volOk            : typeof r.volOk === 'boolean' ? r.volOk : undefined,
    opaqueOk         : typeof r.opaqueOk === 'boolean' ? r.opaqueOk : undefined,
    overlaps         : typeof r.overlaps === 'number' ? r.overlaps : undefined,
    invalidBlocks    : Array.isArray(r.invalidBlocks) ? (r.invalidBlocks as string[]) : undefined,
    bagSlots         : typeof r.bagSlots === 'number' ? r.bagSlots : undefined,
    bagMaxStack      : typeof r.bagMaxStack === 'number' ? r.bagMaxStack : undefined,
    dyeMax           : typeof r.dyeMax === 'number' ? r.dyeMax : undefined,
    pureCMYKUnit     : typeof r.pureCMYKUnit === 'number' ? r.pureCMYKUnit : undefined,
    blocks           : Array.isArray(r.blocks) ? (r.blocks as LtVerifyBlockEntry[]) : undefined,
    dye              : r.dye && typeof r.dye === 'object' ? (r.dye as LtVerifyDye) : null,
    snbt             : typeof r.snbt === 'string' ? r.snbt : undefined,
    perf             : r.perf && typeof r.perf === 'object' ? (r.perf as Record<string, unknown>) : undefined,
  }
}
