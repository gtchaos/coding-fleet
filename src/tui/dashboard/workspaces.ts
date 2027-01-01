import { isDeepStrictEqual } from 'node:util'
import { views } from '../runtime.ts'
import type { Route } from '../../types.ts'
import type { Conversation } from '../chat.ts'
import { clean } from '../format.ts'
import { nextLabel } from '../words.ts'
import type { Host, Runtime } from './host.ts'
import type { DashboardState } from './state.ts'
import type { pendingWork } from './work.ts'

type Navigation = Awaited<ReturnType<Runtime['navigation']>>
export type Place = Navigation['places'][number]
type Thread = Navigation['threads'][number]

export interface Selection {
  place: Place
  thread?: Pick<Thread, 'id' | 'run' | 'participant' | 'attempt' | 'pane'>
}

function draft(talk: Conversation) {
  const text = talk.editor.getExpandedText()
  return {
    text,
    images: talk.editor.attachments(text),
    position: talk.scroll.isFollowingEnd ? undefined : talk.scroll.scrollTop,
    answers: new Map(talk.drafts),
    expanded: [...talk.expanded],
  }
}

// Bookmarks contain no callbacks, subscriptions, permission grants or live terminal objects.
export function bookmarks() {
  const last = new Map<string, Selection>()
  const drafts = new Map<string, Map<string, ReturnType<typeof draft>>>()
  const blanks = new Map<
    string,
    { agent?: Route; members?: string; selection?: string[][]; ask: boolean; managed: boolean }
  >()
  function key(place: Place, id?: string) {
    return JSON.stringify([place.generation, place.workspace, place.root, id])
  }
  return {
    last,
    blank(place: Place) {
      const saved = blanks.get(key(place))
      if (saved?.members && !isDeepStrictEqual(views.memberSelection(place.path, saved.members), saved.selection))
        throw Error('Project repositories changed')
      return saved
    },
    save(place: Place, ui: DashboardState, runtime: Runtime) {
      const id = ui.thread?.id ?? runtime.runId(ui.dir)
      const thread = id
        ? { id, run: ui.dir ? ui.data.run : undefined, participant: ui.dir ? ui.row.task : undefined }
        : undefined
      if (ui.blank) {
        const members = ui.options.members
        blanks.set(key(place), {
          agent: ui.draftAgent,
          members,
          selection: members ? views.memberSelection(place.path, members) : undefined,
          ask: ui.choosePermissions,
          managed: ui.managedDraft || !!ui.options.publish,
        })
      }
      last.set(place.root, { place, thread })
      ui.activeChat?.setAside()
      const saved = drafts.get(key(place, id)) ?? new Map()
      for (const [channel, talk] of ui.conversations) saved.set(channel, draft(talk))
      drafts.set(key(place, id), saved)
    },
    restore(place: Place, id: string | undefined, channel: string, talk: Conversation) {
      const saved = drafts.get(key(place, id))
      const value = saved?.get(channel)
      if (!value) return
      saved!.delete(channel)
      if (!id) blanks.delete(key(place))
      talk.editor.restoreMessage(value.text, value.images)
      if (value.position !== undefined) {
        talk.scroll.scrollTo(0, { disableFollow: true })
        talk.scroll.position = value.position
      }
      for (const [id, text] of value.answers) talk.drafts.set(id, text)
      for (const step of value.expanded) talk.expanded.add(step)
    },
  }
}

interface Deps extends Pick<Host, 'show' | 'draw'> {
  runtime: Runtime
  work: ReturnType<typeof pendingWork>
  history: ReturnType<typeof bookmarks>
  open: (selection: Selection, from: Place) => Promise<void>
}

export function workspacePicker(ui: DashboardState, { runtime, history, work, show, draw, open }: Deps) {
  function browse(mode: 'workspace' | 'resume' | 'activity') {
    const ticket = ui.inputSequence
    work.queue(async () => {
      const index = await runtime.navigation()
      if (ticket !== ui.inputSequence) return
      if (index.current !== runtime.origin) throw Error('Workspace changed. Reopen Fleet.')
      const current = index.places.find((p) => p.root === index.current)!
      const places = new Map(index.places.map((p) => [p.root, p]))
      // An unsaved blank chat has no catalog row. Keep it reachable in this window only.
      for (const { place } of history.last.values()) {
        if (!place.workspace && !places.has(place.root)) places.set(place.root, place)
      }
      const scopes =
        mode === 'workspace'
          ? ['Workspaces', 'Sessions by tool']
          : mode === 'activity'
            ? ['Activity']
            : ['This workspace', ...(current.project ? ['This project'] : []), 'All']
      const here = ui.thread?.id ?? runtime.runId(ui.dir)
      function list(at: number) {
        const scope = scopes[at]
        const rows: { label: string; description: string; target: Selection }[] = []
        if (scope === 'Workspaces') {
          for (const place of places.values()) {
            const previous = history.last.get(place.root)
            const thread =
              previous?.place.generation === place.generation && previous?.place.workspace === place.workspace
                ? previous?.thread
                : undefined
            rows.push({
              label: clean(
                [
                  place.projectName,
                  place.name,
                  place.name !== place.source ? place.source : '',
                  place.kind === 'folder' ? 'Folder' : 'Git',
                ]
                  .filter(Boolean)
                  .join(' / '),
              ),
              description: clean((place.root === current.root ? 'Current · ' : '') + place.path),
              target: { place, thread },
            })
          }
        } else {
          const sessions = scope === 'Sessions by tool'
          const items = sessions
            ? index.sessions.sort((a, b) => String(a.tool).localeCompare(String(b.tool)))
            : index.threads
          if (mode === 'activity') items.sort((a, b) => Number(b.decision) - Number(a.decision))
          for (const thread of items) {
            const place = places.get(thread.root)
            if (!place) continue
            if (
              scope === 'This workspace' &&
              place.root !== current.root &&
              place.root !== index.folder &&
              (!current.workspace || place.workspace !== current.workspace)
            )
              continue
            if (scope === 'This project' && place.project !== current.project) continue
            if (mode === 'resume' && here === thread.id && !ui.thread?.disconnected) continue
            const label = [
              sessions ? thread.tool : '',
              thread.participant ? '@' + thread.participant : '',
              thread.title,
            ]
              .filter(Boolean)
              .join(' · ')
            const description = [
              thread.decision ? 'Decision' : '',
              thread.run ?? thread.id.slice(-8),
              place.projectName,
              place.name,
              place.kind === 'folder' ? 'Folder' : 'Git',
              place.source !== place.name ? place.source : '',
              thread.run ? nextLabel(thread.state) : thread.state,
              thread.updated,
              thread.objective,
              place.path,
            ]
              .filter(Boolean)
              .join(' · ')
            rows.push({ label: clean(label), description: clean(description), target: { place, thread } })
          }
        }
        const title =
          mode === 'resume'
            ? (rows.some((r) => !r.target.thread?.run) ? 'Open a conversation or Run' : 'Open a run') + ' · ' + scope
            : scope
        show({
          id: 'navigate-' + scope,
          explain: true,
          requireEnter: true,
          title,
          search: mode === 'resume' ? 'Search conversations and Runs' : 'Search ' + scope,
          items: rows.map(({ label, description }, i) => ({ label, description, value: String(i) })),
          cycle: scopes.length > 1 ? (direction) => list((at + direction + scopes.length) % scopes.length) : undefined,
          hint:
            (scopes.length > 1 ? 'Tab ' + scopes[(at + 1) % scopes.length] + ' · ' : '') +
            '↑↓ choose · Enter open · Esc cancel',
          pick: (value) => {
            const { target } = rows[Number(value)]
            if (scope === 'Workspaces' && target.place.root === current.root) return
            work.queue(() => open(target, current))
          },
        })
        draw()
      }
      if (ui.activeChat?.asked) ui.activeChat.setAside()
      list(0)
    })
  }
  return { workspace: () => browse('workspace'), resume: () => browse('resume'), activity: () => browse('activity') }
}
