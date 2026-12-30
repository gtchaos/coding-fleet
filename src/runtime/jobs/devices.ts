import { alive, hostRoute } from '../../agents/agents.ts'
import { conversations } from '../../store/db/conversations.ts'
import { type GrantRef, sameTarget, grantRepository } from '../../store/grants/repository.ts'
import { readSource, checkSource } from '../../store/grants/source.ts'
import type { workspace } from '../../store/workspace.ts'
import { authorizeDevice } from '../conversations/access.ts'
import { localOwner } from '../conversations/actions.ts'
import { conversationBinding, savedRoute } from '../conversations/conversation.ts'
import { delegateProposal } from './delegation.ts'

export async function recoverDevices(
  ws: ReturnType<typeof workspace>,
  grant: GrantRef,
  env: NodeJS.ProcessEnv,
  wake: (id: string) => void,
) {
  authorizeDevice(ws, grant, 'chat')
  const store = conversations(ws, localOwner)
  const work = store.deviceRecovery()
  const repository = grantRepository()
  let waiting = 0,
    started = 0,
    held = 0,
    live = 0
  for (const row of work?.waiting ?? []) {
    try {
      if (row.remote_source === null) {
        waiting++
        continue
      }
      const source = readSource(row.request_id, row.remote_source)
      if (!source || !sameTarget(source, grant)) continue
      if (row.phase) {
        if (row.phase !== 'claimed' && row.phase !== 'submitting') {
          held++
          continue
        }
        if (alive(Number(row.controller_pid), String(row.created_at))) {
          live++
          continue
        }
      }
      if (checkSource(repository, source) === 'unavailable') {
        held++
        continue
      }
      const agent = savedRoute(String(row.route))
      if (
        hostRoute(agent, env).binary !== agent.binary ||
        conversationBinding(agent, env).storage !== row.native_scope
      ) {
        held++
        continue
      }
      wake(String(row.id))
      started++
    } catch {
      held++
    }
  }
  for (const row of work?.pending ?? []) {
    try {
      const source = readSource(row.request_id, row.remote_source)
      if (
        source &&
        sameTarget(source, grant) &&
        (await delegateProposal(ws.root, String(row.conversation_id), String(row.id), env))
      )
        started++
    } catch {
      held++
    }
  }
  return { waiting, started, held, live }
}

// The Server learns only whether this target still has work. A host from
// a lost Runtime may still be exiting. Wait for its exact owner to leave.
export function deviceActivity(ws: ReturnType<typeof workspace>, grant: GrantRef, hosted: (id: string) => boolean) {
  authorizeDevice(ws, grant, 'chat')
  const work = conversations(ws, localOwner).deviceRecovery()
  let active = false
  for (const row of work?.waiting ?? []) {
    try {
      const source = readSource(row.request_id, row.remote_source)
      if (!source || !sameTarget(source, grant)) continue
      if (row.phase && row.phase !== 'claimed' && row.phase !== 'submitting') continue
      if (hosted(String(row.id)) || (row.phase && alive(Number(row.controller_pid), String(row.created_at))))
        active = true
      else return 'recover'
    } catch {
      // Hold malformed provenance for local inspection.
    }
  }
  for (const row of work?.pending ?? []) {
    try {
      const source = readSource(row.request_id, row.remote_source)
      if (source && sameTarget(source, grant)) return 'recover'
    } catch {
      // A corrupt proposal must never enter the local queue.
    }
  }
  return active ? 'active' : 'idle'
}
