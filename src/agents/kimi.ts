import type { Adapter } from '../types.ts'

export const kimi: Adapter = {
  vendor: 'moonshotai',
  modelHint: /^kimi/i,
  resume: 'acp',
  acp: ['acp'],
  env: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
}
