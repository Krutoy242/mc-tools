# FastUCP (Cleanroom / JDK 25 `URLClassPath` indexer)

Coremod that swaps `URLClassPath` on `LaunchClassLoader` and `AppClassLoader` via Cleanroom's bundled `net.lenni0451:Reflect:1.6.4` (`Modules.openModule` + `JavaBypass.TRUSTED_LOOKUP`), replacing linear scans over hundreds of JARs with a lazy directory index (plus exact-name indexing for `""`, `"META-INF/"`, and `"META-INF/services/"`, and a backslash fast-path for ZenScript names).

## Build (no Gradle)

```bash
bash mc-tools/packages/fastucp/build.sh --install
```

- `FastUcpPlugin.java` compiles with `--release 8` (bytecode 52) so `cleanroom-relauncher`'s Java 8 pre-boot skips it cleanly.
- `FastUcpInstaller.java` and `FastURLClassPath.java` compile against JDK 25 + Cleanroom libraries.
- Installs to `mods/!!fastucp.jar` (tracked via `!mods/!!fastucp.jar` in root `.gitignore`, enabled in all 4 launch profiles — `dev`, `dev-perf`, `prod`, `prod-perf` — in `reducer.config.yml`).

## Runtime flags

- `-Dfastucp.disable=true` — disable coremod without removing the jar.
- `-Dfastucp.hookApp=false` — hook `LaunchClassLoader` only (skip `AppClassLoader`).
- `-Dfastucp.statsFile=true` — enable detailed diagnostics (`alwaysCheck`, `fallbackReasons`, `uniqueJars`, `duplicateJarLoaders`) written to `logs/fastucp-stats.log`.
