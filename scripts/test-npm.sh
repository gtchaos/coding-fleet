#!/bin/sh
# Exercise the actual global command outside the checkout and the user's Fleet profile.
set -eu
archive="$PWD/dist/coding-fleet.tgz"
version=$(node -p 'require("./package.json").version')
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
export HOME="$tmp/home" PATH="$tmp/bin:$PATH"
mkdir -p "$HOME" bin
npm install -g --prefix "$tmp" --ignore-scripts --no-fund --no-audit "$archive"
test "$(command -v fleet)" = "$tmp/bin/fleet"
test -s lib/node_modules/coding-fleet/src/store/db/ORCA-LICENSE
test -s lib/node_modules/coding-fleet/src/remote/web/index.html
test "$(fleet --version)" = "v$version"
test "$(fleet list --json)" = '[]'
fleet notify >/dev/null
if fleet update >update.log 2>&1; then exit 1; fi
grep -q 'npm install -g .*coding-fleet.tgz' update.log
ln -s "$(command -v node)" bin/codex
fleet skills link
test -f "$HOME/.agents/skills/fleet/references/roles.md"
fleet skills remove
test ! -L "$HOME/.agents/skills/fleet"
npm uninstall -g --prefix "$tmp" --ignore-scripts coding-fleet
test ! -L "$tmp/bin/fleet"
