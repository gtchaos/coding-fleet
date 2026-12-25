#!/bin/sh
# Build the same portable payload in the release job and offline tests.
set -eu
version=$(node -p 'require("./package.json").version')
asset="coding-fleet-v$version.tar.gz"
mkdir -p dist
# The installer never runs npm. Ship the locked runtime packages, without source maps or development tools.
modules=$(node -e '
const {packages}=require("./package-lock.json")
for (const [dir,locked] of Object.entries(packages)) {
  if (!dir || locked.dev) continue
  if (require("./"+dir+"/package.json").version!==locked.version) throw Error("Run npm ci first: "+dir)
  console.log(dir)
}')
# $modules is a list of package folders, so it is split on purpose.
tar -czf "dist/$asset" --exclude='*.map' $modules bin src skills/fleet package.json install.sh LICENSE README.md CHANGELOG.md
cp install.sh dist/
cd dist
node -e 'const fs=require("node:fs"),file=process.argv[1];console.log(require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex")+"  "+file)' "$asset" > SHA256SUMS
