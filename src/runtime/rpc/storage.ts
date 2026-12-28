import { workspace } from '../../store/workspace.ts'
import { callRuntime } from './client.ts'
import type { Fields } from '../../types.ts'

export async function manageStorage(repo: string, action = 'status', target?: string, confirm = false) {
  const { value } = await callRuntime({
    method: 'storage',
    workspace: workspace(repo),
    role: process.env.FLEET_ROLE,
    turn: process.env.FLEET_TURN,
    args: { action, target, confirm },
  })
  return value as Fields
}
