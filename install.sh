#!/bin/sh
# Djinn Desk installer shim for Mac and Linux. It only finds Python 3.10+ and hands off to
# install.py, which does the work and records every change for uninstall.
# Usage: ./install.sh [--yes] [--git-guard]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
for py in python3.13 python3.12 python3.11 python3.10 python3; do
  if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
    exec "$py" "$here/install.py" install "$@"
  fi
done
echo "Djinn Desk needs Python 3.10 or newer. Nothing was changed." >&2
case "$(uname -s)" in
  Darwin) echo "  Mac: brew install python@3.12   (the built-in python3 is 3.9, too old)" >&2 ;;
  *)      echo "  Linux: install python3 (3.10+) with your package manager, for example: sudo apt install python3" >&2 ;;
esac
exit 1
