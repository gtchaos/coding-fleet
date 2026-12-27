import type { Adapter } from '../types.ts'

export const cursor: Adapter = {
  vendor: 'cursor',
  command: 'cursor-agent',
  resume: 'acp',
  acp: ['--disable-auto-update', 'acp'],
}
