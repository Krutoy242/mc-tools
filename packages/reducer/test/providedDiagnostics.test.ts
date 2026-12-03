import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'pathe'
import { afterEach, describe, expect, it } from 'vitest'
import { getConfig } from '../src/config.js'
import { summarizeDiagnostics } from '../src/core/summaries.js'
import { Mod } from '../src/Mod.js'
import { ModStore } from '../src/ModStore.js'

const temps: string[] = []
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('provided suppression and diagnostics split', () => {
  it('suppresses provided CF addon IDs and splits enabled vs disabled missing deps in summarizeDiagnostics', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reducer-provided-'))
    temps.push(dir)
    mkdirSync(join(dir, 'mods'), { recursive: true })
    const packJar = resolve(__dirname, 'fixtures/pack/mods/alpha.jar')
    copyFileSync(packJar, join(dir, 'mods', 'alpha.jar'))
    copyFileSync(packJar, join(dir, 'mods', 'beta.jar.disabled'))

    writeFileSync(join(dir, 'minecraftinstance.json'), JSON.stringify({
      baseModLoader  : { minecraftVersion: '1.12.2', name: 'cleanroom-0.6.13-alpha' },
      installedAddons: [
        {
          addonID      : 1001,
          name         : 'Alpha',
          installedFile: {
            id            : 1,
            fileNameOnDisk: 'alpha.jar',
            fileLength    : 100,
            dependencies  : [
              { addonId: 419286, type: 3 }, // Cleanroom-provided MixinBooter
              { addonId: 272515, type: 3 }, // Pack-provided via reducer.config.yml
            ],
          },
        },
        {
          addonID      : 1002,
          name         : 'Beta',
          installedFile: {
            id            : 2,
            fileNameOnDisk: 'beta.jar',
            fileLength    : 100,
            dependencies  : [
              { addonId: 999999, type: 3 }, // Actually missing on disabled mod
            ],
          },
        },
      ],
    }))
    writeFileSync(join(dir, 'reducer.config.yml'), 'provided: [272515]\n')

    const cfg = await getConfig(dir)
    const store = await ModStore.load(dir, cfg)
    const missingWarnings = store.warnings.filter(w => w.kind === 'noDependencies')
    expect(missingWarnings).toHaveLength(1)
    expect(missingWarnings[0].data?.parent).toBeInstanceOf(Mod)
    expect(missingWarnings[0].data?.parent?.enabled).toBe(false)

    const diag = summarizeDiagnostics(store.warnings)
    expect(diag.join('\n')).toContain('0 (1 disabled)')
  })
})
