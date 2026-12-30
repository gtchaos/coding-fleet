import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

const stage = 'dist/npm'
rmSync(stage, { recursive: true, force: true })
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.npm.json'], { stdio: 'inherit' })
for (const file of [
  'src/shared/connection/policy.js',
  'src/shared/pairing/invitation.js',
  'src/shared/terminal/policy.js',
  'src/web',
  'src/store/db/ORCA-LICENSE',
  'skills/fleet',
  'install.sh',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'CHANGELOG.md',
]) {
  cpSync(file, stage + '/' + file, { recursive: true })
}
chmodSync(stage + '/bin/fleet.js', 0o755)
const { name, version, license, type, engines, dependencies, fleetTerminal } = JSON.parse(
  readFileSync('package.json', 'utf8'),
)
const manifest = { name, version, license, type, engines, dependencies, fleetTerminal, bin: { fleet: 'bin/fleet.js' } }
writeFileSync(stage + '/package.json', JSON.stringify(manifest, null, 2) + '\n')
// npm installs published shrinkwraps, but ignores package-lock.json in tarballs.
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
for (const dir of Object.keys(lock.packages)) {
  if (lock.packages[dir].dev) delete lock.packages[dir]
}
lock.packages[''] = manifest
writeFileSync(stage + '/npm-shrinkwrap.json', JSON.stringify(lock, null, 2) + '\n')
execFileSync('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', '..'], {
  cwd: stage,
  stdio: 'inherit',
})
const asset = name + '.tgz'
renameSync('dist/' + name + '-' + version + '.tgz', 'dist/' + asset)
// Older shell installers require exactly one line in SHA256SUMS.
const digest = createHash('sha256')
  .update(readFileSync('dist/' + asset))
  .digest('hex')
writeFileSync('dist/' + asset + '.sha256', digest + '  ' + asset + '\n')
