import { inProgress } from '../store/rules.ts'
import type { Message } from '../types.ts'
import type { Marker } from './theme.ts'

// The dashboard's words for Fleet's internal names. Commands and JSON keep the internal names, which agents and
// scripts rely on. A name with no entry here is shown with its underscores as spaces.
const next: Record<string, string> = {
  planning_required: 'no plan yet',
  input_required: 'waiting for your answer',
  user_stopped: 'stopped by you',
  budget_exhausted: 'budget used up',
  login_required: 'sign-in needed',
}
/** What the Run needs next, for the title. */
export const nextLabel = (action: string) => next[action] ?? action.replaceAll('_', ' ')

export const working = (state: string) => inProgress(state) || state === 'native' || state === 'design_running'

// Unread takes the marker until the thread is opened. The subtitle keeps the state.
export function mark(state: string, needsYou: boolean, unread: boolean): Marker {
  if (unread) return 'unread'
  if (
    [
      'failed',
      'fail',
      'verification_failed',
      'timed_out',
      'dispatch_failed',
      'mismatch',
      'modified',
      'no_output',
      'rejected',
      'stale',
    ].includes(state)
  )
    return 'error'
  if (needsYou || state === 'input_required') return 'attention'
  return working(state) ? 'working' : 'idle'
}

// What is worth saying about a message a person sent. One being read or already read needs no remark.
const delivery: Record<Message['status'], string> = {
  queued: 'waiting',
  claimed: '',
  processed: '',
  unconfirmed: 'not confirmed',
  uncertain: 'may be unread',
  cancelled: 'cancelled',
}
/** The line above a message in the thread of `name`, if it adds anything. Between the user and that participant
 *  the marks in the margin already say who is speaking. */
export function heading(m: Message, name: string) {
  const mine = m.from === 'user',
    direct = mine ? m.to === name : m.from === name && m.to === 'user'
  const status = mine ? (delivery[m.status] ?? m.status) : ''
  if (direct && !status) return ''
  return [(mine ? 'You' : m.from) + (direct ? '' : ' → ' + (m.to === 'user' ? 'you' : m.to)), status]
    .filter(Boolean)
    .join(' · ')
}
