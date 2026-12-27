# e2ee-agent — Forge companion-mod: outside AI drives the client player

Localhost TCP bridge (line-delimited JSON). No second bot, no FML handshake
games, no per-action ZS handlers. Baritone handles navigation, mining, building,
and pathing directly via `/` commands in `pnpm mc cmd`; `e2ee-agent` stays
silent during manual play unless an automation boot signal or socket command arrives.

## Layout

- `src/` — mod sources (Java 8, Forge API only; all `net.minecraft` access
  via `ObfuscationReflectionHelper` + `addScheduledTask`, never static refs —
  this keeps no-Gradle `javac` working against the obfuscated client jar).
- `build.sh` — `bash build.sh [--install]`; needs only `javac` + Prism
  libraries. No Gradle, no MCP checkout.
- `out/` — build output, not committed.
- `PLAN.md` — phased plan.

## Headless operation (unfocused window is the norm)

The control machine usually has another window focused, and vanilla reopens
the pause menu within a tick of every close while `pauseOnLostFocus` (F3+P)
is true — silently eating movement and clicks. Once automation activates
(boot handoff signal or a mutating socket command), the mod enforces
`pauseOnLostFocus=false` and re-asserts it every 100 client ticks
(see `NoPause.java`; `nopause` remains as manual first aid). During manual
play without automation, `NoPause`, `AgentLog`, and `Telemetry` GUI hooks stay
dormant so `pauseOnLostFocus` and logs are untouched. Tests must still
treat `screen` as advisory: check it is `none` right before any
movement/click sequence.

## Dev loop (no hot-swap)

Never copy a fresh jar into `mods/` while the game runs: LaunchWrapper
lazy-loads classes, and a replaced jar reads back 0-byte class data
(`SideTransformer` AIOOBE), which used to kill the socket thread (now
guarded by `catch (Throwable)`). Order: kill → PID-zero → build+install →
start. After any `pnpm mc` world edit, let one autosave (~45 s) pass before
killing, or the edit is lost.

## Test setup (empty pack)

Reduced set, boots in ~40s instead of minutes:

```bash
pnpm reducer restart --only "cleanroom-relauncher" "Fugue" "CraftTweaker2" "ZenUtils" "e2ee-agent" --detach
pnpm reducer ready --wait
```

## Client automation (`pnpm mc`)

All live client automation goes directly through `e2ee-agent` (`pnpm mc ...`) — no ProbeZS ZS bridge is required or installed.

- **Boot world descriptor**: Launcher writes `<gameDir>/e2ee-world.json` defaulting to `TEST_E2EE_FLAT` recreated fresh (`WorldType.FLAT`, `SURVIVAL`, `NORMAL`, `doMobSpawning=false`, commands enabled) unless `--world <name>`, `--no-recreate`, or `--menu` is requested; `ready` requires a live player settled for 2 seconds in-world (`--menu` for main menu).
- **CLI commands**: `pnpm mc status`, `pnpm mc join [world]`, `pnpm mc cmd "<command>"`, `pnpm mc nbt <block|entity|item>`, `pnpm mc inv`, `pnpm mc give`, `pnpm mc take`, `pnpm mc reset [--radius N|--recreate]`, `pnpm mc look <x> <y> <z> [--lock|--unlock]`, `pnpm mc click <left|right> [--at x,y,z] [--hold N] [--sneak]`, `pnpm mc shot`, `pnpm mc zs check|reload`, `pnpm mc studio setup|shot|render|clear`, and `pnpm mc lt dump|palette|verify`.
- **Screenshots**: `state` defaults to `shot: false` so polling stays cheap; run `pnpm mc shot` (or `{ "cmd": "state", "shot": true }` / `{ "cmd": "shot", "temp": true }`) to capture `<gameDir>/.cache/e2ee-agent/screen.png`. When pointing a reduced mod set at an existing full-pack save (`--world`), use a throwaway copy so missing-registry-entries confirmation never strips your main save.

## Protocol (line JSON over 127.0.0.1:6488, one command per connection)

| request | reply |
|---|---|
| `{"cmd":"ping"}` | `{"ok":true}` |
| `{"cmd":"pos"}` | `x,y,z,yaw,pitch,health,screen` |
| `{"cmd":"guibtn","label":"Respawn"}` | clicks first button containing label (death/main-menu driver) |
| `{"cmd":"block","x":..,"y":..,"z":..}` | client-side block id |
| `{"cmd":"fields","class":".."}` | runtime (SRG) field names+types of any class |
| `{"cmd":"rawkey","code":17,"down":true}` | held raw key at LWJGL code level (edge-case binds; hints Baritone on movement keys) |
| `{"cmd":"close"}` | close any open GuiScreen (`closeScreen` + `displayGuiScreen(null)`) |
| `{"cmd":"keybd","code":1,"down":true}` | raw Keyboard-queue event for GUI keys (Esc=1) — what `rawkey` can't reach |
| `{"cmd":"trace"}` | motion + air gap (`dy` 1 = standing) + ground id + head yaw/pitch + own `hover` raycast hit |
| `{"cmd":"methods","class":".."}` | declared method names+params of any class (runtime API probe) |
| `{"cmd":"cursor","x":..,"y":..}` | bot cursor to scaled GUI coords + show (never moves the OS mouse) |
| `{"cmd":"cursordelta","dx":..,"dy":..}` | nudge bot cursor, show |
| `{"cmd":"cursoroff"}` | hide bot cursor |
| `{"cmd":"cursorhover","ticks":10}` | hold vanilla hover at virtual pos (tooltips render for real) |
| `{"cmd":"cursorclick","button":0}` | left/right click at virtual pos via real button events |
| `{"cmd":"cursorstate"}` | virtual pos vs live vanilla Mouse pos + hold depth |
| `{"cmd":"cursorslot"}` | slot the open GuiContainer sees under the Mouse (proves hover landed) |
| `{"cmd":"winv"}` | open container dump: `windowId` + all slots (`null` or `id,n,dmg`) |
| `{"cmd":"shot","temp":true}` | window screenshot: capture PNG into `<gameDir>/.cache/e2ee-agent/screen.png` (or base64 if `temp:false`) |
| `{"cmd":"regdump"}` | `Item.REGISTRY` keys: `count` + sorted `ids` |
| `{"cmd":"stackname","slot":0}` | player-inv slot display name: `id,name,n` |
| `{"cmd":"cmd","text":"/time query daytime","timeoutMs":60000}` | server or Baritone `/` command (`engine: "server" | "baritone"`, `/b` or `/baritone` explicit namespace, captured `output`) |
| `{"cmd":"state","shot":false}` | enriched lock-free snapshot: `version`, `bootId`, `uptimeMs`, `playerReady`, `worldSettleMs`, `lookLocked`, `baritone`, `world`, `player`, `crafttweaker`, `pos`, `screen`, `inv` |
| `{"cmd":"join","world":"TEST_E2EE_FLAT","recreate":true}` | load/switch or recreate world on client thread without JVM restart |
| `{"cmd":"look","x":2,"y":4,"z":0,"lock":true}` | aim gaze via Mouse deltas / headless turn fallback; `"lock":true` tracks target every tick (`lookunlock` clears; hints Baritone when far or active) |
| `{"cmd":"click","button":"right","x":2,"y":4,"z":0,"holdTicks":1,"sneak":false}` | genuine LWJGL click with optional aim, `holdTicks`, and `sneak` (edge-case TileEntities/wrenches/items; hints Baritone on mining/building/out-of-reach) |
| `{"cmd":"nbt","kind":"block|entity|item"}` | inspect server-authoritative SNBT + JSON for blocks, entities, or items |
| `{"cmd":"inv"}` / `"give"` / `"take"` | query inventory or give/take items with compact `items` snapshot logging |
| `{"cmd":"reset","radius":32}` | fast in-place flat arena reset (`recreate:true` for full save wipe + rejoin) |
| `{"cmd":"zscheck"}` | live ZenUtils compile + ASM `CheckClassAdapter` + JVM classloader link + `#modloaded` + `#loader mixin` check |
| `{"cmd":"ltdump","mod":"all","out":".cache/lt/client_block_faces.json"}` | dumps all `LittleAction.isBlockValid` blocks, multi-layer face sprites (including CTM/BLOOM quads), and `IBlockColor` tints on the client thread directly to JSON |
| `{"cmd":"ltverify","snbt":"...","maxBoxes":0}` | headless LittleTiles SNBT check: density, overlaps, `isBlockValid`, survival caps, `<littletiles:container>` bag-dissolve yields, and canonical SNBT |
| `{"cmd":"nopause"}` | disable pause-on-focus-loss (the F3+P flag) for headless tests |

World source order (boot auto-join fires only when one of these exists; `E2EE_MENU=1` stays at the main menu): `<gameDir>/e2ee-world.json` (written fresh before every launch by `@mctools/reducer` and consumed on join) → `E2EE_FORCE_WORLD` env → legacy `e2ee-world.txt`; an explicit socket `join` defaults to `TEST_E2EE_FLAT`.
