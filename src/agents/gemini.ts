import type { Adapter } from '../types.ts'

export const gemini: Adapter = {
  session: { attach: '--resume', aliases: ['-r'] },
  vendor: 'google',
  modelHint: /^gemini-/i,
  resume: '--resume',
  terminal: true,
  launch({ binary, model }, old, _session, review) {
    const args = [binary]
    if (model) args.push('--model', model)
    if (review) args.push('--approval-mode', 'plan')
    if (old) args.push(this.resume, old)
    args.push('--output-format', 'stream-json')
    return [...args, '-p']
  },
  // Orca's launch: no browser sign-in from a headless child, and prompts instead of a bypass mode.
  acp: ['--acp', '--approval-mode', 'default'],
  env: { NO_BROWSER: 'true' },
  event(e) {
    if (e.type === 'init') return { sid: e.session_id }
    if (e.type === 'message' && e.role === 'assistant') return { delta: e.content }
    if (e.type === 'result') return { usage: e.stats, ok: e.status === 'success', error: e.error }
  },
}
