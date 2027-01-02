import { hostRoute } from '../../agents/agents.ts'
import { probeAuth } from '../../agents/auth.ts'
import { isolated } from '../../agents/claude.ts'
import { adapters } from '../../agents/adapters.ts'
import type { Route } from '../../types.ts'
import { imageType } from '../../store/images.ts'
import { deviceBots, saveDeviceBot } from '../../store/db/device-bots.ts'
import { conversationMethods, validUploads, type Upload } from '../../shared/protocol/actions.ts'
import { deviceCatalog, supportsImages, type ChatMode } from './device-catalog.ts'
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
  | { op: 'usage' }
  | { op: 'restartBot'; id: string; home: string }
  | { op: 'automations' }
  | { op: 'list'; inbox?: boolean }
  | { op: 'agents'; options?: boolean | 'tools'; tool?: string }
  | {
      op: 'createBot'
      id: string
      name: string
      role: string
      agent: string
      provider?: string
      execution?: ChatMode
      model?: string
    }
  | {
      op: 'editBot'
      id: string
      revision: string
      expectedHome: string | null
      name: string
      role: string
      agent: string
      execution: ChatMode
      model?: string
      provider?: string
    }
  | { op: 'history'; conversation: string; before?: string; limit?: number }
  | { op: 'attachment'; conversation: string; item: string; marker: number }
  | { op: 'receipt'; requestId: string }
  | {
      op: 'create'
      requestId: string
      body: string
      agent: string
      provider?: string
      execution?: ChatMode
      model?: string
      attachments?: Upload[]
      bot?: string
      botRevision?: string
    }
  | { op: 'send'; conversation: string; requestId: string; body: string; attachments?: Upload[] }
  | { op: 'markRead'; conversation: string; item: string }
  | { op: 'stop'; conversation: string; attempt: string }
  | ({ op: 'answer'; conversation: string } & PermissionAnswer)

function images(agent: Route, files?: Upload[]) {
  if (files === undefined) return
  need((agent.tool === 'pi' || supportsImages(agent)) && validUploads(files), 'Invalid attachments')
  return files.map((file, i) => {
    const bytes = Buffer.from(file.bytes, 'base64')
    const mimeType = imageType(bytes)
    need(mimeType, 'Invalid image')
    return { index: i + 1, bytes, mimeType }
  })
}
function publicAgent(route?: string, permissions?: 'ask' | 'auto') {
  if (!route) return
  const agent = savedRoute(route)
  return {
    tool: agent.tool,
    ...(agent.tool === 'pi' ? { provider: agent.provider } : {}),
    execution: agent.deviceMode ?? (agent.restricted ? (agent.tool === 'pi' ? 'text' : 'ask') : permissions),
    model: agent.model,
    images: supportsImages(agent),
  }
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
  function bots(history?: string) {
    if (!source || !permits(grant, 'create')) return []
    return deviceBots(source, history).map(({ id, name, role, home, route, previous, revision }) => ({
      id,
      name,
      role,
      home,
      previous,
      revision,
      agent: publicAgent(
        route,
        source.policy?.mode === 'self' && source.policy.permissions === 'auto' ? 'auto' : 'ask',
      ),
    }))
  }
  const mode = profile.workMode ?? 'self'
  function catalog() {
    need(source && env, 'Device access denied')
    return deviceCatalog(ws.root, env, source, { mode, settings: profile }, signal)
  }
  if (a.op === 'restartBot') {
    need(source, 'Device access denied')
    return { value: store.restartBot(source, a.id, a.home) }
  }
  if (a.op === 'createBot' || a.op === 'editBot') {
    need(source && env, 'Device access denied')
    if (a.agent === 'agy' || a.agent === 'pi') need(text(a.model), 'Invalid model')
    const agent = await catalog().select(a)
    const config = { id: a.id, name: a.name, role: a.role, ...conversationBinding(agent, env) }
    const permitted = (current: ReturnType<typeof settings>) =>
      (current.workMode ?? 'self') === mode &&
      canSend(source, agent, { mode, auto: a.execution === 'auto', settings: current })
    if (a.op === 'createBot') return { value: saveDeviceBot(source, config, permitted) }
    const edit = { ...config, revision: a.revision, expectedHome: a.expectedHome }
    return { value: store.editBot(source, edit, permitted) }
  }
  if (a.op === 'agents') {
    if (a.options === 'tools') return { value: catalog().tools() }
    const { agents, blocked } = await catalog().list(!!a.options, a.tool)
    if (a.tool) return { value: { agents, blocked } }
    if (!a.options) return { value: [...new Set(agents.map((row) => row.tool))] }
    return { value: { agents, blocked, bots: bots() } }
  }
  function eligible({ route, workMode, permissions, archived }: ConversationSummary) {
    if (archived) return false
    return !!(
      route &&
      source &&
      canSend(source, savedRoute(route), { mode: workMode ?? 'self', auto: permissions === 'auto', settings: profile })
    )
  }
  if (a.op === 'usage') {
    const agents = new Map<string, { tool: string; chats: number; turns: number; reported: number; tokens: number }>()
    for (const row of store.deviceUsage()) {
      const tool = publicAgent(row.route)?.tool ?? ''
      const stats = agents.get(tool) ?? { tool, chats: 0, turns: 0, reported: 0, tokens: 0 }
      stats.chats += row.chats
      stats.turns += row.turns
      stats.reported += row.reported
      stats.tokens += row.tokens
      agents.set(tool, stats)
    }
    return { value: Array.from(agents.values()) }
  }
  if (a.op === 'automations') return { value: store.deviceSchedules() }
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
        ...(item.archived && { archived: true }),
      }
      if (!a.inbox) return summary
      return { ...summary, agent: publicAgent(item.route, item.permissions), preview: item.preview }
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
      const live = control.stream(conversation)
      if (!live || (live.turnId && !store.visibleTurn(conversation, live.turnId))) return
      // A Bot speaks through the saved answer. In-flight text can include
      // commentary between tool calls. Keep the controls for this turn.
      const stream =
        live.streaming && store.isBotHome(conversation)
          ? { streaming: true, turnId: live.turnId, permission: live.permission }
          : live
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
            ...(summary.archived && { archived: true }),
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
        const agent = publicAgent(summary.route, summary.permissions)
        const bot = bots(summary.archived ? conversation : undefined).find(
          (b) => b.home === conversation || b.previous?.includes(conversation),
        )
        return {
          value: {
            items: store.history(conversation, a.before, a.limit),
            send: eligible(summary),
            title: summary.title,
            state: summary.state,
            agent,
            archived: summary.archived,
            bot: bot && summary.archived ? { ...bot, agent, revision: undefined } : bot,
            unread: store.firstUnread(conversation),
            ...(active?.streaming ? { stream: active } : {}),
          },
        }
      }
      case 'markRead':
        store.markRead(conversation, a.item, () => requireCurrentGrant(grant))
        return { value: true }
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
        const key = requestKey(grant, a.requestId)
        if (agent.tool === 'pi' && !store.receipt(key, source)) {
          if (a.attachments) {
            await catalog().select(
              { agent: 'pi', provider: agent.provider, model: agent.model, execution: agent.deviceMode },
              true,
            )
          } else if (agent.restricted || agent.deviceMode)
            need(await catalog().supportsRestrictedPi(agent.binary!), 'Pi tool controls unavailable')
        }
        await checkLogin(agent, saved.workMode === 'workers', key)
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
  const agent = await catalog().select(a, !!a.attachments)
  need(source && env, 'Device access denied')
  await checkLogin(agent, mode === 'workers', requestKey(grant, a.requestId))
  const auto = a.execution === 'auto'
  const binding = conversationBinding(agent, env)
  return applyConversation(
    ws,
    {
      op: 'send',
      binding,
      request: requestKey(grant, a.requestId),
      body: a.body,
      images: images(agent, a.attachments),
      options: { bot: a.bot, botRevision: a.botRevision, workMode: mode, permissions: auto ? 'auto' : 'ask' },
    },
    signal,
    source,
  )
}
