import path from 'node:path'
import { hostRoute } from '../../agents/agents.ts'
import { requireWorkers } from '../../agents/live.ts'
import { need } from '../../governance/git.ts'
import { conversations } from '../../store/db/conversations.ts'
import { grantRepository } from '../../store/grants/repository.ts'
import { checkSource } from '../../store/grants/source.ts'
import { scope } from '../../store/grants/devices.ts'
import { settings } from '../../store/settings.ts'
import { workspace } from '../../store/workspace.ts'
import { id } from '../../store/store.ts'
import { localOwner } from '../conversations/actions.ts'
import { canSend } from '../conversations/access.ts'
import { conversationBinding, savedRoute } from '../conversations/conversation.ts'
import { checkWorkspace } from '../automations/automation.ts'
import { ensureWake } from './wake.ts'

export async function delegateProposal(root: string, conversation: string, reply: string, env: NodeJS.ProcessEnv) {
  const ws = workspace(root)
  if (!ws.repository) return
  const store = conversations(ws, localOwner)
  const proposal = store.proposal(conversation, reply)
  if (!proposal) return
  const { request, remote, base, goal } = proposal
  const { route, storage } = store.binding(conversation)
  need(route && storage, 'Unknown work proposal')
  const agent = savedRoute(route)
  requireWorkers(agent)
  function authorize() {
    const profile = settings()
    need(
      scope(ws, remote.origin) === remote.workspace &&
        checkSource(grantRepository(), remote) === 'allowed' &&
        profile.chatPermissions === 'auto' &&
        canSend(remote, agent, { mode: 'workers', auto: false, settings: profile }) &&
        hostRoute(agent, env).binary === agent.binary &&
        conversationBinding(agent, env).storage === storage,
      'Work access unavailable',
    )
  }
  authorize()
  let run = proposal.run
  if (!run) {
    checkWorkspace(ws, base)
    const { startWork } = await import('../orchestration/leader.ts')
    const receipt = await startWork(
      root,
      localOwner,
      { conversation, request, base, goal, agent: agent.tool },
      {
        home: ws.home,
        agent,
        vendors: remote.policy?.vendors.join(',') || undefined,
        remote,
        proposal: reply,
        authorize: () => {
          authorize()
          checkWorkspace(ws, base)
        },
      },
    )
    run = receipt.run
  }
  const { name } = store.follow(conversation, run, request, remote)
  ensureWake(path.join(ws.home, id(name)), run, env)
  return run
}
