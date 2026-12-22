#!/bin/sh
# Build the same portable payload in the release job and offline tests.
set -eu
version=$(node -p 'require("./package.json").version')
asset="coding-fleet-v$version.tar.gz"
mkdir -p dist
tar -czf "dist/$asset" bin src skills/fleet package.json install.sh LICENSE README.md CHANGELOG.md
cp install.sh dist/
cd dist
node -e 'const fs=require("node:fs"),file=process.argv[1];console.log(require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex")+"  "+file)' "$asset" > SHA256SUMS
