import {
  type BotEdit,
  editDeviceBot,
  archiveHome,
  archivedHome,
  botOpening,
  bindHome,
  hasBotHistory,
  isHome,
} from './device-bots.ts'
import { scope as deviceScope } from '../../devices/target.ts'
import { deviceRegistry } from '../../devices/registry.ts'
import {
  proposalKey,
  checkSource,
  type RemoteSource,
  readSource,
  encodedSource,
  sameGrant,
} from '../../devices/source.ts'
import { type WorkMode, readSettings, updateSettings } from '../settings.ts'
import { checkResultTarget, deliverReports, recordReport, reportAllowed } from './automation-reports.ts'
import { queuedRuns, schedules, scheduleStatus, retireCheck, type ScheduledRule } from './automation-schedules.ts'
import { threadTitle } from '../title.ts'
import { createHash } from 'node:crypto'
import { imageType, type DraftImage } from '../images.ts'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { Run, WorkPublication } from '../../types.ts'
import { alive } from '../../agents/agents.ts'
import { need, text } from '../../governance/git.ts'
import { workspace } from '../workspace.ts'
import { origin as physicalOrigin, ensureOrigin } from './workspaces/access.ts'
import { rootId } from './workspaces/catalog.ts'
import { generateId } from './generated-id.ts'
import { query, transaction } from './orchestration-connection.ts'
import { activeTurn } from './schema/create-conversation-tables-sql.ts'

export class AutomationRevoked extends Error {
  constructor() {
    super('Automation revoked')
  }
}

export type AutomationDestination = 'current' | 'new'

export interface WorkRule {
  base: string
  publication?: WorkPublication
  vendors?: string
}

export interface WorkTrigger {
  id: string
  publication?: WorkPublication
  route: string
  storage: string
  tick?: { generation: string; slot: number }
}

export interface Automation {
  id: string
  instruction: string
  destination: AutomationDestination
  work?: WorkRule
  resultChat?: string
  pendingReports?: number
  schedule?: ScheduledRule
  latest?: { conversation: string; input: string; phase: string }
}

export class SessionConflict extends Error {
  constructor() {
    super('Native session already belongs to another conversation')
  }
}

export interface ConversationOptions {
  bot?: string
  botRevision?: string
  workMode?: WorkMode
  permissions: 'ask' | 'auto'
  timeout?: number
  remember?: boolean
  defaultPermissions?: boolean
}

interface Send {
  expectedOrigin?: string
  options?: ConversationOptions
  conversation?: string
  request: string
  body: string
  images?: DraftImage[]
}

function imageReceipt(images: DraftImage[]) {
  const markers = new Set<number>()
  return images.map(({ index, mimeType, bytes }) => {
    need(Number.isSafeInteger(index) && index > 0 && !markers.has(index), 'Invalid image number')
    markers.add(index)
    need(
      bytes instanceof Uint8Array && typeof mimeType === 'string' && imageType(bytes) === mimeType,
      'Invalid image attachment',
    )
    return { index, mimeType, digest: createHash('sha256').update(bytes).digest('hex') }
  })
}

function matchesImages(db: DatabaseSync, input: string, images: ReturnType<typeof imageReceipt>) {
  const saved = db
    .prepare('SELECT marker,mime_type,digest FROM conversation_images WHERE item_id=? ORDER BY position')
    .all(input)
  return (
    saved.length === images.length &&
    saved.every(
      (row, i) =>
        row.marker === images[i].index && row.mime_type === images[i].mimeType && row.digest === images[i].digest,
    )
  )
}

interface Turn {
  conversation: string
  attempt: string
}

// An obsolete question remains readable, but it must not trigger another
// prompt. Recheck after opening the native session as well as at claim.
const sameConversationRoot = `r.task_folder IS NULL AND r.origin_root_id=(
  SELECT origin_root_id FROM conversations WHERE id=i.conversation_id)`
const currentQuestion = `EXISTS (
  SELECT 1 FROM deliveries d JOIN runs r ON r.id=d.run_id
  WHERE ${sameConversationRoot} AND d.message_id=i.message_id AND d.status='outstanding' AND d.phase!='cancelled'
  AND d.attempt=json_extract(r.metadata,'$.leader.attempts[#-1].id')
  AND json_extract(r.metadata,'$.ref') IS NULL
  AND json_extract(r.metadata,'$.leader.gate') IS NULL
  AND NOT coalesce(json_extract(r.metadata,'$.leader.userStopped'),0)
  AND json_extract(r.metadata,'$.leader.state') IN ('running','idle')
  AND NOT EXISTS (SELECT 1 FROM tasks WHERE run_id=r.id)
  AND NOT EXISTS (SELECT 1 FROM archived_runs WHERE run_id=r.id))`
const currentResult = `EXISTS (
  SELECT 1 FROM conversation_results x JOIN runs r ON r.id=x.run_id
  WHERE ${sameConversationRoot} AND x.item_id=i.id AND x.passive=0 AND x.audit_id=json_extract(r.metadata,'$.gated')
  AND x.audit_id=json_extract(r.metadata,'$.audits[#-1].id')
  AND json_extract(r.metadata,'$.audits[#-1].state')='pass'
  AND NOT EXISTS (SELECT 1 FROM archived_runs WHERE run_id=r.id))`
const currentAutomation = `EXISTS (
  SELECT 1 FROM automations rule JOIN conversations origin ON origin.id=rule.conversation_id
  JOIN conversations target ON target.id=i.conversation_id
  WHERE rule.id=i.automation_id AND rule.revoked=0 AND origin.paused=0
  AND origin.work_mode='workers' AND origin.permissions='ask' AND ${reportAllowed}
  AND target.work_mode='workers' AND target.permissions='ask'
  AND origin.origin_root_id=target.origin_root_id AND origin.owner=target.owner
  AND origin.route=target.route AND origin.native_scope=target.native_scope
  AND ((rule.destination='current' AND target.id=origin.id)
    OR (rule.destination='new' AND target.id!=origin.id AND target.session IS NULL
      AND i.sequence=(SELECT min(sequence) FROM conversation_items WHERE conversation_id=target.id))))`
const eligible = `(i.kind!='question' OR ${currentQuestion}) AND (i.kind!='result' OR ${currentResult})
 AND (i.kind!='automation' OR ${currentAutomation})`
export const queued = `i.attempt_id IS NULL AND i.kind IN ('first','send','question','result','automation') AND ${eligible}`
// A card cannot confer access to its Run. Filter before cursor selection,
// ordering and unread calculation, including indirect automation reports.
// Reports point to a reply or result. A reply inherits the scope of the
// input that started its attempt, even after the attempt has settled.
const deviceItem = ` AND (i.kind IN ('first','send','automation') OR EXISTS (
  SELECT 1 FROM conversation_items src
  JOIN conversations sender ON sender.id=src.conversation_id
  JOIN conversations target ON target.id=i.conversation_id
  LEFT JOIN conversation_attempts turn ON src.kind='reply' AND turn.id=src.attempt_id
  JOIN conversation_items input ON input.id=coalesce(turn.input_id,src.id)
  LEFT JOIN messages msg ON msg.id=input.message_id
  LEFT JOIN conversation_results result ON result.item_id=input.id
  LEFT JOIN runs r ON r.id=coalesce(input.run_id,msg.run_id,result.run_id)
  WHERE src.id=CASE WHEN i.kind='report'
    THEN (SELECT source_id FROM automation_reports WHERE item_id=i.id) ELSE i.id END
    AND sender.origin_root_id=target.origin_root_id AND sender.owner=target.owner
    AND (input.kind IN ('first','send','automation')
      OR (r.origin_root_id=target.origin_root_id AND r.task_folder IS NULL))))`
const visibleAttempt = `EXISTS (SELECT 1 FROM conversation_items i WHERE i.id=a.input_id${deviceItem})`
function hasQueuedInput(visible = '') {
  return `EXISTS (SELECT 1 FROM conversation_items i WHERE i.conversation_id=c.id AND ${queued}${visible})`
}
const incoming = `(kind IN ('reply','report') OR (kind='question' AND message_id IS NOT NULL)
  OR (kind='result' AND EXISTS (SELECT 1 FROM conversation_results WHERE item_id=i.id)))`
const timeline = `SELECT i.id,i.request_id,i.remote_source,i.kind,i.automation_id,rule.revoked,tick.slot,tick.detail AS tick_detail,schedule.base AS check_base,i.proposal,i.created_at,i.message_id,x.audit_id,x.passive,x.rationale,a.phase,a.input_id AS reply_to,
  CASE WHEN i.image_count>0 THEN (
    SELECT json_group_array(marker ORDER BY position) FROM conversation_images WHERE item_id=i.id
  ) END AS markers,
  coalesce(i.run_id,m.run_id,x.run_id) AS run_id,source.conversation_id AS reported_from,source.kind AS reported_kind,coalesce(evidence.body,CASE WHEN source.kind='result' THEN 'Removed Run' END,source.body,m.body,x.body,rule.instruction,i.body) AS body
  FROM conversation_items i LEFT JOIN automations rule ON rule.id=i.automation_id
  LEFT JOIN automation_reports report ON i.kind='report' AND report.item_id=i.id
  LEFT JOIN conversation_items source ON source.id=report.source_id
  LEFT JOIN conversation_results evidence ON source.kind='result' AND evidence.item_id=source.id
  LEFT JOIN automation_occurrences tick ON tick.input_id=i.id
  LEFT JOIN automation_schedules schedule ON schedule.automation_id=tick.automation_id
  LEFT JOIN messages m ON i.kind='question' AND m.id=i.message_id
  LEFT JOIN conversation_results x ON i.kind='result' AND x.item_id=i.id
  LEFT JOIN conversation_attempts a ON a.id=i.attempt_id`

export interface ConversationItem {
  id: string
  createdAt: string
  from: 'user' | 'agent' | 'work' | 'leader' | 'result' | 'automation' | 'report'
  reportedFrom?: string
  workResult?: true
  automation?: string
  scheduled?: true
  body?: string
  images?: number[]
  proposal?: true
  replyTo?: string
  phase?: string
  run?: string | null
  question?: string | null
  audit?: string | null
  rationale?: string | null
  passive?: boolean
}

export interface LinkedWork {
  decision: boolean
  run: string
  name: string
  objective: string
  state: string
  audit?: string
  done: number
  tasks: number
  transferId: string | null
  archived: boolean
  pr?: { number: number; head: string }
  questions: { id: string; body: string }[]
}

export interface ConversationSummary {
  conversation: string
  archived?: boolean
  route?: string
  storage?: string
  paused: boolean
  permissions: 'ask' | 'auto'
  workMode?: WorkMode
  opening: string
  preview?: string
  title: string
  updatedAt: string
  state: 'queued' | 'running' | 'idle' | 'uncertain' | 'mismatch' | 'paused'
}

// SQLite datetime('now') records UTC without a zone.
function itemTime(value: unknown) {
  return String(value).replace(' ', 'T') + 'Z'
}

export interface WorkOrigin {
  proposal?: string
  remote?: RemoteSource
  scope: string
  owner: string
  conversation: string
  request: string
  base: string
  automation?: WorkTrigger
}

// What a request key already created. A key stays spent after a restore removed
// its item, so a late retry cannot send the same thing a second time.
function spent(db: DatabaseSync, owner: string, request: string, remote?: RemoteSource) {
  encodedSource(request, remote)
  need(
    !db.prepare('SELECT 1 FROM retired_chat_requests WHERE caller=? AND request_id=?').get(owner, request),
    'Request removed by a restore',
  )
  const prior = db
    .prepare(
      'SELECT id,conversation_id,kind,body,run_id,message_id,image_count,automation_id,remote_source FROM conversation_items WHERE caller=? AND request_id=?',
    )
    .get(owner, request)
  if (prior) need(sameGrant(readSource(request, prior.remote_source), remote), 'Request changed')
  return prior
}

function access(db: DatabaseSync, scope: string, owner: string, id: string, start = false, folder = scope) {
  const row = db
    .prepare(
      'SELECT origin_root_id,paused,work_mode,permissions,timeout,route,native_scope,session,owner_read_through FROM conversations WHERE id=? AND origin_root_id IN (?,?) AND owner=?',
    )
    .get(id, scope, folder, owner)
  need(row, 'Unknown conversation')
  if (start) need(!row.paused, 'Conversation paused')
  return row
}

function executionChat(db: DatabaseSync, conversation: string, fresh: boolean) {
  if (!fresh) return conversation
  const target = generateId('conversation')
  // Copy only the pinned execution policy. No native session, history or linked work follows.
  db.prepare(`INSERT INTO conversations(id,origin_root_id,owner,route,native_scope,permissions,timeout,work_mode)
          SELECT ?,origin_root_id,owner,route,native_scope,permissions,timeout,work_mode FROM conversations WHERE id=?`).run(
    target,
    conversation,
  )
  return target
}

// Only a settled structured reply to a Device's own user input can sponsor a Run.
function proposedWork(db: DatabaseSync, scope: string, owner: string, conversation: string, reply: string) {
  const row = db
    .prepare(`SELECT i.id,i.request_id,i.remote_source,r.body FROM conversation_items r
 JOIN conversation_attempts a ON a.id=r.attempt_id AND a.phase='settled' AND a.conversation_id=r.conversation_id
 JOIN conversation_items i ON i.id=a.input_id AND i.attempt_id=a.id AND i.conversation_id=r.conversation_id
 WHERE r.id=? AND r.conversation_id=? AND r.kind='reply' AND r.proposal=1
 AND i.kind IN ('first','send') AND i.caller=? AND i.remote_source IS NOT NULL`)
    .get(reply, conversation, owner)
  if (!row) return
  const remote = readSource(row.request_id, row.remote_source)
  if (!remote?.base || remote.policy?.mode !== 'workers' || remote.policy.permissions !== 'auto') return
  return {
    request: proposalKey(owner, scope, conversation, String(row.id)),
    remote,
    goal: String(row.body),
    base: remote.base,
  }
}

// Commit the exact execution chat, work card, Run and any timer receipt together.
export function linkWork(db: DatabaseSync, origin: WorkOrigin, run: string, state?: import('../../types.ts').NewRun) {
  const { scope, owner, conversation, request, automation } = origin
  const source = access(db, scope, owner, conversation, true)
  need(!spent(db, owner, request, origin.remote), 'Request changed')
  if (origin.proposal) {
    const proposed = proposedWork(db, scope, owner, conversation, origin.proposal)
    const profile = readSettings(db)
    need(
      proposed &&
        !automation &&
        origin.remote &&
        source.work_mode === 'workers' &&
        source.permissions === 'ask' &&
        profile.workMode === 'workers' &&
        profile.chatPermissions === 'auto' &&
        proposed.request === request &&
        proposed.base === origin.base &&
        proposed.goal === state?.leader?.goal &&
        state.permissions === 'auto' &&
        !state.autoPublish &&
        (state.vendors ?? []).join(',') === proposed.remote.policy?.vendors.join(',') &&
        encodedSource(request, origin.remote) === encodedSource(request, proposed.remote) &&
        checkSource(deviceRegistry(workspace(state.root)), proposed.remote) === 'allowed',
      'Work proposal changed',
    )
  }
  let target = conversation
  if (automation) {
    need(state, 'Missing work state')
    const rule = db
      .prepare('SELECT * FROM automations WHERE id=? AND conversation_id=? AND revoked=0')
      .get(automation.id, conversation)
    need(
      rule &&
        rule.work_base === origin.base &&
        rule.instruction === state.leader?.goal &&
        state.permissions === 'auto' &&
        state.autoPublish === automation.publication?.mode &&
        rule.work_publication === (JSON.stringify(automation.publication) ?? null) &&
        (rule.work_vendors ?? '') === (state.vendors ?? []).join(','),
      'Work rule changed',
    )
    need(source.route === automation.route && source.native_scope === automation.storage, 'Conversation route changed')
    checkResultTarget(db, automation.id)
    target = executionChat(db, conversation, rule.destination === 'new')
  }
  const item = generateId('item')
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,run_id,automation_id,remote_source)
 VALUES(?,?,'work','',?,?,?,?,?)`).run(
    item,
    target,
    owner,
    request,
    run,
    automation?.id ?? null,
    encodedSource(request, origin.remote),
  )
  if (automation?.tick) {
    const { generation, slot } = automation.tick
    need(
      db
        .prepare(`UPDATE automation_occurrences SET outcome='admitted',finished_at=?,input_id=?
      WHERE automation_id=? AND slot=? AND outcome='checking' AND EXISTS(
      SELECT 1 FROM automation_schedules WHERE automation_id=? AND generation=? AND paused=0)`)
        .run(Date.now(), item, automation.id, slot, automation.id, generation).changes,
      'Schedule changed',
    )
  }
}

function workPublication(value: unknown): WorkPublication | undefined {
  if (value === null) return
  const target = typeof value === 'string' ? JSON.parse(value) : value
  need(
    target &&
      ['draft', 'ready', 'merge'].includes(target.mode) &&
      typeof target.repo === 'string' &&
      /^[\w.-]+\/[\w.-]+$/.test(target.repo),
    'Invalid publication policy',
  )
  return { mode: target.mode, repo: target.repo }
}
export function workAutomation(db: DatabaseSync, run: string) {
  const rule = db
    .prepare(`SELECT rule.id,rule.work_publication, (rule.revoked=0 AND origin.paused=0 AND execution.paused=0
   AND execution.owner=origin.owner AND execution.origin_root_id=origin.origin_root_id
   AND execution.route=origin.route AND execution.native_scope=origin.native_scope
   AND origin.work_mode='workers' AND execution.work_mode='workers'
   AND origin.permissions='ask' AND execution.permissions='ask' AND ${reportAllowed}) AS active
 FROM conversation_items i JOIN automations rule ON rule.id=i.automation_id
 JOIN conversations origin ON origin.id=rule.conversation_id JOIN conversations execution ON execution.id=i.conversation_id
 WHERE i.run_id=? AND i.kind='work'`)
    .get(run)
  return rule
    ? { id: String(rule.id), active: !!rule.active, publication: workPublication(rule.work_publication) }
    : undefined
}

// The conversation a Run reports to, if it was started from one.
export function linkedConversation(db: DatabaseSync, run: string) {
  const card = db
    .prepare(`SELECT i.conversation_id FROM conversation_items i JOIN runs r ON r.id=i.run_id
    WHERE i.kind='work' AND i.run_id=? AND ${sameConversationRoot}`)
    .get(run)
  return card ? String(card.conversation_id) : undefined
}

// A local work request authorizes delivery of a gated commit, not publication.
// Project only the approved objective and typed evidence, never worker mail,
// review prose, check output or a leader's private transcript.
export function recordWorkResult(db: DatabaseSync, run: string, state: Run) {
  const conversation = linkedConversation(db, run)
  if (!conversation) return
  const audit = state.audits.at(-1)
  need(audit && audit.id === state.gated && !audit.plan && audit.state === 'pass', 'Missing gated work result')
  if (db.prepare('SELECT 1 FROM conversation_results WHERE run_id=? AND audit_id=?').get(run, audit.id)) return
  const objective = db
    .prepare(
      `SELECT body FROM messages WHERE run_id=? AND type='objective' AND from_handle='user' AND to_handle='leader' ORDER BY sequence LIMIT 1`,
    )
    .get(run)
  need(objective, 'Missing work objective')
  const pr = state.pr?.head === audit.commit && Number.isSafeInteger(state.pr.number) ? state.pr.number : undefined
  const body = JSON.stringify({
    objective: objective.body,
    outcome: 'gate_passed',
    commit: audit.commit,
    checksPassed: audit.checks.length,
    pr,
  })
  const item = generateId('result')
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body) VALUES(?,?,'result','')`).run(
    item,
    conversation,
  )
  // Do not automatically admit PR repair context until its provenance is verified.
  const work = db.prepare("SELECT id,automation_id FROM conversation_items WHERE run_id=? AND kind='work'").get(run)
  const passive = state.pr || state.follow || work?.automation_id ? 1 : 0
  // An explanation is for display only. It never enters the automatic prompt.
  const note = state.leader?.rationale
  const rationale = note?.audit === audit.id ? note.body : null
  db.prepare(
    `INSERT INTO conversation_results(item_id,run_id,audit_id,body,rationale,passive) VALUES(?,?,?,?,?,?)`,
  ).run(item, run, audit.id, body, rationale, passive)
  if (work?.automation_id) recordReport(db, String(work.id), item)
}

export type FollowUp = Omit<WorkOrigin, 'base'> & { run: string; repair?: { number: number; head: string } }

function linkedRun(db: DatabaseSync, target: FollowUp) {
  const { scope, owner, conversation, run } = target
  access(db, scope, owner, conversation)
  const linked = db
    .prepare(`SELECT r.name FROM runs r JOIN conversation_items i ON i.run_id=r.id
    WHERE i.conversation_id=? AND i.run_id=? AND i.kind='work'`)
    .get(conversation, run)
  need(linked, 'Unknown work item')
  return String(linked.name)
}

// The original instruction is owned by the Run mailbox. Keep only a pointer
// for caller-wide idempotency. Never replay this instruction into chat.
export function checkFollowUp(db: DatabaseSync, target: FollowUp, run: string, replay?: string) {
  need(target.run === run, 'Work item changed')
  linkedRun(db, target)
  const { owner, scope, conversation, request } = target
  const prior = spent(db, owner, request, target.remote)
  // A repair started from the CLI already has the same per-head mailbox
  // receipt, but no chat pointer. Recheck access and let send verify the replay.
  if (prior || (replay && !target.repair))
    need(replay && prior?.conversation_id === conversation && prior.message_id === replay, 'Request changed')
  else {
    access(db, scope, owner, conversation, true)
    need(!db.prepare('SELECT 1 FROM archived_runs WHERE run_id=?').get(run), 'Work item archived')
  }
}

export function recordFollowUp(db: DatabaseSync, target: FollowUp, run: string, message: string) {
  checkFollowUp(db, target, run)
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,message_id,remote_source)
    VALUES(?,?,'follow','',?,?,?,?)`).run(
    generateId('follow'),
    target.conversation,
    target.owner,
    target.request,
    message,
    encodedSource(target.request, target.remote),
  )
}

// Internal, single-recipient text path. The host supplies the authenticated owner,
// never the request. A new binding always gets a fresh Conversation ID.
export function conversations(
  ws: ReturnType<typeof workspace>,
  owner: string,
  native?: { route: string; storage: string },
  authority?: {
    remoteOnly?: boolean
    check?(
      source: RemoteSource,
      execution: { mode: WorkMode; auto: boolean; settings: ReturnType<typeof readSettings> },
    ): 'allowed' | 'denied' | 'unavailable'
  },
) {
  need(text(owner), 'Missing conversation owner')
  const route = native?.route ?? null
  const storage = native?.storage ?? null
  const location = physicalOrigin(ws)
  const scope = rootId(location)

  // Only the local owner keeps access to earlier folder chats after git init.
  // A host can gain a local viewer while it is running.
  const folder = ws.repository ? rootId({ kind: 'folder', root: location.root }) : scope
  function visibleItems() {
    return authority?.remoteOnly ? deviceItem : ''
  }
  function historyScope() {
    return authority?.remoteOnly ? scope : folder
  }
  function chatAccess(db: DatabaseSync, id: string, start = false) {
    return access(db, scope, owner, id, start, historyScope())
  }

  function checkWorkspace() {
    need(rootId(physicalOrigin(ws)) === scope, 'Workspace changed')
  }

  function recipient(db: DatabaseSync, id: string, start = true, remote?: RemoteSource) {
    const row = remote ? access(db, scope, owner, id, start) : chatAccess(db, id, start)
    need(row.route === route && row.native_scope === storage, 'Conversation route changed')
    return {
      origin: row.origin_root_id,
      session: row.session === null ? undefined : String(row.session),
      workMode: row.work_mode === 'workers' ? ('workers' as const) : ('self' as const),
      permissions: row.permissions,
      timeout: Number(row.timeout),
    }
  }

  function origin(
    conversation: string,
    request: string,
    base: string,
    automation?: WorkTrigger,
    remote?: RemoteSource,
  ): WorkOrigin {
    checkWorkspace()
    need(ws.repository && text(base), 'Work requires a committed Git base')
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    const found = query((db) => {
      access(db, scope, owner, conversation)
      const prior = spent(db, owner, request, remote)
      if (prior) {
        need(
          prior.kind === 'work' &&
            (automation
              ? prior.automation_id === automation.id &&
                db
                  .prepare('SELECT 1 FROM automations WHERE id=? AND conversation_id=?')
                  .get(automation.id, conversation)
              : prior.conversation_id === conversation && !prior.automation_id),
          'Request changed',
        )
        need(prior.run_id, 'Work item deleted')
      } else access(db, scope, owner, conversation, true)
      return true
    })
    need(found, 'Unknown conversation')
    return {
      scope,
      owner,
      conversation,
      request,
      base,
      ...(remote ? { remote } : {}),
      ...(automation ? { automation } : {}),
    }
  }

  // Poll only the links and revisions. Never load a Run's mail or past attempts for progress.
  function linked(conversation: string, previous?: string) {
    checkWorkspace()
    return query((db) => {
      access(db, scope, owner, conversation)
      const links = db
        .prepare(`SELECT r.id,r.revision,r.name,a.run_id AS archived FROM conversation_items i
        JOIN runs r ON i.run_id=r.id LEFT JOIN archived_runs a ON a.run_id=r.id
        WHERE i.conversation_id=? AND i.kind='work' ORDER BY i.sequence`)
        .all(conversation)
      const lastReport = db
        .prepare(`SELECT max(i.sequence) AS latest,count(x.item_id) AS results FROM conversation_items i
          JOIN automation_reports p ON p.item_id=i.id LEFT JOIN conversation_results x ON x.item_id=p.source_id
          WHERE i.conversation_id=? AND i.kind='report'`)
        .get(conversation)
      const version = JSON.stringify([
        lastReport?.latest,
        lastReport?.results,
        links.map((r) => [r.id, r.revision, !!r.archived]),
      ])
      if (previous === version) return { version }
      const details = db.prepare(`SELECT
        (SELECT body FROM messages WHERE run_id=r.id AND type='objective' AND from_handle='user'
          AND to_handle='leader' ORDER BY sequence LIMIT 1) AS objective,
        json_extract(metadata,'$.leader.state') AS state,json_extract(metadata,'$.pr.number') AS pr,json_extract(metadata,'$.pr.head') AS head,json_extract(metadata,'$.audits[#-1].state') AS audit,
        CASE WHEN json_extract(metadata,'$.leader.attempts[#-1].handoff') IS NOT NULL
        THEN json_extract(metadata,'$.leader.attempts[#-1].id')
        ELSE (SELECT json_extract(data,'$.id') FROM leader_history WHERE run_id=r.id
          AND json_extract(data,'$.handoff') IS NOT NULL ORDER BY position DESC LIMIT 1) END AS transfer,
        (json_extract(metadata,'$.leader.gate') IS NOT NULL OR EXISTS (
          SELECT 1 FROM tasks WHERE run_id=r.id AND json_extract(data,'$.gate') IS NOT NULL)) AS decision,
        (SELECT count(*) FROM tasks WHERE run_id=r.id) AS tasks,
        (SELECT count(*) FROM tasks WHERE run_id=r.id AND status='done') AS done
        FROM runs r WHERE r.id=?`)
      const open = db.prepare(`SELECT m.id,m.body FROM conversation_items i JOIN messages m ON m.id=i.message_id
        WHERE i.conversation_id=? AND i.kind='question' AND m.run_id=? AND ${currentQuestion} ORDER BY i.sequence`)
      const runs = links.map((r): LinkedWork => {
        const d = details.get(r.id)!
        return {
          run: String(r.id),
          name: String(r.name),
          archived: !!r.archived,
          decision: !!d.decision,
          objective: String(d.objective),
          state: String(d.state),
          audit: d.audit ? String(d.audit) : undefined,
          done: Number(d.done),
          tasks: Number(d.tasks),
          pr: d.pr && d.head ? { number: Number(d.pr), head: String(d.head) } : undefined,
          transferId: d.transfer ? String(d.transfer) : null,
          questions: open.all(conversation, r.id).map((q) => ({ id: String(q.id), body: String(q.body) })),
        }
      })
      return { version, runs }
    })!
  }

  function follow(conversation: string, run: string, request: string, remote?: RemoteSource) {
    checkWorkspace()
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    const target = { scope, owner, conversation, run, request, ...(remote ? { remote } : {}) }
    const name = query((db) => linkedRun(db, target))
    need(name, 'Unknown work item')
    return { target, name }
  }

  function send({ conversation, request, body, images = [], options, expectedOrigin }: Send, remote?: RemoteSource) {
    checkWorkspace()
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    need(
      typeof body === 'string' && body.isWellFormed() && body.length <= 4000 && text(body.replace(/[\t\n]/g, ' ')),
      'Expected a message of 1–4000 characters',
    )
    need(options === undefined || conversation === undefined, 'Cannot change the settings of a conversation')
    const workMode = options?.workMode ?? 'self'
    need(workMode === 'workers' || workMode === 'self', 'Invalid work mode')
    const permissions = options?.permissions ?? 'ask',
      timeout = options?.timeout ?? 900
    need(permissions === 'auto' || permissions === 'ask', 'Invalid permissions')
    need(Number.isInteger(timeout) && timeout > 0 && timeout <= 3600, 'Timeout must be 1–3600 seconds')
    const receipt = imageReceipt(images)
    const kind = conversation === undefined ? 'first' : 'send'
    return transaction((db) => {
      checkWorkspace()
      need(expectedOrigin === undefined || expectedOrigin === scope, 'Workspace changed. Reopen Fleet before sending.')
      if (remote) need(checkSource(deviceRegistry(ws), remote, true) === 'allowed', 'Device access denied')
      const bot = options?.bot
      if (bot !== undefined) need(remote && typeof bot === 'string', 'Invalid Bot')
      const prior = spent(db, owner, request, remote)
      const opening =
        bot !== undefined && remote
          ? botOpening(
              db,
              remote,
              bot,
              route,
              storage,
              options?.botRevision,
              prior ? String(prior.conversation_id) : undefined,
            )
          : undefined
      const message = (opening?.prefix ?? '') + body
      need(message.length <= 4000, 'Invalid message length')
      if (prior) {
        const id = String(prior.conversation_id)
        const saved = recipient(db, id, false, remote)
        if (kind === 'first') {
          if (remote && opening && opening.home !== id) {
            const past = archivedHome(db, id)
            need(
              past && past.workspace === remote.workspace && past.device === remote.id && past.bot === bot,
              'Request changed',
            )
          } else if (remote && !opening) need(!isHome(db, id), 'Request changed')
          need(
            saved.workMode === workMode && saved.permissions === permissions && saved.timeout === timeout,
            'Request changed',
          )
        }
        need(
          prior.kind === kind &&
            prior.body === message &&
            (conversation === undefined || conversation === id) &&
            prior.image_count === receipt.length &&
            matchesImages(db, String(prior.id), receipt),
          'Request changed',
        )
        return { conversation: id, input: String(prior.id) }
      }
      const id = conversation ?? generateId('conversation')
      if (conversation === undefined) {
        const profile = readSettings(db)
        need((profile.workMode ?? 'self') === workMode, 'Work mode changed. Reopen Fleet before sending.')
        if (workMode === 'workers')
          need(
            ws.repository && permissions === 'ask' && !options?.remember,
            'Workers requires a project and restricted permissions',
          )
        if (options?.defaultPermissions)
          need(profile.chatPermissions === permissions, 'Permissions changed. Send again to review them.')
        if (options?.remember)
          updateSettings(db, (current) => {
            current.chatPermissions = permissions
          })
        ensureOrigin(db, location)
        db.prepare(
          'INSERT INTO conversations(id,origin_root_id,owner,route,native_scope,permissions,timeout,work_mode) VALUES(?,?,?,?,?,?,?,?)',
        ).run(id, scope, owner, route, storage, permissions, timeout, workMode)
        if (opening && remote && bot) {
          bindHome(db, remote, bot, id)
          db.prepare('UPDATE conversations SET title=? WHERE id=?').run(opening.name, id)
        }
      } else {
        recipient(db, id, true, remote)
        if (remote) need(!archivedHome(db, id), 'Bot Home archived')
      }
      // The Host policy may have changed during model discovery or login checks.
      if (remote && authority?.check) need(permissionFor(db, id, remote) === 'allowed', 'Agent policy changed')
      const input = generateId('input')
      db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,image_count,remote_source)
        VALUES(?,?,?,?,?,?,?,?)`).run(
        input,
        id,
        kind,
        message,
        owner,
        request,
        receipt.length,
        encodedSource(request, remote),
      )
      if (receipt.length) {
        const insert = db.prepare(
          'INSERT INTO conversation_images(item_id,position,marker,mime_type,digest,data) VALUES(?,?,?,?,?,?)',
        )
        for (const [position, { index, mimeType, digest }] of receipt.entries())
          insert.run(input, position, index, mimeType, digest, images[position].bytes)
      }
      return { conversation: id, input }
    })
  }

  // The target owns the fixed route, native scope, timeout and audience.
  function automationTarget(db: DatabaseSync, conversation: string, start = true) {
    checkWorkspace()
    const target = recipient(db, conversation, start)
    need(
      ws.repository && native && target.workMode === 'workers' && target.permissions === 'ask',
      'Automation requires a Workers conversation',
    )
  }

  function automations(conversation: string): Automation[] {
    return (
      query((db) => {
        automationTarget(db, conversation, false)
        return db
          .prepare(`SELECT a.id,a.instruction,a.destination,a.result_chat,a.work_base,a.work_vendors,a.work_publication,
 (SELECT count(*) FROM automation_reports p JOIN conversation_items src ON src.id=p.source_id
 WHERE p.automation_id=a.id AND p.item_id IS NULL AND (src.kind='reply' OR EXISTS(SELECT 1 FROM conversation_results WHERE item_id=p.source_id))) AS pending,i.id AS input,i.conversation_id,CASE WHEN i.kind='work' THEN coalesce(json_extract(r.metadata,'$.leader.state'),'removed') ELSE t.phase END AS phase FROM automations a
        LEFT JOIN conversation_items i ON i.sequence=(SELECT max(sequence) FROM conversation_items WHERE automation_id=a.id)
        LEFT JOIN conversation_attempts t ON t.id=i.attempt_id
        LEFT JOIN runs r ON r.id=i.run_id
        WHERE a.conversation_id=? AND a.revoked=0 ORDER BY a.rowid DESC`)
          .all(conversation)
          .map((row) => ({
            id: String(row.id),
            instruction: String(row.instruction),
            destination: row.destination as AutomationDestination,
            ...(row.work_base
              ? {
                  work: {
                    base: String(row.work_base),
                    publication: workPublication(row.work_publication),
                    vendors: row.work_vendors ? String(row.work_vendors) : undefined,
                  },
                }
              : {}),
            schedule: scheduleStatus(db, String(row.id)),
            ...(row.result_chat ? { resultChat: String(row.result_chat), pendingReports: Number(row.pending) } : {}),
            ...(row.input
              ? {
                  latest: {
                    conversation: String(row.conversation_id),
                    input: String(row.input),
                    phase: String(row.phase ?? 'queued'),
                  },
                }
              : {}),
          }))
      }) ?? []
    )
  }

  function saveAutomation(
    conversation: string,
    instruction: string,
    destination: AutomationDestination,
    resultChat?: string,
    work?: WorkRule,
  ) {
    const publication =
      work?.publication === undefined ? null : (JSON.stringify(workPublication(work.publication)) ?? null)
    if (work !== undefined)
      need(work && typeof work.base === 'string' && /^[a-f0-9]{40,64}$/.test(work.base), 'Invalid work base')
    need(destination === 'current' || destination === 'new', 'Invalid automation destination')
    need(
      text(instruction) && instruction.isWellFormed() && instruction.length <= 4000,
      'Expected a single instruction of 1–4000 characters',
    )
    return transaction((db) => {
      automationTarget(db, conversation)
      if (resultChat !== undefined) {
        need(text(resultChat) && (destination === 'new' || resultChat !== conversation), 'Invalid result destination')
        automationTarget(db, resultChat)
      }
      const prior = db
        .prepare(
          'SELECT id FROM automations WHERE conversation_id=? AND destination=? AND instruction=? AND result_chat IS ? AND work_base IS ? AND work_vendors IS ? AND work_publication IS ? AND revoked=0',
        )
        .get(
          conversation,
          destination,
          instruction,
          resultChat ?? null,
          work?.base ?? null,
          work?.vendors ?? null,
          publication,
        )
      if (prior) return String(prior.id)
      const id = generateId('automation')
      db.prepare(
        'INSERT INTO automations(id,conversation_id,instruction,destination,result_chat,work_base,work_vendors,work_publication) VALUES(?,?,?,?,?,?,?,?)',
      ).run(
        id,
        conversation,
        instruction,
        destination,
        resultChat ?? null,
        work?.base ?? null,
        work?.vendors ?? null,
        publication,
      )
      checkResultTarget(db, id)
      return id
    })
  }

  function revokeAutomation(conversation: string, id: string) {
    transaction((db) => {
      automationTarget(db, conversation, false)
      need(
        db.prepare('UPDATE automations SET revoked=1 WHERE conversation_id=? AND id=?').run(conversation, id).changes,
        'Unknown automation',
      )
      retireCheck(db, id, 'revoked', Date.now())
    })
  }

  // The input is the occurrence and the receipt. Its attempt and reply are
  // the execution and delivery records, including after a lost RPC response.
  function runAutomation(conversation: string, id: string, request: string) {
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    return transaction((db) => enqueueAutomation(db, conversation, id, request))
  }

  function enqueueAutomation(db: DatabaseSync, conversation: string, id: string, request: string) {
    automationTarget(db, conversation, false)
    const rule = db
      .prepare('SELECT destination,revoked FROM automations WHERE work_base IS NULL AND conversation_id=? AND id=?')
      .get(conversation, id)
    const prior = spent(db, owner, request)
    if (prior) {
      need(rule && prior.kind === 'automation' && prior.automation_id === id, 'Request changed')
      const target = String(prior.conversation_id)
      automationTarget(db, target, false)
      return { conversation: target, input: String(prior.id) }
    }
    chatAccess(db, conversation, true)
    need(rule && !rule.revoked, 'Unknown or revoked automation')
    checkResultTarget(db, id)
    const target = executionChat(db, conversation, rule.destination === 'new')
    const input = generateId('input')
    db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,automation_id,body,caller,request_id)
        VALUES(?,?,'automation',?,'',?,?)`).run(input, target, id, owner, request)
    return { conversation: target, input }
  }

  // An unclaimed input is a durable wake. A running turn blocks another claim
  // even when its controller has disappeared. Reconcile it before retrying.
  function work() {
    checkWorkspace()
    return (
      query((db) =>
        db
          .prepare(`SELECT c.id,a.id AS attempt,a.phase FROM conversations c
      LEFT JOIN conversation_attempts a ON a.conversation_id=c.id AND ${activeTurn}
      WHERE c.origin_root_id IN (?,?) AND c.owner=? AND c.route IS ? AND c.native_scope IS ?
      AND (a.id IS NOT NULL OR (c.paused=0 AND ${hasQueuedInput()}))`)
          .all(scope, historyScope(), owner, route, storage)
          .map((row) => ({
            conversation: String(row.id),
            attempt: row.attempt === null ? null : String(row.attempt),
            phase: String(row.phase ?? 'queued'),
          })),
      ) ?? []
    )
  }

  function permissionFor(db: DatabaseSync, conversation: string, remote: RemoteSource) {
    const row = recipient(db, conversation, false)
    const permission =
      authority?.check?.(remote, {
        mode: row.workMode,
        auto: row.permissions === 'auto',
        settings: readSettings(db),
      }) ?? 'unavailable'
    if (row.origin === scope || permission === 'denied') return permission
    // A Git Device cannot target an earlier folder chat, even after a policy
    // change. Hold genuine folder inputs until their own scope is available.
    return remote.workspace === deviceScope(ws, remote.origin) ? 'denied' : 'unavailable'
  }
  function checkInput(db: DatabaseSync, conversation: string, input: SQLInputValue) {
    const item = db
      .prepare(
        `SELECT kind,i.remote_source,i.request_id,(${eligible}) AS eligible FROM conversation_items i WHERE i.id=?`,
      )
      .get(input)
    if (item?.kind === 'automation' && !item.eligible) throw new AutomationRevoked()
    need(item?.eligible, 'Work input removed or stale')
    const remote = readSource(item.request_id, item.remote_source)
    need(
      remote ? permissionFor(db, conversation, remote) === 'allowed' : !authority?.remoteOnly,
      'Remote access unavailable',
    )
  }

  function claim(conversation: string) {
    return transaction((db) => {
      checkWorkspace()
      const { session, permissions, timeout, workMode } = recipient(db, conversation)
      if (db.prepare(`SELECT 1 FROM conversation_attempts WHERE conversation_id=? AND ${activeTurn}`).get(conversation))
        return
      const next = db.prepare(`${timeline} WHERE i.conversation_id=? AND ${queued}
        ORDER BY i.sequence LIMIT 1`)
      // One wake must reach the first eligible input behind rejected messages.
      while (true) {
        const item = next.get(conversation)
        if (!item) return
        const remote = readSource(item.request_id, item.remote_source)
        if (!remote && authority?.remoteOnly) return
        const permission = remote ? permissionFor(db, conversation, remote) : 'allowed'
        if (permission === 'unavailable') return
        const attempt = generateId('attempt')
        db.prepare(`INSERT INTO conversation_attempts(id,conversation_id,input_id,controller_pid,created_at,phase)
        VALUES(?,?,?,?,?,'claimed')`).run(attempt, conversation, item.id, process.pid, new Date().toISOString())
        db.prepare('UPDATE conversation_items SET attempt_id=? WHERE id=?').run(attempt, item.id)
        if (permission === 'denied') {
          move(db, { conversation, attempt }, 'claimed', 'abandoned', process.pid)
          continue
        }
        const source =
          item.kind === 'result'
            ? { run: String(item.run_id), audit: String(item.audit_id) }
            : item.kind === 'question'
              ? { run: String(item.run_id), question: String(item.message_id) }
              : undefined
        return {
          conversation,
          attempt,
          input: String(item.id),
          body: String(item.body),
          ...(item.automation_id ? { automation: String(item.automation_id) } : {}),
          device: !!remote,
          scheduled: item.slot !== null,
          checkBase: item.check_base ? String(item.check_base) : undefined,
          session,
          source,
          workMode,
          auto: permissions === 'auto',
          timeout,
        }
      }
    })
  }

  // Read the bytes after the claim commits, without holding SQLite's writer.
  function images(turn: Turn): DraftImage[] {
    checkWorkspace()
    const rows = query((db) => {
      recipient(db, turn.conversation)
      return db
        .prepare(`SELECT i.image_count,x.marker,x.mime_type,x.digest,x.data FROM conversation_attempts a
        JOIN conversation_items i ON i.id=a.input_id
        LEFT JOIN conversation_images x ON x.item_id=a.input_id
        WHERE a.conversation_id=? AND a.id=? AND a.phase='claimed' ORDER BY x.position`)
        .all(turn.conversation, turn.attempt)
    })
    need(rows?.length, 'Stale conversation claim')
    const count = rows[0].marker === null ? 0 : rows.length
    need(count === rows[0].image_count, 'Incomplete conversation images')
    if (!count) return []
    const files = rows.map((row) => {
      need(row.data instanceof Uint8Array, 'Missing image')
      return { index: Number(row.marker), mimeType: String(row.mime_type), bytes: row.data }
    })
    need(
      imageReceipt(files).every((image, i) => image.digest === rows[i].digest),
      'Image content changed',
    )
    return files
  }

  function move(db: DatabaseSync, { conversation, attempt }: Turn, from: string, to: string, controller: number) {
    const result = db
      .prepare(
        `UPDATE conversation_attempts SET phase=? WHERE conversation_id=? AND id=? AND phase=?
         AND controller_pid=coalesce(?,controller_pid) RETURNING input_id`,
      )
      .get(to, conversation, attempt, from, native ? controller : null)
    need(result, 'Stale conversation attempt or wrong phase')
    return result.input_id
  }

  // The controller's own steps. Only the route that claimed a turn may run it.
  function advance(db: DatabaseSync, turn: Turn, from: string, to: string) {
    // Pause blocks new submission, not the settlement of a turn already in flight.
    recipient(db, turn.conversation, to === 'submitting')
    return move(db, turn, from, to, process.pid)
  }

  function releaseClaim(db: DatabaseSync, turn: Turn, controller = process.pid) {
    const input = move(db, turn, 'claimed', 'released', controller)
    if (authority && controller === process.pid) {
      const row = db.prepare('SELECT request_id,remote_source FROM conversation_items WHERE id=?').get(input)!
      const remote = readSource(row.request_id, row.remote_source)
      if (remote && permissionFor(db, turn.conversation, remote) === 'denied') {
        db.prepare("UPDATE conversation_attempts SET phase='abandoned' WHERE id=?").run(turn.attempt)
        return
      }
    }
    const restored = db
      .prepare('UPDATE conversation_items SET attempt_id=NULL WHERE id=? AND attempt_id=?')
      .run(input, turn.attempt)
    need(restored.changes === 1, 'Input claim changed')
  }

  // Only the host initiates recovery. Check processes outside the transaction,
  // then compare the exact attempt and phase again under the writer lock.
  // A dead controller is a fact about the profile, so any of the owner's
  // routes may record it. Neither outcome submits anything.
  function recover(only?: string) {
    checkWorkspace()
    const candidates =
      query((db) =>
        db
          .prepare(`SELECT a.id,a.conversation_id,a.controller_pid,a.created_at,a.phase
      FROM conversations c JOIN conversation_attempts a ON a.conversation_id=c.id
      WHERE c.origin_root_id IN (?,?) AND c.owner=? AND a.phase IN ('claimed','submitting')`)
          .all(scope, historyScope(), owner),
      ) ?? []
    const recovered: string[] = []
    for (const row of candidates) {
      if (only !== undefined && row.conversation_id !== only) continue
      const controller = Number(row.controller_pid)
      if (alive(controller, String(row.created_at))) continue
      const turn = { conversation: String(row.conversation_id), attempt: String(row.id) }
      const changed = transaction((db) => {
        checkWorkspace()
        const current = db
          .prepare(
            `SELECT 1 FROM conversation_attempts WHERE id=? AND conversation_id=? AND phase=? AND controller_pid=? AND created_at=?`,
          )
          .get(row.id, row.conversation_id, row.phase, row.controller_pid, row.created_at)
        if (!current) return false
        if (authority?.remoteOnly) {
          const input = db
            .prepare('SELECT request_id,remote_source FROM conversation_items WHERE attempt_id=? AND conversation_id=?')
            .get(turn.attempt, turn.conversation)
          if (!input?.remote_source) return false
          const remote = readSource(input.request_id, input.remote_source)
          if (!remote || permissionFor(db, turn.conversation, remote) === 'unavailable') return false
        }
        if (row.phase === 'claimed') releaseClaim(db, turn, controller)
        else move(db, turn, 'submitting', 'uncertain', controller)
        return true
      })
      if (changed) recovered.push(turn.attempt)
    }
    return recovered
  }

  // The owner's conversations in this workspace, the latest activity first.
  // Each keeps the route it was started on, whichever route the caller has now.
  function list(id?: string): ConversationSummary[] {
    checkWorkspace()
    return (
      query((db) =>
        conversationIndex(db, owner, [scope, historyScope()], id, authority?.remoteOnly).map(
          ({ root, ...summary }) => summary,
        ),
      ) ?? []
    )
  }

  function held() {
    checkWorkspace()
    return (
      query((db) =>
        db
          .prepare(`SELECT a.conversation_id,a.id,a.phase FROM conversations c
      JOIN conversation_attempts a ON a.conversation_id=c.id
      WHERE c.origin_root_id IN (?,?) AND c.owner=? AND a.phase IN ('uncertain','mismatch') ORDER BY a.created_at,a.id`)
          .all(scope, historyScope(), owner)
          .map((row) => ({
            conversation: String(row.conversation_id),
            attempt: String(row.id),
            phase: String(row.phase),
          })),
      ) ?? []
    )
  }

  // The owner's answer to a turn whose outcome cannot be confirmed. The input
  // keeps its attempt, so nothing submits it again, and the next input may run.
  // This needs no route: the decision is about the record, not the session.
  function abandon({ conversation, attempt }: Turn) {
    transaction((db) => {
      checkWorkspace()
      chatAccess(db, conversation)
      const held = db
        .prepare('SELECT phase FROM conversation_attempts WHERE conversation_id=? AND id=?')
        .get(conversation, attempt)
      if (held?.phase === 'abandoned') return
      need(held?.phase === 'uncertain' || held?.phase === 'mismatch', 'Stale conversation attempt or wrong phase')
      db.prepare(`UPDATE conversation_attempts SET phase='abandoned' WHERE id=?`).run(attempt)
    })
  }

  function bindSession(db: DatabaseSync, turn: Turn, session: string | undefined) {
    need(text(session) && session.isWellFormed(), 'Missing session identity')
    if (
      db
        .prepare('SELECT 1 FROM conversations WHERE native_scope=? AND session=? AND id!=?')
        .get(storage, session, turn.conversation)
    )
      throw new SessionConflict()
    const saved = db
      .prepare('UPDATE conversations SET session=? WHERE id=? AND (session IS NULL OR session=?)')
      .run(session, turn.conversation, session)
    need(saved.changes === 1, 'Conversation session changed')
  }

  function settle(turn: Turn, body: string, tokens?: number, confirmed?: string, proposal = false) {
    need(typeof body === 'string' && body.isWellFormed() && !body.includes('\0'), 'Invalid reply')
    return transaction((db) => {
      const { session, workMode } = recipient(db, turn.conversation, false)
      need(!proposal || workMode === 'workers', 'Unexpected work proposal')
      const previous = db
        .prepare(
          `SELECT id,body,proposal FROM conversation_items WHERE conversation_id=? AND attempt_id=? AND kind='reply'`,
        )
        .get(turn.conversation, turn.attempt)
      if (previous) {
        need(previous.body === body && !!previous.proposal === proposal, 'Reply changed')
        return String(previous.id)
      }
      if (native) {
        if (session) need(confirmed === undefined || confirmed === session, 'Conversation session changed')
        else bindSession(db, turn, confirmed)
      }
      // The live protocol confirms acceptance with its final result. Store both
      // facts in this commit; no accepted-but-missing reply on a failed insert.
      const input = advance(db, turn, native ? 'submitting' : 'accepted', 'settled')
      if (tokens !== undefined)
        db.prepare('UPDATE conversation_attempts SET tokens=? WHERE id=?').run(tokens, turn.attempt)
      const reply = generateId('reply')
      db.prepare(
        `INSERT INTO conversation_items(id,conversation_id,kind,body,attempt_id,proposal) VALUES(?,?,'reply',?,?,?)`,
      ).run(reply, turn.conversation, body, turn.attempt, Number(proposal))
      recordReport(db, String(input), reply)
      return reply
    })
  }

  // A restore leaves every conversation paused and without its native session,
  // which may hold later turns than the snapshot. The owner decides when it
  // may run again; its next turn starts a fresh session.
  function resume(conversation: string) {
    transaction((db) => {
      checkWorkspace()
      chatAccess(db, conversation)
      db.prepare('UPDATE conversations SET paused=0 WHERE id=?').run(conversation)
    })
  }

  // The owner may read on multiple devices. Reading a page is a preview;
  // only an explicit action advances the cursor, never a mailbox receipt.
  function markRead(conversation: string, item: string, authorize?: () => void) {
    transaction((db) => {
      authorize?.()
      checkWorkspace()
      chatAccess(db, conversation)
      const target = db
        .prepare(
          `SELECT sequence FROM conversation_items i WHERE conversation_id=? AND id=? AND ${incoming}${visibleItems()}`,
        )
        .get(conversation, item)
      need(target, 'Unknown incoming item')
      db.prepare(`UPDATE conversations SET owner_read_through=? WHERE id=? AND owner_read_through<?`).run(
        target.sequence,
        conversation,
        target.sequence,
      )
    })
  }

  function firstUnread(conversation: string) {
    checkWorkspace()
    return query((db) => {
      const position = chatAccess(db, conversation).owner_read_through
      const row = db
        .prepare(`SELECT id FROM conversation_items i WHERE conversation_id=? AND sequence>? AND ${incoming}${visibleItems()}
        ORDER BY sequence LIMIT 1`)
        .get(conversation, position)
      return row ? String(row.id) : undefined
    })
  }

  function history(conversation: string, before?: string, limit = 50) {
    checkWorkspace()
    need(Number.isInteger(limit) && limit > 0 && limit <= 100, 'Invalid page size')
    return query((db) => {
      chatAccess(db, conversation)
      const end =
        before === undefined
          ? Number.MAX_SAFE_INTEGER
          : db
              .prepare(`SELECT sequence FROM conversation_items i WHERE conversation_id=? AND id=?${visibleItems()}`)
              .get(conversation, before)?.sequence
      need(end, 'Unknown page cursor')
      return db
        .prepare(`${timeline} WHERE i.conversation_id=? AND i.kind!='follow' AND i.sequence<?${visibleItems()}
        ORDER BY i.sequence DESC LIMIT ?`)
        .all(conversation, end, limit)
        .reverse()
        .map((row): ConversationItem => {
          const item = { id: String(row.id), createdAt: itemTime(row.created_at) }
          const body = String(row.body),
            run = row.run_id === null ? null : String(row.run_id)
          // An input reports how far its turn got. A queued input has none yet.
          const phase = row.phase === null ? undefined : String(row.phase)
          if (row.kind === 'report')
            return {
              ...item,
              from: 'report',
              reportedFrom: String(row.reported_from),
              ...(row.reported_kind === 'result' ? { workResult: true as const } : {}),
              passive: true,
              body,
            }
          if (row.kind === 'automation')
            return {
              ...item,
              from: 'automation',
              automation: String(row.automation_id),
              ...(row.slot !== null ? { scheduled: true as const } : {}),
              body,
              phase: row.tick_detail ? String(row.tick_detail) : (phase ?? (row.revoked ? 'cancelled' : undefined)),
            }
          if (row.kind === 'work') return { ...item, from: 'work', run }
          if (row.kind === 'question')
            return {
              ...item,
              from: 'leader',
              run,
              question: row.message_id === null ? null : String(row.message_id),
              body,
              phase,
            }
          if (row.kind === 'result')
            return {
              ...item,
              from: 'result',
              run,
              audit: row.audit_id === null ? null : String(row.audit_id),
              body,
              rationale: row.rationale === null ? null : String(row.rationale),
              passive: row.passive !== 0,
              phase,
            }
          if (row.kind === 'reply')
            return {
              ...item,
              from: 'agent',
              body,
              ...(row.proposal ? { proposal: true as const } : {}),
              replyTo: String(row.reply_to),
            }
          const images: number[] = row.markers === null ? [] : JSON.parse(String(row.markers))
          return { ...item, from: 'user', body, phase, ...(images.length ? { images } : {}) }
        })
    })
  }

  function requireIdleHome(db: DatabaseSync, home: string) {
    need(text(home), 'Invalid Home')
    const current = conversationIndex(db, owner, [scope, scope], home)[0]
    need(current?.state === 'idle', 'Bot Home unavailable')
  }
  function checkBotAccess(source: RemoteSource) {
    checkWorkspace()
    need(
      source.allow.includes('create') && checkSource(deviceRegistry(ws), source, true) === 'allowed',
      'Device access denied',
    )
  }
  return {
    send,
    editBot(source: RemoteSource, edit: BotEdit, permitted: (settings: ReturnType<typeof readSettings>) => boolean) {
      return transaction((db) => {
        checkBotAccess(source)
        need(permitted(readSettings(db)), 'Agent policy changed')
        return editDeviceBot(db, source, edit, (home) => requireIdleHome(db, home))
      })
    },
    restartBot(source: RemoteSource, bot: string, home: string) {
      return transaction((db) => {
        checkBotAccess(source)
        requireIdleHome(db, home)
        archiveHome(db, source, bot, home)
        return { previous: home }
      })
    },
    isBotHome(conversation: string) {
      return query((db) => {
        chatAccess(db, conversation)
        return isHome(db, conversation)
      })
    },
    visibleTurn(conversation: string, attempt: string) {
      checkWorkspace()
      return query((db) => {
        chatAccess(db, conversation)
        return !!db
          .prepare(`SELECT 1 FROM conversation_attempts a
          WHERE a.id=? AND a.conversation_id=? AND ${visibleAttempt}`)
          .get(attempt, conversation)
      })
    },
    deviceUsage() {
      checkWorkspace()
      return (
        query((db) =>
          db
            .prepare(`SELECT c.route, count(DISTINCT c.id) AS chats, count(*) AS turns,
          count(a.tokens) AS reported, total(a.tokens) AS tokens
          FROM conversations c JOIN conversation_attempts a ON a.conversation_id=c.id
          WHERE c.owner=? AND c.origin_root_id=? AND a.phase='settled' AND ${visibleAttempt}
          GROUP BY c.route`)
            .all(owner, scope)
            .map((row) => ({
              route: typeof row.route === 'string' ? row.route : undefined,
              chats: Number(row.chats),
              turns: Number(row.turns),
              reported: Number(row.reported),
              tokens: Number(row.tokens),
            })),
        ) ?? []
      )
    },
    // A phone may inspect timing and open the source chat. Keep rule instructions,
    // check commands and publication targets on the host.
    deviceSchedules() {
      checkWorkspace()
      return (
        query((db) =>
          db
            .prepare(`SELECT c.id,c.paused,s.minutes,s.paused AS suspended,s.next_at
          FROM conversations c JOIN automations r ON r.conversation_id=c.id
          LEFT JOIN automation_schedules s ON s.automation_id=r.id
          WHERE c.owner=? AND c.origin_root_id=? AND r.revoked=0
          AND EXISTS (SELECT 1 FROM conversation_items i WHERE i.conversation_id=c.id${deviceItem})
          ORDER BY r.rowid DESC`)
            .all(owner, scope)
            .map((row) => ({
              conversation: String(row.id),
              paused: !!row.paused || !!row.suspended,
              ...(row.minutes ? { minutes: Number(row.minutes), next: Number(row.next_at) } : {}),
            })),
        ) ?? []
      )
    },
    automations,
    saveAutomation,
    queuedRuns(conversation: string) {
      checkWorkspace()
      return (
        query((db) => {
          const row = chatAccess(db, conversation)
          if (row.paused || row.work_mode !== 'workers') return []
          return queuedRuns(db, { conversation }).filter(({ run }) => workAutomation(db, run)?.active)
        }) ?? []
      )
    },
    // A recovery pass inspects the actual queue head, including active owners.
    // Filter by Device only after choosing that head, never skip local work.
    deviceRecovery() {
      checkWorkspace()
      return query((db) => {
        const waiting = db
          .prepare(`SELECT c.id,c.route,c.native_scope,a.controller_pid,a.created_at,a.phase,
        i.request_id,i.remote_source FROM conversations c
        LEFT JOIN conversation_attempts a ON a.conversation_id=c.id AND ${activeTurn}
        JOIN conversation_items i ON i.id=coalesce(a.input_id,
          (SELECT i.id FROM conversation_items i WHERE i.conversation_id=c.id AND ${queued} ORDER BY i.sequence LIMIT 1))
        WHERE c.origin_root_id=? AND c.owner=? AND c.paused=0
        AND EXISTS(SELECT 1 FROM conversation_items x WHERE x.conversation_id=c.id AND x.remote_source IS NOT NULL
         AND x.kind IN ('first','send') AND (x.attempt_id IS NULL OR x.attempt_id=a.id))
        LIMIT 128`)
          .all(scope, owner)
        const proposals = db
          .prepare(`SELECT r.conversation_id,r.id,i.request_id,i.remote_source,i.id AS input FROM conversation_items r
          JOIN conversations c ON c.id=r.conversation_id
          JOIN conversation_attempts a ON a.id=r.attempt_id
          JOIN conversation_items i ON i.id=a.input_id
          WHERE c.origin_root_id=? AND c.owner=? AND c.paused=0 AND r.kind='reply' AND r.proposal=1
          AND i.remote_source IS NOT NULL ORDER BY r.sequence DESC LIMIT 128`)
          .all(scope, owner)
        const pending = proposals.filter((row) => {
          const request = proposalKey(owner, scope, String(row.conversation_id), String(row.input))
          const linked = db
            .prepare(`SELECT r.id,
             r.history_count=0 AND json_extract(r.metadata,'$.leader.state')='queued'
             AND json_array_length(r.metadata,'$.leader.attempts')=0
             AND NOT EXISTS(SELECT 1 FROM archived_runs WHERE run_id=r.id) AS pending
             FROM conversation_items w LEFT JOIN runs r ON w.run_id=r.id
             WHERE w.caller=? AND w.request_id=?`)
            .get(owner, request)
          return !linked || linked.pending === 1
        })
        return { waiting, pending }
      })
    },
    proposal(conversation: string, reply: string) {
      checkWorkspace()
      return query((db) => {
        const row = access(db, scope, owner, conversation, true)
        if (row.work_mode !== 'workers') return
        const proposal = proposedWork(db, scope, owner, conversation, reply)
        if (!proposal) return
        const prior = spent(db, owner, proposal.request, proposal.remote)
        if (prior)
          need(prior.kind === 'work' && prior.conversation_id === conversation && prior.run_id, 'Work item changed')
        return { ...proposal, run: prior ? String(prior.run_id) : undefined }
      })
    },
    workReceipt(conversation: string, id: string, request: string) {
      return query((db) => {
        automationTarget(db, conversation, false)
        const item = spent(db, owner, request)
        if (!item || item.kind === 'automation') return
        need(
          item.kind === 'work' &&
            item.automation_id === id &&
            db.prepare('SELECT 1 FROM automations WHERE conversation_id=? AND id=?').get(conversation, id),
          'Request changed',
        )
        need(item.run_id, 'Work item deleted')
        const target = String(item.conversation_id)
        automationTarget(db, target, false)
        const run = String(item.run_id)
        const saved = db.prepare('SELECT name FROM runs WHERE id=?').get(run)
        need(saved, 'Work item deleted')
        return { conversation: target, input: String(item.id), run, name: String(saved.name) }
      })
    },
    retryReports(conversation: string, id: string) {
      return transaction((db) => {
        automationTarget(db, conversation)
        need(
          db
            .prepare(
              'SELECT 1 FROM automations WHERE id=? AND conversation_id=? AND revoked=0 AND result_chat IS NOT NULL',
            )
            .get(id, conversation),
          'Unknown or revoked automation',
        )
        checkResultTarget(db, id)
        return deliverReports(db, id)
      })
    },
    runAutomation,
    schedules: schedules(automationTarget, enqueueAutomation),
    revokeAutomation,
    images,
    attachment(conversation: string, item: string, marker: number) {
      checkWorkspace()
      const row = query((db) => {
        chatAccess(db, conversation)
        return db
          .prepare(`SELECT x.mime_type,x.data,x.digest FROM conversation_images x
          JOIN conversation_items i ON i.id=x.item_id
          WHERE i.conversation_id=? AND i.kind IN ('first','send') AND i.id=? AND x.marker=?`)
          .get(conversation, item, marker)
      })
      need(row && row.data instanceof Uint8Array, 'Unknown conversation')
      const image = { index: marker, mimeType: String(row.mime_type), bytes: row.data }
      need(imageReceipt([image])[0].digest === row.digest, 'Image content changed')
      return image
    },
    rename(conversation: string, value: string) {
      const title = threadTitle(value)
      return transaction((db) => {
        checkWorkspace()
        chatAccess(db, conversation)
        db.prepare('UPDATE conversations SET title=? WHERE id=?').run(title, conversation)
        return title
      })
    },
    exists() {
      checkWorkspace()
      return !!query((db) =>
        db
          .prepare('SELECT 1 FROM conversations WHERE origin_root_id IN (?,?) AND owner=? LIMIT 1')
          .get(scope, historyScope(), owner),
      )
    },
    receipt(request: string, remote: RemoteSource) {
      checkWorkspace()
      return query((db) => {
        const row = spent(db, owner, request, remote)
        if (!row || (row.kind !== 'send' && row.kind !== 'first')) return
        const conversation = String(row.conversation_id)
        access(db, scope, owner, conversation)
        return { conversation, input: String(row.id) }
      })
    },
    binding(conversation: unknown) {
      checkWorkspace()
      need(text(conversation), 'Unknown conversation')
      const row = query((db) => chatAccess(db, conversation))
      need(row, 'Unknown conversation')
      return {
        route: row.route === null ? undefined : String(row.route),
        storage: row.native_scope === null ? undefined : String(row.native_scope),
      }
    },
    origin,
    linked,
    follow,
    history,
    markRead,
    firstUnread,
    work,
    claim,
    recover,
    release(turn: Turn) {
      transaction((db) => {
        recipient(db, turn.conversation, false)
        releaseClaim(db, turn)
      })
    },
    list,
    held,
    abandon,
    resume,
    // While an offer waits, the input's Device can lose access independently
    // of the viewer answering it. Recheck the exact submitting turn.
    checkPermission(turn: NonNullable<ReturnType<typeof claim>>, session: string) {
      checkWorkspace()
      const current = query((db) => {
        const saved = recipient(db, turn.conversation, false)
        const active = db
          .prepare(`SELECT input_id FROM conversation_attempts
          WHERE conversation_id=? AND id=? AND phase='submitting' AND controller_pid=?`)
          .get(turn.conversation, turn.attempt, process.pid)
        need(
          active?.input_id === turn.input &&
            saved.session === session &&
            saved.workMode === turn.workMode &&
            (saved.permissions === 'auto') === turn.auto,
          'Stale permission request',
        )
        checkInput(db, turn.conversation, turn.input)
        return true
      })
      need(current, 'Stale permission request')
    },
    // Commit before invoking the adapter. A crash from here on is not proof of rejection.
    submitting(turn: Turn, session?: string | null) {
      transaction((db) => {
        checkWorkspace()
        const input = advance(db, turn, 'claimed', 'submitting')
        checkInput(db, turn.conversation, input)
        // A fresh one-shot CLI only names its session in its output. Bind it with the confirmed reply.
        if (native) {
          if (session === null) need(!recipient(db, turn.conversation).session, 'Conversation session changed')
          else bindSession(db, turn, session)
        }
      })
    },
    rejectScheduled(turn: Turn) {
      transaction((db) => {
        const input = advance(db, turn, 'claimed', 'abandoned')
        need(
          db
            .prepare(`UPDATE automation_occurrences SET outcome='rejected',detail='check base changed',finished_at=?
          WHERE input_id=? AND outcome='admitted'`)
            .run(Date.now(), input).changes,
          'Stale scheduled turn',
        )
      })
    },
    // The owner stopped the turn. It ends without a reply, and its input is not sent again.
    stop(turn: Turn, from: 'claimed' | 'submitting') {
      transaction((db) => {
        advance(db, turn, from, 'abandoned')
      })
    },
    hold(turn: Turn, reason: 'mismatch' | 'uncertain') {
      transaction((db) => {
        advance(db, turn, 'submitting', reason)
      })
    },
    accepted(turn: Turn) {
      need(!native, 'Live acceptance requires a final result')
      transaction((db) => {
        advance(db, turn, 'submitting', 'accepted')
      })
    },
    settle,
  }
}

// The local dashboard may browse the owner's profile. Device and thread requests always pass their verified roots.
export function conversationIndex(
  db: DatabaseSync,
  owner: string,
  roots?: [string, string],
  id?: string,
  device = false,
) {
  const visible = device ? deviceItem : ''
  const archived =
    device && hasBotHistory(db) ? 'EXISTS (SELECT 1 FROM device_bot_history WHERE home=c.id) AS archived,' : ''
  const filter = (roots ? 'AND c.origin_root_id IN (?,?)' : '') + (id === undefined ? '' : ' AND c.id=?')
  const args = [...(roots ?? []), ...(id === undefined ? [] : [id])]
  return db
    .prepare(`SELECT c.origin_root_id,c.id,c.route,c.native_scope,c.paused,c.title,c.work_mode,c.permissions,a.phase,last.created_at,
      ${archived}first.automation_id,coalesce(rule.instruction,first.body) AS opening,
      ${device ? "CASE WHEN last.kind IN ('first','send','reply','report') THEN substr(last.body,1,160) END AS preview," : ''}
      CASE WHEN a.id IS NULL AND c.paused=0 THEN ${hasQueuedInput(visible)} END AS queued
      FROM conversations c
      JOIN conversation_items first ON first.sequence=(
        SELECT min(sequence) FROM conversation_items WHERE conversation_id=c.id)
      LEFT JOIN automations rule ON rule.id=first.automation_id
      JOIN conversation_items last ON last.sequence=(
        SELECT max(sequence) FROM conversation_items i WHERE conversation_id=c.id${visible})
      LEFT JOIN conversation_attempts a ON a.conversation_id=c.id AND ${activeTurn}
        ${device ? 'AND ' + visibleAttempt : ''}
      WHERE c.owner=? ${filter} ORDER BY last.sequence DESC`)
    .all(owner, ...args)
    .map((row): ConversationSummary & { root: string } => {
      const opening = String(row.opening ?? '')
      const prefix = row.automation_id ? 'Automation ' + String(row.id).slice(-8) + ' · ' : ''
      const paused = row.paused !== 0
      let state: ConversationSummary['state']
      if (row.phase === 'uncertain' || row.phase === 'mismatch') state = row.phase
      else if (row.phase) state = 'running'
      else if (paused) state = 'paused'
      else state = row.queued ? 'queued' : 'idle'
      return {
        root: String(row.origin_root_id),
        conversation: String(row.id),
        ...(row.archived ? { archived: true } : {}),
        route: row.route === null ? undefined : String(row.route),
        storage: row.native_scope === null ? undefined : String(row.native_scope),
        paused,
        workMode: row.work_mode === 'workers' ? 'workers' : 'self',
        opening,
        permissions: row.permissions === 'auto' ? 'auto' : 'ask',
        title:
          row.title === null
            ? (prefix + opening)
                .trim()
                .split(/[\r\n]/, 1)[0]
                .trim()
                .slice(0, 180)
                .toWellFormed()
            : String(row.title),
        updatedAt: itemTime(row.created_at),
        ...(typeof row.preview === 'string' ? { preview: row.preview } : {}),
        state,
      }
    })
}
