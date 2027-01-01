import { managedRunId } from '../orchestration/caller.ts'
import type { Inspection } from './arguments.ts'
import type { Fields } from '../../types.ts'
import { basename } from 'node:path'
import { workspace } from '../../store/workspace.ts'
import { callRuntime } from './client.ts'

export function inspector(repo: string, run?: string) {
  let ws: ReturnType<typeof workspace> | undefined
  return async function inspect<T = Fields>(args: Inspection, name?: string, emit?: (line: string) => void) {
    const { value } = await callRuntime(
      {
        method: 'inspect',
        runId: managedRunId(),
        workspace: (ws ??= workspace(repo)),
        run: 'dir' in args && args.dir ? basename(args.dir) : run,
        name,
        role: process.env.FLEET_ROLE,
        turn: process.env.FLEET_TURN,
        args,
      },
      emit,
    )
    return value as T
  }
}
