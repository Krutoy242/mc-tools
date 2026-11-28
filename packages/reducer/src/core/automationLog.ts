import { Buffer } from 'node:buffer'
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import process from 'node:process'
import { dirname, join } from 'pathe'

export const DEFAULT_MAX_LOG_BYTES = 100 * 1024 * 1024
export const DEFAULT_TRIM_LOG_BYTES = 25 * 1024 * 1024
const CHECK_EVERY = 50

let writesSinceCheck = 0

export interface AutomationLogOptions {
  maxBytes? : number
  trimBytes?: number
  checkNow? : boolean
}

export function reducerAutomationLogPath(gameDir: string): string {
  return join(gameDir, 'logs', 'reducer-agent.jsonl')
}

/**
 * Append one automation event to `<gameDir>/logs/reducer-agent.jsonl`.
 * Never mirrors `debug.log`; logs only automation actions, readiness verdicts,
 * command dispatches, and lease warnings. Self-trims the oldest ~25 MB once the
 * file exceeds 100 MB (checked on first write per process and every 50 writes).
 */
export function appendAutomationLog(
  gameDir: string,
  event  : string,
  fields : Record<string, unknown> = {},
  opts   : AutomationLogOptions = {}
): void {
  try {
    const filePath = reducerAutomationLogPath(gameDir)
    mkdirSync(dirname(filePath), { recursive: true })
    const entry = {
      ts: new Date().toISOString(),
      event,
      ...fields,
    }
    appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf8')
    const shouldCheck = opts.checkNow || writesSinceCheck === 0 || (writesSinceCheck % CHECK_EVERY === 0)
    writesSinceCheck++
    if (shouldCheck) {
      trimAutomationLogIfOversized(
        filePath,
        opts.maxBytes ?? DEFAULT_MAX_LOG_BYTES,
        opts.trimBytes ?? DEFAULT_TRIM_LOG_BYTES
      )
    }
  }
  catch {
    // Automation logging must never break CLI commands.
  }
}

/**
 * If `filePath` exceeds `maxBytes`, drop at least `trimBytes` from the head,
 * advancing to the next `\n` so every surviving JSONL line remains intact.
 */
export function trimAutomationLogIfOversized(
  filePath : string,
  maxBytes : number = DEFAULT_MAX_LOG_BYTES,
  trimBytes: number = DEFAULT_TRIM_LOG_BYTES
): boolean {
  let size = 0
  try {
    size = statSync(filePath).size
  }
  catch {
    return false
  }
  if (size <= maxBytes) return false

  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  let fd: number | undefined
  let outFd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const actualSize = fstatSync(fd).size
    if (actualSize <= maxBytes) return false

    const offset = Math.min(trimBytes, actualSize)
    const scanBuf = Buffer.alloc(64 * 1024)
    let cutAt = actualSize
    let cursor = offset
    while (cursor < actualSize) {
      const n = readSync(fd, scanBuf, 0, scanBuf.length, cursor)
      if (n <= 0) break
      const nl = scanBuf.subarray(0, n).indexOf(0x0A)
      if (nl >= 0) {
        cutAt = cursor + nl + 1
        break
      }
      cursor += n
    }

    if (cutAt >= actualSize) {
      writeFileSync(tmpPath, '')
    }
    else {
      outFd = openSync(tmpPath, 'w')
      const copyBuf = Buffer.alloc(64 * 1024)
      let pos = cutAt
      while (pos < actualSize) {
        const n = readSync(fd, copyBuf, 0, copyBuf.length, pos)
        if (n <= 0) break
        let written = 0
        while (written < n) {
          written += writeSync(outFd, copyBuf, written, n - written)
        }
        pos += n
      }
    }
    closeSync(fd)
    fd = undefined
    if (outFd !== undefined) {
      closeSync(outFd)
      outFd = undefined
    }
    try {
      renameSync(tmpPath, filePath)
    }
    catch {
      // Windows denies atomic replace if another process holds a read handle
      // without FILE_SHARE_DELETE; copy truncated content in place instead.
      const trimmed = readFileSync(tmpPath)
      writeFileSync(filePath, trimmed)
    }
    return true
  }
  finally {
    if (fd !== undefined) closeSync(fd)
    if (outFd !== undefined) closeSync(outFd)
    try {
      rmSync(tmpPath, { force: true })
    }
    catch { /* ignore */ }
  }
}
