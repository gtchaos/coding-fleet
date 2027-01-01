import { route } from '../../agents/agents.ts'
import { need } from '../../governance/git.ts'
import { scope } from '../../devices/scope.ts'
import { deviceRegistry, permits, type GrantRef, type Access } from '../../devices/registry.ts'
import { checkSource, type RemoteSource } from '../../devices/source.ts'
import type { Settings, WorkMode } from '../../store/settings.ts'
import type { workspace } from '../../store/workspace.ts'
import type { Route } from '../../types.ts'

type Workspace = ReturnType<typeof workspace>
export function authorizeDevice(ws: Workspace, ref: GrantRef, access: Access) {
  const evidence = deviceRegistry(ws).evidence(ref)
  need(
    evidence.state === 'allowed' &&
      evidence.grant.revision === ref.revision &&
      permits(evidence.grant, access) &&
      scope(ws, ref.origin) === ref.workspace,
    'Device access denied',
  )
  return evidence.grant
}

export interface Execution {
  mode: WorkMode
  auto: boolean
  settings: Settings
}

export function canSend(source: RemoteSource, agent: Route, { mode, auto, settings }: Execution) {
  const policy = source.policy
  if (policy) {
    if (policy.vendors.length && !policy.vendors.includes(agent.vendor)) return false
    if (mode !== policy.mode || mode !== (settings.workMode ?? 'self')) return false
  }
  // A phone that can start chats chooses its mode on the first message.
  // Only an explicit Host policy ties the ceiling to the Host preference.
  if (agent.deviceMode) {
    if (
      !source.allow.includes('chat') ||
      !source.allow.includes('create') ||
      mode !== 'self' ||
      (settings.workMode ?? 'self') !== 'self'
    )
      return false
    const automatic = !policy || (policy.permissions === 'auto' && settings.chatPermissions === 'auto')
    if (auto || agent.deviceMode === 'auto')
      return automatic && auto && agent.deviceMode === 'auto' && !agent.restricted
    if (agent.deviceMode === 'edit' && !automatic) return false
    if (agent.tool === 'pi')
      return (
        (agent.deviceMode === 'read' || agent.deviceMode === 'edit') && !!agent.restricted && agent.transport !== 'acp'
      )
    if (agent.deviceMode === 'read') return false
    if (agent.tool === 'agy') return agent.transport === 'acp'
    if (agent.deviceMode === 'plan') return false
    if (agent.tool === 'codex') return agent.transport !== 'acp'
    return agent.tool === 'claude' && !!agent.restricted && agent.transport !== 'acp'
  }
  // Unmarked Auto sessions still require the explicit Host policy.
  if (auto)
    return mode === 'self' && policy?.permissions === 'auto' && settings.chatPermissions === 'auto' && !agent.restricted
  if (agent.tool === 'pi') return mode === 'self' && !!agent.restricted && agent.transport !== 'acp'
  // Only a restricted Claude process has both an isolated configuration and
  // single-use tool decisions. Never reconnect an ordinary Self session as one.
  return agent.tool === 'claude' && agent.transport !== 'acp' && (mode === 'workers' || !!agent.restricted)
}

export function admission(ws: Workspace, agent: Route, remoteOnly: () => boolean) {
  const repository = deviceRegistry(ws)
  return {
    get remoteOnly() {
      return remoteOnly()
    },
    check(source: RemoteSource, execution: Execution) {
      const state = checkSource(repository, source)
      if (state !== 'allowed') return state
      if (scope(ws, source.origin) !== source.workspace || !canSend(source, agent, execution)) return 'unavailable'
      const current = route(agent)
      if (current.binary !== agent.binary || current.vendor !== agent.vendor) return 'unavailable'
      return 'allowed'
    },
  } as const
}
