import { fork, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { entryPoint } from '../paths.ts'
import { need } from '../governance/git.ts'
import { acquire } from '../store/lock.ts'
import type { Fields } from '../types.ts'
import { deviceDirectory } from '../store/grants/devices.ts'

import { fenceTerminalSwitch } from '../runtime/terminal/maintenance.ts'
import { protocolVersion } from '../runtime/terminal/protocol.ts'
import { grantVersion } from '../store/grants/repository.ts'
const upstream = 'https://github.com/gtchaos/coding-fleet.git'
const build = /^[a-f0-9]{40}$/
const run = promisify(execFile)
function execute(signal: AbortSignal, cwd: string, command: string, args: string[]) {
  signal.throwIfAborted()
  return run(command, args, {
    signal,
    cwd,
    timeout: 180000,
    killSignal: 'SIGKILL',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}
export async function latestMain(signal: AbortSignal) {
  const { stdout } = await execute(signal, deviceDirectory(), 'git', [
    'ls-remote',
    '--exit-code',
    upstream,
    'refs/heads/main',
  ])
  const head = stdout.split('\t')[0]
  need(build.test(head), 'Invalid upstream revision')
  return head
}
function slot(head: string) {
  need(build.test(head), 'Invalid build')
  return path.join(deviceDirectory(), 'build-' + head)
}
// Read compatibility data without loading any code from the candidate.
export function compatibleTerminals(head: string, launcher?: string) {
  try {
    const file = head === 'launcher' ? launcher : path.join(slot(head), 'package.json')
    if (!file) return false
    const format = JSON.parse(fs.readFileSync(file, 'utf8')).fleetTerminal
    return format?.protocol === protocolVersion && format?.grants === grantVersion
  } catch {
    return false
  }
}

export async function prepare(head: string, signal: AbortSignal) {
  const target = slot(head)
  const tmp = fs.mkdtempSync(path.join(deviceDirectory(), 'candidate-'))
  try {
    await execute(signal, tmp, 'git', ['clone', '--single-branch', '--branch', 'main', '--depth=1', upstream, '.'])
    const { stdout } = await execute(signal, tmp, 'git', ['rev-parse', 'HEAD'])
    need(stdout.trim() === head, 'Main changed')
    await execute(signal, tmp, 'npm', ['ci', '--include=dev', '--ignore-scripts', '--no-audit', '--no-fund'])
    await execute(signal, tmp, 'npm', ['run', 'typecheck'])
    need(fs.statSync(path.join(tmp, 'src/server/managed-child.ts')).isFile(), 'Incompatible build')
    signal.throwIfAborted()
    // Reinstall the checked tree, including ignored native dependencies.
    const backup = tmp + '-old'
    if (fs.existsSync(target)) fs.renameSync(target, backup)
    try {
      fs.renameSync(tmp, target)
    } catch (error) {
      if (fs.existsSync(backup)) fs.renameSync(backup, target)
      throw error
    }
    fs.rmSync(backup, { recursive: true, force: true })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export interface Installation {
  current: string
  previous?: string
  result?: string
}
export interface Manager extends Installation {
  launcher?: string
  relaunch: boolean
  activate: (head: string) => void
}

// The parent never imports the candidate. Only commit the pointer after the new
// gateway has bound its listeners, checked its private route and queried Runtime.
export async function supervise(args: Fields) {
  const dir = deviceDirectory()
  const release = acquire(dir, 'supervisor', false)
  need(release, 'Already supervised')
  const file = path.join(dir, 'installation.json')
  function save(next: Installation) {
    const tmp = file + '.' + randomUUID()
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true })
    fs.renameSync(tmp, file)
  }
  const launcher = path.resolve(path.dirname(entryPoint('./server/managed-child')), '../../package.json')
  let unlock: (() => void) | undefined
  let stopped = false
  let stopChild = () => {}
  function stop() {
    stopped = true
    stopChild()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    let proven: Installation = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { current: 'launcher' }
    let next = proven
    let recovering = false
    let relaunch = false
    while (!stopped) {
      if (!compatibleTerminals(next.current, launcher) || !compatibleTerminals(proven.current, launcher)) {
        try {
          unlock = fenceTerminalSwitch()
        } catch (error) {
          if (next.current === proven.current) throw error
          next = { ...proven, result: 'Build switch blocked by terminal activity.' }
          continue
        }
      }
      const entry =
        next.current === 'launcher'
          ? entryPoint('./server/managed-child')
          : path.join(slot(next.current), 'src/server/managed-child.ts')
      const child = fork(entry, [], { execArgv: [], stdio: 'inherit' })
      stopChild = () => {
        child.kill('SIGTERM')
      }
      let ready = false
      let activation: string | undefined
      const deadline = setTimeout(() => child.kill('SIGKILL'), 45000)
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', resolve)
        child.on('message', (msg: Fields) => {
          if (msg.ready && !ready) {
            clearTimeout(deadline)
            try {
              unlock?.()
              unlock = undefined
              save(next)
              proven = next
              ready = true
            } catch {
              stopChild()
            }
          }
          if (ready && (msg.activate === 'launcher' || build.test(msg.activate))) activation = msg.activate
        })
        child.send({ args, installation: { ...next, launcher }, relaunch })
        relaunch = true
      })
        .catch(() => {
          stopChild()
          return null
        })
        .finally(() => clearTimeout(deadline))
      unlock?.()
      unlock = undefined
      if (stopped) break
      if (!ready && !recovering && (next.current !== proven.current || proven.previous)) {
        recovering = true
        const fallback = next.current !== proven.current ? proven : { current: proven.previous! }
        next = { ...fallback, result: 'Startup failed. Restored previous build.' }
        continue
      }
      need(ready && code === 0, 'Managed gateway stopped unexpectedly')
      if (!activation) break
      recovering = false
      next = { current: activation, previous: proven.current, result: 'Activated ' + activation.slice(0, 12) }
    }
  } finally {
    unlock?.()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    release()
  }
}
