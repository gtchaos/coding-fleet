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
  acp: ['--acp', '--approval-mode', 'default'],
  env: { NO_BROWSER: 'true' },
  // Earlier releases keep replaying a loaded session after they answer session/load, into the next turn.
  acpMinimum: '0.68.0',
  // Signed out with a Google account selected, Gemini prints this link and waits for the code it leads to.
  asksSignIn(line) {
    const link = URL.parse(line.trim())
    return (
      link?.origin === 'https://accounts.google.com' &&
      link.pathname === '/o/oauth2/v2/auth' &&
      link.searchParams.get('redirect_uri') === 'https://codeassist.google.com/authcode'
    )
  },
  event(e) {
    if (e.type === 'init') return { sid: e.session_id }
    if (e.type === 'message' && e.role === 'assistant') return { delta: e.content }
    if (e.type === 'result') return { usage: e.stats, ok: e.status === 'success', error: e.error }
  },
}
