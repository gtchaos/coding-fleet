import { probeAuth } from '../../agents/auth.ts'
import { isolated } from '../../agents/claude.ts'
import { adapters } from '../../agents/adapters.ts'
import type { Route } from '../../types.ts'
import { imageType } from '../../store/images.ts'
import { deviceBots, saveDeviceBot } from '../../store/db/device-bots.ts'
import { conversationMethods, validUploads, type Upload } from '../../shared/protocol/actions.ts'
import { discover, hostRoute } from '../../agents/agents.ts'
import { need, text } from '../../governance/git.ts'
import { conversations, type ConversationSummary } from '../../store/db/conversations.ts'
import { requireCurrentGrant, permits, type GrantRef } from '../../devices/registry.ts'
import { sourceOf, requestKey } from '../../devices/source.ts'
import { settings } from '../../store/settings.ts'
import { workspace, workspaceHead } from '../../store/workspace.ts'
import { authorizeDevice, canSend } from './access.ts'
import { applyConversation, localOwner } from './actions.ts'
import { conversationBinding, savedRoute } from './conversation.ts'
import type { LiveStreamState, PermissionAnswer } from '../agent-session/live-stream.ts'

export type DeviceAction =
  | { op: 'preview'; conversation: string }
  | { op: 'list'; inbox?: boolean }
  | { op: 'agents'; options?: boolean }
  | { op: 'createBot'; id: string; name: string; role: string; agent: string; model?: string }
  | { op: 'history'; conversation: string; before?: string; limit?: number }
  | { op: 'attachment'; conversation: string; item: string; marker: number }
  | { op: 'receipt'; requestId: string }
  | {
      op: 'create'
      requestId: string
      body: string
      agent: string
      model?: string
      attachments?: Upload[]
      bot?: string
    }
  | { op: 'send'; conversation: string; requestId: string; body: string; attachments?: Upload[] }
  | { op: 'markRead'; conversation: string; item: string }
  | { op: 'stop'; conversation: string; attempt: string }
  | ({ op: 'answer'; conversation: string } & PermissionAnswer)

function supportsImages(agent: Route) {
  return agent.transport !== 'acp' && (agent.tool === 'claude' || agent.tool === 'codex')
}
function images(agent: Route, files?: Upload[]) {
  if (files === undefined) return
  need(supportsImages(agent) && validUploads(files), 'Invalid attachments')
  return files.map((file, i) => {
    const bytes = Buffer.from(file.bytes, 'base64')
    const mimeType = imageType(bytes)
    need(mimeType, 'Invalid image')
    return { index: i + 1, bytes, mimeType }
  })
}
function publicAgent(route?: string) {
  if (!route) return
  const agent = savedRoute(route)
  return { tool: agent.tool, model: agent.model, images: supportsImages(agent) }
}
export async function deviceAction(
  ws: ReturnType<typeof workspace>,
  ref: GrantRef,
  a: DeviceAction,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv | undefined,
  control: {
    stream(id: string): LiveStreamState | undefined
    answer(id: string, answer: PermissionAnswer): boolean
    stop(id: string, attempt: string): boolean
  },
): Promise<{ value: unknown; rouse?: string }> {
  const current = workspace(ws.root)
  need(
    current.home === ws.home && current.root === ws.root && current.repository === ws.repository,
    'Workspace changed',
  )
  need(a && typeof a.op === 'string' && Object.hasOwn(conversationMethods, a.op), 'Unknown Device action')
  const method = conversationMethods[a.op]
  const fields: readonly string[] = method.fields
  need(
    Object.keys(a).every((key) => key === 'op' || fields.includes(key)),
    'Unexpected Device action field',
  )
  const grant = authorizeDevice(ws, ref, method.permission)
  const store = conversations(ws, localOwner, undefined, { remoteOnly: true })
  const profile = settings()
  const source = permits(grant, 'chat') ? sourceOf(grant) : undefined
  if ((a.op === 'send' || a.op === 'create') && source?.policy?.mode === 'workers') source.base = workspaceHead(ws)
  async function checkLogin(agent: Route, workers: boolean, request: string) {
    if (agent.tool !== 'claude' || !(agent.restricted || workers) || !agent.binary || !source) return
    const auth = adapters.claude.auth
    if (!auth) return
    const status = await probeAuth(ws.root, agent.binary, [...isolated, ...auth.check('')], auth.parse, env)
    if (status === 'Signed out' && !store.receipt(request, source)) throw Error('Restricted agent signed out')
  }
  function bots() {
    if (!source || !permits(grant, 'create')) return []
    return deviceBots(source).map(({ id, name, role, home, route }) => ({
      id,
      name,
      role,
      home,
      agent: publicAgent(route),
    }))
  }
  function models(agent: Route) {
    if (agent.tool === 'native' || !agent.binary) return []
    const hints = adapters[agent.tool].modelHints?.(agent.binary, ws.root) ?? []
    return hints.filter((row) => row.provider === agent.provider).map((row) => row.model)
  }
  function newAgent(tool: string, model?: string) {
    need(source && typeof tool === 'string', 'Device access denied')
    need(env, 'Missing caller environment')
    const agent = hostRoute({ tool, model }, env)
    const mode = profile.workMode ?? 'self'
    const auto = mode === 'self' && grant.policy?.permissions === 'auto' && profile.chatPermissions === 'auto'
    if (mode === 'self' && !auto) agent.restricted = true
    need(canSend(source, agent, { mode, auto, settings: profile }), 'Select an agent that supports this Device policy')

    if (model !== undefined) need(models(agent).includes(model), 'Invalid model')
    return { agent, mode, auto }
  }
  if (a.op === 'createBot') {
    need(source && env, 'Device access denied')
    const { agent } = newAgent(a.agent, a.model)
    return {
      value: saveDeviceBot(source, { id: a.id, name: a.name, role: a.role, ...conversationBinding(agent, env) }),
    }
  }
  if (a.op === 'agents') {
    need(env, 'Missing caller environment')
    const agents = Object.keys(discover(env)).filter((tool) => {
      try {
        newAgent(tool)
        return true
      } catch {
        return false
      }
    })
    if (!a.options) return { value: agents }
    return {
      value: {
        agents: agents.map((tool) => {
          const { agent } = newAgent(tool)
          return { tool, models: models(agent), images: supportsImages(agent) }
        }),
        bots: bots(),
      },
    }
  }
  function eligible({ route, workMode, permissions }: ConversationSummary) {
    return !!(
      route &&
      source &&
      canSend(source, savedRoute(route), { mode: workMode ?? 'self', auto: permissions === 'auto', settings: profile })
    )
  }
  if (a.op === 'list') {
    const chats = store.list().map((item) => {
      const { conversation, title, state, updatedAt } = item
      const summary = {
        conversation,
        title,
        state,
        updatedAt,
        unread: store.firstUnread(conversation),
        send: eligible(item),
      }
      if (!a.inbox) return summary
      return { ...summary, agent: publicAgent(item.route), preview: item.preview }
    })
    return { value: a.inbox ? { chats, bots: bots() } : chats }
  }
  if (a.op === 'receipt') {
    need(source, 'Device access denied')
    return { value: store.receipt(requestKey(grant, a.requestId), source) ?? null }
  }
  if (a.op !== 'create') {
    const { conversation } = a
    need(text(conversation), 'Unknown conversation')
    const binding = store.binding(conversation)
    function visibleStream() {
      const stream = control.stream(conversation)
      if (stream?.turnId && !store.visibleTurn(conversation, stream.turnId)) return
      if (!stream?.permission || (stream.permission.once?.length && permits(grant, 'approval'))) return stream
      const { permission, ...publicState } = stream
      return { ...publicState, needsApproval: true }
    }
    switch (a.op) {
      case 'preview': {
        const [summary] = store.list(conversation)
        return {
          value: {
            state: summary.state,
            last: store.history(conversation, undefined, 1)?.at(-1)?.id,
            stream: visibleStream(),
          },
        }
      }
      case 'attachment': {
        const image = store.attachment(conversation, a.item, a.marker)
        return { value: { mimeType: image.mimeType, data: Buffer.from(image.bytes).toString('base64') } }
      }
      case 'history': {
        const active = visibleStream()
        const summary = store.list(conversation)[0]
        return {
          value: {
            items: store.history(conversation, a.before, a.limit),
            send: eligible(summary),
            title: summary.title,
            state: summary.state,
            agent: publicAgent(summary.route),
            bot: bots().find((b) => b.home === conversation),
            unread: store.firstUnread(conversation),
            ...(active?.streaming ? { stream: active } : {}),
          },
        }
      }
      case 'markRead':
        return { value: store.markRead(conversation, a.item, () => requireCurrentGrant(grant)) }
      case 'stop':
        if (!store.visibleTurn(conversation, a.attempt)) return { value: false }
        return { value: control.stop(conversation, a.attempt) }
      case 'answer':
        if (!store.visibleTurn(conversation, a.attempt)) return { value: false }
        return { value: control.answer(conversation, a) }
      case 'send': {
        need(source && binding.route && binding.storage, 'Device access denied')
        const agent = savedRoute(binding.route)
        const saved = store.list(conversation)[0]
        need(env, 'Missing caller environment')
        need(
          hostRoute(agent, env).binary === agent.binary &&
            binding.storage === conversationBinding(agent, env).storage &&
            canSend(source, agent, {
              mode: saved.workMode ?? 'self',
              auto: saved.permissions === 'auto',
              settings: profile,
            }),
          'Start a compatible chat',
        )
        await checkLogin(agent, saved.workMode === 'workers', requestKey(grant, a.requestId))
        return applyConversation(
          ws,
          {
            op: 'send',
            conversation,
            storage: binding.storage,
            request: requestKey(grant, a.requestId),
            body: a.body,
            images: images(agent, a.attachments),
          },
          signal,
          source,
        )
      }
    }
  }
  const { agent, mode, auto } = newAgent(a.agent, a.model)
  need(source && env, 'Device access denied')
  await checkLogin(agent, mode === 'workers', requestKey(grant, a.requestId))
  const binding = conversationBinding(agent, env)
  return applyConversation(
    ws,
    {
      op: 'send',
      binding,
      request: requestKey(grant, a.requestId),
      body: a.body,
      images: images(agent, a.attachments),
      options: { bot: a.bot, workMode: mode, permissions: auto ? 'auto' : 'ask', defaultPermissions: auto },
    },
    signal,
    source,
  )
}
