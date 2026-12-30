import { createServer, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { pollCommit } from '../governance/git.ts'
import { execFile } from 'node:child_process'
import { adapters } from '../agents/adapters.ts'
import { checkStart, parseCatalog } from '../agents/doctor.ts'
import { capabilities, discover, route as agentRoute } from '../agents/agents.ts'
import { cleanEnv } from '../agents/stream.ts'
import { monitorRecovery } from './recovery.ts'
import { resources, passiveProbe, reference } from './resources.ts'
import { permits } from '../store/grants/repository.ts'
import { admitPage } from './pages.ts'
import { phonePermission } from './access.ts'
import { isAction, uploadCount, uploadLimit, valid } from '../shared/protocol/actions.ts'
import {
  callRuntime,
  previewRuns,
  UncertainDelivery,
  type RunObservation,
  agentManager,
} from '../runtime/rpc/client.ts'
import type { workspace } from '../store/workspace.ts'
import { notifications } from './push.ts'
import { hostActions } from './host.ts'
import type { maintenance } from './maintenance.ts'
import { scope } from '../store/grants/devices.ts'
import type { registry } from './devices.ts'

const assets = new Map([
  ['/shared/connection/policy.js', ['../shared/connection/policy.js', 'text/javascript']],
  ['/shared/pairing/invitation.js', ['../shared/pairing/invitation.js', 'text/javascript']],
  ['/shared/terminal/policy.js', ['../shared/terminal/policy.js', 'text/javascript']],
  ['/client/conversations.js', ['client/conversations.js', 'text/javascript']],
  ['/client/hosts.js', ['client/hosts.js', 'text/javascript']],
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
  ['/style.css', ['style.css', 'text/css']],
  ['/app.webmanifest', ['app.webmanifest', 'application/manifest+json']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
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

for (const tool of Object.keys(adapters)) {
  const path = 'brands/' + tool + '.svg'
  assets.set('/' + path, [path, 'image/svg+xml'])
}

export function gateway(
  ws: ReturnType<typeof workspace>,
  origin: URL,
  devices: ReturnType<typeof registry>,
  host?: ReturnType<typeof maintenance>,
  projects?: { name: string; origin: string }[],
  agents = agentManager(),
  previews: string[] = [],
  suffix?: string,
) {
  const key = scope(ws, origin.origin)
  function active(device: string) {
    try {
      return devices.active(device) && key === scope(ws, origin.origin)
    } catch {
      return false
    }
  }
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
    if (!active(id)) return false
    const grant = devices.grant(id)
    return !!grant && permits(grant, 'read')
  }
  const push = notifications(ws, key, canRead, host?.switching)
  const actions = hostActions(ws, origin.origin, push, agents, host)
  // Only a create-capable phone needs model discovery. Never delay the event
  // stream or accept a model or executable from the phone.
  let catalog: { binary: string; model?: string; expires: number } | undefined
  function availableAgents() {
    const tools = discover()
    const binary = tools.agy
    if (!agents.busy() && binary && (binary !== catalog?.binary || catalog.expires < Date.now())) {
      const next: typeof catalog = { binary, expires: Date.now() + 60000 }
      catalog = next
      execFile(
        binary,
        adapters.agy.catalog!,
        {
          cwd: ws.root,
          env: { ...process.env, NO_COLOR: '1' },
          timeout: 20000,
          killSignal: 'SIGKILL',
          maxBuffer: 524288,
        },
        (error, stdout) => {
          if (!error) {
            next.model = parseCatalog('agy', stdout)[0]?.model
            if (next.model) next.expires = Date.now() + 15 * 60 * 1000
          }
        },
      ).stdin?.end()
    }
    return capabilities(tools)
      .filter((c) => c.installed && (!c.requiresModel || (c.tool === 'agy' && catalog?.model)))
      .map((c) => c.tool)
  }
  const streams = new Map<ServerResponse, string>()
  async function stream(res: ServerResponse, id: string, revision: number, selected?: string) {
    if (streams.size >= 16 || [...streams.values()].filter((d) => d === id).length >= 4) return res.writeHead(429).end()
    const abort = new AbortController()
    const { signal } = abort
    streams.set(res, id)
    res.once('close', () => {
      streams.delete(res)
      abort.abort()
    })
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.flushHeaders()
    const inspectGit = ws.repository && devices.permissions(id).some((c) => c === 'code' || c === 'projects')
    const noHead = inspectGit && !(await pollCommit(ws.root, 'HEAD').catch(() => undefined))
    let previous = ''
    let previousPreview = ''
    while (!signal.aborted) {
      if (!canRead(id) || devices.grant(id)?.revision !== revision) return res.end('event: expired\ndata: {}\n\n')
      if (host?.switching()) return res.end()
      const result = await probe(
        () =>
          previewRuns(
            ws,
            {
              op: 'observe',
              selected,
              approval: { device: id, origin: origin.origin, page: devices.grant(id)?.page, revision },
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
      if (signal.aborted || streams.get(res) !== id) return
      if (!canRead(id) || devices.grant(id)?.revision !== revision) return res.end('event: expired\ndata: {}\n\n')
      const { current, ...outline } = value as RunObservation
      const { preview, ...detail } = current ?? {}
      const snapshot = {
        workspace: basename(ws.root),
        folder: !ws.repository,
        noHead,
        previews: devices.permissions(id).includes('projects') ? previews : undefined,
        projects: devices.permissions(id).includes('projects') ? projects : undefined,
        device: id,
        allow: devices.permissions(id),
        uploads: devices.permissions(id).includes('chat') ? { count: uploadCount, bytes: uploadLimit } : undefined,
        agents: devices.permissions(id).includes('create') ? availableAgents() : undefined,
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
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Security-Policy',
      (suffix ? "connect-src 'self' https://*." + suffix + '; ' : '') +
        (previews.length ? 'frame-src https:; ' : '') +
        "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const deny = (status: number) => res.writeHead(status).end()
    if (!server.listening || host?.switching()) return deny(503)
    const url = req.url ?? ''
    const page = admitPage(req, res, origin, devices.pages)
    if (!page) return
    const expectedHost = req.headers['x-fleet-host'],
      expectedWorkspace = req.headers['x-fleet-workspace']
    if (
      (page !== origin.origin && url !== '/descriptor' && url !== '/pair') ||
      expectedHost !== undefined ||
      expectedWorkspace !== undefined
    )
      if (expectedHost !== devices.target.host || expectedWorkspace !== key) return deny(403)
    const identify = () => {
      const token = /^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
      return devices.identify(token ?? '', page)
    }
    if (req.method === 'POST' && url === '/pair') {
      if (Number(req.headers['content-length']) !== 16) return deny(400)
      if (!req.headers.origin || req.headers['content-type'] !== 'text/plain') return deny(403)
      let code = ''
      req.setEncoding('utf8')
      req.on('data', (chunk) => {
        code = (code + chunk).slice(0, 17)
      })
      req.on('end', () => {
        try {
          if (!server.listening || host?.switching()) return deny(503)
          const replace = req.headers.authorization ? identify() : undefined
          if (req.headers.authorization && !replace) {
            res.setHeader('X-Fleet-Device', 'expired')
            return deny(401)
          }
          const token = devices.exchange(code, replace, req.headers.authorization?.slice(7), page)
          if (!token) return deny(401)
          if (replace) disconnect(replace)
          res.writeHead(200, { 'Content-Type': 'text/plain' }).end(token)
        } catch {
          deny(503)
        }
      })
      return
    }
    if (/^\/(?:descriptor|conversations|terminals|runs)(?:\/|$)/.test(url)) {
      const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : ''
      const grant = devices.authenticate(token, page)
      if (!grant || !active(grant.id)) return deny(401)
      const valid = () =>
        server.listening &&
        !host?.switching() &&
        active(grant.id) &&
        devices.grant(grant.id)?.revision === grant.revision
      if (url === '/descriptor' && req.method === 'GET') {
        const data = {
          ...reference(grant),
          ...(suffix ? { tailnet: suffix } : {}),
          allow: grant.allow,
          policy: grant.policy,
          expires: grant.expires,
          workspaceName: basename(ws.root),
          features: ['conversations', 'runs', 'terminals'],
        }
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
            approval: { device: grant.id, revision: grant.revision, origin: origin.origin, page },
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
      const device = identify()
      if (!device) return deny(401)
      const current = devices.grant(device)
      if (!current || !active(device)) return deny(401)
      const revision = current.revision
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
          const authorized = () =>
            server.listening &&
            active(device) &&
            devices.grant(device)?.revision === revision &&
            (permission === 'observe' || permits(current, permission))
          try {
            const result = await actions.execute(action, input, device, authorized, revision, page)
            if (action === 'agentAction') catalog = undefined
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
            devices.grant(device)?.revision !== revision ||
            !active(device) ||
            (input.members !== undefined && !devices.permissions(device).includes('projects'))
          )
            return deny(403)
          let agent =
            action === 'create' && !agents.busy() && availableAgents().includes(input.agent)
              ? agentRoute({ tool: input.agent, model: input.agent === 'agy' ? catalog?.model : undefined })
              : undefined
          if (agent) {
            try {
              checkStart(ws.root, agent, false)
            } catch {
              // A retry may already have a receipt even if the CLI is no longer usable.
              agent = undefined
            }
          }
          if (host?.switching()) return res.end()
          const { value } = await callRuntime({
            method: `remote.${action}`,
            runId: input.runId,
            workspace: ws,
            args: { input, device, revision, agent, origin: origin.origin, page },
            wakeEnv:
              action === 'create' || action === 'decision' || (action === 'chat' && input.name === 'leader')
                ? cleanEnv()
                : undefined,
          })
          if (!active(device) || devices.grant(device)?.revision !== revision) return deny(403)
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
      const device = identify()
      if (!device) return deny(401)
      if (!canRead(device)) return deny(403)
      const revision = devices.grant(device)?.revision
      const [, selected, mode, cursor] = history
      if (mode !== 'message' && mode !== 'before') return deny(400)
      const abort = new AbortController()
      res.once('close', () => abort.abort())
      void callRuntime(
        { method: 'inspect', workspace: ws, args: { op: 'chatHistory', selected, mode, cursor } },
        undefined,
        abort.signal,
      )
        .then(({ value }) => {
          if (!canRead(device) || devices.grant(device)?.revision !== revision) return deny(403)
          if (!value) return deny(404)
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
        })
        .catch(() => deny(503))
      return
    }
    const route = /^\/events(?:\/(run_[a-f0-9]{24}))?$/.exec(url)
    if (!route) return deny(404)
    const id = identify()
    if (!id) return deny(401)
    const grant = devices.grant(id)
    if (!grant || !canRead(id)) return deny(403)
    void stream(res, id, grant.revision, route[1]).catch(() => res.destroy())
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
    recover: recovery.start,
    revoke(id: string) {
      devices.revoke(id)
      disconnect(id)
    },
  }
}
