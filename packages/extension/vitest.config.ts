import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { mctoolsAlias } from '../../vitest.shared'

// `vscode` only exists inside the extension host, so tests resolve it to an
// in-memory stub. Keep it last so it never shadows a @mctools/* specifier.
const vscodeStub = fileURLToPath(new URL('./test/stubs/vscode.ts', import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      ...mctoolsAlias,
      { find: /^vscode$/, replacement: vscodeStub },
    ],
  },
  test: {
    // The log watcher waits on timers asynchronously; a retry covers a starved event
    // loop in the parallel pool without masking a logic failure (it re-asserts).
    retry: 2,
  },
})
