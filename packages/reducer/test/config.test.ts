import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { getConfig, loadBundledDefaultConfig } from '../src/config.js'

const temps: string[] = []
afterEach(() => {
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true })
  }
})

describe('config loading and schema', () => {
  it('throws an explicit error when the bundled default config file is missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-cfg-missing-'))
    temps.push(dir)
    const nested = join(dir, 'dist')
    mkdirSync(nested, { recursive: true })
    await expect(loadBundledDefaultConfig(nested)).rejects.toThrow(/bundled reducer\.config/i)
  })

  it('falls back to ../src when dist/ lacks reducer.config.yml', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-cfg-fallback-'))
    temps.push(dir)
    const srcDir = join(dir, 'src')
    const distDir = join(dir, 'dist')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(distDir, { recursive: true })
    writeFileSync(join(srcDir, 'reducer.config.yml'), 'provided: [419286]\n', 'utf8')

    const cfg = await loadBundledDefaultConfig(distDir)
    expect(cfg.provided).toEqual([419286])
  })

  it('supports provided list of addon ids and modids in ReducerConfigSchema', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-cfg-provided-'))
    temps.push(dir)
    writeFileSync(join(dir, 'reducer.config.yml'), 'provided:\n  - 419286\n  - mixinbooter\n', 'utf8')
    const cfg = await getConfig(dir)
    expect(cfg.provided).toEqual([419286, 'mixinbooter'])
  })

  it('allows ready.tcpPort: 0 to disable an inherited default port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-cfg-port0-'))
    temps.push(dir)
    writeFileSync(join(dir, 'reducer.config.yml'), 'ready:\n  tcpPort: 0\n', 'utf8')
    const cfg = await getConfig(dir)
    expect(cfg.ready.tcpPort).toBe(0)
  })

  it('tsdown config copies src/reducer.config.yml into dist/', async () => {
    const tsdownPath = resolve(__dirname, '../tsdown.config.ts')
    const raw = await import('node:fs/promises').then(async fs => fs.readFile(tsdownPath, 'utf8'))
    expect(raw).toContain('src/reducer.config.yml')
    expect(existsSync(resolve(__dirname, '../src/reducer.config.yml'))).toBe(true)
  })
})
