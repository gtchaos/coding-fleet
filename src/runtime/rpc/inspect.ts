import type { Fields } from '../../types.ts'
import { basename } from 'node:path'
import { workspace } from '../../store/workspace.ts'
import { callRuntime } from './client.ts'

export function inspector(repo: string, fleet?: string) {
  let ws: ReturnType<typeof workspace> | undefined
  return async function inspect<T = Fields>(
    op: string,
    name?: string,
    options: Fields = {},
    emit?: (line: string) => void,
  ) {
    const { value } = await callRuntime(
      {
        method: 'inspect',
        workspace: (ws ??= workspace(repo)),
        fleet: options.dir ? basename(options.dir) : fleet,
        name,
        role: process.env.FLEET_ROLE,
        turn: process.env.FLEET_TURN,
        args: { ...options, op },
      },
      emit,
    )
    return value as T
  }
}
