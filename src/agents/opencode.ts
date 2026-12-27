import type { Adapter } from '../types.ts'

export const opencode: Adapter = {
  session: { attach: '--session', aliases: ['-s'], idPattern: /^ses_[\w-]+$/ },
  catalog: ['models'],
  resume: '--session',
  launch({ binary, provider, model }, old) {
    const args = [binary, 'run', '--model', provider + '/' + model, '--format', 'json']
    if (old) args.push('--session', old)
    return args
  },
  event(e) {
    if (e.type === 'error') return { sid: e.sessionID, ok: false, error: e.error }
    return {
      sid: e.sessionID,
      delta: e.type === 'text' ? e.part?.text : undefined,
      usage: e.type === 'step_finish' ? e.part?.tokens : undefined,
    }
  },
}
