import type {Message} from '../types.ts'
import type {Role} from './theme.ts'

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

// The mark and colour for a state, the same wherever a participant is listed. Anything else is waiting its turn.
const marks:[string[],string,Role][]=[
  [['running','checking','dispatching','queued','native'],'●','accent'],
  [['done','passed','pass'],'✓','ok'],
  [['failed','fail','verification_failed','timed_out','dispatch_failed','mismatch','modified','no_output','rejected'],'✗','bad']]
export function mark(state:string,needsYou:boolean):[string,Role] {
  if (needsYou) return ['◆','warn']
  const found=marks.find(([states])=>states.includes(state))
  return found?[found[1],found[2]]:['○','muted']
}

// What is worth saying about a message a person sent. One being read or already read needs no remark.
const delivery:Record<Message['status'],string>={
  queued:'waiting',
  claimed:'',
  processed:'',
  unconfirmed:'not confirmed',
  uncertain:'may be unread',
  cancelled:'cancelled'
}
/** The line above a message in the thread of `name`, if it adds anything. Between the user and that participant
 *  the marks in the margin already say who is speaking. */
export function heading(m:Message,name:string) {
  const mine=m.from==='user', direct=mine?m.to===name:m.from===name && m.to==='user'
  const status=mine?delivery[m.status]??m.status:''
  if (direct && !status) return ''
  return [(mine?'You':m.from)+(direct?'':' → '+(m.to==='user'?'you':m.to)),status].filter(Boolean).join(' · ')
}
