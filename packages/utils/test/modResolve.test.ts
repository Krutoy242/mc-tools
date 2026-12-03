import { describe, expect, it } from 'vitest'
import { matchAddons, resolveAddon } from '../src/mods/resolve.js'

const ADDONS = [
  { addonID: 1, name: 'Thaumcraft', fileNameOnDisk: 'Thaumcraft-1.12.2-6.1.jar', modids: ['thaumcraft'] },
  { addonID: 2, name: 'Thaumic Augmentation', fileNameOnDisk: 'ThaumicAugmentation-2.1.jar', modids: ['thaumicaugmentation'] },
  { addonID: 3, name: 'Thaumic Energistics', fileNameOnDisk: 'thaumicenergistics-2.2.jar', modids: ['thaumicenergistics'] },
  { addonID: 4, name: 'Had Enough Items', fileNameOnDisk: 'HadEnoughItems-4.38.jar', modids: ['jei'] },
  { addonID: 5, name: 'JEIExporter', fileNameOnDisk: 'JEIExporter-1.14.jar', modids: ['jeiexporter'] },
]

describe('mod-resolve', () => {
  it('matches exact Forge modid via modid-exact', () => {
    const matches = matchAddons(ADDONS, 'jei')
    expect(matches[0].reason).toBe('modid-exact')
    expect(resolveAddon(ADDONS, 'jei')).toEqual({ kind: 'ok', addon: ADDONS[3] })
  })

  it('flags multi-candidate pure substring queries as ambiguous instead of picking shortest', () => {
    const res = resolveAddon(ADDONS, 'thaum')
    expect(res.kind).toBe('ambiguous')
    if (res.kind === 'ambiguous') {
      expect(res.candidates.length).toBeGreaterThanOrEqual(2)
    }
  })

  it('allows single-candidate substring query when unambiguous', () => {
    const res = resolveAddon(ADDONS, 'augment')
    expect(res).toEqual({ kind: 'ok', addon: ADDONS[1] })
  })
})
