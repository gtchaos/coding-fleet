import type {Message} from '../types.ts'

// The dashboard's words for Fleet's internal names. Commands and JSON keep the internal names, which agents and
// scripts rely on. A name with no entry here is shown with its underscores as spaces.
const next:Record<string,string>={
  planning_required:'no plan yet',
  input_required:'waiting for your answer',
  user_stopped:'stopped by you',
  budget_exhausted:'budget used up',
  login_required:'sign-in needed'
}
/** What the Run needs next, for the title. */
export const nextLabel=(action:string)=>next[action]??action.replaceAll('_',' ')

const delivery:Record<Message['status'],string>={
  queued:' · waiting',
  claimed:' · being read',
  processed:' ✓',
  unconfirmed:' · not confirmed',
  uncertain:' · may be unread',
  cancelled:' · cancelled'
}
/** The line above a message in the thread of `name`. Between the user and that participant, the sender is enough. */
export function heading(m:Message,name:string) {
  const mine=m.from==='user', direct=mine?m.to===name:m.from===name && m.to==='user'
  return (mine?'You':m.from)+(direct?'':' → '+(m.to==='user'?'you':m.to))+(mine?delivery[m.status]??' · '+m.status:'')
}
