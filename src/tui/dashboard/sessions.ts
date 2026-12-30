import type { Fields, Tool, AuthState } from '../../types.ts'
import { attachMode } from '../../runtime/orchestration/attach.ts'
import { attach } from '../../runtime/rpc/session.ts'
import { clean } from '../format.ts'
import { accountStatus, authenticate } from '../../agents/auth.ts'
import type { TuiAltScreen } from '@earendil-works/pi-tui'
import type { navigation } from './navigation.ts'
import type { runSession } from './run.ts'
import type { DashboardState } from './state.ts'
import type { Host, Monitor, Panes, Runtime } from './host.ts'

interface Deps extends Pick<Host, 'draw' | 'refresh' | 'guard'> {
  tui: TuiAltScreen
  runtime: Runtime
  monitor: Monitor
  panes: Panes
  nav: ReturnType<typeof navigation>
  run: ReturnType<typeof runSession>
}

/** Hand the terminal to a native CLI, to continue its session or to sign in, and take it back. */
export function nativeSessions(
  ui: DashboardState,
  { tui, runtime, monitor, panes, nav, run, draw, refresh, guard }: Deps,
) {
  function attachSession(row: Fields) {
    if (ui.attaching) return
    const { mode, attempt } = attachMode(ui.snapshot, row.task)
    if (attempt !== (row.dispatchId ?? row.attempt ?? null)) throw Error('Assignment changed. Reopen the conversation.')
    if (mode === 'reconnect') {
      const address = panes.workerAddress(row)
      if (!address) throw Error('Session already attached elsewhere')
      nav.openChat(ui.index)
      return panes.enter(undefined, address)
    }
    if (mode === 'observe' || (row.task === 'leader' && monitor.leader?.stream.streaming)) {
      nav.openChat(ui.index)
      ui.notice = 'Observing ' + row.task + ' · task still running'
      return
    }
    void resumeSession(row)
  }
  async function resumeSession(row: Fields) {
    if (panes.size) {
      ui.notice = 'Exit embedded terminals before a full-screen attach'
      draw()
      return
    }
    ui.attaching = true
    monitor.pause()
    // A turn that began meanwhile keeps the session. Its only writer is never interrupted for a handover.
    if (row.task === 'leader' && monitor.leader && !(await monitor.leader.release())) {
      ui.attaching = false
      ui.notice = 'Observing leader · turn still running'
      monitor.schedule()
      return refresh()
    }
    tui.stop({ preserveScreen: true })
    try {
      ui.notice = 'Returned from ' + (await attach(ui.dir, row.task, row.attempt ?? null, runtime.runId(ui.dir)))
    } catch (e) {
      if (!(e instanceof Error)) throw e
      ui.notice = clean(e)
    }
    ui.attaching = false
    tui.start()
    if (row.task === 'leader') run.bindLive()
    monitor.schedule()
    refresh()
    // pi-tui 1.11 never draws again if a frame was waiting when it stopped. A forced frame clears that.
    tui.requestRender(true)
  }
  function signIn(tool: Tool, provider: string) {
    const name = provider ? tool + ' · ' + provider : tool
    const original = ui.dir,
      conversation = ui.chat
    // Status probes can finish after the person has already moved on.
    function check(done: (state: AuthState) => void) {
      const request = ui.inputSequence
      ui.notice = name + ' · checking credentials…'
      void accountStatus(ui.repo, tool, provider).then(
        guard((state) => {
          if (
            request === ui.inputSequence &&
            ui.dir === original &&
            !ui.menu &&
            ui.chat === conversation &&
            ui.chat &&
            !panes.active
          )
            done(state)
        }),
      )
    }
    function report(state: AuthState) {
      ui.notice = name + ' · ' + state
    }
    function handOff() {
      ui.attaching = true
      monitor.pause()
      tui.stop({ preserveScreen: true })
      let ok = false
      try {
        ok = authenticate(ui.repo, tool, provider)
      } finally {
        ui.attaching = false
        tui.start()
        tui.requestRender(true)
        monitor.schedule()
      }
      if (!ok) {
        ui.notice = name + ' · Login cancelled or failed'
        return
      }
      check(report)
    }
    check((state) => {
      if (state === 'Signed out' || state === 'Not ready') handOff()
      else report(state)
    })
  }
  return { attachSession, signIn }
}
