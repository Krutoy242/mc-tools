import { defineConfig } from 'vitest/config'
import { mctoolsAlias } from '../../vitest.shared'

export default defineConfig({
  resolve: { alias: mctoolsAlias },
  esbuild: {
    jsx            : 'automatic',
    jsxImportSource: 'react',
  },
  test: {
    // These tests provision a real pack fixture on disk and probe processes, so a
    // few seconds per case is normal; the default 5s only measures machine load.
    testTimeout: 30_000,
    coverage   : {
      provider: 'v8',
      include : ['src/**/*.{ts,tsx}'],
      exclude : ['src/cli.ts', 'src/index.ts', 'src/**/*.d.ts'],
    },
  },
})
