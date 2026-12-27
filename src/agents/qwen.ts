import type { Adapter } from '../types.ts'

export const qwen: Adapter = {
  vendor: 'alibaba',
  modelHint: /^qwen/i,
  resume: 'acp',
  acp: ['--acp'],
}
