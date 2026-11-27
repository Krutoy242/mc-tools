import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it } from 'vitest'
import { appendAutomationLog, reducerAutomationLogPath } from '../src/core/automationLog.js'

describe('automationLog self-trimming JSONL', () => {
  it('appends valid JSONL and trims oldest bytes on a newline boundary when exceeding maxBytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-autolog-'))
    const logPath = reducerAutomationLogPath(dir)

    for (let i = 0; i < 40; i++) {
      appendAutomationLog(
        dir,
        'test_event',
        { seq: i, payload: 'x'.repeat(60) },
        { maxBytes: 1500, trimBytes: 500, checkNow: true }
      )
    }

    const size = statSync(logPath).size
    expect(size).toBeLessThanOrEqual(1500)
    expect(size).toBeGreaterThan(200)

    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/)
    expect(lines.length).toBeGreaterThan(0)
    const parsed = lines.map(l => JSON.parse(l) as { seq: number, event: string })
    expect(parsed[0].seq).toBeGreaterThan(0)
    expect(parsed[parsed.length - 1].seq).toBe(39)
  })
})
