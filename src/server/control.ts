import fs from 'node:fs'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { clean } from '../tui/format.ts'
import { imageProtocol, pairing } from './pairing.ts'
import { tailscale } from './tailscale.ts'
import { grantRepository, type AgentPolicy } from '../store/grants/repository.ts'
import { grants } from './access.ts'
import { capabilities } from '../shared/protocol/actions.ts'
import path from 'node:path'
import net from 'node:net'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { need } from '../governance/git.ts'
import { acquire } from '../store/lock.ts'
import { callRuntime, agentManager, type AgentCommand } from '../runtime/rpc/client.ts'
import { workspace } from '../store/workspace.ts'
import type { Fields } from '../types.ts'
import { deviceDirectory, scope } from '../store/grants/devices.ts'
import { registry } from './devices.ts'
import { previewOrigins } from './agents.ts'
import { maintenance } from './maintenance.ts'
import { supervise, type Manager } from './supervisor.ts'
import { approvedPages } from './pages.ts'
import { gateway } from './server.ts'

function privateDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dir)
  need(st.isDirectory() && st.uid === process.getuid?.() && !(st.mode & 0o077), 'Unsafe remote directory')
  return dir
}
function administer(dir: string, action: 'devices' | 'revoke', id?: string) {
  const repo = grantRepository(dir)
  if (action === 'revoke') {
    need(id, 'Missing device ID')
    const device = repo.revoke(id)
    return device.allow.includes('terminal') ? 'Device revoked. Shell cleanup pending verification.' : 'Device revoked.'
  }
  const list = fs.existsSync(path.join(dir, 'grants.json')) ? repo.list() : []
  return (
    list
      .map((d) =>
        [
          d.id,
          d.allow.join(' ') || 'Status only',
          d.policy ? 'agent-policy ' + d.policy.mode + ' ' + d.policy.permissions : '',
          new Date(d.expires).toISOString(),
          d.workspace.slice(0, 12),
          d.origin,
          d.page !== d.origin ? 'page ' + d.page : '',
        ]
          .filter(Boolean)
          .join('  '),
      )
      .join('\n') || 'No paired devices'
  )
}

async function devicesCommand(dir: string, socket: string, action: 'devices' | 'revoke', id?: string) {
  // The serving lock covers both ends of a handover. A missing socket
  // alone cannot distinguish an offline Host from a starting Server.
  const deadline = performance.now() + 10000
  for (;;) {
    const release = acquire(dir, 'serving', false)
    if (release) {
      try {
        if (action === 'devices') console.log('Fleet Server offline')
        console.log(administer(dir, action, id))
        return
      } finally {
        release()
      }
    }
    try {
      return await command(socket, action, id)
    } catch (error) {
      if (!(error instanceof Unavailable) || performance.now() >= deadline) throw error
      await sleep(80)
    }
  }
}

class Unavailable extends Error {}

async function command(
  socket: string,
  action: string,
  id?: string,
  allow?: string,
  origin?: string,
  qr?: boolean,
  policy?: boolean,
  renew?: string,
  page?: string,
) {
  const peer = net.createConnection(socket)
  peer.setTimeout(8000, () => peer.destroy(Error('Gateway timed out')))
  peer.write(
    JSON.stringify({
      action: page ? 'pair-page' : action === 'pair' && origin ? 'pair-origin' : action,
      id,
      allow,
      origin,
      qr,
      policy,
      renew,
      page,
      images: qr ? imageProtocol() : null,
    }) + '\n',
  )
  let text = ''
  try {
    for await (const chunk of peer) text += chunk
  } catch {
    throw new Unavailable('Cannot reach Fleet Server. Start fleet serve first.')
  }
  if (!text) throw new Unavailable('Fleet Server unavailable')
  const reply = JSON.parse(text)
  need(typeof reply.result === 'string', reply.error ?? 'Remote command failed')
  console.log(reply.result)
}

function endpoint(value: string | undefined, port: number) {
  need(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid port')
  const origin = new URL(value ?? 'http://127.0.0.1:' + port)
  need(
    value === undefined || (origin.protocol === 'https:' && origin.origin === value),
    'Use an HTTPS origin without a path',
  )
  return { origin, port }
}

function remoteDefaults(): {
  port?: number
  origin?: string
  previews?: string[]
  agentCommands?: AgentCommand[]
  projects?: { workspace: string; origin: string; port: number }[]
} {
  const file = path.join(os.homedir(), '.coding-fleet', 'settings.json')
  if (!fs.existsSync(file)) return {}
  const stat = fs.lstatSync(file)
  need(stat.isFile() && stat.uid === process.getuid?.(), 'Use a regular ~/.coding-fleet/settings.json that you own')
  // A umask of 002, the default on many Linux systems, creates this file group-writable.
  need(
    !(stat.mode & 0o022),
    'Other users can change ~/.coding-fleet/settings.json. Run chmod 600 ~/.coding-fleet/settings.json',
  )
  try {
    const { remote = {} } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (
      !remote ||
      typeof remote !== 'object' ||
      Array.isArray(remote) ||
      (remote.port !== undefined && !Number.isInteger(remote.port)) ||
      (remote.origin !== undefined && typeof remote.origin !== 'string')
    )
      throw Error()
    return remote
  } catch {
    throw Error('Check the remote port and origin in ~/.coding-fleet/settings.json')
  }
}

export async function remote(action: string | undefined, id: string | undefined, a: Fields, manager?: Manager) {
  need(action, 'Use fleet pair --help')
  const all = a['allow-all']
  need(!all || a.allow === undefined, 'Choose either --allow or --allow-all')
  need(!all || !a['agent-policy'], '--allow-all already includes --agent-policy')
  const policy = all || a['agent-policy']
  need(!a.renew || (!all && a.allow === undefined && !a['agent-policy']), 'Renewal preserves the original permissions')
  const allow = all ? capabilities.join(',') : a.allow
  const access = grants(allow)
  need(
    !a['agent-policy'] || (access.includes('chat') && access.includes('create')),
    'Use --agent-policy with --allow chat,create',
  )
  need(action !== 'serve' || (!allow && !a.qr && !a['agent-policy'] && !a.renew), 'Pair separately with fleet pair')
  need(!a['allow-page-origin'] || a.tailscale, 'Use --allow-page-origin with --tailscale')
  const dir = privateDir(deviceDirectory())
  // Keep the control socket short on macOS even with a long home directory.
  const key = createHash('sha256').update(fs.realpathSync(dir)).digest('hex').slice(0, 32)
  const socket = path.join(privateDir('/tmp/fleet-remote-' + key), 'control.sock')
  if (action === 'devices' || action === 'revoke') return devicesCommand(dir, socket, action, id)
  if (action === 'pair') return command(socket, action, id, allow, a.origin, a.qr, policy, a.renew, a['page-origin'])
  need(action === 'serve', 'Unknown Server operation')
  if (a.managed && !manager) return supervise(a)
  const ws = workspace(a.workspace ?? '.')
  const defaults = remoteDefaults()
  need(!a.tailscale || !a.origin, 'Use --tailscale or --origin, not both')
  const port = Number(a.port ?? defaults.port ?? 8765)
  const tail = a.tailscale ? await tailscale(port) : undefined
  const primary = endpoint(tail?.origin ?? a.origin ?? defaults.origin, port)
  const pages = approvedPages(primary.origin.origin, tail?.suffix, a['allow-page-origin'])
  const endpoints = [{ ...primary, ws }]
  if (a['extra-origin'] || a['extra-port']) {
    need(a['extra-origin'] && a['extra-port'], 'Specify both --extra-origin and --extra-port')
    const extra = endpoint(a['extra-origin'], Number(a['extra-port']))
    need(extra.port !== primary.port && extra.origin.origin !== primary.origin.origin, 'Use distinct ports and origins')
    endpoints.push({ ...extra, ws })
  }
  for (const project of defaults.projects ?? []) {
    need(
      project &&
        typeof project.workspace === 'string' &&
        path.isAbsolute(project.workspace) &&
        typeof project.origin === 'string',
      'Invalid project',
    )
    const extra = endpoint(project.origin, project.port)
    need(
      endpoints.every((e) => e.port !== extra.port && e.origin.origin !== extra.origin.origin),
      'Use distinct ports and origins',
    )
    endpoints.push({ ...extra, ws: workspace(project.workspace) })
  }
  const release = acquire(dir, 'serving', false)
  need(release, 'Fleet Server is already running')
  try {
    const controller = new AbortController()
    const agents = agentManager(defaults.agentCommands)
    const previews = previewOrigins(defaults.previews)
    need(!endpoints.some((e) => previews.includes(e.origin.origin)), 'Use separate origins for preview apps')
    const host = maintenance(ws, manager, shutdown, controller.signal, agents.busy)
    // A candidate must not consume phone requests while its startup checks run.
    let ready = !manager
    const accessHost = { ...host, switching: () => !ready || host.switching() }
    const listeners = endpoints.map(({ origin, port, ws }) => {
      const devices = registry(
        dir,
        scope(ws, origin.origin),
        origin.origin,
        origin === primary.origin ? pages : undefined,
      )
      const projects = endpoints.map((e) => ({ origin: e.origin.origin, name: clean(path.basename(e.ws.root)) }))
      return {
        ws,
        name: clean(path.basename(ws.root)),
        origin: origin.origin,
        port,
        devices,
        ...gateway(
          ws,
          origin,
          devices,
          accessHost,
          projects,
          agents,
          previews,
          origin === primary.origin ? tail?.suffix : undefined,
        ),
      }
    })
    const control = net.createServer((peer) => {
      peer.setTimeout(7000, () => peer.destroy())
      peer.on('error', () => {})
      let frame = ''
      peer.on('data', async (chunk) => {
        frame += chunk
        if (frame.length > 1024) return peer.destroy()
        if (!frame.includes('\n') || peer.writableEnded) return
        peer.pause()
        try {
          const { action, id, allow, origin: requested, qr, images, policy, renew, page } = JSON.parse(frame)
          let result: string
          switch (action) {
            case 'pair':
            case 'pair-page':
            case 'pair-origin': {
              const target = !requested ? listeners[0] : listeners.find((l) => l.origin === requested)
              if (!target) return peer.end(JSON.stringify({ error: 'Unknown pairing origin' }))
              if (page !== undefined && (page === target.origin || !target.devices.pages.has(page)))
                return peer.end(JSON.stringify({ error: 'Page origin not allowed by this Server' }))
              if (qr && !target.origin.startsWith('https://'))
                return peer.end(JSON.stringify({ error: 'Use --tailscale or --origin with HTTPS for QR pairing.' }))
              if (tail && target === listeners[0]) {
                const valid = await tail.verify().catch(() => false)
                if (!valid || lost || controller.signal.aborted) {
                  peer.end(
                    JSON.stringify({ error: 'Cannot verify private Tailscale Serve. Check tailscale serve status.' }),
                  )
                  lost = true
                  shutdown()
                  return
                }
                if (peer.destroyed) return
              }
              const existing = renew ? target.devices.grant(renew) : undefined
              need(!renew || (existing && existing.page === (page ?? target.origin)), 'Unknown Device')
              const access = existing?.allow ?? grants(allow)
              const ceiling =
                existing?.policy ??
                (policy
                  ? ((await callRuntime({ method: 'conversation', workspace: target.ws, args: { op: 'devicePolicy' } }))
                      .value as AgentPolicy)
                  : undefined)
              const code = target.devices.invite(access, ceiling, existing, page)
              result = pairing(clean(target.ws.root), target.origin, access, code, qr === true, images, ceiling, page)
              break
            }
            case 'devices': {
              const status = manager
                ? process.connected
                  ? 'supervisor PID ' + process.ppid
                  : 'supervisor unknown'
                : 'PID ' + process.pid
              result = 'Fleet Server online · ' + status + '\n' + administer(dir, action)
              break
            }
            case 'revoke':
              result = administer(dir, action, id)
              for (const listener of listeners) listener.disconnect(id)
              break
            default:
              throw Error()
          }
          peer.end(JSON.stringify({ result }))
        } catch {
          peer.end(JSON.stringify({ error: 'Remote command failed. Check the device ID and registry.' }))
        }
      })
    })
    let lost = false
    function shutdown() {
      if (controller.signal.aborted) return
      controller.abort()
      for (const { server } of listeners) {
        server.close()
        server.closeAllConnections()
      }
      control.close()
    }
    if (fs.lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) fs.unlinkSync(socket)
    try {
      for (const { server, port } of listeners) {
        server.listen(port, '127.0.0.1')
        await once(server, 'listening')
      }
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
      await tail?.start(controller.signal, () => {
        lost = true
        shutdown()
      })
      if (controller.signal.aborted) return
      control.listen(socket)
      await once(control, 'listening')
      const closed = once(control, 'close')
      if (manager) {
        await host.status()
        for (const target of new Set(endpoints.map((e) => e.ws))) {
          const { value } = await callRuntime({ method: 'inspect', workspace: target, args: { op: 'observe' } })
          // One unavailable Run must not prevent healthy projects connecting.
          need(Array.isArray((value as Fields)?.runs), 'Cannot read managed workspace')
        }
        process.send?.({ ready: true })
        ready = true
      }
      console.log('Fleet Server · ' + listeners.map((l) => l.origin).join(' · '))
      console.log('New code  fleet pair' + (tail ? ' --qr' : ''))
      for (const listener of listeners) listener.recover()
      await closed
      console.log('Remote access closed. Work continues.')
      need(!lost, 'Private Tailscale Serve unavailable. Check tailscale serve status and restart Fleet Server.')
    } finally {
      process.off('SIGINT', shutdown)
      process.off('SIGTERM', shutdown)
      shutdown()
    }
  } finally {
    release()
  }
}
