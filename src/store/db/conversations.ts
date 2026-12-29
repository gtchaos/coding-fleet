import type { DatabaseSync } from 'node:sqlite'
import { need, text } from '../../governance/git.ts'
import type { workspace } from '../workspace.ts'
import { generateId } from './generated-id.ts'
import { query, transaction } from './orchestration-connection.ts'
import { directory } from './runs/home.ts'

interface Send {
  conversation?: string
  request: string
  body: string
}

interface Turn {
  conversation: string
  attempt: string
}

const active = "phase NOT IN ('released','settled')"
const queued = "attempt_id IS NULL AND kind IN ('first','send')"

export interface WorkOrigin {
  scope: string
  owner: string
  conversation: string
  request: string
  base: string
}

function access(db: DatabaseSync, scope: string, owner: string, id: string, start = false) {
  const row = db
    .prepare('SELECT paused FROM conversations WHERE id=? AND workspace=? AND owner=?')
    .get(id, scope, owner)
  need(row, 'Unknown conversation')
  if (start) need(!row.paused, 'Conversation paused')
}

// Called inside the Run creation transaction. A work card is a reference, not
// a second copy of the objective or a prompt for the chat agent.
export function linkWork(db: DatabaseSync, origin: WorkOrigin, run: string) {
  const { scope, owner, conversation, request } = origin
  access(db, scope, owner, conversation, true)
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,run_id)
    VALUES(?,?,'work','',?,?,?)`).run(generateId('item'), conversation, owner, request, run)
}

export type FollowUp = Omit<WorkOrigin, 'base'> & { run: string }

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
  const prior = db
    .prepare(`SELECT conversation_id,message_id FROM conversation_items WHERE caller=? AND request_id=?`)
    .get(owner, request)
  if (prior || replay)
    need(replay && prior?.conversation_id === conversation && prior.message_id === replay, 'Request changed')
  else {
    access(db, scope, owner, conversation, true)
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='archived_runs'").get())
      need(!db.prepare('SELECT 1 FROM archived_runs WHERE run_id=?').get(run), 'Work item archived')
  }
}

export function recordFollowUp(db: DatabaseSync, target: FollowUp, run: string, message: string) {
  checkFollowUp(db, target, run)
  db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id,message_id)
    VALUES(?,?,'follow','',?,?,?)`).run(
    generateId('follow'),
    target.conversation,
    target.owner,
    target.request,
    message,
  )
}

// Internal, single-recipient text path. The host supplies the authenticated owner,
// never the request. A new binding always gets a fresh Conversation ID.
export function conversations(ws: ReturnType<typeof workspace>, owner: string) {
  need(text(owner), 'Missing conversation owner')
  const identity = directory(ws.root)
  const scope = JSON.stringify([ws.root, identity, ws.home, ws.repository])

  function checkWorkspace() {
    need(directory(ws.root) === identity, 'Workspace changed')
  }

  function origin(conversation: string, request: string, base: string): WorkOrigin {
    checkWorkspace()
    need(ws.repository && text(base), 'Work requires a committed Git base')
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    const found = query((db) => {
      access(db, scope, owner, conversation)
      const prior = db
        .prepare('SELECT conversation_id,kind,run_id FROM conversation_items WHERE caller=? AND request_id=?')
        .get(owner, request)
      if (prior) {
        need(prior.conversation_id === conversation && prior.kind === 'work', 'Request changed')
        need(prior.run_id, 'Work item deleted')
      } else access(db, scope, owner, conversation, true)
      return true
    })
    need(found, 'Unknown conversation')
    return { scope, owner, conversation, request, base }
  }

  function follow(conversation: string, run: string, request: string) {
    checkWorkspace()
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    const target = { scope, owner, conversation, run, request }
    const name = query((db) => linkedRun(db, target))
    need(name, 'Unknown work item')
    return { target, name }
  }

  function send({ conversation, request, body }: Send) {
    checkWorkspace()
    need(text(request) && request.isWellFormed(), 'Missing request ID')
    need(
      typeof body === 'string' && body.isWellFormed() && body.length <= 4000 && text(body.replace(/[\t\n]/g, ' ')),
      'Expected a message of 1–4000 characters',
    )
    const kind = conversation === undefined ? 'first' : 'send'
    return transaction((db) => {
      const prior = db
        .prepare(`SELECT id,conversation_id,kind,body FROM conversation_items
        WHERE caller=? AND request_id=?`)
        .get(owner, request)
      if (prior) {
        const id = String(prior.conversation_id)
        access(db, scope, owner, id)
        need(
          prior.kind === kind && prior.body === body && (conversation === undefined || conversation === id),
          'Request changed',
        )
        return { conversation: id, input: String(prior.id) }
      }
      const id = conversation ?? generateId('conversation')
      if (conversation === undefined)
        db.prepare('INSERT INTO conversations(id,workspace,owner) VALUES(?,?,?)').run(id, scope, owner)
      else access(db, scope, owner, id, true)
      const input = generateId('input')
      db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,caller,request_id)
        VALUES(?,?,?,?,?,?)`).run(input, id, kind, body, owner, request)
      return { conversation: id, input }
    })
  }

  // An unclaimed input is a durable wake. A running turn blocks another claim
  // even when its controller has disappeared. Reconcile it before retrying.
  function work() {
    checkWorkspace()
    return (
      query((db) =>
        db
          .prepare(`SELECT c.id,a.id AS attempt,a.phase FROM conversations c
      LEFT JOIN conversation_attempts a ON a.conversation_id=c.id AND ${active}
      WHERE c.workspace=? AND c.owner=? AND (a.id IS NOT NULL OR (c.paused=0 AND EXISTS
        (SELECT 1 FROM conversation_items WHERE conversation_id=c.id AND ${queued})))`)
          .all(scope, owner)
          .map((row) => ({
            conversation: String(row.id),
            attempt: row.attempt === null ? null : String(row.attempt),
            phase: String(row.phase ?? 'queued'),
          })),
      ) ?? []
    )
  }

  function claim(conversation: string) {
    checkWorkspace()
    return transaction((db) => {
      access(db, scope, owner, conversation, true)
      if (db.prepare(`SELECT 1 FROM conversation_attempts WHERE conversation_id=? AND ${active}`).get(conversation))
        return
      const item = db
        .prepare(`SELECT id,body FROM conversation_items WHERE conversation_id=? AND ${queued}
        ORDER BY sequence LIMIT 1`)
        .get(conversation)
      if (!item) return
      const attempt = generateId('attempt')
      db.prepare(`INSERT INTO conversation_attempts(id,conversation_id,input_id,phase) VALUES(?,?,?,'claimed')`).run(
        attempt,
        conversation,
        item.id,
      )
      db.prepare('UPDATE conversation_items SET attempt_id=? WHERE id=?').run(attempt, item.id)
      return { conversation, attempt, input: String(item.id), body: String(item.body) }
    })
  }

  function advance(db: DatabaseSync, { conversation, attempt }: Turn, from: string, to: string) {
    access(db, scope, owner, conversation, to === 'submitting')
    const result = db
      .prepare(
        `UPDATE conversation_attempts SET phase=? WHERE conversation_id=? AND id=? AND phase=? RETURNING input_id`,
      )
      .get(to, conversation, attempt, from)
    need(result, 'Stale conversation attempt or wrong phase')
    return result.input_id
  }

  function release(turn: Turn) {
    return transaction((db) => {
      const input = advance(db, turn, 'claimed', 'released')
      const restored = db
        .prepare('UPDATE conversation_items SET attempt_id=NULL WHERE id=? AND attempt_id=?')
        .run(input, turn.attempt)
      need(restored.changes === 1, 'Input claim changed')
    })
  }

  function settle(turn: Turn, body: string) {
    need(typeof body === 'string' && body.isWellFormed() && !body.includes('\0'), 'Invalid reply')
    return transaction((db) => {
      access(db, scope, owner, turn.conversation)
      const previous = db
        .prepare(`SELECT id,body FROM conversation_items WHERE conversation_id=? AND attempt_id=? AND kind='reply'`)
        .get(turn.conversation, turn.attempt)
      if (previous) {
        need(previous.body === body, 'Reply changed')
        return String(previous.id)
      }
      advance(db, turn, 'accepted', 'settled')
      const reply = generateId('reply')
      db.prepare(`INSERT INTO conversation_items(id,conversation_id,kind,body,attempt_id) VALUES(?,?,'reply',?,?)`).run(
        reply,
        turn.conversation,
        body,
        turn.attempt,
      )
      return reply
    })
  }

  function history(conversation: string, before?: string, limit = 50) {
    checkWorkspace()
    need(Number.isInteger(limit) && limit > 0 && limit <= 100, 'Invalid page size')
    return query((db) => {
      access(db, scope, owner, conversation)
      const end =
        before === undefined
          ? Number.MAX_SAFE_INTEGER
          : db
              .prepare('SELECT sequence FROM conversation_items WHERE conversation_id=? AND id=?')
              .get(conversation, before)?.sequence
      need(end, 'Unknown page cursor')
      return db
        .prepare(`SELECT id,kind,body,run_id FROM conversation_items WHERE conversation_id=? AND kind!='follow' AND sequence<?
        ORDER BY sequence DESC LIMIT ?`)
        .all(conversation, end, limit)
        .reverse()
        .map((row) =>
          row.kind === 'work'
            ? { id: String(row.id), from: 'work', run: row.run_id === null ? null : String(row.run_id) }
            : { id: String(row.id), from: row.kind === 'reply' ? 'agent' : 'user', body: String(row.body) },
        )
    })
  }

  return {
    send,
    origin,
    follow,
    history,
    work,
    claim,
    release,
    // Commit before invoking the adapter. A crash from here on is not proof of rejection.
    submitting(turn: Turn) {
      checkWorkspace()
      transaction((db) => {
        advance(db, turn, 'claimed', 'submitting')
      })
    },
    accepted(turn: Turn) {
      transaction((db) => {
        advance(db, turn, 'submitting', 'accepted')
      })
    },
    settle,
  }
}
