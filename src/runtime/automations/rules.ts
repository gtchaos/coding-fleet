import type { Schedule } from '../../store/db/automation-schedules.ts'
import { conversations, type AutomationDestination } from '../../store/db/conversations.ts'
import { publicationRepo } from '../../integrations/github.ts'
import { requireWorkers } from '../../agents/live.ts'
import { stateAccess } from '../../agents/doctor.ts'
import { vendorList } from '../../agents/agents.ts'
import { need } from '../../governance/git.ts'
import { savedRoute } from '../conversations/conversation.ts'
import { localOwner, bound, type Bound } from '../conversations/actions.ts'
import { requireProject, workspaceHead, type workspace } from '../../store/workspace.ts'
import { launchWork, checkWorkspace } from './automation.ts'

export type AutomationAction =
  | ({ op: 'automations' } & Bound)
  | ({ op: 'scheduleAutomation'; automation: string; schedule: Schedule; previous?: string; vendors?: string } & Bound)
  | ({ op: 'pauseSchedule'; automation: string; generation: string } & Bound)
  | ({ op: 'retryReports'; automation: string } & Bound)
  | ({
      op: 'saveAutomation'
      workBase?: string
      publication?: import('../../types.ts').WorkPublication
      resultChat?: string
      instruction: string
      destination: AutomationDestination
      vendors?: string
    } & Bound)
  | ({ op: 'runAutomation'; automation: string; request: string; vendors?: string } & Bound)
  | ({ op: 'revokeAutomation'; automation: string } & Bound)

export async function applyRule(
  ws: ReturnType<typeof workspace>,
  a: AutomationAction,
  online: (id: string, generation: string) => boolean,
) {
  const store = conversations(ws, localOwner)
  const binding = bound(store, a.conversation, a.storage)
  need(binding.route && binding.storage, 'Unknown agent')
  const target = conversations(ws, localOwner, { route: binding.route, storage: binding.storage })
  if (a.op === 'automations') {
    const rules = target.automations(a.conversation)
    for (const rule of rules) if (rule.schedule) rule.schedule.online = online(rule.id, rule.schedule.generation)
    return { value: rules }
  }
  if (a.op === 'retryReports') return { value: target.retryReports(a.conversation, a.automation) }
  if (a.op === 'pauseSchedule') {
    target.schedules.pause(a.conversation, a.automation, a.generation)
    return { value: null, stop: a.automation }
  }
  if (a.op === 'revokeAutomation') {
    target.revokeAutomation(a.conversation, a.automation)
    return { value: null, stop: a.automation }
  }
  const agent = savedRoute(binding.route)
  requireWorkers(agent)
  requireProject(ws)
  const allowed = vendorList(a.vendors)
  need(!allowed.length || allowed.includes(agent.vendor), 'Agent outside authorized vendors')
  const vendors = allowed.sort().join(',') || undefined
  if (a.op === 'saveAutomation') {
    if (a.workBase !== undefined) need(a.workBase === workspaceHead(ws), 'Work base changed')
    if (a.publication !== undefined)
      need(
        a.workBase && a.publication && a.publication.repo === publicationRepo(ws.root),
        'Publication repository changed',
      )
    const work = a.workBase === undefined ? undefined : { base: a.workBase, vendors, publication: a.publication }
    return { value: target.saveAutomation(a.conversation, a.instruction, a.destination, a.resultChat, work) }
  }
  const access = stateAccess(ws.home)
  need(access === 'ok', access + '. Run fleet doctor.')
  const rule = target.automations(a.conversation).find((r) => r.id === a.automation)
  if (!rule && a.op === 'runAutomation') {
    const prior = target.workReceipt(a.conversation, a.automation, a.request)
    if (prior) return { value: prior }
  }
  if (rule?.work) {
    need(vendors === rule.work.vendors, 'Work vendor policy changed')
    if (a.op === 'runAutomation') {
      const receipt = await launchWork(target, ws, localOwner, a.conversation, rule, a.request)
      return { value: receipt, work: receipt }
    }
    checkWorkspace(ws, rule.work.base, rule.work.publication?.repo)
  }
  if (a.op === 'scheduleAutomation') {
    checkWorkspace(ws, a.schedule?.base)
    const schedule = target.schedules.configure(a.conversation, a.automation, a.schedule, a.previous)
    return { value: null, timer: { store: target, conversation: a.conversation, id: a.automation, ws, schedule, rule } }
  }
  const receipt = target.runAutomation(a.conversation, a.automation, a.request)
  return { value: receipt, rouse: receipt.conversation }
}
