import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findGameDir, inspectLogs, parseWinProcess, scanCraftTweakerLog, stripMcFormatting } from '../src/status.ts'

const temps: string[] = []
afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-status-'))
  temps.push(dir)
  return dir
}

describe('agent status helpers', () => {
  it('strips Minecraft section formatting codes cleanly', () => {
    expect(stripMcFormatting('§aHello §lWorld§r!')).toBe('Hello World!')
  })

  it('finds game directory containing mods and scripts when called from subdir', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'mods'))
    mkdirSync(join(root, 'scripts'))
    const nested = join(root, 'dev', 'sub')
    mkdirSync(nested, { recursive: true })
    expect(findGameDir(nested).replace(/\\/g, '/')).toBe(root.replace(/\\/g, '/'))
  })

  it('counts CraftTweaker log errors and warnings, supporting byte-offset deltas', () => {
    const root = makeTempDir()
    const initial = '[INFO] Starting\n[WARNING] Old warn\n'
    writeFileSync(join(root, 'crafttweaker.log'), initial, 'utf8')
    const first = scanCraftTweakerLog(root)
    expect(first.exists).toBe(true)
    expect(first.errors).toHaveLength(0)
    expect(first.warningCount).toBe(1)

    const added = '[ERROR] Broken recipe on line 4\n[WARNING] New warn\n'
    writeFileSync(join(root, 'crafttweaker.log'), initial + added, 'utf8')
    const delta = scanCraftTweakerLog(root, first.sizeBytes)
    expect(delta.errors).toEqual(['[ERROR] Broken recipe on line 4'])
    expect(delta.warningCount).toBe(1)
  })

  it('redacts OAuth tokens from Win32 process command lines', () => {
    const p = parseWinProcess({
      ProcessId  : 7,
      CommandLine: 'javaw --accessToken eyJhbGciOi --clientToken "tok en" --accessToken=eyJeq --gameDir D:\\mc\\E2E-E',
    })
    expect(p?.cmd).toContain('--accessToken <redacted>')
    expect(p?.cmd).toContain('--clientToken <redacted>')
    expect(p?.cmd).toContain('--accessToken=<redacted>')
    expect(p?.cmd).not.toContain('eyJhbGciOi')
    expect(p?.cmd).not.toContain('eyJeq')
    expect(p?.cmd).not.toContain('tok en')
  })

  it('reports log freshness against boot timestamp', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'logs'))
    writeFileSync(join(root, 'logs', 'debug.log'), 'boot line\n', 'utf8')
    const freshList = inspectLogs(root, Date.now() - 5000)
    expect(freshList.find(l => l.name === 'debug.log')?.fresh).toBe(true)

    const staleList = inspectLogs(root, Date.now() + 60_000)
    expect(staleList.find(l => l.name === 'debug.log')?.fresh).toBe(false)
  })

  it('rescans crafttweaker.log from 0 if truncated below fromByte', () => {
    const root = makeTempDir()
    writeFileSync(join(root, 'crafttweaker.log'), '[ERROR] after reload truncation\n', 'utf8')
    const truncated = scanCraftTweakerLog(root, 10_000)
    expect(truncated.errors).toEqual(['[ERROR] after reload truncation'])
  })
})
