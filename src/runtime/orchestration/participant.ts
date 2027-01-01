import { need } from '../../governance/git.ts'
import { storedRun } from '../../store/db/runs/run-store.ts'
import { checkoutIdentity, workspace } from '../../store/workspace.ts'
import { callers } from './caller.ts'
import { actor } from './protocol.ts'
import { taskRoot } from './project.ts'

// A managed worker issues commands from its own checkout, not the leader's.
// Only the active assignment can translate that location back to the Run.
export function participantRun(
  run: string,
  role: string,
  turn: string | undefined,
  current: ReturnType<typeof workspace>,
  selector?: string,
) {
  const { dir, state } = storedRun(run)
  need(!selector || selector === run || selector === state.name, 'Wrong Run')
  if (role === 'review') {
    const audit = state.audits.at(-1)
    need(
      audit?.state === 'running' &&
        audit.id === turn &&
        audit.reviewAttempt?.worktree === current.root &&
        audit.reviewAttempt.worktreeIdentity === checkoutIdentity(current.root),
      'Stale reviewer',
    )
  } else {
    const who = callers.run({ role, turn }, () => actor(state))
    if (who === 'leader') {
      const root = taskRoot(state)
      const recorded = state.leader?.attempts.at(-1)?.worktreeIdentity
      need(current.root === root && (!recorded || recorded === checkoutIdentity(root)), 'Wrong Run checkout')
    } else {
      const task = state.tasks.find((t) => t.id === who)
      need(
        task?.worktree === current.root &&
          task.worktreeIdentity === checkoutIdentity(current.root) &&
          !task.userStopped,
        'Wrong worker checkout',
      )
    }
  }
  const owner = workspace(state.project?.parent ?? state.root)
  need(owner.root === (state.project?.parent ?? state.root), 'Wrong Run checkout')
  if (role !== 'leader') need(current.repository && current.home === owner.home, 'Wrong Run checkout')
  return { dir, name: state.name, workspace: owner }
}
