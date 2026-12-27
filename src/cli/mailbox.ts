import type { Fields } from '../types.ts'
import { workspace } from '../store/workspace.ts'
import { callRuntime } from '../runtime/rpc/client.ts'
import type { MailboxMethod } from '../runtime/rpc/protocol.ts'

export async function mailboxCommand(method: MailboxMethod, name: string | undefined, a: Fields) {
  const { value, wake, notice } = await callRuntime({
    method,
    name,
    workspace: workspace(a.repo ?? '.'),
    fleet: a.fleet,
    role: process.env.FLEET_ROLE,
    turn: process.env.FLEET_TURN,
    args: a,
  })
  if (wake) {
    const { background } = await import('../orchestration/leader.ts')
    background(wake, 'wake')
  }
  if (notice) {
    const { deliverNotice } = await import('../orchestration/notify.ts')
    deliverNotice(notice, notice.run, notice.root)
  }
  console.log(JSON.stringify(value, null, 2))
}
