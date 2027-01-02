import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { version } from '../paths.ts'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { monitorRecovery } from './recovery.ts'
import { resources, passiveProbe, reference } from './resources.ts'
import { deviceRegistry, permits, type Grant } from '../devices/registry.ts'
import { mobileWorkspaces, type SharedDirectories } from '../runtime/workspaces/mobile.ts'
import { phonePermission } from './access.ts'
import { isAction, uploadCount, uploadLimit, valid } from '../shared/protocol/actions.ts'
import {
  callRuntime,
  cleanEnv,
  previewRuns,
  UncertainDelivery,
  type RunObservation,
  agentManager,
} from '../runtime/rpc/client.ts'
import type { workspace } from '../store/workspace.ts'
import { notifications } from './push.ts'
import { hostActions } from './host.ts'
import type { maintenance } from './maintenance.ts'
import { scope, UnsafeRunHome } from '../devices/target.ts'
import type { registry } from './devices.ts'

const assets = new Map([
  ['/shared/connection/policy.js', ['../shared/connection/policy.js', 'text/javascript']],
  ['/shared/pairing/invitation.js', ['../shared/pairing/invitation.js', 'text/javascript']],
  ['/shared/terminal/policy.js', ['../shared/terminal/policy.js', 'text/javascript']],
  ['/client/workspaces.js', ['client/workspaces.js', 'text/javascript']],
  ['/client/inbox.js', ['client/inbox.js', 'text/javascript']],
  ['/client/settings.js', ['client/settings.js', 'text/javascript']],
  ['/client/settings.css', ['client/settings.css', 'text/css']],
  ['/client/overview.js', ['client/overview.js', 'text/javascript']],
  ['/client/navigation.js', ['client/navigation.js', 'text/javascript']],
  ['/client/composer.js', ['client/composer.js', 'text/javascript']],
  ['/client/conversations.js', ['client/conversations.js', 'text/javascript']],
  ['/client/target.js', ['client/target.js', 'text/javascript']],
  ['/team.js', ['team.js', 'text/javascript']],
  ['/syntax.js', ['syntax.js', 'text/javascript']],
  ['/prism.js', [import.meta.resolve('prismjs'), 'text/javascript']],
  ['/workbench.js', ['workbench.js', 'text/javascript']],
  ['/inbox.js', ['inbox.js', 'text/javascript']],
  ['/push.js', ['push.js', 'text/javascript']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/markdown.js', ['markdown.js', 'text/javascript']],
  ['/marked.js', [new URL('./lib/marked.umd.js', import.meta.resolve('marked/package.json')).href, 'text/javascript']],
  ['/client/chat.css', ['client/chat.css', 'text/css']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.webmanifest', ['app.webmanifest', 'application/manifest+json']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
])

// Never resolve a browser-provided path on the host.
for (const name of [
  'typescript',
  'jsx',
  'tsx',
  'json',
  'yaml',
  'toml',
  'python',
  'java',
  'kotlin',
  'swift',
  'go',
  'rust',
  'c',
  'cpp',
  'csharp',
  'ruby',
  'sql',
  'bash',
  'markdown',
  'docker',
  'diff',
]) {
  assets.set('/prism/' + name + '.js', [
    import.meta.resolve('prismjs/components/prism-' + name + '.min.js'),
    'text/javascript',
  ])
}

for (const file of readdirSync(new URL('../web/brands/', import.meta.url))) {
  if (!/^[a-z0-9-]+\.svg$/.test(file)) continue
  const path = 'brands/' + file
  assets.set('/' + path, [path, 'image/svg+xml'])
}

function displayName() {
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
      encoding: 'utf8',
      timeout: 500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim()
  }
  return hostname().replace(/\.local$/i, '')
}

export function gateway(
  ws: ReturnType<typeof workspace>,
  origin: URL,
  devices: ReturnType<typeof registry>,
  host?: ReturnType<typeof maintenance>,
  agents = agentManager(),
  previews: string[] = [],
  shared?: SharedDirectories,
) {
  const key = scope(ws, origin.origin)
  const library = mobileWorkspaces(ws, shared)
  const computerName = displayName()
  const serverVersion = version()
  const recovery = monitorRecovery(
    ws,
    () => {
      const grant = devices.list().find((g) => permits(g, 'chat'))
      return grant && reference(grant)
    },
    () => server.listening && !host?.switching(),
  )
  const probe = passiveProbe()
  const routes = resources(ws, recovery.track, probe)
  function canRead(id: string) {
    const grant = devices.grant(id)
    if (grant) return permits(grant, 'read')
    return devices.registered(id) ? undefined : false
  }
  const push = notifications(ws, key, canRead, host?.switching)
  const actions = hostActions(ws, origin.origin, push, agents, host)
  const streams = new Map<ServerResponse, string>()
  const primary = { ws, grant: devices.grant, routes }
  const linked = new Map<string, typeof primary & { recovery: ReturnType<typeof monitorRecovery> }>()
  function context(parent: Grant, workspace: string) {
    const { id, ws } = library.resolve(parent, workspace)
    let result = linked.get(id)
    if (!result) {
      const store = deviceRegistry(ws)
      const grant = () => {
        if (!devices.grant(parent.id)) return
        return store.list({ id })[0]
      }
      const recovery = monitorRecovery(ws, grant, () => server.listening && !host?.switching())
      result = { ws, grant, recovery, routes: resources(ws, recovery.track, probe) }
      linked.set(id, result)
      recovery.start()
    }
    return { target: result, id }
  }
  function describe(grant: Grant, root: string, parent?: Grant) {
    return {
      ...reference(grant),
      ...(parent ? { primary: { id: parent.id, workspace: parent.workspace } } : {}),
      allow: grant.allow,
      uploads: grant.allow.includes('chat') ? { count: uploadCount, bytes: uploadLimit } : undefined,
      policy: grant.policy,
      expires: grant.expires,
      workspaceName: basename(root),
      features: ['conversations', 'runs', 'terminals'],
    }
  }
  async function stream(
    res: ServerResponse,
    target: typeof primary,
    id: string,
    revision: number,
    owner: string,
    selected?: string,
  ) {
    const { ws, grant } = target
    if (streams.size >= 16 || [...streams.values()].filter((d) => d === owner).length >= 4)
      return res.writeHead(429).end()
    const abort = new AbortController()
    const { signal } = abort
    streams.set(res, owner)
    res.once('close', () => {
      streams.delete(res)
      abort.abort()
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    let noHead: boolean | undefined
    let previous = ''
    let previousPreview = ''
    while (!signal.aborted) {
      const before = grant(id)
      if (before?.revision !== revision || !permits(before, 'read')) return res.end('event: expired\ndata: {}\n\n')
      if (host?.switching()) return res.end()
      const result = await probe(
        () =>
          previewRuns(
            ws,
            {
              op: 'observe',
              selected,
              checkHead: noHead === undefined,
              toolPath: before.allow.includes('create') ? process.env.PATH : undefined,
              approval: { device: id, origin: origin.origin, revision },
            },
            signal,
          ),
        signal,
      )
      if (!result) {
        if (signal.aborted) return
        if (!res.write(previous === 'stale' ? ': alive\n\n' : 'event: stale\ndata: {}\n\n'))
          await once(res, 'drain', { signal })
        previous = 'stale'
        await delay(1000, undefined, { signal })
        continue
      }
      const { value } = result
      if (signal.aborted || streams.get(res) !== owner) return
      const after = grant(id)
      if (after?.revision !== revision || !permits(after, 'read')) return res.end('event: expired\ndata: {}\n\n')
      const { current, agents: tools, noHead: missingHead, workspaceName, ...outline } = value as RunObservation
      noHead ??= missingHead ?? false
      const { preview, ...detail } = current ?? {}
      const snapshot = {
        workspace: basename(ws.root),
        computerName,
        serverVersion,
        workspaces: target !== primary || library.enabled(after),
        workspaceName,
        target: reference(after),
        folder: !ws.repository,
        noHead,
        previews: after.allow.includes('projects') ? previews : undefined,
        device: id,
        allow: after.allow,
        uploads: after.allow.includes('chat') ? { count: uploadCount, bytes: uploadLimit } : undefined,
        agents: after.allow.includes('create') ? tools : undefined,
        snapshot: { ...outline, current: current ? detail : undefined },
      }
      const frame = JSON.stringify(snapshot)
      const reply = preview ? JSON.stringify(preview) : ''
      // Send both together on state changes so the browser can restore its scroll against the full chat.
      const events =
        previous !== frame
          ? 'data: ' + (preview ? JSON.stringify({ ...snapshot, preview }) : frame) + '\n\n'
          : reply !== previousPreview
            ? 'event: reply\ndata: ' + (reply || 'null') + '\n\n'
            : ''
      if (!res.write(events || ': alive\n\n')) await once(res, 'drain', { signal })
      previous = frame
      previousPreview = reply
      await delay(current?.active ? 700 : 3000, undefined, { signal })
    }
  }
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, (req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) res.destroy()
      else res.writeHead(error instanceof UnsafeRunHome ? 403 : 503).end()
    })
  })
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Security-Policy',
      (previews.length ? 'frame-src https:; ' : '') +
        "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const deny = (status: number) => res.writeHead(status).end()
    if (!server.listening || host?.switching()) return deny(503)
    const url = req.url ?? ''
    if (req.headers.host !== origin.host || (req.headers.origin !== undefined && req.headers.origin !== origin.origin))
      return deny(403)
    const expectedHost = req.headers['x-fleet-host'],
      expectedWorkspace = req.headers['x-fleet-workspace']
    if (expectedHost !== undefined || expectedWorkspace !== undefined)
      if (expectedHost !== devices.target.host || typeof expectedWorkspace !== 'string') return deny(403)
    const authenticateParent = () => {
      const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      return devices.authenticate(token ?? '', recovery.start)
    }
    if (url === '/workspaces') {
      if (expectedWorkspace !== key) return deny(403)
      const parent = await authenticateParent()
      if (!parent) return deny(401)
      if (!library.enabled(parent)) return deny(403)
      const reply = (value: unknown) =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
      if (req.method === 'GET') return reply(library.list(parent))
      if (req.method !== 'POST' || !req.headers.origin) return deny(403)
      const size = Number(req.headers['content-length'])
      if (req.headers['content-type'] !== 'application/json' || !(size > 0 && size <= 1024)) return deny(400)
      req.setEncoding('utf8')
      let body = ''
      for await (const chunk of req) body += chunk
      if (!server.listening || host?.switching()) return deny(503)
      try {
        const grant = library.select(parent, JSON.parse(body))
        if (grant.id === parent.id) return reply(describe(parent, primary.ws.root))
        const { ws } = library.resolve(parent, grant.workspace)
        return reply(describe(grant, ws.root, parent))
      } catch (error) {
        return deny((error as NodeJS.ErrnoException).code === 'EEXIST' ? 409 : 400)
      }
    }
    if (req.method === 'POST' && url === '/pair') {
      if (expectedWorkspace !== undefined && expectedWorkspace !== key) return deny(403)
      if (Number(req.headers['content-length']) !== 16) return deny(400)
      if (!req.headers.origin || req.headers['content-type'] !== 'text/plain') return deny(403)
      let code = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        code = (code + chunk).slice(0, 17)
      })
      req.on('end', async () => {
        try {
          if (!server.listening || host?.switching()) return deny(503)
          const replace = req.headers.authorization ? (await authenticateParent())?.id : undefined
          if (req.headers.authorization && !replace) {
            res.setHeader('X-Fleet-Device', 'expired')
            return deny(401)
          }
          const token = await devices.exchange(code, replace, req.headers.authorization?.slice(7))
          if (!token) return deny(401)
          if (replace) disconnect(replace)
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(token)
        } catch {
          deny(503)
        }
      })
      return
    }
    let target = primary
    let parent: Grant | undefined
    let child: Grant | undefined
    if (expectedWorkspace !== undefined && expectedWorkspace !== key) {
      parent = await authenticateParent()
      if (!parent || !library.enabled(parent)) return deny(403)
      try {
        const scoped = context(parent, expectedWorkspace)
        target = scoped.target
        child = target.grant(scoped.id)
        if (!child || child.revision !== parent.revision || child.workspace !== expectedWorkspace) return deny(403)
      } catch {
        return deny(403)
      }
      if (url.startsWith('/actions/') && !isAction(url.slice(9))) return deny(403)
    }
    const { ws, routes } = target
    const authenticate = () => child ?? authenticateParent()
    if (/^\/(?:descriptor|conversations|terminals|runs)(?:\/|$)/.test(url)) {
      const grant = await authenticate()
      if (!grant) return deny(401)
      const valid = () => server.listening && !host?.switching() && target.grant(grant.id)?.revision === grant.revision
      if (url === '/descriptor' && req.method === 'GET') {
        const data = describe(grant, ws.root, parent)
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
      }
      const run = /^\/runs(?:\/(run_[a-f0-9]{24}))?$/.exec(url)
      if (run && req.method === 'GET') {
        if (!permits(grant, 'read')) return deny(403)
        void callRuntime({
          method: 'inspect',
          workspace: ws,
          args: {
            op: 'observe',
            selected: run[1],
            approval: { device: grant.id, revision: grant.revision, origin: origin.origin },
          },
        })
          .then(({ value }) => {
            if (!valid()) return deny(403)
            const result = value as RunObservation
            if (run[1] && !result.current) return deny(404)
            res
              .writeHead(200, { 'Content-Type': 'application/json' })
              .end(JSON.stringify(run[1] ? result.current : result.runs))
          })
          .catch(() => deny(503))
        return
      }
      void routes(req, res, grant, valid).catch(() => res.destroy())
      return
    }
    if (req.method === 'POST' && url.startsWith('/actions/')) {
      const action = url.slice('/actions/'.length)
      const permission = phonePermission(action)
      if (!permission) return deny(404)
      const current = await authenticate()
      if (!current) return deny(401)
      const { id: device, revision } = current
      if (!req.headers.origin || (permission !== 'observe' && !permits(current, permission))) return deny(403)
      const size = Number(req.headers['content-length'])
      const limit = action === 'chat' || action === 'create' ? Math.ceil(uploadLimit / 3) * 4 + 49152 : 24576
      if (req.headers['content-type'] !== 'application/json' || !(size > 0 && size <= limit)) return deny(400)
      let body = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', async () => {
        if (!server.listening || host?.switching()) return deny(503)
        let input
        try {
          input = JSON.parse(body)
        } catch {
          return deny(400)
        }
        if (!isAction(action)) {
          if (['merge', 'publish', 'repository', 'agents'].includes(action)) res.setTimeout(95000)
          const authorized = () => {
            try {
              return server.listening && target.grant(device)?.revision === revision
            } catch {
              return false
            }
          }
          try {
            const result = await actions.execute(action, input, device, authorized, revision)
            if (!authorized()) return deny(403)
            if (result === undefined) return deny(409)
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
          } catch {
            deny(409)
          }
          return
        }
        if (!valid(action, input) || (size > 24576 && !input.attachments)) return deny(400)
        try {
          if (
            target.grant(device)?.revision !== revision ||
            (input.members !== undefined && !current.allow.includes('projects'))
          )
            return deny(403)
          if (host?.switching()) return res.end()
          const { value } = await callRuntime({
            method: `remote.${action}`,
            runId: input.runId,
            workspace: ws,
            args: { input, device, revision, origin: origin.origin },
            wakeEnv:
              (action === 'create' && !agents.busy()) ||
              action === 'decision' ||
              (action === 'chat' && input.name === 'leader')
                ? cleanEnv()
                : undefined,
          })
          if (target.grant(device)?.revision !== revision) return deny(403)
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
        } catch (error) {
          // Never echo Runtime diagnostics, paths or native output to a phone.
          if (error instanceof UncertainDelivery) return deny(503)
          const message = error instanceof Error ? error.message : ''
          if (message === 'Run execution not authorized') return deny(403)
          if (message === 'Request changed' || message === 'Start key already used for a different request')
            return deny(409)
          if (
            [
              'Project unavailable',
              'Agent unavailable',
              'Workspace changed',
              'Recipient changed',
              'Attempt changed. Refresh first',
              'Review on host',
              'Unknown Run',
              'Stale decision',
              'Stale tool request',
              'Decision already recorded',
              'Unknown decision',
              'Choose a listed decision option',
              'Access revoked',
            ].includes(message)
          )
            return deny(422)
          deny(503)
        }
      })
      return
    }
    if (req.method !== 'GET') return deny(405)
    const asset = assets.get(url)
    if (asset) {
      try {
        const body = readFileSync(new URL(asset[0], new URL('../web/', import.meta.url)))
        return res.writeHead(200, { 'Content-Type': asset[1] }).end(body)
      } catch {
        return deny(500)
      }
    }
    const history =
      /^\/history\/(run_[a-f0-9]{24})\/(before|message)\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(url)
    if (history) {
      const grant = await authenticate()
      if (!grant) return deny(401)
      if (!permits(grant, 'read')) return deny(403)
      const { id: device, revision } = grant
      const [, selected, mode, cursor] = history
      if (mode !== 'message' && mode !== 'before') return deny(400)
      const abort = new AbortController()
      res.once('close', () => abort.abort())
      void callRuntime(
        {
          method: 'inspect',
          workspace: ws,
          args: { op: 'chatHistory', selected, mode, cursor, approval: { device, origin: origin.origin, revision } },
        },
        undefined,
        abort.signal,
      )
        .then(({ value }) => {
          if (target.grant(device)?.revision !== revision) return deny(403)
          if (!value) return deny(404)
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
        })
        .catch(() => deny(503))
      return
    }
    const route = /^\/events(?:\/(run_[a-f0-9]{24}))?$/.exec(url)
    if (!route) return deny(404)
    const grant = await authenticate()
    if (!grant) return deny(401)
    if (!permits(grant, 'read')) return deny(403)
    void stream(res, target, grant.id, grant.revision, parent?.id ?? grant.id, route[1]).catch(() => res.destroy())
  }
  server.once('close', () => {
    for (const target of linked.values()) target.recovery.close()
  })
  server.once('close', recovery.close)
  server.once('close', push.close)
  server.maxConnections = 48
  server.setTimeout(30000)
  // Retire all device-owned resources on replacement as well as revocation.
  function disconnect(id: string) {
    push.remove(id)
    for (const [res, device] of streams)
      if (device === id) {
        streams.delete(res)
        res.end('event: expired\ndata: {}\n\n')
      }
  }
  return {
    server,
    disconnect,
    recover() {
      recovery.start()
      if (!shared) return
      for (const parent of devices.list()) {
        if (!library.enabled(parent)) continue
        for (const binding of deviceRegistry(ws).bindings(parent)) {
          try {
            context(parent, binding.workspace)
          } catch {
            /* Unavailable workspace. Never substitute another directory. */
          }
        }
      }
    },
    revoke(id: string) {
      devices.revoke(id)
      disconnect(id)
    },
  }
}
