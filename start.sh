#!/usr/bin/env bash
# Linux / macOS launcher. Exit code 42 = an update was installed, start again.
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Install Node.js 18+ first (https://nodejs.org)"; exit 1; }
while true; do
  node server.js --auto-install --open
  [ $? -eq 42 ] || break
done
