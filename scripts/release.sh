#!/bin/sh
# Build the same portable payload in the release job and offline tests.
set -eu
version=$(node -p 'require("./package.json").version')
asset="coding-fleet-v$version.tar.gz"
mkdir -p dist
# npm normally installs only the local PTY binding. The portable archive
# includes the four locked macOS/Linux builds without running install scripts.
if [ "${1:-}" = --portable ]; then
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  cp package.json package-lock.json "$stage/"
  for os in darwin linux; do
    for cpu in arm64 x64; do
      module=node_modules/@lydell/node-pty-$os-$cpu
      [ ! -d "$module" ] || continue
      (cd "$stage" && npm ci --ignore-scripts --omit=dev --os="$os" --cpu="$cpu" --no-fund --no-audit)
      cp -R "$stage/$module" "$module"
    done
  done
fi
# The installer never runs npm. Ship the locked runtime packages, without source maps or development tools.
modules=$(node -e '
const {packages}=require("./package-lock.json")
for (const [dir,locked] of Object.entries(packages)) {
  if (!dir || locked.dev || (locked.optional && !require("node:fs").existsSync(dir))) continue
  if (require("./"+dir+"/package.json").version!==locked.version) throw Error("Run npm ci first: "+dir)
  console.log(dir)
}')
# $modules is a list of package folders, so it is split on purpose.
tar -czf "dist/$asset" --exclude='*.map' $modules bin src skills/fleet package.json install.sh LICENSE THIRD_PARTY_NOTICES.md README.md CHANGELOG.md
cp install.sh dist/
cd dist
node -e 'const fs=require("node:fs"),file=process.argv[1];console.log(require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex")+"  "+file)' "$asset" > SHA256SUMS
