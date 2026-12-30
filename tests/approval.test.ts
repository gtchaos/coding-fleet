import test from 'node:test'
import assert from 'node:assert/strict'
import { ownCommand, autoAllow, tokenize, mobileCommand } from '../src/governance/approval.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { cli } from '../src/paths.ts'

const node = process.execPath,
  prefix = node + ' ' + cli
const options = [
  { optionId: 'once', kind: 'allow_once' },
  { optionId: 'always', kind: 'allow_always' },
  { optionId: 'no', kind: 'reject_once' },
]
const ask = (command: string, extra = {}) =>
  ownCommand({ toolCall: { rawInput: { command, ...extra } }, options }, 'demo', '/repo')

test('tokenizer keeps quoted text and refuses shell syntax', () => {
  assert.deepEqual(tokenize(`a 'b; c' "d e" f=1`), ['a', 'b; c', 'd e', 'f=1'])
  for (const line of [
    'a; b',
    'a && b',
    'a | b',
    'a > f',
    'a $(b)',
    'a `b`',
    'a "$HOME"',
    'a "b\\"c"',
    'a\nb',
    'a "b',
    'a ~',
    'a *',
    'a #x',
    'a (b)',
  ])
    assert.equal(tokenize(line), undefined, line)
})

test('own commands from the closed list are allowed once', () => {
  for (const tail of [
    '-f demo status --json',
    '--repo /repo -f demo claim api',
    '-f demo dispatch api --timeout 600',
    `-f demo send api --message 'Run the checks; then report'`,
    '-f demo gates create api --message "Pick one" --option a --option b',
    '-f demo pr checks',
    '-f demo finish api',
    '--run demo audit',
    'discover --models --agent pi',
  ])
    assert.equal(ask(prefix + ' ' + tail), 'once', tail)
  // A plan names the check commands that audit runs, so pinning or amending one needs a person.
  for (const tail of ['-f demo init /tmp/plan.json', '-f demo repair --plan /tmp/plan.json --commit abc --reason fix'])
    assert.equal(ask(prefix + ' ' + tail), undefined, tail)
})

test('authority, publication, other targets and unclear requests go to a human', () => {
  for (const tail of [
    '-f demo approve --commit abc --reason ok',
    '-f demo gates resolve id --message approve',
    '-f demo pr create',
    '-f demo pr allow',
    '-f demo pr follow',
    '-f demo pr pause',
    '-f demo pr open',
    '-f demo pr fix',
    '-f demo resume api --once',
    '-f demo dispatch api --once',
    '-f demo stop api',
    '-f demo recover api',
    '-f demo wake',
    'run "another goal"',
    'update',
    '-f other status',
    '--repo /elsewhere -f demo status',
    '--message send gates resolve id',
    '--key status approve --commit abc --reason ok',
    '--message=send gates resolve id',
    '-f demo send api --message',
    '-f demo status -- approve',
    '-f demo status --json --json',
    '-f demo status --help',
    '-f demo send api --message-file /etc/hostname',
    '-f demo send api --message-file relative.txt',
    '-f demo status --message-file /tmp/x',
    '-f demo status --unknown',
    '-f demo status; rm -rf /',
    '-f demo status && curl x',
    '-f demo status -x',
    '-f demo nonsense',
  ])
    assert.equal(ask(prefix + ' ' + tail), undefined, tail)
  assert.equal(ask('fleet -f demo status'), undefined)
  assert.equal(ask(node + ' /tmp/other.ts -f demo status'), undefined)
  assert.equal(ask('env -u FLEET_ROLE ' + prefix + ' -f demo status'), undefined)
  assert.equal(ask(prefix + ' -f demo status', { commandLine: 'rm -rf /' }), undefined)
  assert.equal(
    ownCommand(
      { toolCall: { rawInput: { command: prefix + ' -f demo status' } }, options: options.slice(1) },
      'demo',
      '/repo',
    ),
    undefined,
  )
  assert.equal(ownCommand({ toolCall: { title: prefix + ' -f demo status' }, options }, 'demo', '/repo'), undefined)
})

test('message text from a file is allowed only from the repository or the temporary directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet approval '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'message.txt'),
    link = path.join(dir, 'link.txt')
  fs.writeFileSync(file, 'Run the checks; then report $STATUS')
  fs.symlinkSync('/etc/hostname', link)
  const send = (p: string) =>
    ownCommand(
      { toolCall: { rawInput: { command: `${prefix} -f demo send api --message-file '${p}'` } }, options },
      'demo',
      '/repo',
    )
  assert.equal(send(file), 'once')
  assert.equal(send(link), undefined)
  assert.equal(send(dir), undefined)
  assert.equal(send(path.join(dir, 'missing')), undefined)
})

test('project commands locate the Run in the parent but only read files in the verified task', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet task '))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const parent = path.join(home, 'project')
  const task = path.join(home, 'task')
  for (const dir of [parent, task]) {
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'file'), 'note')
  }
  fs.symlinkSync(path.join(parent, 'file'), path.join(task, 'link'))
  const send = (file: string, repo = parent, check = () => task) => {
    const command = prefix + " --repo '" + repo + "' -f demo send api --message-file '" + file + "'"
    return ownCommand({ toolCall: { rawInput: { command } }, options }, 'demo', parent, check)
  }
  assert.equal(send(task + '/file'), 'once')
  assert.equal(send(parent + '/file'), undefined)
  assert.equal(send(task + '/link'), undefined)
  assert.equal(send(task + '/file', task), undefined)
  assert.equal(
    send(task + '/file', parent, () => {
      throw Error('Replaced task')
    }),
    undefined,
  )
})

test('the automatic policy allows once unless Fleet runs inside a shell or behind another command', () => {
  const auto = (command?: string, extra = {}) =>
    autoAllow({ toolCall: { rawInput: command === undefined ? extra : { command, ...extra } }, options })
  for (const line of [
    'npm test && echo ok',
    'cd /work/repo-fleet/demo/api && make',
    'git checkout fleet/demo/api',
    'cat .git/fleet-node/demo/state.json | head',
    'fleet inbox --take',
    'fleet send user --message "done; next"',
    prefix + ' -f demo init /tmp/plan.json',
    prefix + ' -f demo approve --commit abc --reason ok',
  ])
    assert.equal(auto(line), 'once', line)
  assert.equal(auto(), 'once')
  assert.equal(autoAllow({ options: [...options, { kind: 'allow_always', optionId: 'once' }] }), undefined)
  assert.equal(autoAllow({ options: [{ kind: 'allow_once', optionId: '' }] }), undefined)
  assert.equal(autoAllow({ toolCall: { title: 'Write file' }, options }), 'once')
  for (const line of [
    'env -u FLEET_ROLE fleet approve --commit abc --reason ok',
    'cd /tmp && fleet gates resolve id --message yes',
    'FLEET_ROLE= fleet approve',
    'sh -c "fleet approve"',
    'node ' + cli + ' approve',
    'env -u FLEET_ROLE node /tmp/bin/fleet.js approve',
    '/usr/local/bin/fleet approve',
    'fleet status; fleet approve',
    'echo $(fleet approve)',
  ])
    assert.equal(auto(line), undefined, line)
  assert.equal(auto('npm test', { commandLine: 'fleet approve' }), undefined)
  assert.equal(autoAllow({ toolCall: { rawInput: { command: 'npm test' } }, options: options.slice(1) }), undefined)
})

test('only unambiguous execution previews can be approved once on a phone', () => {
  const command = 'npm test'
  const request = { toolCall: { kind: 'execute', rawInput: { command } } }
  assert.equal(mobileCommand(request), command)
  assert.equal(mobileCommand({ ...request, localOnly: true }), undefined)
  assert.equal(mobileCommand({ toolCall: { kind: 'edit', rawInput: { command } } }), undefined)
  for (const rawInput of [
    { command, commandLine: 'other' },
    { command, dangerouslyDisableSandbox: true },
    { command, run_in_background: true },
    { command: 'line\nsecond' },
    { command: 'x'.repeat(3001) },
    { command: 'fleet gates resolve' },
    { command: 'node /tmp/bin/fleet.js gates resolve' },
    { command: 'bad\u202eorder' },
  ])
    assert.equal(mobileCommand({ toolCall: { kind: 'execute', rawInput } }), undefined)
})
