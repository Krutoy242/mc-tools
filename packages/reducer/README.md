<h1 align="center">@mctools/reducer</h1>

Partially disable minecraft mods

<!-- persistent_desc any other changes in this file except this block will be overwritten --><!-- /persistent_desc -->

## Usage

1. Install latest NodeJS for [Windows](https://nodejs.org/en/download/current/) or [Unix](https://nodejs.org/en/download/package-manager/)

2. Open console, navigate to your Minecraft directory (one with the mods/ directory or options.txt file)
    ```sh
    > cd C:/Instances/MyModpack
    ```

3. Run:
    ```sh
    > npx @mctools/reducer --help
    ```

### Options

```shell
Partially disable minecraft mods

AGENT LOOP (the common path)
  reducer restart --only "Mod A"           block-reboot with only Mod A (+deps); reports LOAD + SCRIPTS
  reducer restart --detach                 verify JVM startup then return (for parallel work during boot; pair with ready --wait)
  reducer ready --wait                     block until the game is loaded & ready (auto-detects crashes/wedges)

MORE
  reducer                                  open the interactive TUI (for humans)
  reducer restart --full                   reboot with every mod enabled
  reducer restart --full --disable A B     enable all mods except A, B (+dependents)
  reducer restart --disable A B --enable C combine multi-mod modes inline, or pass @mods.txt / @-
  reducer ready                            answer once: is it ready right now? (exit 0/1)
  reducer status [--list] [--json]         liveness + roster / diagnostics / weight
  reducer find [--json] jei thaum 1234     resolve queries → ./mods/<jar> paths
  reducer kill                             kill the running game and sidecar watchdogs
  reducer place-window                     move the game window to the test corner (non-focus-stealing)
  reducer ./conditions.ts                  automated binary search (see below)
  reducer --continue / --new               resume / discard an interrupted session

DEDICATED SERVER (--server works on every verb above)
  reducer restart --server --only "ZenUtils"  boot a server with one mod, from this same pack
  reducer status --server                     build/refresh the server game dir, launch nothing
  reducer ./conditions.ts --server            bisect a server-side bug

The server gets its own game dir (server.dir, default ~server/) with hardlinked
mods and its own session, so a reduced server runs next to a full client.
Configure it under server: in reducer.config.yml.

Readiness requires world+player settled for 2s by default (pass --menu if you specifically want the main menu). Add --dry/-y to log changes as "assumed". (@mctools/reducer v0.1.0)

USAGE @mctools/reducer [OPTIONS] restart|ready|kill|find|status|binary|place-window|restore-patch-check

OPTIONS

  -m, --cwd="./"    Minecraft dir with mods/ and minecraftinstance.json                                   
       -y, --dry    Dry run: change no files/processes; log status as "assumed"                           
    -S, --server    Act on the dedicated server built from this pack                                      
     -f, --force    Binary search: ignore config validation problems / override active parallel agent lock
  -c, --continue    Resume a previously interrupted session                                               
       -n, --new    Discard an interrupted session and start fresh                                        
   -t, --trusted    Binary search: mods kept disabled (known-good)                                        
   -i, --ignored    Binary search: mods kept enabled (untouched)                                          

COMMANDS

              restart    Restart Minecraft; optionally change the mod set first                                                   
                ready    Is the game loaded & ready for commands right now? (world+player by default; --menu for main menu)       
                 kill    Kill the running Minecraft process for this instance                                                     
                 find    Resolve queries to ./mods/<jar> paths                                                                    
               status    Print the non-interactive dashboard (roster, diagnostics, weight)                                        
               binary    Automated binary search via a conditions.{ts,mjs,js} file (also runs as the bare reducer <config> form)
         place-window    Move the game window to the top-right corner of the tallest monitor                                      
  restore-patch-check    Wait for the boot to read the patch-mod flag, then restore it to false (internal)                        

Use @mctools/reducer <command> --help for more information about a command.
```

## Author

* https://github.com/Krutoy242

## Other tools

* [@mctools/errors](https://github.com/Krutoy242/mc-tools/tree/master/packages/errors) - Scan debug.log file to find unknown errors
* [@mctools/format](https://github.com/Krutoy242/mc-tools/tree/master/packages/format) - Format .zs files by using ESLint for typescript
* [@mctools/manifest](https://github.com/Krutoy242/mc-tools/tree/master/packages/manifest) - `manifest.json` generation tool
* [@mctools/reducer](https://github.com/Krutoy242/mc-tools/tree/master/packages/reducer) - Partially disable minecraft mods
* [@mctools/source](https://github.com/Krutoy242/mc-tools/tree/master/packages/source) - Locate, clone or decompile Minecraft mod source code
* [@mctools/tcon](https://github.com/Krutoy242/mc-tools/tree/master/packages/tcon) - Tweaks Tinker Constructs' materials with csv tables
* [@mctools/zsfind](https://github.com/Krutoy242/mc-tools/tree/master/packages/zsfind) - Look up ZenScript class definitions, fields and method signatures from CraftTweaker dumps
* [@mctools/modlist](https://github.com/Krutoy242/mc-tools/tree/master/packages/modlist) - Generate .md file with all mods listed
