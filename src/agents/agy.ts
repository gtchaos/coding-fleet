import { spawnSync } from 'node:child_process'
import type { Adapter } from '../types.ts'

// agy reports quota and provider failures as a one-line reply chunk, then ends the turn normally.
// Only these leads are agy's own. Other prose that mentions quota is the model's. Patterns follow
// Orca's Antigravity dialect (MIT), which tracks agy 1.5.x.
const agyQuota =
  /^\u26a0 (?:(?:Individual|Third-party|Weekly) quota reached|(?:5-hour|Weekly) (?:third-party )?(?:(?:usage|quota) )?limit reached|(?:Third-party (?:usage|quota)|Usage|Quota) limit reached|You have exhausted your (?:quota|capacity) on this model|Your organization's prepaid balance is insufficient|Your usage limit has been reached|Your AI credits balance is too low to continue)\b/
const agyFailure =
  /^\u26a0 (?:(?:agent executor error|failed to construct executor|request failed \(code [45]\d{2}\)|request failed with status [45]\d{2}):|request failed with empty body \(code [45]\d{2}\)$|(?:[A-Z_]{5,}) \(code \d{1,3}\)|There was a network issue connecting to the server)/
function agyNotice(text: string) {
  const line = text.trim()
  if (text.length > 2048 || line.includes('\n')) return
  if (agyQuota.test(line)) return { code: 'quota_exhausted', message: line }
  if (/^\u26a0 UNAUTHENTICATED \(code /.test(line)) return { code: 'unauthenticated', message: line }
  if (agyFailure.test(line)) return { message: line }
}

export const agy: Adapter = {
  auth: {
    // Older agy builds have no login subcommand. Never send "login" as a prompt.
    supported(binary, cwd) {
      const help = spawnSync(binary, ['help', 'login'], {
        cwd,
        encoding: 'utf8',
        timeout: 2500,
        killSignal: 'SIGKILL',
        maxBuffer: 32768,
      })
      return help.status === 0 && /^\s*--status\s/m.test(help.stdout + help.stderr)
    },
    check: () => ['login', '--status'],
    // agy documents the exit code. The output may identify the account.
    parse: (code) => (code === 0 ? 'Signed in' : code === 1 ? 'Signed out' : 'Unknown'),
    args: (action) => [action],
  },
  session: { attach: '--conversation', aliases: ['--resume', '-r'] },
  catalog: ['models'],
  vendor: 'google',
  modelHint: /^gemini[ -]/i,
  modelPattern: /^gemini/i,
  resume: '--conversation',
  effort: true,
  terminal: true,
  launch({ binary, model, effort }, old) {
    const args = [binary]
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (old) args.push(this.resume, old)
    args.push('--output-format', 'stream-json')
    return [...args, '-p']
  },
  acp: ['acp'],
  acpDefault: true,
  notice: agyNotice,
  event(e) {
    if (e.event === 'init') return { sid: e.conversation_id }
    if (e.event === 'result') {
      const r = e.result
      return {
        sid: r?.conversation_id,
        usage: r?.usage,
        answer: r?.response,
        ok: r?.status === 'SUCCESS',
        error: r?.status === 'ERROR' ? r.error : undefined,
      }
    }
  },
}
