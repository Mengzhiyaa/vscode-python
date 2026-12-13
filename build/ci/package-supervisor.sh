#!/usr/bin/env bash
# Run from the Python checkout with a separate Supervisor source checkout.
set -euo pipefail

supervisor=${1:?Expected the Supervisor checkout path}
npm run verify:supervisor-api -- "$supervisor"
cd "$supervisor"
target=$(node -p "process.platform + '-' + process.arch")
npm ci --prefer-offline
npm run install:binaries -- --platform "$target" --retry 3
# vsce runs Supervisor's vscode:prepublish build. Keep this package out of
# the Python checkout root, where the smoke runner finds the Python VSIX.
npx --no-install vsce package --no-dependencies --target "$target" --out supervisor.vsix
