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
// An obsolete question remains readable, but it must not trigger another
// prompt. Recheck after opening the native session as well as at claim.
const currentQuestion = `EXISTS (
  SELECT 1 FROM deliveries d JOIN runs r ON r.id=d.run_id
  WHERE d.message_id=i.message_id AND d.status='outstanding' AND d.phase!='cancelled'
  AND d.attempt=json_extract(r.metadata,'$.leader.attempts[#-1].id')
  AND json_extract(r.metadata,'$.ref') IS NULL
  AND json_extract(r.metadata,'$.leader.gate') IS NULL
  AND NOT coalesce(json_extract(r.metadata,'$.leader.userStopped'),0)
  AND json_extract(r.metadata,'$.leader.state') IN ('running','idle')
  AND NOT EXISTS (SELECT 1 FROM tasks WHERE run_id=r.id)
  AND NOT EXISTS (SELECT 1 FROM archived_runs WHERE run_id=r.id))`
const queued = `i.attempt_id IS NULL AND i.kind IN ('first','send','question')
  AND (i.kind!='question' OR ${currentQuestion})`
const incoming = `(kind='reply' OR (kind='question' AND message_id IS NOT NULL))`
const timeline = `SELECT i.id,i.kind,i.message_id,coalesce(i.run_id,m.run_id) AS run_id,coalesce(m.body,i.body) AS body
  FROM conversation_items i LEFT JOIN messages m ON i.kind='question' AND m.id=i.message_id`

export interface WorkOrigin {
  scope: string
  owner: string
  conversation: string
  request: string
  base: string
}

function access(db: DatabaseSync, scope: string, owner: string, id: string, start = false) {
  const row = db
    .prepare(
      'SELECT paused,route,native_scope,session,owner_read_through FROM conversations WHERE id=? AND workspace=? AND owner=?',
    )
    .get(id, scope, owner)
  need(row, 'Unknown conversation')
  if (start) need(!row.paused, 'Conversation paused')
  return row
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
export function conversations(
  ws: ReturnType<typeof workspace>,
  owner: string,
  native?: { route: string; storage: string },
) {
  need(text(owner), 'Missing conversation owner')
  const route = native?.route ?? null
  const storage = native?.storage ?? null
  const identity = directory(ws.root)
  const scope = JSON.stringify([ws.root, identity, ws.home, ws.repository])

  function checkWorkspace() {
    need(directory(ws.root) === identity, 'Workspace changed')
  }

  function recipient(db: DatabaseSync, id: string, start = true) {
    const row = access(db, scope, owner, id, start)
    need(row.route === route && row.native_scope === storage, 'Conversation route changed')
    return row.session === null ? undefined : String(row.session)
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
        recipient(db, id, false)
        need(
          prior.kind === kind && prior.body === body && (conversation === undefined || conversation === id),
          'Request changed',
        )
        return { conversation: id, input: String(prior.id) }
      }
      const id = conversation ?? generateId('conversation')
      if (conversation === undefined)
        db.prepare('INSERT INTO conversations(id,workspace,owner,route,native_scope) VALUES(?,?,?,?,?)').run(
          id,
          scope,
          owner,
          route,
          storage,
        )
      else recipient(db, id)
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
      WHERE c.workspace=? AND c.owner=? AND c.route IS ? AND c.native_scope IS ?
      AND (a.id IS NOT NULL OR (c.paused=0 AND EXISTS
        (SELECT 1 FROM conversation_items i WHERE i.conversation_id=c.id AND ${queued})))`)
          .all(scope, owner, route, storage)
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
      const session = recipient(db, conversation)
      if (db.prepare(`SELECT 1 FROM conversation_attempts WHERE conversation_id=? AND ${active}`).get(conversation))
        return
      const item = db
        .prepare(`${timeline} WHERE i.conversation_id=? AND ${queued}
        ORDER BY i.sequence LIMIT 1`)
        .get(conversation)
      if (!item) return
      const attempt = generateId('attempt')
      db.prepare(`INSERT INTO conversation_attempts(id,conversation_id,input_id,phase) VALUES(?,?,?,'claimed')`).run(
        attempt,
        conversation,
        item.id,
      )
      db.prepare('UPDATE conversation_items SET attempt_id=? WHERE id=?').run(attempt, item.id)
      const source =
        item.kind === 'question' ? { run: String(item.run_id), question: String(item.message_id) } : undefined
      return { conversation, attempt, input: String(item.id), body: String(item.body), session, source }
    })
  }

  function advance(db: DatabaseSync, { conversation, attempt }: Turn, from: string, to: string) {
    // Pause blocks new submission, not the settlement of a turn already in flight.
    recipient(db, conversation, to === 'submitting')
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

  function settle(turn: Turn, body: string, tokens?: number) {
    need(typeof body === 'string' && body.isWellFormed() && !body.includes('\0'), 'Invalid reply')
    return transaction((db) => {
      recipient(db, turn.conversation, false)
      const previous = db
        .prepare(`SELECT id,body FROM conversation_items WHERE conversation_id=? AND attempt_id=? AND kind='reply'`)
        .get(turn.conversation, turn.attempt)
      if (previous) {
        need(previous.body === body, 'Reply changed')
        return String(previous.id)
      }
      // The live protocol confirms acceptance with its final result. Store both
      // facts in this commit; no accepted-but-missing reply on a failed insert.
      advance(db, turn, native ? 'submitting' : 'accepted', 'settled')
      if (tokens !== undefined)
        db.prepare('UPDATE conversation_attempts SET tokens=? WHERE id=?').run(tokens, turn.attempt)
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

  // The owner may read on multiple devices. Reading a page is a preview;
  // only an explicit action advances the cursor, never a mailbox receipt.
  function markRead(conversation: string, item: string) {
    checkWorkspace()
    transaction((db) => {
      access(db, scope, owner, conversation)
      const target = db
        .prepare(`SELECT sequence FROM conversation_items WHERE conversation_id=? AND id=? AND ${incoming}`)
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
      const position = access(db, scope, owner, conversation).owner_read_through
      const row = db
        .prepare(`SELECT id FROM conversation_items WHERE conversation_id=? AND sequence>? AND ${incoming}
        ORDER BY sequence LIMIT 1`)
        .get(conversation, position)
      return row ? String(row.id) : undefined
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
        .prepare(`${timeline} WHERE i.conversation_id=? AND i.kind!='follow' AND i.sequence<?
        ORDER BY i.sequence DESC LIMIT ?`)
        .all(conversation, end, limit)
        .reverse()
        .map((row) =>
          row.kind === 'work'
            ? { id: String(row.id), from: 'work', run: row.run_id === null ? null : String(row.run_id) }
            : row.kind === 'question'
              ? {
                  id: String(row.id),
                  from: 'leader',
                  run: row.run_id,
                  question: row.message_id,
                  body: String(row.body),
                }
              : { id: String(row.id), from: row.kind === 'reply' ? 'agent' : 'user', body: String(row.body) },
        )
    })
  }

  return {
    send,
    origin,
    follow,
    history,
    markRead,
    firstUnread,
    work,
    claim,
    release,
    // Commit before invoking the adapter. A crash from here on is not proof of rejection.
    submitting(turn: Turn, session?: string) {
      checkWorkspace()
      transaction((db) => {
        const input = advance(db, turn, 'claimed', 'submitting')
        need(
          !db
            .prepare(`SELECT 1 FROM conversation_items i WHERE i.id=? AND i.kind='question' AND NOT ${currentQuestion}`)
            .get(input),
          'Question removed or stale',
        )
        if (native) {
          need(text(session) && session.isWellFormed(), 'Missing session identity')
          const saved = db
            .prepare('UPDATE conversations SET session=? WHERE id=? AND (session IS NULL OR session=?)')
            .run(session, turn.conversation, session)
          need(saved.changes === 1, 'Conversation session changed')
        }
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
