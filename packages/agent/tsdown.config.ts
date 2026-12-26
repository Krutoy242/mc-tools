import { defineConfig } from 'tsdown'

export default defineConfig({
  entry : ['src/index.ts', 'src/cli.ts'],
  format: 'esm',
  dts   : true,
  deps  : {
    alwaysBundle: [/@mctools\/utils/],
    neverBundle : ['prismarine-nbt'],
  },
})
