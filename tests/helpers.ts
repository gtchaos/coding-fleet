import { runEntries } from '../src/store/db/runs/run-store.ts'
import { update as updateProfile } from '../src/store/settings.ts'
import type { NewRun, PullRequest, PullRequestFollowUp } from '../src/types.ts'
import { cli } from '../src/paths.ts'
import { edit, read } from '../src/store/store.ts'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync, execFileSync, type SpawnOptionsWithoutStdio } from 'node:child_process'
import assert from 'node:assert/strict'
import headless from '@xterm/headless'

// No test may pop a notification on the developer's desktop. A test of notifications sets its own command.
process.env.FLEET_NOTIFY = 'off'
export const root = fileURLToPath(new URL('../', import.meta.url))
export { cli }

// A Codex app-server fixture confirms the effective policy alongside the thread.
export function codexPolicy(params = 'msg.params') {
  return `cwd:${params}.cwd,approvalPolicy:${params}.approvalPolicy,sandbox:{type:${params}.sandbox==='danger-full-access'?'dangerFullAccess':'workspaceWrite'}`
}
// A busy fake must stay active until the test has actually queued its messages.
export const waitForMail =
  "const timer=setInterval(()=>{if(require('fs').existsSync('sent'))clearInterval(timer)},50);setTimeout(()=>process.exit(3),15000).unref()"
// A real terminal for the dashboard tests. Linux and macOS ship different script(1) commands.
// The macOS one rejects the socket Node gives a child as stdin, so cat turns it into a pipe.
const mac = process.platform === 'darwin'
export const hasTerminal = process.platform === 'linux' || mac
// macOS script(1) drops typed input. An absolute Python 3.9+ path also works
// inside offline fixtures, which deliberately restrict PATH.
const python = mac && process.env.FLEET_TEST_PTY_PYTHON
export const typesKeys = process.platform === 'linux' || !!python
export const pty = (command: string): [string, string[]] =>
  python
    ? [
        python,
        [
          '-c',
          'import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(["/bin/sh","-c",sys.argv[1]])))',
          command,
        ],
      ]
    : mac
      ? // cat would wait for input after the command has ended, and the pipeline with it.
        ['sh', ['-c', 'cat | { script -q /dev/null sh -c "$0"; code=$?; pkill -P $$ -x cat; exit $code; }', command]]
      : ['script', ['-qec', command, '/dev/null']]
export function openTerminal(command: string, options: SpawnOptionsWithoutStdio = {}) {
  const child = spawn(...pty(command), { ...options, detached: mac })
  // On macOS the child is a shell with a pipeline behind it. End the whole group.
  if (mac)
    child.kill = () => {
      try {
        return process.kill(-child.pid!)
      } catch {
        return false
      }
    }
  return child
}
/** Runs a command in a terminal and reads what a person would see. The dashboard redraws only changed rows,
 *  so its raw output cannot say what is on the screen. */
export function openScreen(command: string, cols: number, rows: number, options: SpawnOptionsWithoutStdio = {}) {
  const term = new headless.Terminal({ cols, rows, allowProposedApi: true })
  const child = openTerminal('stty rows ' + rows + ' cols ' + cols + '; ' + command, options)
  let raw = ''
  child.stdout.on('data', (chunk) => {
    raw += chunk
    term.write(chunk)
  })
  child.stdin.on('error', () => {})
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  const text = () =>
    Array.from({ length: rows }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true) ?? '').join('\n')
  return {
    child,
    text,
    raw: () => raw,
    exited,
    cursor: () => ({ row: term.buffer.active.cursorY, col: term.buffer.active.cursorX }),
    type: (keys: string) => {
      child.stdin.write(keys)
    },
    /** Wait until the screen shows the pattern, then return the screen. */
    async see(pattern: string | RegExp, ms = 15000) {
      for (const end = Date.now() + ms; ; ) {
        const now = text()
        if (typeof pattern === 'string' ? now.includes(pattern) : pattern.test(now)) return now
        if (Date.now() > end || child.exitCode !== null) throw Error('Never saw ' + pattern + ' on:\n' + now)
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    },
  }
}
/** Wait for a condition, never for a guess at how long something takes. A busy machine is slower, not wrong,
 *  so every wait shares one generous limit and a failure names what never happened. */
export async function until<T>(
  read: () => T,
  what?: string,
  ok: (value: T) => unknown = Boolean,
  ms = 45000,
): Promise<T> {
  for (const end = Date.now() + ms; ; ) {
    const value = read()
    if (ok(value)) return value
    if (Date.now() > end) throw Error('Never saw ' + (what ?? read))
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
export const native = { tool: 'native', provider: 'openai' }
export const sid = '12345678-1234-1234-1234-123456789abc'
export const task = (id = 'api', agent: Record<string, string> = native) => ({
  id,
  agent,
  goal: 'Implement ' + id,
  paths: [id],
})
const profiles = new WeakSet<object>()
export function testFolder(t: Pick<import('node:test').TestContext, 'after'>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet test '))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }))
  // Direct runtime calls and CLI children share the same isolated Fleet profile.
  const home = process.env.HOME
  if (!profiles.has(t)) {
    profiles.add(t)
    t.after(() => {
      if (home === undefined) delete process.env.HOME
      else process.env.HOME = home
    })
  }
  process.env.HOME = tmp
  const cwd = path.join(tmp, 'repo'),
    bin = path.join(tmp, 'bin')
  for (const dir of [cwd, bin]) fs.mkdirSync(dir)
  // Keep developer-installed agent binaries outside the offline fixtures.
  fs.symlinkSync(process.execPath, path.join(bin, 'node'))
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', PATH: bin + ':/usr/bin:/bin' }
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { env, cwd, encoding: 'utf8', timeout: 30000 })
  const call = (...args: string[]) => {
    const r = invoke(...args, '--json')
    assert.equal(r.status, 0, JSON.stringify(args) + r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  const fail = (...args: string[]) => {
    const r = invoke(...args, '--json')
    assert.ok([1, 2, 3].includes(r.status ?? -1), JSON.stringify(args) + r.stdout + r.stderr)
    return JSON.parse(r.stdout)
  }
  const file = (data: unknown, name = 'data.json') => {
    const f = path.join(tmp, name)
    fs.writeFileSync(f, JSON.stringify(data))
    return f
  }
  const stub = (tool: string, code: string, sandbox = "process.stdout.write('ok');process.exit(0)") => {
    const prelude = tool === 'codex' ? "if(process.argv[2]==='sandbox'){" + sandbox + '}\n' : ''
    fs.writeFileSync(path.join(bin, tool), '#!/usr/bin/env node\n' + prelude + code, { mode: 0o755 })
  }
  return { tmp, bin, cwd, env, git, invoke, call, fail, file, stub }
}

// Standalone load diagnostics also run Git directly in this process.
export function diagnosticRepo(t: Parameters<typeof repo>[0]) {
  // Git can redirect even an explicit working directory into another checkout.
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = os.devNull
  return repo(t)
}

export function repo(t: Pick<import('node:test').TestContext, 'after'>) {
  const folder = testFolder(t)
  const { tmp, cwd, git, call, file } = folder
  function withProfile<T>(fn: () => T) {
    const previous = process.env.HOME!
    process.env.HOME = tmp
    try {
      return fn()
    } finally {
      process.env.HOME = previous
    }
  }
  const commit = (dir: string) => {
    git(dir, 'add', '.')
    git(dir, 'commit', '-qm', 'test')
    return git(dir, 'rev-parse', 'HEAD')
  }
  git(cwd, 'init', '-q', '-b', 'integration')
  git(cwd, 'config', 'user.name', 'Test')
  git(cwd, 'config', 'user.email', 'test@example.invalid')
  fs.writeFileSync(path.join(cwd, 'README'), 'base\n')
  const base = commit(cwd)
  const init = (fields = {}, ...args: string[]) =>
    call(
      'init',
      file({
        name: 'demo',
        base,
        branch: 'integration',
        tasks: [task()],
        checks: { unit: [process.execPath, '-e', 'process.exit(0)'] },
        reviewer: native,
        ...fields,
      }),
      ...args,
    )
  const integrate = (name = 'api', ...args: string[]) => {
    const result = call('finish', name, ...args)
    git(cwd, 'merge', '--ff-only', result.branch)
    return result.commit
  }
  const develop = (name = 'api', content = 'change\n') => {
    const { worktree, brief } = call('claim', name)
    call('bind', name, '--brief', brief.id, '--session', 'host-' + name)
    fs.writeFileSync(path.join(worktree, name), content)
    commit(worktree)
    return integrate(name, '--session', 'host-' + name)
  }
  const review = (head: string, fields = {}) =>
    file({
      brief: call('brief', 'review').id,
      session: 'peer',
      commit: head,
      verdict: 'pass',
      simplicity: { reuse: 'existing API', dependencies: 'none', complexity: 'direct' },
      coverage: 'tested',
      findings: [],
      ...fields,
    })
  const root = fs.realpathSync(cwd)
  const home = path.join(root, '.git/fleet-node')
  const runDir = (name = 'demo') =>
    withProfile(() => {
      const entry = runEntries({ home, root }, name)[0]
      assert.ok(entry, 'Missing Run ' + name)
      return entry[1]
    })
  const history = (name = 'demo'): any => withProfile(() => read(runDir(name)))
  const replaceState = (state: Record<string, unknown>) =>
    withProfile(() =>
      edit(runDir(), (s) => {
        Object.assign(s, JSON.parse(JSON.stringify(state)))
      }),
    )
  return {
    ...folder,
    commit,
    base,
    init,
    integrate,
    develop,
    review,
    history,
    runDir,
    replaceState,
  }
}

export function guardClient(r: ReturnType<typeof repo>) {
  const guard = path.join(r.tmp, 'guard.cjs')
  fs.writeFileSync(
    guard,
    `
 if(process.argv[1]===${JSON.stringify(cli)}){
   require('node:sqlite').DatabaseSync=class { constructor(){ throw Error('Client tried to open SQLite') } }
   const fs=require('node:fs')
   const mkdir=fs.mkdtempSync
   fs.mkdtempSync=(prefix,...args)=>{
     if(String(prefix).includes('.fleet-check-')) throw Error('Client probed Run storage')
     return mkdir(prefix,...args)
   }
   require('node:module').syncBuiltinESMExports()
 }`,
  )
  r.env.NODE_OPTIONS = '--require "' + guard + '"'
}

export function emptyRun(root: string, name: string): NewRun {
  return { root, name, base: '', vendors: [], limit: 0, permissions: 'auto', tasks: [], audits: [], mail: [] }
}
export function readManaged(dir: string) {
  const state = read(dir)
  assert.ok(state.leader, 'Expected a managed leader')
  return { ...state, leader: state.leader }
}
export function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    repo: 'test/project',
    branch: 'integration',
    base: 'main',
    head: 'abc',
    number: 1,
    url: 'https://github.com/test/project/pull/1',
    draft: false,
    state: 'OPEN',
    review: 'none',
    ci: 'none',
    checks: [],
    stale: false,
    updated: new Date().toISOString(),
    ...overrides,
  }
}
export function followPR({ repo, branch, base, head, number, url }: PullRequest): PullRequestFollowUp {
  return { repo, branch, base, head, number, url, audit: 'a1', startRepairs: 0, phase: 'review', rounds: [] }
}

export function workersPolicy() {
  updateProfile((profile) => {
    profile.workMode = 'workers'
    profile.chatPermissions = 'auto'
  })
  return { mode: 'workers' as const, permissions: 'auto' as const, vendors: [] }
}
