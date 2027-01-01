import { createTask, taskRoot } from './project.ts'
import { acquire } from '../../store/lock.ts'
import { remoteTargets } from './remote.ts'
import { caller } from './caller.ts'
import { readInbox } from '../../store/db/messages/message-inbox.ts'
import { isDeepStrictEqual } from 'node:util'
import { attachFiles, type DraftAttachment, type DraftImage } from '../../store/images.ts'
/** One short-lived native turn per batch of durable events. No timer invokes a model. */
import type { Attempt, Launched, Fields, Leader, Message, Run, NewRun, StartRequest, Tool, Route } from '../../types.ts'
import { instructions, cliPrefix } from '../../governance/brief.ts'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { publicationRepo } from '../../integrations/github.ts'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { leaderResult } from '../rpc/completion.ts'
import { callHost } from '../jobs/actions.ts'
import { commit, need, text, git } from '../../governance/git.ts'
import {
  promptEvents,
  pointerInstructions,
  promptBatch,
  messageFields,
  editMessage,
  autoReceipt,
  validateKey,
  actor,
  post,
  confirm,
  duplicate,
  report,
  reserve,
  settle,
  offerAgain,
  permission,
  waiting,
  noteStalled,
  resting,
} from './protocol.ts'
import {
  optionalRun,
  lookupLaunch,
  locked,
  id,
  location,
  read,
  edit,
  save,
  task,
  recordLeaderAction,
  managedLeader,
} from '../../store/store.ts'
import { workspace, workspaceHead, requireProject, checkoutIdentity } from '../../store/workspace.ts'
import { conversations, type WorkOrigin, type FollowUp } from '../../store/db/conversations.ts'
import { binding } from '../../store/db/runs/binding.ts'
import { generateId } from '../../store/db/generated-id.ts'
import { checkNewRunName, runDirectory, runId } from '../../store/db/runs/run-store.ts'
import { progress } from '../../store/view.ts'
import { turnLimit, idleTurns, asked, mayTurn, outagePause, quiet, repairsLeft } from '../../store/rules.ts'
import { adapters } from '../../agents/adapters.ts'
import { checkStart, nativeModels } from '../../agents/doctor.ts'
import {
  attached,
  exited,
  identified,
  resumable,
  stopRequested,
  stalled,
  stalledAudit,
  recovery,
  capabilities,
  discover,
  route,
  invocation,
  execute,
  observe,
  cleanEnv,
  vendorList,
} from '../../agents/agents.ts'

import { claiming, SessionBusy } from '../agent-session/session.ts'
import { references } from '../../paths.ts'
const workflow = fileURLToPath(new URL('fleet.md', references))

export function runCatalog({ runDir, list }: ReturnType<typeof location>) {
  const names: string[] = []
  const prior = list
    .flatMap((n) => {
      const s = optionalRun(runDir(n), 'none')
      if (s) names.push(n)
      if (!s?.leader) return []
      const attempts: Attempt[] = s.leader.attempts
      return attempts.flatMap((r) =>
        r?.agent && (r.state === 'passed' || r.failure)
          ? [
              {
                agent: r.agent,
                state: r.state,
                failure: r.failure,
                at: typeof r.startedAt === 'string' ? r.startedAt : s.updated,
              },
            ]
          : [],
      )
    })
    .sort((a, b) => b.at.localeCompare(a.at))
  return { names, prior }
}

export function choose(repo: string, a: Fields): Route
export function choose(repo: string, a: Fields, draft: true): Route | undefined
export function choose(repo: string, a: Fields, draft = false) {
  const found = discover()
  const tool = a.agent
  if (!tool || tool === 'auto') {
    // Prior turns can inform the ranking, never the executable path.
    const allowed = vendorList(a.vendors)
    const candidates = capabilities(found).filter(
      (c) =>
        c.installed &&
        (!a.transport || c.transports.includes(a.transport)) &&
        (!a.effort || c.effort) &&
        (c.vendor === 'backend' ? a.provider && a.model : !a.provider || a.provider === c.vendor) &&
        (!allowed.length || allowed.includes(c.vendor === 'backend' ? vendorList(a.provider)[0] : c.vendor)),
    )
    const prior = a.catalog?.prior as ReturnType<typeof runCatalog>['prior'] | undefined
    const ranked = prior ?? runCatalog(location(repo)).prior
    const hints = Object.entries(adapters).filter(([, adapter]) => a.model && adapter.modelHint?.test(a.model))
    const routes = candidates.flatMap((c) => {
      const pattern = adapters[c.tool as Tool].modelPattern
      if (a.model && pattern && !pattern.test(a.model)) return []
      if (hints.length && c.vendor !== 'backend' && !hints.some(([tool]) => tool === c.tool)) return []
      const history = ranked.filter(
        (r) => r.agent.tool === c.tool && (c.vendor !== 'backend' || r.agent.provider === a.provider),
      )
      const success = history.find((r) => r.state === 'passed')
      const model = a.model ?? (c.requiresModel ? success?.agent.model : undefined)
      if (c.requiresModel && !model) return []
      return [
        {
          agent: route({ ...a, tool: c.tool, model }),
          failed: !!history[0]?.failure,
          rank: success ? ranked.indexOf(success) : Infinity,
        },
      ]
    })
    need(!a.model || routes.length <= 1, 'Ambiguous model. Specify --agent TOOL')
    const best = routes.sort((a, b) => Number(a.failed) - Number(b.failed) || a.rank - b.rank)[0]
    if (!best && candidates.length === 1 && !a.model && allowed.includes(candidates[0].vendor)) {
      const only = candidates[0].tool as Tool
      const models = nativeModels(repo, only, found[only])
      if (models.length === 1) return route({ ...a, tool: only, model: models[0].model })
    }
    // A blank dashboard can offer /login and /agents before a provider is configured.
    if (!best && draft && !a.provider && !a.model && !a.effort && !a.transport) return
    need(
      capabilities(found).some((c) => c.installed),
      'No coding agent found. Install Claude Code, Codex or another supported CLI and sign in. fleet doctor shows what Fleet can see.',
    )
    need(
      best,
      'No eligible leader. Use fleet discover --models and specify --agent, --model or --provider as required.',
    )
    return best.agent
  }
  need(tool && Object.hasOwn(found, tool), 'No direct leader. Check fleet discover or specify --agent and its model.')
  return route({ tool, provider: a.provider, model: a.model, effort: a.effort, transport: a.transport })
}

// Phase 0: an explicit local delegation of the approved brief only. No transcript,
// chat session, publication grant or arbitrary launch options cross the boundary.
export async function startWork(
  repo: string,
  owner: string,
  {
    conversation,
    request,
    base,
    goal,
    agent,
  }: { conversation: string; request: string; base: string; goal: string; agent: Tool },
  host?: {
    home: string
    agent: Route
    vendors?: string
    authorize: () => void
    automation?: WorkOrigin['automation']
    remote?: WorkOrigin['remote']
    proposal?: string
  },
) {
  need(!caller().role, 'Only the owner can start work')
  validateKey(request)
  const origin = conversations(workspace(repo), owner).origin(
    conversation,
    request,
    base,
    host?.automation,
    host?.remote,
  )
  if (host?.proposal) origin.proposal = host.proposal
  const key =
    'work:' +
    createHash('sha256')
      .update(JSON.stringify([owner, request]))
      .digest('hex')
  const { dir, duplicate } = await start(
    repo,
    {
      ...host?.agent,
      agent,
      vendors: host?.vendors,
      key,
      permissions: host?.automation || host?.proposal ? 'auto' : 'ask',
      publish: host?.automation?.publication?.mode,
      multiline: true,
    },
    goal,
    host,
    origin,
  )
  return { run: runId(dir), duplicate }
}

// A retry reads the original receipt even if its CLI disappeared or HEAD advanced.
export async function start(
  repo: string,
  a: Fields,
  goal: string,
  host?: {
    home: string
    agent: Route | (() => Promise<Route | undefined>)
    authorize: () => void
    uploads?: { digest: string; files: DraftAttachment[] }
  },
  origin?: WorkOrigin,
) {
  need(!a.team || host, 'Team membership requires a remote launch')
  if (a.key === undefined) return { dir: await bootstrap(repo, a, goal), duplicate: false }
  validateKey(a.key)
  const { root, home } = location(repo)
  if (host) need(host.home === home, 'Workspace changed')
  const request = JSON.stringify([
    root,
    goal,
    a.run,
    a.agent ?? 'auto',
    a.provider,
    a.model,
    a.effort,
    a.transport,
    vendorList(a.vendors).sort(),
    a.timeout,
    a.permissions ?? 'auto',
    a.publish,
    ...(a.members === undefined ? [] : [a.members]),
    ...(host && a.team ? [{ team: a.team }] : []),
    ...(host?.uploads ? [{ attachments: host.uploads.digest }] : []),
    ...(origin ? [origin] : []),
  ])
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  function lookup() {
    const receipt = lookupLaunch({ home, root }, a.key)
    if (!receipt) return
    const { dir } = receipt
    const prior = binding.run(receipt, () => optionalRun(dir)?.startRequest)
    need(prior && prior.key === a.key, 'Launch receipt unavailable. Inspect the original run before retrying')
    need(prior.request === request, 'Start key already used for a different request')
    return { dir, duplicate: true }
  }
  const prior = locked(home, lookup, '.starting', !host)
  if (prior) return prior
  // A Device supplies a tool name. Resolve its route only on a receipt miss.
  const selection = host ? host.agent : choose(repo, a)
  const agent = typeof selection === 'function' ? await selection() : selection
  need(agent && (!host || agent.tool === a.agent), 'Agent unavailable')
  if (!host) checkStart(root, agent, a.permissions !== 'ask')
  const release = acquire(home, '.starting', !host)
  need(release, 'Fleet lock busy')
  try {
    host?.authorize()
    return (
      lookup() ?? {
        dir: await createRun(
          repo,
          a,
          goal,
          agent,
          { key: a.key, request, origin },
          host?.uploads?.files,
          host?.home,
          host?.authorize,
        ),
        duplicate: false,
      }
    )
  } finally {
    release()
  }
}

export function bootstrap(
  repo: string,
  a: Fields,
  goal: string,
  agent = choose(repo, a),
  startRequest?: { key: string; request: string },
  images?: DraftImage[],
) {
  if (!startRequest) checkStart(repo, agent, a.permissions !== 'ask')
  return createRun(repo, a, goal, agent, startRequest, images)
}
export async function createRun(
  repo: string,
  a: Fields,
  goal: string,
  agent: Route,
  startRequest?: StartRequest,
  images?: DraftAttachment[],
  expectedHome?: string,
  authorize: () => void = () => {},
) {
  need(!caller().role, 'Agents cannot recursively start leaders')
  const name = id(a.run ?? 'run-' + randomUUID().slice(0, 8))
  const ws = location(repo, name)
  need(!expectedHome || ws.home === expectedHome, 'Workspace changed. Reopen Fleet before sending.')
  if (a.publish) requireProject(ws)
  const { root, home } = ws
  need(!ws.dir || path.dirname(ws.dir) === home, 'Run already exists in folder history. Choose a new name.')
  need(!ws.dir, 'Run already exists. Choose a new name.')
  const expectedOrigin = checkNewRunName(ws, name, a.expectedOrigin)
  const vendors = vendorList(a.vendors)
  need(!vendors.length || vendors.includes(agent.vendor), 'Leader outside authorized vendors')
  const leader: Leader = { id: 'leader', agent, goal, attempts: [], state: 'queued', timeout: a.timeout }
  const state: NewRun = {
    name,
    mail: [],
    root,
    startRequest,
    ...(startRequest && a.team ? { remoteTeam: a.team } : {}),
    vendors,
    base: workspaceHead(ws),
    tasks: [],
    limit: 0,
    audits: [],
    leader,
    permissions: a.permissions ?? 'auto',
    autoPublish: a.publish,
  }
  const origin = startRequest?.origin
  if (origin) {
    need(origin.base === state.base, 'Work base changed. Confirm the new commit before starting.')
    const current = conversations(ws, origin.owner).origin(
      origin.conversation,
      origin.request,
      origin.base,
      origin.automation,
      origin.remote,
    )
    need(current.scope === origin.scope, 'Workspace changed')
  }
  const first = post(
    state,
    'user',
    'leader',
    goal,
    undefined,
    'objective',
    origin?.automation ? { automation: origin.automation.id } : {},
    !!a.multiline,
  )
  const run = generateId('run')
  const dir = path.join(home, run)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const launch = { run, first, attachments: images, expectedOrigin }
  if (a.members === undefined) save(dir, state, launch)
  else {
    need(!ws.repository && !a.publish, 'Open a non-Git parent folder to start a multi-repo task')
    const {
      root: taskDir,
      task,
      discard,
    } = await createTask(root, a.members, run, authorize).catch((error) => {
      if (expectedHome && startRequest) throw Error('Project unavailable')
      throw error
    })
    try {
      authorize()
      // A launcher predating projects may share the profile with a managed
      // build. Its native session must also open in the isolated task.
      save(dir, { ...state, root: taskDir, project: task }, launch)
    } catch (error) {
      await discard()
      throw error
    }
  }
  return dir
}

function latestIdentifiedAttempt(c: Fields): Attempt | undefined {
  for (let i = c.attempts.length - 1; i >= 0; i--) {
    const r = c.attempts[i]
    if (r.agent && (r.agent.tool !== c.agent.tool || r.agent.vendor !== c.agent.vendor)) break
    if (identified(r)) return r
    if (r.handoff) break
  }
}

/** Returns why a paused/blocked leader cannot be resumed directly by typing in TUI Chat, if any. */
export function leaderBlockReason(row: Fields): string | undefined {
  if (row.task !== 'leader') return
  const phase = row.phase ?? row.state
  if (phase !== 'blocked' && row.state !== 'stale') return
  if (row.failure === 'login_required') return 'Sign in locally · then resume'
  if (row.failure === 'quota_exhausted') return 'Quota exhausted · fleet handoff leader'
  if (row.evidence === 'mismatch' || row.unexpectedModel) return 'Session conflict · inspect history'
  if (row.gate) return 'Decision pending'
}

export const chatReadOnly = (row: Fields) =>
  row.interactive ||
  (row.task === 'leader'
    ? !!leaderBlockReason(row)
    : row.task === 'review' ||
      row.state === 'stale' ||
      [
        'done',
        'passed',
        'superseded',
        'host_change_required',
        'checking',
        'verification_failed',
        'inspection_required',
        'modified',
        'mismatch',
        'rejected',
      ].includes(row.phase ?? row.state))

/** Human-only TUI Chat send: settles a stale attempt or unblocks a paused leader unless hard-blocked. */
export function chatSendLeader(dir: string, body: string, { transferId, images }: Fields = {}) {
  return edit(
    dir,
    (s) => {
      need(!caller().role, 'Only a user can continue a paused leader')
      const c = s.leader
      need(c, 'No managed leader. Use the original host.')
      need(!attached(c), 'Session already attached')
      if (transferId !== undefined)
        need(
          transferId === (c.attempts.findLast((r: Attempt) => r.handoff)?.id ?? null),
          'Leader changed. Reopen the conversation.',
        )
      const last = c.attempts.at(-1)
      if (c.state === 'running' && last?.owner && exited(last)) {
        observe(c.agent.tool, last)
        last.state = 'interrupted'
        settle(s, last)
        c.state = 'blocked'
      }
      if (c.state === 'blocked') {
        need(last?.failure !== 'login_required', 'Sign in locally first, then run fleet resume leader.')
        need(last?.failure !== 'quota_exhausted', 'Quota exhausted. Use fleet handoff leader.')
        need(
          last?.evidence !== 'mismatch' && !last?.unexpectedModel,
          'Session conflict. Inspect fleet history before continuing.',
        )
        need(!c.gate, 'Resolve the pending decision first.')
        delete c.userStopped
        delete c.error
        delete c.preflight
        c.state = 'idle'
      }
      return attachFiles(dir, post(s, 'user', 'leader', body, undefined, 'message', {}, true), images)
    },
    'pending',
  )
}

// Only an explicit explanation may accompany the gated result. Never use
// a turn's last answer, which may contain private implementation details.
export function explainWork(dir: string, audit: string, body: string) {
  need(
    text(body) && body.isWellFormed() && body.length <= 2000,
    'Expected a one-line explanation of up to 2000 characters',
  )
  return edit(dir, (s) => {
    need(actor(s) === 'leader' && s.leader, 'Only a running leader can explain work')
    need(s.startRequest?.linked, 'Only a linked leader can explain work')
    const latest = s.audits.at(-1)
    need(
      latest && !latest.plan && latest.id === audit && latest.state === 'pass',
      'Expected the current passing code audit',
    )
    const previous = s.leader.rationale
    if (previous?.audit === audit) {
      need(previous.body === body, 'Explanation changed')
      return
    }
    need(!s.leader.userStopped && !s.leader.gate && s.gated !== audit, 'Cannot explain this result')
    s.leader.rationale = { audit, body }
  })
}

// Unlike a worker's blocking ask, a leader leaves a question and ends
// its turn. Bind to the attempt, not the token of a warm process.
export function askOwner(dir: string, body: string, key: string) {
  validateKey(key)
  return editMessage(dir, key, (s, receipt) => {
    need(actor(s) === 'leader' && s.leader, 'Only a running leader can ask the owner')
    const attempt = s.leader.attempts.at(-1)!.id
    const prior = duplicate(receipt, 'leader', 'user', 'question', body)
    if (prior) {
      need(prior.attempt === attempt, 'Question belongs to an earlier attempt')
      return prior
    }
    need(!s.ref && !s.tasks.length && !s.leader.gate && !s.leader.userStopped, 'Only before planning')
    return post(s, 'leader', 'user', body, attempt, 'question', { key }, true)
  })
}

// An explicit follow-up goes to the linked leader, not to the conversation's
// agent or whichever Run was opened last. A handoff invalidates a queued draft.
export function followWork(
  repo: string,
  owner: string,
  input: {
    conversation: string
    run: string
    request: string
    transferId: string | null
    body: string
    question?: string
  },
  remote?: WorkOrigin['remote'],
) {
  need(!caller().role, 'Only the owner can follow up')
  const { conversation, run, request, transferId, body, question } = input
  if (question !== undefined) need(text(question), 'Invalid question ID')
  need(transferId === null || text(transferId), 'Missing leader target')
  validateKey(request)
  const ws = workspace(repo)
  const { target } = conversations(ws, owner).follow(conversation, run, request, remote)
  const dir = runDirectory(ws, run)
  const key =
    'follow:' +
    createHash('sha256')
      .update(JSON.stringify([owner, request, transferId]))
      .digest('hex')
  return binding.run({ dir, id: run }, () => {
    const message = send(dir, 'leader', body, { key, transferId, multiline: true, replyId: question }, target)
    return { run, message: message.id }
  })
}

export function send(
  dir: string,
  to: string,
  body: string,
  {
    asking,
    expected,
    transferId,
    replyId,
    key,
    remoteTarget,
    attachmentDigest,
    required = false,
    multiline = false,
    images,
    ...metadata
  }: Fields = {},
  follow?: FollowUp,
) {
  return editMessage(
    dir,
    key,
    (s, receipt) => {
      const from = actor(s)
      const fields = messageFields(metadata)
      const kind = asking ? 'question' : replyId ? 'reply' : 'message'
      const target = s.tasks.find((t) => [from, to].includes(t.id))?.id
      if (required)
        need(
          ['leader', 'user'].includes(from) && target === to && kind === 'message',
          'Require ACK only for worker instructions',
        )
      if (remoteTarget !== undefined) {
        need(from === 'user' && key && kind === 'message', 'Invalid remote chat')
        if (receipt)
          need(
            receipt.remoteTarget === remoteTarget &&
              receipt.to === to &&
              receipt.body === body &&
              receipt.attachmentDigest === attachmentDigest,
            'Request changed',
          )
        else {
          const owner = to === 'leader' ? s.leader : s.tasks.find((t) => t.id === to)
          need(remoteTargets(to, owner).expected === remoteTarget, 'Recipient changed')
        }
      }
      const prior = duplicate(receipt, from, to, kind, body, target)
      if (prior) {
        need(
          prior.subject === fields.subject &&
            prior.priority === fields.priority &&
            prior.threadId === (fields.threadId ?? replyId) &&
            isDeepStrictEqual(prior.payload, fields.payload) &&
            prior.reply === replyId,
          'Key already used for a different event',
        )
        need(!!prior.required === required, 'Changed acknowledgement requirement')
        need(!asking || prior.attempt === caller().turn, 'Question belongs to an earlier attempt')
        return prior
      }
      if (replyId) {
        const answer = s.mail.find((m) => m.reply === replyId)
        if (from === 'user' && to === 'leader') {
          need(follow, 'Answer this question from its conversation')
          const question = s.mail.find((m) => m.id === replyId)
          need(
            question?.kind === 'question' && question.to === 'user' && question.from === 'leader' && !answer,
            'Unknown or answered leader question',
          )
          const last = s.leader?.attempts.at(-1)
          need(s.leader && last && last.id === question.attempt && !s.ref && !s.tasks.length, 'Stale leader question')
          need(!s.leader.gate && !s.leader.userStopped && !attached(s.leader), 'Leader unavailable')
        }
        if (answer) {
          need(answer.from === from && answer.body === body, 'Question already answered')
          return { ...answer, duplicate: true }
        }
        confirm(s.mail.find((m) => m.id === replyId)!, from)
      }
      need(
        from !== to && (from === 'user' || from === 'leader' || ['user', 'leader'].includes(to)),
        'Invalid recipient',
      )
      let attempt = asking ? caller().turn : undefined
      if (to === 'leader') {
        need(s.leader, 'No managed leader. Use the original host.')
        if (follow) need(!s.leader.userStopped && !s.leader.gate && !attached(s.leader), 'Leader unavailable')
        if (follow?.repair)
          need(s.pr?.number === follow.repair.number && s.pr.head === follow.repair.head, 'PR changed. Reopen repair.')
        if (transferId !== undefined)
          need(
            transferId === (s.leader.attempts.findLast((r: Attempt) => r.handoff)?.id ?? null),
            'Leader changed. Reopen the conversation.',
          )
        need(
          s.leader.state !== 'blocked' && mayTurn(s.leader, [{ from, kind }]),
          'Leader paused or turn budget exhausted. Inspect fleet history.',
        )
      } else if (to !== 'user') {
        const t = task(s, to)
        need(!attached(t), 'Session already attached')
        need(
          !t.checking &&
            [
              'running',
              'native',
              'claimed',
              'pending',
              'failed',
              'timed_out',
              'interrupted',
              'no_output',
              'dispatch_failed',
              'dispatching',
            ].includes(t.state),
          'Task has no active inbox',
        )
        attempt = ['claimed', 'dispatching', 'dispatch_failed'].includes(t.state) ? undefined : t.attempts.at(-1)?.id
        need(expected === undefined || expected === (attempt ?? null), 'Task attempt changed')
      }
      if (asking) need(!['user', 'leader'].includes(from), 'Only workers can ask')
      if (from === 'leader' && to !== 'user') recordLeaderAction(s)
      return attachFiles(
        dir,
        post(
          s,
          from,
          to,
          body,
          attempt,
          kind,
          { ...fields, key, ...(remoteTarget ? { remoteTarget, attachmentDigest } : {}), reply: replyId, required },
          multiline,
        ),
        images,
      )
    },
    replyId,
    follow,
  )
}

export function reply(dir: string, question: string, body: string) {
  const s = readInbox(dir, { id: question })
  const q = s.mail.find((m) => m.kind === 'question' && m.to === actor(s))
  need(q, 'Unknown question')
  return send(dir, q.from, body, { expected: q.attempt, replyId: question })
}

// Like Orca's short guide: a session that already holds the full brief gets only what changed.
export function leaderPrompt(s: Run, batch: Message[], rules: string, briefed = false) {
  const leader = managedLeader(s)
  const live = !!leader.attempts.at(-1)?.live
  const events = promptEvents(batch, live || !!leader.attempts.at(-1)?.acp, live || s.base === '')
  const pointers = events.some((event) => 'read' in event)
  if (s.base === '') {
    return [
      s.project
        ? 'Multi-repo task. Work only in these independent worktrees under the current folder: ' +
          JSON.stringify(s.project.members.map((m) => m.name)) +
          '. Check each repository separately. Do not publish or merge from this chat.'
        : 'Folder mode. Answer directly. Respect scope and approvals. Use your native tools and local skills.',
      s.project
        ? 'Fleet review and delivery need a separate governed Run in each repository.'
        : 'Fleet teams, worktrees, forks and delivery require a Git repository with a commit and a new Run.',
      'Fleet confirms ordinary user messages on success.',
      pointers || events.some((m) => m.action !== 'auto')
        ? cliPrefix(s) + ' Reply to questions and ack required messages.'
        : '',
      pointers ? pointerInstructions : '',
      'Incoming events: ' + JSON.stringify(events),
    ]
      .filter(Boolean)
      .join('\n')
  }
  const lines = [
    briefed ? 'Turn one holds the full rules.' : rules,
    cliPrefix(s),
    pointers ? pointerInstructions : '',
    'If a fleet command fails, follow its next step or stop. Never bypass it.',
    live
      ? 'Fleet automatically confirms user events without required=true on success. Give one direct answer without a preamble.'
      : '',
    events.some((m) => m.action === 'ack') ? 'After handling, ack ID [ID ...] together.' : '',
    events.some((m) => m.action === 'reply') ? 'Answer questions with reply ID --message TEXT.' : '',
    events.some((m) => m.redelivered) ? 'Check prior effects before replay.' : '',
    !s.ref ? 'For chat or discussion only, reply directly. Honor authorized explicit user requests to delegate.' : '',
  ]
  if (!briefed) {
    lines.push(
      'Consult ' + workflow + ' as needed.',
      'Installed local agents: ' +
        (Object.keys(discover()).join(', ') || 'none') +
        '. Do not run fleet doctor or fleet discover unless needed.',
      'Authorized vendors: ' +
        (s.vendors?.length
          ? s.vendors.join(', ')
          : leader.agent.vendor +
            ', and the vendor of any agent the user names for the work. Ask before sharing with another') +
        '. Prefer independent vendors or record singleVendorReason.',
      s.startRequest?.linked
        ? 'If you need clarification before planning, use fleet ask --owner --key UNIQUE TEXT and end the turn. Wait for the owner’s reply.'
        : 'Before a task exists, ask the user in your reply and end the turn. No native ask tool reaches them.',
      s.startRequest?.linked
        ? 'For a passing code audit, gate --audit-id ID --rationale TEXT can include a short, shareable reason in the Conversation. Keep private details out.'
        : '',
      'Fleet provides the roster. Say what changed and what you need, without a task table.',
      !s.ref
        ? 'For code, fleet init FILE with name ' +
            s.name +
            ', base ' +
            s.base +
            '. Omit branch for a dedicated integration branch unless the user specified one. Choose small, standard or complex. Complex requires a design and audit --design before dispatch.'
        : '',
      'Run dispatch TASK for ready CLI work. Forward fleet brief TASK or fleet brief review for native work and verify receipts. Wait for finish TASK, then audit and gate. An audit or verification reports back like a worker: end the turn after its receipt.',
      'Run Fleet commands separately. Never poll, self-approve, merge, or bypass Fleet via Git or gh.',
      'Only on user request, after verifying an open PR: pr notify [number or URL] --channel=CHANNEL --mention=aliases --request=review|merge. Clarify ambiguous targets. Wait for confirmation. Never retry.',
      s.autoPublish === 'merge'
        ? 'After gate, pr create on the default base. Fleet owns merge. Leave reviews and discussions to reviewers.'
        : s.autoPublish
          ? 'After gate, pr create' + (s.autoPublish === 'draft' ? ' --draft only.' : '.')
          : 'Require a human pr allow grant before pr create. Match draft mode.',
    )
  }
  if (events.some((m) => 'failure' in m && m.failure === 'quota_exhausted'))
    lines.push('Preserve work. Hand off only to a pinned alternative.')
  if (s.ref) {
    const summary = progress(s)
    const active = Object.fromEntries(
      Object.entries(summary).filter(([, value]) => Array.isArray(value) && value.length),
    )
    lines.push('Progress: ' + JSON.stringify({ nextAction: summary.nextAction, ...active }))
    if (summary.login.length) lines.push('Wait for sign-in and user resume. Never request credentials.')
    if (summary.stopped.length) lines.push('Wait for the user.')
    if (summary.exhausted.length)
      lines.push('Leave ' + summary.exhausted.join(', ') + ' to the user. Never grant --once. Go on with the rest.')
  }
  return [...lines, 'Incoming events: ' + JSON.stringify(events)].filter(Boolean).join('\n')
}

// Apply the budget to the current queue while holding the state lock.
export function checkTurnBudget(s: Run, pending: Message[]) {
  const leader = managedLeader(s)
  if (mayTurn(leader, pending)) return true
  // Defer every admission until the pending audit can credit its turn, even if unrelated mail arrives.
  if (s.audits.at(-1)?.state === 'running' && !stalledAudit(s)) return false
  leader.state = 'blocked'
  leader.error = 'Turn budget exhausted'
  return false
}

// Both transports enter and leave a turn under the store lock. Session startup,
// handoff and process recovery stay with the transport that owns the process.
export function beginLeaderTurn(s: Run, attempt: Attempt, batch: Message[], rules: string) {
  const leader = managedLeader(s),
    previous = leader.attempts.at(-1)
  reserve(batch, attempt.id)
  attempt.asked = asked(batch) || undefined
  leader.state = 'running'
  delete leader.preflight
  delete leader.error
  delete leader.gate
  // Refresh the full brief after ten turns or a break in session continuity.
  const continued = attempt.live
    ? previous?.state === 'passed' && previous.session === attempt.session
    : attempt.resuming
  const taken = leader.attempts.findLastIndex(
    (r: Attempt) => r.briefed && r.state === 'passed' && r.session === attempt.session,
  )
  const briefed = !!continued && taken >= 0 && leader.attempts.length - taken <= 10
  attempt.briefed = !briefed || undefined
  attempt.mark = leader.actions ?? 0
  leader.attempts.push(attempt)
  return leaderPrompt(s, batch, rules, briefed)
}

export function finishLeaderTurn(s: Run, attempt: Attempt) {
  const leader = s.leader,
    stored = leader?.attempts.at(-1)
  // An attempt ends once. Whoever released or recovered its session first has settled it, and a
  // live session's last word, arriving after that, changes nothing.
  if (!leader || stored?.id !== attempt.id || stored.state !== 'running') {
    if (attempt.live) return
    throw Error('Leader changed')
  }
  if (stopRequested(attempt)) leader.userStopped = true
  if (attempt.live && leader.userStopped) {
    attempt.state = 'interrupted'
    attempt.success = false
    attempt.error = 'user_stopped'
  }
  if ((attempt.live || s.base === '') && attempt.state === 'passed') {
    for (const m of s.mail ?? []) if (m.turn === attempt.id && !m.ack && autoReceipt(m)) confirm(m, 'leader')
  }
  // Successful work commands count even if the agent later fails in the same turn.
  attempt.progressed = !!stored.progressed || (leader.actions ?? 0) > (attempt.mark ?? 0)
  Object.assign(stored, attempt)
  settle(s, stored)
  if (attempt.state === 'passed') offerAgain(s, attempt.id)
  leader.state = attempt.state === 'passed' && !leader.userStopped ? 'idle' : 'blocked'
  leader.error = attempt.error
  if (attempt.state === 'passed') checkTurnBudget(s, waiting(s))
  resumeLater(s, stored)
  if (attempt.answer && attempt.evidence !== 'mismatch')
    post(s, 'leader', 'user', report(attempt.answer).trim().slice(0, 4000) || '(empty)', undefined, 'message', {}, true)
}

/** An outage says nothing about the work, so it needs no decision from a person. The confirmed session continues after
 *  a pause, a few times in a row at most. The event is saved with the Run, so any later wake can take it up. */
function resumeLater(s: Run, attempt: Attempt) {
  const leader = managedLeader(s)
  const pause = outagePause(leader)
  if (leader.state !== 'blocked' || leader.userStopped || !pause || !recovery(attempt).canResume) return
  leader.state = 'idle'
  leader.error = (attempt.error ?? 'Agent unavailable').slice(0, 300) + ' · Fleet continues in ' + pause + 's'
  post(
    s,
    'user',
    'leader',
    'The last turn was cut off before it ended. Inspect history and the actual diff, then continue. Never repeat uncertain effects.',
    attempt.id,
    'resume',
    { notBefore: new Date(Date.now() + pause * 1000).toISOString() },
  )
}

/** Settle a leader whose process died, then continue it as after any other outage. */
export function continueLostLeader(dir: string) {
  return edit(dir, (s) => {
    const c = s.leader
    if (c?.state !== 'running' || !stalled(c)) return false
    const turn = c.attempts.at(-1)!
    observe(c.agent.tool, turn)
    loseTurn(s, turn, 'The process running the leader exited')
    return s.leader?.state === 'idle'
  })
}

/** End a turn whose process went away in the middle of it. */
export function loseTurn(s: Run, attempt: Attempt, reason: string) {
  const c = managedLeader(s)
  attempt.state = 'interrupted'
  attempt.error = reason
  attempt.failure ??= 'unavailable'
  settle(s, attempt)
  if (stopRequested(attempt)) c.userStopped = true
  c.state = 'blocked'
  c.error = reason
  resumeLater(s, attempt)
}

// Steps of the workflow that only the leader can take.
const leaderSteps = [
  'dispatch_required',
  'inspect_required',
  'integration_required',
  'repair_required',
  'design_review_required',
  'review_required',
  'gate_required',
]
/** A leader that ends its turn with work it could do, and with nothing left that would wake it, stops the Run without
 *  anyone noticing. Say so once for each state of the work. A second silence is its answer. The host asks after it has
 *  delivered the turn's outcome, because this reads Git and may fail. */
export function remindUnfinished(dir: string) {
  try {
    const note = unfinished(read(dir))
    if (note)
      edit(dir, (s) => {
        if (mayRemind(s) && !s.mail.some((m) => m.key === note.key))
          post(s, 'user', 'leader', note.body, undefined, 'next_step', { key: note.key })
      })
  } catch {
    // A missing branch shows in status. It must not cost the turn that just ended.
  }
}
const mayRemind = (s: Run) => !!s.ref && s.leader?.state === 'idle' && !s.leader.userStopped && quiet(s)
function unfinished(s: Run) {
  if (!s.ref || !mayRemind(s)) return
  const { nextAction, stopped, input, login, ready, inspect, integrate } = progress(s)
  if (stopped.length || input.length || login.length) return
  const publish = nextAction === 'ready' && !!s.autoPublish
  if (!publish && !leaderSteps.includes(nextAction)) return
  if (nextAction === 'repair_required' && repairsLeft(s) <= 0) return
  const attempts = s.tasks.reduce((n, t) => n + t.attempts.length + (t.checkCount ?? 0), 0)
  const key = ['next', nextAction, commit(s.root, s.ref).slice(0, 12), attempts, s.audits.length].join(':')
  const tasks = [...ready, ...inspect, ...integrate].join(', ')
  return {
    key,
    body:
      'Nothing is running and no event is due. Next step: ' +
      (publish ? 'publish with fleet pr create' : nextAction + (tasks ? ' for ' + tasks : '')) +
      '. Continue now. If this waits for a person, say what you need and end the turn.',
  }
}

// No inferred replay after any observed work. Store a digest, never file contents.
function cleanStart(root: string) {
  if (git(root, 'status', '--porcelain', '--untracked-files=all')) return
  return createHash('sha256')
    .update(commit(root, 'HEAD'))
    .update(git(root, 'branch', '--show-current'))
    .update(git(root, 'for-each-ref', '--format=%(refname) %(objectname)'))
    .digest('hex')
}

// Both a warm session and a background wake must leave due messages
// unclaimed until every checkout is safe to use again.
export function leaderTurnRoot(s: Run) {
  try {
    const automation = s.startRequest?.automation
    const leader = managedLeader(s)
    if (automation && !leader.attempts.length && (!automation.active || commit(s.root, 'HEAD') !== s.base)) {
      leader.state = 'blocked'
      leader.error = 'Automation stopped before launch. Check the rule and project commit.'
      return
    }
    return taskRoot(s)
  } catch {
    const leader = managedLeader(s)
    leader.state = 'blocked'
    leader.error = 'Task worktrees changed. Restore the original checkouts before resuming.'
    const last = leader.attempts.at(-1)
    if (last?.state === 'passed') {
      leader.preflight = last.id
      leader.error += ' Run fleet resume leader.'
    }
  }
}

// Claiming can wait for a writer. Recheck Git after commit and before
// handing the first objective to either a live or background agent.
export function verifyWorkStart(s: Run) {
  const rule = s.startRequest?.automation
  if (rule && s.leader?.attempts.length === 1) {
    need(commit(s.root, 'HEAD') === s.base, 'Automation stopped before launch. Project commit changed.')
    if (rule.publication) need(publicationRepo(s.root) === rule.publication.repo, 'Publication repository changed')
  }
}

export async function wake(dir: string, resume?: Fields, transfer = false) {
  if (resume) {
    const s = read(dir)
    need(!process.env.FLEET_ROLE && s.leader && !resume['verify-only'], 'Only a user can resume a managed leader')
    resume = { ...resume, attempt: resume.attempt ?? s.leader.attempts.at(-1)?.id }
    if (!transfer) checkStart(taskRoot(s), s.leader.agent, s.permissions !== 'ask')
  }
  const result = () => {
    const s = read(dir),
      c = managedLeader(s)
    const summary = progress(s)
    return {
      run: s.name,
      state: c.state === 'idle' && summary.nextAction.endsWith('_required') ? summary.nextAction : c.state,
      progress: summary,
      error: c.error,
      turns: c.attempts.length,
      remaining: Math.max(0, turnLimit(c) - idleTurns(c)),
      lastTurn: c.attempts.at(-1)?.state,
      answer: c.attempts.at(-1)?.answer,
    }
  }
  let replacement = transfer && resume ? route({ ...resume, tool: resume.agent }) : undefined
  if (replacement) {
    const s = read(dir)
    need(!s.vendors?.length || s.vendors.includes(replacement.vendor), 'Leader outside authorized vendors')
    checkStart(taskRoot(s), replacement, s.permissions !== 'ask')
  }
  const rules = instructions('Leader')
  for (;;) {
    let rest = 0
    const turn = claiming(dir, (s, claim, run) => {
      const c = managedLeader(s)
      if (attached(c)) {
        need(!resume, 'Session already attached')
        return
      }
      const last = c.attempts.at(-1)
      let retryStart = false
      let retryHandoff: Message[] | undefined
      const retryWake = resume && !replacement && c.preflight === last?.id && last?.state === 'passed'
      if (resume) {
        const policy = recovery(last ?? {}, c.userStopped)
        const exhausted = idleTurns(c) >= turnLimit(c)
        need(
          last &&
            ['blocked', 'idle'].includes(c.state) &&
            (!resume.session || last.session === resume.session) &&
            (!resume.attempt || last.id === resume.attempt),
          'No matching interrupted leader session',
        )
        need(
          exhausted === !!resume.once,
          exhausted ? 'Turn budget exhausted. Authorize --once' : 'Leader still has turns',
        )
        if (replacement) {
          need(
            c.state === 'blocked' && last.failure !== 'login_required',
            'Sign in and resume, or wait for a blocked leader',
          )
          need(
            replacement.vendor !== c.agent.vendor || !policy.canResume,
            'Resume the existing session or select another vendor',
          )
          need(
            policy.pause === 'quota_exhausted' || text(resume.reason),
            'Resume first or supply --reason for a human override',
          )
        } else {
          retryStart = !!(
            policy.rejectedBeforeStart &&
            c.attempts.length === 1 &&
            last.startDigest &&
            last.startDigest === cleanStart(s.root) &&
            !s.ref &&
            !s.tasks.length &&
            s.mail.length === 1 &&
            s.mail[0].kind === 'objective' &&
            !s.mail[0].ack &&
            s.mail[0].turn === last.id
          )
          // Only the first, rejected launch of this handoff may repeat its own context.
          if (
            policy.rejectedBeforeStart &&
            last.handoff &&
            last.startDigest &&
            last.startDigest === cleanStart(s.root)
          ) {
            const claimed = s.mail.filter((m) => m.turn === last.id)
            const event = claimed.find((m) => m.id === last.handoff && m.kind === 'handoff')
            if (
              event &&
              !claimed.some((m) => m.ack) &&
              !s.mail.slice(s.mail.indexOf(event)).some((m) => m.from === 'leader')
            )
              retryHandoff = [event, ...claimed.filter((m) => m !== event)]
          }
          need(
            retryWake ||
              retryHandoff ||
              retryStart ||
              ((['failed', 'interrupted', 'timed_out'].includes(last.state ?? '') ||
                (exhausted && last.state === 'passed')) &&
                policy.canResume),
            'No matching interrupted leader session. Inspect history before retrying.',
          )
        }
        if (exhausted) c.turnLimit = idleTurns(c) + 1
      } else if (c.state === 'running' || c.state === 'blocked') return
      noteStalled(s)
      // Someone who resumes by hand does not wait for the pause to end.
      const now = resume ? Infinity : Date.now()
      const pending = waiting(s, now)
      rest = resting(s, now)
      if (retryWake) need(pending.length, 'No pending events to resume')
      if (!resume && !pending.length) return
      if (!checkTurnBudget(s, pending)) return
      const cwd = resume && !s.startRequest?.automation ? taskRoot(s) : leaderTurnRoot(s)
      if (!cwd) return
      let writer: ReturnType<typeof claim>
      try {
        const prior =
          replacement || retryStart || retryHandoff
            ? undefined
            : resume || !last || resumable(last) || last.evidence === 'mismatch' || last.unexpectedModel
              ? last
              : latestIdentifiedAttempt(c)
        const attempt: Launched = {
          worktreeIdentity: s.base ? checkoutIdentity(cwd) : undefined,
          ...invocation(replacement ?? c.agent, prior, false, s.permissions !== 'ask', s.base === ''),
          id: randomUUID(),
          owner: process.pid,
          startedAt: new Date().toISOString(),
          state: 'running',
          log: path.join(dir, randomUUID() + '.log'),
        }
        if (s.base && (!last || replacement)) attempt.startDigest = cleanStart(s.root)
        writer = claim('leader', attempt.agent!, attempt.session, { fresh: !attempt.resuming })
        delete c.userStopped
        const batch = retryHandoff ?? promptBatch(pending, resume && !retryWake ? 7 : 8)
        if (resume && last) {
          if (retryHandoff) {
            for (const m of batch) (m.previousTurns ??= []).push(last.id)
          } else if (retryStart) {
            // Keep attachments and the original delivery identity on authentication recovery.
            const objective = s.mail[0]
            ;(objective.previousTurns ??= []).push(last.id)
            if (!batch.includes(objective)) batch.unshift(objective)
          } else if (replacement) {
            batch.unshift(
              post(
                s,
                'user',
                'leader',
                'Continue the existing objective. Inspect status, history, gates and diffs. Preserve worker sessions and reconcile uncertain effects before acting.',
                last.id,
                'handoff',
                {
                  goal: c.goal,
                  fromVendor: c.agent.vendor,
                  toVendor: replacement.vendor,
                  reason: resume.reason ?? last.failure,
                  summary: resume.summary,
                },
              ),
            )
            attempt.handoff = batch[0].id
            c.agent = replacement
            delete s.publication
          } else if (!retryWake)
            batch.unshift(
              post(
                s,
                'user',
                'leader',
                'Continue the interrupted plan. Inspect history and the actual diff before acting. Never repeat uncertain effects.',
                last.id,
                'resume',
              ),
            )
        }
        return { attempt, c, s, cwd, writer, run, input: beginLeaderTurn(s, attempt, batch, rules) }
      } catch (e) {
        // No turn starts, so nothing holds the session.
        writer?.release()
        if (resume || !(e instanceof Error)) throw e
        // The warm host will consume the pending mail through its normal pump.
        if (e instanceof SessionBusy && e.local) return
        c.state = 'blocked'
        c.error = e.message
        if (last?.state === 'passed' && c.attempts.at(-1) === last && identified(last)) {
          c.preflight = last.id
          c.error += '. Restore the original CLI and run fleet resume leader.'
        }
      }
    })
    if (!turn) {
      if (!rest) return result()
      // A message can arrive meanwhile. It does not wait for the pause to end.
      await delay(Math.min(rest, 1000))
      continue
    }
    const { s, c, attempt, input } = turn
    try {
      verifyWorkStart(s)
      Object.assign(
        attempt,
        await execute(
          [...attempt.argv, input],
          turn.cwd,
          attempt.log,
          c.timeout ?? 900,
          (pid, guard) => {
            turn.writer?.track(pid)
            edit(dir, (state) => {
              const active = state.leader?.attempts.at(-1)
              need(active?.id === attempt.id, 'Leader changed')
              Object.assign(active, { pid, guard })
            })
          },
          { ...cleanEnv(), FLEET_ROLE: 'leader', FLEET_TURN: attempt.id, FLEET_RUN: turn.run },
          attempt.acp,
          (request, signal, pause) => permission(dir, 'leader', attempt.id, request, signal, pause),
        ),
      )
      const answer = observe(c.agent.tool, attempt)
      const { pause } = recovery(attempt)
      need(
        pause !== 'login_required',
        'Sign in locally, then run fleet resume leader if the session or initial rejection is confirmed',
      )
      need(pause !== 'quota_exhausted', 'Quota exhausted. Hand off the leader to another authorized vendor.')
      need(
        attempt.state === 'passed' && attempt.success !== false && identified(attempt),
        attempt.error ||
          (attempt.state === 'timed_out' ? 'Leader turn timed out' : 'Leader failed or session identity unconfirmed'),
      )
      if (typeof answer === 'string') attempt.answer = answer.slice(-8000)
    } catch (e) {
      if (!(e instanceof Error)) throw e
      if (!['timed_out', 'interrupted'].includes(attempt.state ?? '')) attempt.state = 'failed'
      attempt.error = e.message
    } finally {
      turn.writer?.release()
    }
    await callHost({ method: 'finishLeader', dir, pid: process.pid, attempt: leaderResult(attempt) })
    remindUnfinished(dir)
    replacement = undefined
    resume = undefined
  }
}
