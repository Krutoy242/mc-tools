#!/usr/bin/env bash
# Build e2ee-agent WITHOUT Gradle: plain javac against the Forge universal jar.
# Only Forge API is referenced, so no deobfuscated Minecraft jar is needed.
# Usage: bash build.sh [--install]   (--install copies the jar into the pack mods/)
set -euo pipefail
MODDIR="$(cd "$(dirname "$0")" && pwd)"

find_prism_libs() {
  if [ -n "${PRISM_LIBS:-}" ] && [ -d "$PRISM_LIBS" ]; then
    echo "$PRISM_LIBS"; return
  fi
  local candidates=()
  [ -n "${PRISMLAUNCHER_DATA_DIR:-}" ] && candidates+=("$PRISMLAUNCHER_DATA_DIR/libraries")
  if command -v prismlauncher >/dev/null 2>&1; then
    local pdir
    pdir="$(dirname "$(command -v prismlauncher)")"
    [ -f "$pdir/portable.txt" ] && candidates+=("$pdir/libraries")
  fi
  [ -n "${APPDATA:-}" ] && candidates+=("$APPDATA/PrismLauncher/libraries")
  [ -n "${AppData:-}" ] && candidates+=("$AppData/PrismLauncher/libraries")
  [ -n "${LOCALAPPDATA:-}" ] && candidates+=("$LOCALAPPDATA/PrismLauncher/libraries")
  [ -n "${XDG_DATA_HOME:-}" ] && candidates+=("$XDG_DATA_HOME/PrismLauncher/libraries")
  candidates+=(
    "$HOME/AppData/Roaming/PrismLauncher/libraries"
    "$HOME/.local/share/PrismLauncher/libraries"
  )
  for c in "${candidates[@]}"; do
    if [ -f "$c/net/minecraftforge/forge/1.12.2-14.23.5.2860/forge-1.12.2-14.23.5.2860-universal.jar" ]; then
      echo "$c"; return
    fi
  done
  echo "ERROR: Cannot find PrismLauncher libraries dir. Set PRISM_LIBS or PRISMLAUNCHER_DATA_DIR." >&2
  return 1
}

PL="$(find_prism_libs)"
FORGE_JAR="$PL/net/minecraftforge/forge/1.12.2-14.23.5.2860/forge-1.12.2-14.23.5.2860-universal.jar"
LOG4J_JAR="$PL/org/apache/logging/log4j/log4j-api/2.17.1/log4j-api-2.17.1.jar"
# Gson ships with Minecraft (vanilla lib) — compile against Prism's copy,
# never vendored into our jar; at runtime it resolves from the game classpath.
GSON_JAR="$PL/com/google/code/gson/gson/2.8.0/gson-2.8.0.jar"
OUT="$MODDIR/out"
CLS="$OUT/classes"
JAR="$OUT/e2ee-agent-0.3.0.jar"

rm -rf "$CLS"
mkdir -p "$CLS"
if command -v cygpath >/dev/null 2>&1; then
  CP_W="$(cygpath -w "$FORGE_JAR");$(cygpath -w "$LOG4J_JAR");$(cygpath -w "$GSON_JAR")"
  CLS_W="$(cygpath -w "$CLS")"
else
  CP_W="$FORGE_JAR:$LOG4J_JAR:$GSON_JAR"
  CLS_W="$CLS"
fi
(cd "$MODDIR/src" && javac --release 8 -cp "$CP_W" -d "$CLS_W" $(find . -name '*.java'))
cp "$MODDIR/mcmod.info" "$CLS/mcmod.info"
# NOTE: jar.exe parses absolute /d/... paths as flags — relative output only.
(cd "$CLS" && jar cf ../e2ee-agent-0.3.0.jar .)
echo "BUILT: $JAR ($(wc -c < "$JAR" | tr -d ' ') bytes)"

if [ "${1:-}" = "--install" ]; then
  MODS="${MODS_DIR:-$MODDIR/../../../../mods}"
  TMP="$MODS/.e2ee-agent.jar.tmp.$$"
  cp "$JAR" "$TMP"
  if ! mv -f "$TMP" "$MODS/e2ee-agent.jar" 2>/dev/null; then
    rm -f "$TMP"
    echo "ERROR: $MODS/e2ee-agent.jar is locked (stop the Minecraft client first, then re-run --install)." >&2
    exit 1
  fi
  echo "INSTALLED: $MODS/e2ee-agent.jar"
fi
