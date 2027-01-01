/** One local writer per native session, across Runs and checkouts. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { adapters } from '../../agents/adapters.ts'
import type { Run, Route, Tool } from '../../types.ts'
import { alive, discover, nativeSession } from '../../agents/agents.ts'
import { need } from '../../governance/git.ts'
import { writers, loadWriter, saveWriter, type PaneIdentity } from './owners.ts'
import { edit, locked, receipt } from '../../store/store.ts'

export class SessionBusy extends Error {
  local: boolean
  constructor(local: boolean) {
    super('Session already controlled by Fleet. Return to the original window or close its native session first.')
    this.local = local
  }
}

export function sessionStorage(tool: string, env = process.env) {
  const home = fs.realpathSync(os.homedir())
  const root = adapters[tool as Tool]?.session?.storage?.(home, env) ?? home
  return fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root)
}

// Whether a command line resumes the session, by the resume words its adapter declares. A flag names the
// session in its own value. A subcommand names it in its first argument, after its options. `ps` loses the
// quoting, so the words of a prompt look like arguments, and one that reads as a resume is taken for one.
function resumes(args: string[], words: string[], id: string) {
  return args.some((arg, at) => {
    if (words.some((word) => arg === word + '=' + id)) return true
    if (!words.includes(arg)) return false
    if (arg.startsWith('-')) return args[at + 1] === id
    for (let i = at + 1; i < args.length; i++) {
      if (args[i] === id) return true
      // Neither an option nor an option's value: the first argument, and it is something else.
      if (!args[i].startsWith('-') && !args[i - 1].startsWith('-')) return false
    }
    return false
  })
}

// External CLIs need not honor Fleet locks, so this is a best effort: running CLIs that resume the session,
// and optional native activity reports. A session a CLI switches to from inside its own interface cannot be
// seen. The command line is never logged.
function checkExternal(agent: Route, root: string, id: string, env = process.env) {
  const { tool } = agent,
    session = nativeSession(tool, agent.transport)
  if (!session) return
  const conflict = 'Session active outside Fleet. Close the other session before resuming.'
  if (session.active) {
    const binary = discover(env)[tool]
    need(binary && binary === agent.binary, 'CLI unavailable or changed')
    need(!session.active(binary, root, id), conflict)
  }
  const flags = [session.attach, ...(session.aliases ?? [])]
  const binary = agent.binary
  const real = binary && fs.existsSync(binary) ? fs.realpathSync(binary) : undefined
  const ps = spawnSync('/bin/ps', ['-ww', '-U', String(process.getuid!()), '-o', 'args='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 2000,
  })
  need(ps.status === 0, 'Cannot check for local session conflicts')
  for (const line of ps.stdout.split('\n')) {
    if (!line.includes(id)) continue
    const command = line.trim().replace(/^(?:\S*\/)?(?:node|bun)\s+/, '')
    const argv =
      binary && command.startsWith(binary + ' ')
        ? command.slice(binary.length)
        : real && command.startsWith(real + ' ')
          ? command.slice(real.length)
          : command.replace(new RegExp('^(?:\\S*/)?' + (adapters[tool as Tool].command ?? tool) + '\\s+'), '')
    if (command === argv) continue
    const args = argv.trim().split(/\s+/)
    if (session.fork?.(id).every((arg) => args.includes(arg))) continue
    need(!resumes(args, flags, id), conflict)
  }
}

export function reserveIndependent(dir: string, name: string, pane: PaneIdentity) {
  const { owner } = claimWriter(dir, name, JSON.stringify(['pane', dir, name, pane.attempt ?? null]), false, pane)
  need(owner, 'Missing native writer')
  return owner
}
function claimWriter(dir: string, name: string, key: string, live: boolean, pane?: PaneIdentity) {
  const home = writers()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const file = receipt(home, key)
  const owner = { token: randomUUID(), pid: process.pid, startedAt: new Date().toISOString(), dir, name, live, pane }
  const read = () => loadWriter(file)
  const save = (record: typeof owner & { child?: number }) => saveWriter(file, record)
  locked(home, () => {
    const prev = read()
    if (prev && (prev.pane || alive(prev.pid, prev.startedAt)))
      throw new SessionBusy(prev.live && prev.dir === dir && prev.name === name)
    need(!prev?.child || !alive(prev.child, prev.startedAt), 'Previous native session process still running')
    save(owner)
  })
  // A protocol child may outlive its controller. A release cannot free a
  // newer lease, even if it arrives after the original process went away.
  const track = (child: number) =>
    locked(home, () => {
      need(read()?.token === owner.token, 'Session ownership changed')
      save({ ...owner, child })
    })
  const release = () =>
    locked(home, () => {
      const current = read()
      if (current?.token !== owner.token) return
      if (current.child && alive(current.child, owner.startedAt)) save({ ...owner, pid: current.child, live: false })
      else fs.unlinkSync(file)
    })

  return { track, release, owner: pane ? { ...owner, pane, file } : undefined }
}
interface ClaimOptions {
  live?: boolean
  fresh?: boolean
  pane?: PaneIdentity
  env?: NodeJS.ProcessEnv
}
export function claimSession(
  dir: string,
  name: string,
  agent: Route,
  id?: string | null,
  { live = false, fresh = false, pane, env }: ClaimOptions = {},
) {
  if (!id) return
  const root = sessionStorage(agent.tool, env)
  const writer = claimWriter(dir, name, JSON.stringify([agent.tool, root, id]), live, pane)
  try {
    if (!fresh) checkExternal(agent, root, id, env)
    return writer
  } catch (e) {
    writer.release()
    throw e
  }
}
type Claim = (name: string, agent: Route, id?: string | null, options?: ClaimOptions) => ReturnType<typeof claimSession>
/** Change a Run's state together with the sessions that change takes. A session claimed for a change
 *  that was never saved is released, so the next try finds it free. */
export function claiming<T>(dir: string, change: (s: Run, claim: Claim, run: string) => T) {
  const held: NonNullable<ReturnType<typeof claimSession>>[] = []
  try {
    return edit(dir, (s, _, run) =>
      change(
        s,
        (...claimed) => {
          const writer = claimSession(dir, ...claimed)
          if (writer) held.push(writer)
          return writer
        },
        run,
      ),
    )
  } catch (e) {
    for (const writer of held) writer.release()
    throw e
  }
}
