import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { root, repo } from './helpers.ts'

function fixture(t: import('node:test').TestContext) {
  const r = repo(t)
  const home = r.tmp,
    dist = path.join(r.cwd, 'dist'),
    bin = path.join(r.bin, 'fleet')
  const env = { ...r.env, FLEET_BIN_DIR: r.bin, DIST: dist }
  const current = path.join(home, '.coding-fleet/current')
  const skill = path.join(home, '.gemini/config/skills/fleet')
  for (const file of [
    'bin',
    'src',
    'skills',
    'scripts',
    'install.sh',
    'README.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'CHANGELOG.md',
    'package.json',
    'package-lock.json',
    'node_modules',
  ])
    fs.cpSync(path.join(root, file), path.join(r.cwd, file), { recursive: true })
  function build(version: string) {
    r.file({ ...JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')), version })
    fs.copyFileSync(path.join(home, 'data.json'), path.join(r.cwd, 'package.json'))
    execFileSync('sh', ['scripts/release.sh'], { cwd: r.cwd, env })
    return path.join(dist, 'coding-fleet-v' + version + '.tar.gz')
  }
  r.stub('agy', 'process.exit(99)')
  r.stub(
    'curl',
    `
    const fs=require('fs'),a=process.argv,url=a.at(-1)
    const base='https://github.com/gtchaos/coding-fleet/releases/'
    const file=url.split('/').at(-1)
    const tag=file.slice('coding-fleet-'.length,-'.tar.gz'.length)
    if(url!==base+(file==='SHA256SUMS'?'latest/download/':'download/'+tag+'/')+file)process.exit(2)
    fs.copyFileSync(process.env.DIST+'/'+file,a[a.indexOf('-o')+1])
  `,
  )
  const install = (environment: NodeJS.ProcessEnv = env) =>
    spawnSync('sh', [], {
      input: fs.readFileSync(path.join(dist, 'install.sh')),
      cwd: home,
      env: environment,
      encoding: 'utf8',
    })
  const run = (arg: string) => spawnSync(bin, [arg], { cwd: home, env, encoding: 'utf8' })
  return { build, install, run, bin, current, skill, dist, home, env }
}

test('released CLI and skills switch together, same version is a no-op', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  // A first install needs only the shell, Node, curl and tar (plus tar's gzip helper).
  const tools = path.dirname(f.bin)
  for (const tool of ['sh', 'tar', 'gzip'])
    fs.symlinkSync(
      execFileSync('sh', ['-c', 'command -v ' + tool], { env: f.env, encoding: 'utf8' }).trim(),
      path.join(tools, tool),
    )
  const fresh = f.install({ ...f.env, PATH: tools })
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.0')
  assert.match(f.run('--help').stdout, /update/)
  assert.ok(fs.existsSync(path.join(f.skill, 'references/roles.md')))
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'src/store/db/ORCA-LICENSE']) {
    assert.equal(fs.readFileSync(path.join(f.current, file), 'utf8'), fs.readFileSync(path.join(root, file), 'utf8'))
  }
  assert.match(f.run('update').stdout, /Already current/)
  // The installer never runs npm, so the archive carries what the TUI imports and nothing used only for development.
  const load = spawnSync(
    process.execPath,
    ['-e', 'import(' + JSON.stringify(path.join(f.current, 'src/tui/dashboard.ts')) + ')'],
    { cwd: f.home, env: f.env, encoding: 'utf8' },
  )
  assert.equal(load.status, 0, load.stderr)
  assert.ok(!fs.existsSync(path.join(f.current, 'node_modules/typescript')))
  f.build('0.2.1')
  const update = f.run('update')
  assert.equal(update.status, 0, update.stderr)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.1')
  assert.ok(fs.realpathSync(f.skill).includes('/releases/v0.2.1/'))
  assert.ok(fs.existsSync(path.join(f.home, '.coding-fleet/releases/v0.2.0/bin/fleet.ts')))
})

test('failed download, checksum mismatch, malformed release and downgrade keep active CLI', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  assert.equal(f.install().status, 0)
  const old = fs.readlinkSync(f.current)
  const asset = f.build('0.2.1')
  fs.appendFileSync(asset, 'broken')
  assert.match(f.run('update').stderr, /checksum mismatch/)
  fs.unlinkSync(asset)
  assert.notEqual(f.run('update').status, 0)
  fs.writeFileSync(path.join(f.dist, 'SHA256SUMS'), 'bad')
  assert.match(f.run('update').stderr, /Invalid release/)
  f.build('0.1.9')
  assert.match(f.run('update').stderr, /downgrade/)
  assert.equal(fs.readlinkSync(f.current), old)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.0')
})

test('fresh installer protects command, checkout and host skill conflicts', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  fs.writeFileSync(f.bin, 'mine')
  assert.notEqual(f.install().status, 0)
  assert.equal(fs.readFileSync(f.bin, 'utf8'), 'mine')
  fs.unlinkSync(f.bin)
  fs.mkdirSync(f.skill, { recursive: true })
  assert.match(f.install().stderr, /existing files preserved/)
  assert.ok(!fs.lstatSync(f.skill).isSymbolicLink())
  fs.unlinkSync(f.bin)
  assert.match(f.install().stderr, /Existing installation/)
})

test('agent skill links are announced, can be declined at install and removed later, and the choice outlives updates', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  assert.match(f.install({ ...f.env, FLEET_SKILLS: 'maybe' }).stderr, /FLEET_SKILLS must be link or skip/)
  const fresh = f.install({ ...f.env, FLEET_SKILLS: 'skip' })
  assert.equal(fresh.status, 0, fresh.stderr)
  assert.match(fresh.stdout, /Agent skill not linked\. Add it with fleet skills link\./)
  const linked = () => !!fs.lstatSync(f.skill, { throwIfNoEntry: false })
  assert.equal(linked(), false)
  assert.match(f.run('update').stdout, /Already current/)
  assert.equal(linked(), false)
  // Asking for the links says which agents got one and how to undo it.
  const skills = (action: string) => spawnSync(f.bin, ['skills', action], { cwd: f.home, env: f.env, encoding: 'utf8' })
  assert.match(skills('link').stdout, /Fleet skill linked for agy\. Remove it with fleet skills remove\./)
  assert.ok(fs.existsSync(path.join(f.skill, 'SKILL.md')))
  assert.match(skills('remove').stdout, /Fleet skill removed for agy\./)
  assert.equal(linked(), false)
  f.build('0.2.1')
  assert.equal(f.run('update').status, 0)
  assert.equal(linked(), false)
  // Files a person put there are not Fleet's to remove, and an agent cannot change the choice.
  fs.mkdirSync(f.skill, { recursive: true })
  assert.match(skills('remove').stdout, /No Fleet skill links found\./)
  assert.ok(fs.statSync(f.skill).isDirectory())
  assert.match(
    spawnSync(f.bin, ['skills', 'link'], { cwd: f.home, env: { ...f.env, FLEET_ROLE: 'leader' }, encoding: 'utf8' })
      .stderr,
    /Only a user/,
  )
  assert.match(
    spawnSync(f.bin, ['skills'], { cwd: f.home, env: f.env, encoding: 'utf8' }).stderr,
    /Use fleet skills link or fleet skills remove/,
  )
})

test('recover a dead installer, preserve orphan and refuse a live lock', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  assert.equal(f.install().status, 0)
  fs.unlinkSync(f.skill)
  assert.equal(f.run('update').status, 0)
  assert.ok(fs.existsSync(f.skill))
  f.build('0.2.1')
  const root = path.dirname(f.current),
    lock = path.join(root, '.install-lock')
  fs.mkdirSync(lock)
  fs.writeFileSync(path.join(lock, String(process.pid)), '')
  assert.match(f.run('update').stderr, /in progress/)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.0')
  fs.renameSync(path.join(lock, String(process.pid)), path.join(lock, '2147483647'))
  const releases = path.join(root, 'releases')
  fs.mkdirSync(path.join(releases, 'v0.2.1'))
  fs.writeFileSync(path.join(releases, 'v0.2.1', 'partial'), 'keep')
  const retry = f.run('update')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.1')
  const orphan = fs.readdirSync(releases).find((x) => x.startsWith('.orphan-'))!
  assert.ok(fs.existsSync(path.join(releases, orphan, 'v0.2.1', 'partial')))
})

test('a marked interrupted first install can resume without replacing unrelated files', (t) => {
  const f = fixture(t)
  f.build('0.2.0')
  const root = path.dirname(f.current)
  fs.mkdirSync(root)
  fs.symlinkSync(f.bin, path.join(root, '.installing'))
  fs.symlinkSync(path.join(f.current, 'bin/fleet.ts'), f.bin)
  const retry = f.install()
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(f.run('--version').stdout.trim(), 'v0.2.0')
  assert.equal(fs.lstatSync(path.join(root, '.installing'), { throwIfNoEntry: false }), undefined)
})
