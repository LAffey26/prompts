#!/bin/bash
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if command -v node >/dev/null 2>&1; then
  node "$SCRIPT_DIR/patcher.mjs" "$@"
elif [ -x "/Applications/LearnHarness.app/Contents/MacOS/LearnHarness" ]; then
  ELECTRON_RUN_AS_NODE=1 "/Applications/LearnHarness.app/Contents/MacOS/LearnHarness" "$SCRIPT_DIR/patcher.mjs" "$@"
elif [ -x "$HOME/Applications/LearnHarness.app/Contents/MacOS/LearnHarness" ]; then
  ELECTRON_RUN_AS_NODE=1 "$HOME/Applications/LearnHarness.app/Contents/MacOS/LearnHarness" "$SCRIPT_DIR/patcher.mjs" "$@"
else
  echo "[ERROR] Neither Node.js nor LearnHarness.app was found."
  exit 1
fi

if [ "$#" -eq 0 ]; then
  echo ""
  read -r -p "Press Enter to close..."
fi
