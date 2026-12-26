# FastUCP (Cleanroom / JDK 25 `URLClassPath` indexer)

Coremod that swaps `URLClassPath` on `LaunchClassLoader` and `AppClassLoader` via Cleanroom's bundled `net.lenni0451:Reflect:1.6.4` (`Modules.openModule`, `RStream`, `Fields`, `Methods`, and `JavaBypass.TRUSTED_LOOKUP` for the hot `Loader.getResource` handle), replacing linear scans over hundreds of JARs on `getResource`/`findResource` with a lazy unified index (exact keys for root files, `META-INF/*`, and `META-INF/services/*`; trailing-`/` keys for directories).

## Build (no Gradle)

```bash
bash mc-tools/packages/fastucp/build.sh --install
```

- `FastUcpPlugin.java` compiles with `--release 8` (bytecode 52) so `cleanroom-relauncher`'s Java 8 pre-boot skips it cleanly.
- `FastURLClassPath.java` compiles against JDK 25 + Cleanroom libraries.
- Installs to `mods/!!fastucp.jar` (currently git-ignored under `mods/`; opt in locally via `pnpm preset <profile> --with fastucp`).
