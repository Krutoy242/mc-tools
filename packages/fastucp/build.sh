#!/usr/bin/env bash
# Build fastucp coremod WITHOUT Gradle: plain javac (JDK 25) against Cleanroom libraries.
# Usage: bash build.sh [--install]   (--install copies the jar into mods/!!fastucp.jar)
set -euo pipefail
MODDIR="$(cd "$(dirname "$0")" && pwd)"

find_cleanroom_root() {
  if [ -n "${CLEANROOM_HOME:-}" ] && [ -d "$CLEANROOM_HOME/relauncher/libraries" ]; then
    echo "$CLEANROOM_HOME"; return
  fi
  for c in "$HOME/.cleanroom" "$USERPROFILE/.cleanroom" "/c/Users/${USERNAME:-}/"'.cleanroom'; do
    if [ -n "$c" ] && [ -d "$c/relauncher/libraries" ]; then
      echo "$c"; return
    fi
  done
  echo "ERROR: Cannot find ~/.cleanroom/relauncher/libraries. Set CLEANROOM_HOME." >&2
  return 1
}

find_java_bin() {
  local cr="$1"
  local found
  found="$(find "$cr/java" -maxdepth 4 -type f \( -name javac -o -name javac.exe \) 2>/dev/null | grep -i "zulu25" | head -n 1 || true)"
  if [ -n "$found" ]; then
    dirname "$found"; return
  fi
  if [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
    echo "$JAVA_HOME/bin"; return
  fi
  if command -v javac >/dev/null 2>&1; then
    dirname "$(command -v javac)"; return
  fi
  echo "ERROR: Cannot find JDK 25 javac." >&2
  return 1
}

CR="$(find_cleanroom_root)"
LIBS="$CR/relauncher/libraries"
JBIN="$(find_java_bin "$CR")"
JAVAC="$JBIN/javac"
JAR_TOOL="$JBIN/jar"

CLEANROOM_JAR="$LIBS/com/cleanroommc/cleanroom/0.6.13-alpha/cleanroom-0.6.13-alpha.jar"
FOUNDATION_JAR="$LIBS/top/outlands/foundation/0.19.11/foundation-0.19.11.jar"
REFLECT_JAR="$LIBS/net/lenni0451/Reflect/1.6.4/Reflect-1.6.4.jar"
UNCHECKED_JAR="$LIBS/net/lenni0451/commons/unchecked/1.9.2/unchecked-1.9.2.jar"
LOG4J_JAR="$LIBS/org/apache/logging/log4j/log4j-api/2.26.0/log4j-api-2.26.0.jar"

OUT="$MODDIR/out"
CLS="$OUT/classes"
JAR_OUT="$OUT/fastucp-0.1.0.jar"

rm -rf "$CLS"
mkdir -p "$CLS"

to_win() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -w "$1"
  else
    echo "$1"
  fi
}

SEP=":"
if command -v cygpath >/dev/null 2>&1; then
  SEP=";"
fi

CP_W="$(to_win "$CLEANROOM_JAR")${SEP}$(to_win "$FOUNDATION_JAR")${SEP}$(to_win "$REFLECT_JAR")${SEP}$(to_win "$UNCHECKED_JAR")${SEP}$(to_win "$LOG4J_JAR")"
CLS_W="$(to_win "$CLS")"

# Compile FastUcpPlugin.java with --release 8 (ct.sym API check + bytecode 52) so
# cleanroom-relauncher's Java 8 pre-boot can load it cleanly with zero JDK 25 API leaks.
"$JAVAC" \
  --release 8 \
  -Xlint:all,-options,-removal,-deprecation,-rawtypes,-unchecked,-path \
  -cp "$CP_W" \
  -d "$CLS_W" \
  "$(to_win "$MODDIR/src/com/e2ee/fastucp/FastUcpPlugin.java")"

# Compile JDK 25 URLClassPath hook classes against Cleanroom/Foundation + jdk.internal.loader.
"$JAVAC" \
  --add-exports java.base/jdk.internal.loader=ALL-UNNAMED \
  -Xlint:all,-removal,-deprecation,-rawtypes,-unchecked,-path \
  -cp "$CP_W${SEP}$CLS_W" \
  -d "$CLS_W" \
  "$(to_win "$MODDIR/src/com/e2ee/fastucp/FastUcpInstaller.java")" \
  "$(to_win "$MODDIR/src/com/e2ee/fastucp/FastURLClassPath.java")"

cp "$MODDIR/mcmod.info" "$CLS/mcmod.info"

# NOTE: jar.exe parses absolute /d/... paths as flags — relative output only.
(cd "$CLS" && "$JAR_TOOL" cfm "../fastucp-0.1.0.jar" "$(to_win "$MODDIR/MANIFEST.MF")" .)
echo "BUILT: $JAR_OUT ($(wc -c < "$JAR_OUT" | tr -d ' ') bytes)"

if [ "${1:-}" = "--install" ]; then
  MODS="${MODS_DIR:-$MODDIR/../../../mods}"
  TARGET="$MODS/!!fastucp.jar"
  TMP="$MODS/.!!fastucp.jar.tmp.$$"
  cp "$JAR_OUT" "$TMP"
  if ! mv -f "$TMP" "$TARGET" 2>/dev/null; then
    rm -f "$TMP"
    echo "ERROR: $TARGET is locked (stop the Minecraft client first, then re-run --install)." >&2
    exit 1
  fi
  echo "INSTALLED: $TARGET"
fi
