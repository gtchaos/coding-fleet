import type { Fields, Run, Launched, Leader } from '../types.ts'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { instructions } from '../governance/brief.ts'
import { turnImages } from '../store/images.ts'
import { edit, read } from '../store/store.ts'
import { mayTurn } from '../store/rules.ts'
import { attached, cleanEnv, identified, stranded, witness } from '../agents/agents.ts'
import { openLiveSession, supportsLive, type LiveSession } from '../agents/live.ts'
import { replyPreviewLimit } from './logs.ts'
import { background } from '../runtime/jobs/client.ts'
import { leaderResult } from '../runtime/rpc/completion.ts'
import { callHost } from '../runtime/jobs/actions.ts'
import { taskRoot } from './project.ts'
import {
  leaderTurnRoot,
  checkTurnBudget,
  beginLeaderTurn,
  finishLeaderTurn,
  loseTurn,
  remindUnfinished,
} from './leader.ts'
import { claimSession, SessionBusy } from './session.ts'
import { waiting, resting, noteStalled, permission, promptBatch } from './protocol.ts'

export interface LiveStreamState {
  streaming: boolean
  turnId?: string
  progress?: string
  phase: string
  startedAt: number
  text: string
  tools: string[]
}

export interface LiveLeaderController {
  readonly stream: LiveStreamState
  /** Whether a turn is starting or running. An idle session can be handed over at once. */
  readonly working: boolean
  warm(): void
  pump(): void
  /** Finish the current turn and every waiting event. */
  drain(): Promise<void>
  close(): void
}

/** Keeps one warm persistent leader process for instant, token-by-token streaming. Runs inside leader-host. */
export function createLiveLeader(
  dir: string,
  onStream: () => void,
  onState: () => void = onStream,
): LiveLeaderController {
  let writer: ReturnType<typeof claimSession>,
    remote = false
  /** The session a CLI opened in place of the one it was asked to resume. */
  let conflict: string | undefined
  let session: LiveSession | undefined
  let opening: Promise<LiveSession | undefined> | undefined
  let busy = false,
    paused = false,
    fallback = false,
    closed = false,
    sessionKey = '',
    activeTurnId = '',
    lastTurn: string | undefined
  let loop: Promise<void> | undefined
  const lifecycle = new AbortController()
  const stream: LiveStreamState = { streaming: false, phase: '', startedAt: 0, text: '', tools: [] }
  let flushTimer: NodeJS.Timeout | undefined, tickTimer: NodeJS.Timeout | undefined
  const notifyStream = (immediate = false) => {
    if (immediate) {
      clearTimeout(flushTimer)
      flushTimer = undefined
      onStream()
      return
    }
    if (!flushTimer)
      flushTimer = setTimeout(() => {
        flushTimer = undefined
        onStream()
      }, 30)
  }
  const setStreaming = (active: boolean, phase = '') => {
    stream.streaming = active
    stream.turnId = active ? activeTurnId : ''
    stream.progress = ''
    stream.phase = phase
    stream.startedAt = active ? Date.now() : 0
    clearInterval(tickTimer)
    tickTimer = active
      ? setInterval(() => {
          if (stream.streaming && !stream.text) onStream()
        }, 1000)
      : undefined
    tickTimer?.unref()
  }

  const sessionConflict = (named: string) =>
    'Session conflict. The CLI opened ' +
    named +
    ', not the session it was asked for. Inspect fleet history before continuing.'

  function dropSession() {
    session?.close()
    session = undefined
    writer?.release()
    writer = undefined
    sessionKey = ''
  }

  function latestSession(c: Leader): string | undefined {
    for (let i = c.attempts.length - 1; i >= 0; i--) {
      const r = c.attempts[i]
      if (r.agent && (r.agent.tool !== c.agent.tool || r.agent.vendor !== c.agent.vendor)) break
      if (identified(r)) return r.session ?? undefined
      if (r.handoff) break
    }
  }

  async function ensureSession(silent = false): Promise<LiveSession | undefined> {
    if (closed || fallback) return
    const snap = read(dir),
      c = snap.leader
    if (!c || c.state === 'blocked' || attached(c) || !supportsLive(c.agent)) return
    // Another process owns the current turn. Opening its session here would give it two writers.
    if (c.state === 'running') return
    const old = latestSession(c)
    const key = JSON.stringify([
      c.agent.tool,
      c.agent.model,
      c.agent.effort,
      c.agent.transport,
      snap.permissions !== 'ask',
      old ?? 'new',
    ])
    // A turn that ran elsewhere is missing from this process's copy of the conversation.
    if (session && c.attempts.at(-1)?.id !== lastTurn) dropSession()
    if (session && !session.closed && (!sessionKey || sessionKey === key || session.sessionId === old)) return session
    if (session) dropSession()
    if (opening) return opening
    if (!silent) {
      setStreaming(true, 'connecting ' + c.agent.tool)
      stream.text = ''
      stream.tools = []
      notifyStream(true)
    }
    const token = randomUUID()
    opening = (async () => {
      let opened: LiveSession | undefined
      remote = false
      conflict = undefined
      try {
        writer = claimSession(dir, 'leader', c.agent, old, { live: true })
        opened = await openLiveSession(
          c.agent,
          taskRoot(snap),
          { ...cleanEnv(), FLEET_ROLE: 'leader', FLEET_TURN: token, FLEET_RUN: snap.name },
          { old, auto: snap.permissions !== 'ask', token, signal: lifecycle.signal },
        )
        if (closed) {
          opened.close()
          return
        }
        // Asked for one session, the CLI opened another. The lock held is not for that one, so it gets no word.
        if (old && opened.sessionId && opened.sessionId !== old) {
          conflict = opened.sessionId
          opened.close()
          dropSession()
          return
        }
        if (!old)
          writer = claimSession(dir, 'leader', c.agent, opened.sessionId ?? opened.requestedId, {
            live: true,
            fresh: true,
          })
        if (opened.pid) writer?.track(opened.pid)
        session = opened
        sessionKey = key
        lastTurn = c.attempts.at(-1)?.id
        return opened
      } catch (e) {
        opened?.close()
        dropSession()
        if (e instanceof SessionBusy && e.local) {
          remote = true
          return
        }
        // Older CLI or test stub without persistent protocol: fall back seamlessly to wake().
        fallback = true
        return
      } finally {
        opening = undefined
      }
    })()
    return opening
  }

  async function runLoop() {
    if (busy || closed) return
    busy = true
    try {
      for (; !closed; ) {
        let snap = read(dir)
        const c = snap.leader
        if (!c || c.state === 'running' || c.state === 'blocked' || attached(c)) return
        if (stranded(snap)) {
          edit(dir, noteStalled)
          snap = read(dir)
        }
        const now = Date.now()
        const pending = waiting(snap, now)
        if (!pending.length) {
          const rest = resting(snap, now)
          if (!rest) return
          // Nothing runs during the pause, so the session may be handed over.
          paused = true
          dropSession()
          await delay(Math.min(rest, 1000), undefined, { signal: lifecycle.signal }).catch(() => {})
          paused = false
          continue
        }
        if (!mayTurn(c, pending)) {
          // A human message may have arrived since the snapshot. Retry with fresh state.
          if (edit(dir, (s) => s.leader?.state === c.state && !attached(s.leader) && checkTurnBudget(s, waiting(s))))
            continue
          onState()
          return
        }
        if (fallback || !supportsLive(c.agent)) {
          background(dir, 'wake')
          return
        }
        const live = await ensureSession(false)
        if (closed) return
        const rules = instructions('Leader')
        // Take the waiting events for one turn of the session that was opened, or of the one that was refused.
        const claim = (s: Run, opened?: LiveSession) => {
          const leader = s.leader
          if (!leader || leader.state === 'running' || leader.state === 'blocked' || attached(leader)) return
          const due = waiting(s)
          if (!due.length || !checkTurnBudget(s, due)) return
          if (!leaderTurnRoot(s)) return
          const batch = promptBatch(due, 8)
          const old = latestSession(leader)
          if (opened && leader.attempts.at(-1)?.id !== lastTurn) return
          const sid = old ?? opened?.sessionId ?? null
          const attempt: Launched = {
            id: randomUUID(),
            live: opened?.token ?? randomUUID(),
            owner: process.pid,
            pid: opened?.pid,
            agent: leader.agent,
            argv: [leader.agent.binary ?? leader.agent.tool, 'live'],
            transport: leader.agent.transport,
            session: sid,
            requested: sid ?? opened?.requestedId ?? null,
            resuming: !!old,
            evidence: sid ? (old ? 'confirmed' : 'observed') : 'unknown',
            startedAt: new Date().toISOString(),
            state: 'running',
            log: path.join(dir, randomUUID() + '.log'),
          }
          return {
            attempt,
            batch,
            timeout: (leader.timeout ?? 900) * 1000,
            input: beginLeaderTurn(s, attempt, batch, rules),
          }
        }
        if (!live) {
          setStreaming(false)
          if (remote) return
          if (conflict) {
            // Record the turn that was refused, as a background turn that came back under another ID is recorded.
            // No other process may take it instead: the conflict is the CLI's, whoever asks.
            const named = conflict
            edit(dir, (s) => {
              const refused = claim(s)?.attempt
              if (!refused) return
              fs.writeFileSync(refused.log, JSON.stringify({ type: 'session', sid: named }) + '\n', {
                flag: 'wx',
                mode: 0o600,
              })
              witness(refused, named)
              finishLeaderTurn(s, { ...refused, state: 'failed', success: false, error: sessionConflict(named) })
            })
            onState()
            return
          }
          onState()
          background(dir, 'wake')
          return
        }
        const claimed = edit(dir, (s) => claim(s, live))
        if (!claimed) {
          dropSession()
          setStreaming(false)
          onState()
          return
        }
        const { attempt, batch, timeout, input } = claimed
        activeTurnId = lastTurn = attempt.id
        setStreaming(true, 'thinking')
        stream.text = ''
        stream.tools = []
        onState()
        const fd = fs.openSync(attempt.log, 'wx', 0o600)
        const writeLog = (ev: Fields) => {
          try {
            fs.writeSync(fd, JSON.stringify(ev) + '\n')
          } catch {}
        }
        if (attempt.session) writeLog({ type: 'session', sid: attempt.session })
        // `fleet stop leader` leaves this marker. It has to work with no dashboard open.
        let stopping = 0
        const stopTimer = setInterval(() => {
          if (!stopping && !fs.existsSync(attempt.log + '.stop')) return
          stopping ||= Date.now()
          if (Date.now() - stopping < 5000) live.interrupt()
          else if (live.pid)
            try {
              process.kill(-live.pid, 'SIGKILL')
            } catch {}
        }, 300)
        let result
        try {
          result = await live.turn(
            input,
            {
              onSession(sid) {
                if (sid !== attempt.session) writeLog({ type: 'session', sid })
                // An agent that answers as another session ends the turn. What it goes on to say is not this turn's.
                if (!witness(attempt, sid)) {
                  attempt.error = sessionConflict(sid)
                  live.close()
                }
              },
              onPhase(phase) {
                if (!stream.text) {
                  stream.phase = phase
                  notifyStream(true)
                }
              },
              onProgress(text) {
                stream.progress = text.slice(0, 512)
                notifyStream(false)
              },
              onDelta(chunk) {
                stream.progress = ''
                stream.phase = 'streaming'
                const previewRoom = replyPreviewLimit - stream.text.length
                stream.text += chunk
                if (previewRoom > 0) writeLog({ type: 'fleet.reply_delta', text: chunk.slice(0, previewRoom) })
                notifyStream(false)
              },
              onTool(label, id) {
                stream.phase = 'running tool'
                stream.tools = [...stream.tools.slice(-5), label]
                writeLog({
                  type: 'item.started',
                  item: { type: 'command_execution', id, command: label.replace(/^\$\s*/, '') },
                })
                notifyStream(true)
              },
              onLog(ev) {
                writeLog(ev)
              },
              // The same policy and the same decision as a background turn. Only the way to reach the agent differs.
              permit: (request, withdrawn) =>
                permission(dir, 'leader', attempt.id, request, AbortSignal.any([withdrawn, lifecycle.signal]), () => {
                  stream.phase = 'waiting for your decision'
                  onState()
                }),
            },
            timeout,
            turnImages(dir, batch),
          )
        } catch (error) {
          result = { ok: false, answer: '', error: String(error) }
        } finally {
          clearInterval(stopTimer)
          activeTurnId = ''
          try {
            fs.closeSync(fd)
          } catch {}
        }
        if (typeof result.session === 'string' && result.session && !witness(attempt, result.session))
          attempt.error ??= sessionConflict(result.session)
        if (attempt.evidence === 'mismatch')
          result = { ok: false, answer: '', tokens: result.tokens, error: attempt.error }
        attempt.state = result.ok ? 'passed' : result.timedOut ? 'timed_out' : 'failed'
        attempt.success = result.ok
        if (result.tokens !== undefined && Number.isSafeInteger(result.tokens) && result.tokens >= 0)
          attempt.tokens = result.tokens
        if (result.failure) attempt.failure = result.failure
        if (typeof result.error === 'string' && result.error) attempt.error = result.error
        if (typeof result.answer === 'string' && result.answer) attempt.answer = result.answer.slice(-8000)
        if (attempt.evidence === 'mismatch') live.close()
        if (!result.ok && live.closed) dropSession()
        await callHost({ method: 'finishLeader', dir, pid: process.pid, attempt: leaderResult(attempt) })
        remindUnfinished(dir)
        setStreaming(false)
        stream.text = ''
        stream.tools = []
        onState()
      }
    } finally {
      busy = false
      if (stream.streaming) {
        setStreaming(false)
        onState()
      }
    }
  }

  function pump() {
    if (!closed)
      loop ??= runLoop().finally(() => {
        loop = undefined
      })
  }

  return {
    stream,
    get working() {
      return busy && !paused
    },
    warm() {
      if (!closed && !busy) void ensureSession(true)
    },
    pump,
    async drain() {
      await loop
      pump()
      await loop
    },
    close() {
      if (closed) return
      closed = true
      lifecycle.abort()
      clearTimeout(flushTimer)
      clearInterval(tickTimer)
      // The host drains its native child before exiting.
      if (writer) process.once('exit', writer.release)
      writer = undefined
      dropSession()
      if (activeTurnId) {
        const id = activeTurnId
        activeTurnId = ''
        try {
          edit(dir, (s) => {
            const last = s.leader?.attempts.at(-1)
            if (!last || last.id !== id || last.state !== 'running') return
            loseTurn(s, last, 'Interrupted to release the session')
          })
        } catch {}
      }
    },
  }
}
