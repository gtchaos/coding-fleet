import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { need } from '../governance/git.ts'
import type { Fields } from '../types.ts'
import { channels, channelName } from '../runtime/orchestration/channels.ts'

// Like Orca's CommandSpec, one path owns both flag validation and help.
type CommandSpec = { summary: string; arg: string; flags: string[]; children?: Record<string, CommandSpec> }
const spec = (summary: string, arg = '', flags = '', children?: CommandSpec['children']): CommandSpec => ({
  summary,
  arg,
  flags: flags.split(' ').filter(Boolean),
  children,
})
const route = 'agent provider model effort transport'
// Chosen by the user at startup and kept for the Run: who answers permission prompts, and whether a PR may be published.
const policy = 'permissions publish'
const launch = route + ' members vendors timeout ' + policy
const target = 'attempt session'
export const commands: Record<string, CommandSpec> = {
  run: spec('Start a team', 'GOAL', launch + ' key'),
  list: spec('List local runs'),
  status: spec('Roster, token usage or task details', '[TASK]', 'ready running blocked watch'),
  tui: spec('Open the roster (bare fleet starts a fresh chat)', '', launch + ' resume'),
  fork: spec('Branch a native conversation in an independent worktree at HEAD', '[TASK]'),
  attach: spec('Reconnect to a terminal, observe a turn or resume an idle session', '[TASK]'),
  logs: spec('Read worker output', 'TASK', 'follow tail stderr raw'),
  diff: spec('Worker or project repository patch and untracked names', 'TASK'),
  send: spec('Send a message or passive note', 'TO', 'message note require-ack key subject priority thread-id payload'),
  inbox: spec('Inspect or claim events', '', 'take pending limit id ack'),
  stop: spec('Stop one managed attempt, or settle one whose process has exited', 'TASK', target),
  resume: spec(
    'Continue a worker or leader. May consume model quota.',
    'TASK|leader',
    target + ' once verify-only timeout',
  ),
  handoff: spec(
    'Transfer scoped progress',
    'TASK|review|leader',
    route + ' summary reason native-stopped reviewer once ' + target,
  ),
  pr: spec('Inspect the pull request', '', '', {
    allow: spec('Authorize publication once', '', 'base draft'),
    create: spec('Publish the audited commit', '', 'base draft title body'),
    notify: spec('Ask colleagues to review or merge an open PR', '[NUMBER|URL]', 'channel mention request'),
    open: spec('Open the PR in a browser'),
    checks: spec('Show GitHub checks'),
    fix: spec('Request local PR repair', '', 'retry'),
    follow: spec('Resume monitoring a --publish merge PR. Use --retry after a pause.', '', 'retry'),
    pause: spec('Pause automatic PR repair and merge'),
  }),
  gates: spec('List human decisions', '', '', {
    create: spec('Request a decision', 'TASK', 'approval message option key'),
    resolve: spec('Record a human answer', 'ID', 'message'),
  }),
  discover: spec('Find installed agents or query model catalogs', '', 'models agent transport'),
  doctor: spec('Check Git and native agents or explicitly probe ACP', '', 'agent transport'),
  // One action per channel, straight from the table that delivers them.
  notify: spec('Save a destination, then test or enable it independently.', '', '', {
    ...Object.fromEntries(
      Object.entries(channels)
        .filter(([, channel]) => channel.needs)
        .map(([name, channel]) => [name, spec(channel.summary, channel.needs)]),
    ),
    events: spec('Choose what is announced: decision, blocked, done, waiting, delivery', 'LIST'),
    off: spec('Pause automatic alerts on all channels'),
    test: spec('Test one saved destination', 'CHANNEL'),
    enable: spec('Enable automatic alerts on one channel', 'CHANNEL'),
    disable: spec('Pause alerts and keep the destination', 'CHANNEL'),
  }),
  storage: spec('Manage profile backups and workspace conversations', '', '', {
    status: spec('Show profile size, reusable space and backup health'),
    backup: spec('Create and verify a private SQLite snapshot'),
    backups: spec('List local snapshots and their paths'),
    restore: spec('Replace this profile from a local snapshot after a safety backup', 'BACKUP-ID', 'confirm'),
    import: spec('Copy read-only chat history from a trusted Fleet SQLite snapshot into this workspace', 'FILE'),
    imported: spec('List imported conversations'),
    read: spec('Read an imported conversation', 'SAVED-ID'),
    archive: spec('Hide an idle conversation from the list', 'NAME'),
    archived: spec('List archived conversations'),
    unarchive: spec('Show an archived conversation again', 'NAME'),
    delete: spec('Delete an archived or imported conversation after a safety backup', 'NAME|SAVED-ID', 'confirm'),
    clean: spec('Preview old notification records or remove them with --confirm', '', 'confirm'),
    compact: spec('Reclaim unused SQLite pages'),
  }),
  serve: spec(
    'Run Fleet Server on loopback. Add --tailscale for private HTTPS',
    '',
    'workspace port origin extra-origin extra-port managed tailscale allow-page-origin',
  ),
  pair: spec(
    'Issue a single-use invitation. Defaults to status only',
    '',
    'allow allow-all agent-policy origin qr renew page-origin',
    {
      devices: spec('List Devices and the verified Server process, including offline grants'),
      revoke: spec('Revoke a Device even while Server is offline', 'DEVICE'),
    },
  ),
  update: spec('Install the latest stable GitHub Release'),
  skills: spec('Choose whether installed agents load the Fleet skill', '', '', {
    link: spec('Link the skill into each installed agent and keep it linked on update'),
    remove: spec('Remove the links and leave them out on update'),
  }),
  history: spec('Private evidence and audit history'),
  report: spec('Show commit checks, review, authorization and blockers'),
  ack: spec('Confirm processed events together', 'ID [ID ...]'),
  ask: spec('Ask a decision or leave a leader question', 'TEXT', 'owner human approval option key timeout'),
  reply: spec('Answer a question', 'ID', 'message'),
  wake: spec('Drain pending leader events'),
  dispatch: spec('Launch a worker', 'TASK', 'wait verify-only timeout once dispatch'),
  init: spec('Pin a trusted plan', 'FILE', 'vendors ' + policy),
  claim: spec('Reserve a worktree for a native task', 'TASK'),
  brief: spec('Get native instructions', 'TASK|review'),
  bind: spec('Record native session evidence', 'TASK', 'brief session tokens model effort ack'),
  finish: spec('Accept a scoped commit', 'TASK', target + ' timeout'),
  recover: spec('Repair stale state locally. No model calls.', 'TASK|leader|review', 'attempt'),
  cleanup: spec('Remove an integrated task worktree and the ones its handoffs left', 'TASK', 'retained'),
  verify: spec('Verify changed paths and policy', '', 'base head worktree protect'),
  audit: spec('Run checks and peer review', '', 'review timeout once design'),
  gate: spec('Require current passing evidence', '', 'audit-id rationale'),
  approve: spec('Approve a protected commit', '', 'commit reason'),
  repair: spec('Add scoped work', '', 'plan commit reason'),
}
const examples: Record<string, string[]> = {
  run: [
    'fleet run "Add pagination" --members web,api   From a non-Git folder containing both repositories',
    'fleet run "Fix login" --key login-1 --vendors openai,google',
    'fleet run "Fix login" --publish merge   Follow reviews, repair up to three rounds, squash merge and notify PR owners',
    'fleet run "Fix login" --publish draft   Let the leader open a draft PR once the gate passes',
    '--permissions auto (default) answers agent permission prompts once each. ask sends them to you.',
  ],
  dispatch: ['fleet dispatch api --wait'],
  audit: [
    'fleet audit --design   Review a complex plan before claiming work',
    'Two external reviews per commit. Only a user may grant one extra call with fleet audit --once.',
  ],
  recover: [
    'fleet recover api --attempt ID',
    'fleet recover leader',
    'fleet recover review',
    'Only after the controller and process group exit. Inspect the returned next step.',
    'No model calls or leader wake. No retries of checks or audits. Other tasks continue.',
  ],
  resume: [
    'After a controller crash, use fleet recover first. Check identity and changes before continuing.',
    'fleet resume leader --once',
    'fleet resume api',
    'fleet resume api --session ID --verify-only',
    'fleet resume api --once   Grant one extra attempt as a human',
  ],
  inbox: [
    'fleet inbox --id ID --json    Read one message without claiming or acknowledging it',
    'fleet inbox --limit 20    Newest history',
    'fleet inbox --take --ack ID --ack ID    Confirm processed messages and claim up to 50 more',
    'fleet inbox --take --limit 8    Claim by priority, oldest first',
  ],
  logs: [
    'fleet logs api --follow',
    'fleet logs api --tail 20 --stderr',
    'Default 100 lines within 64 KiB. --raw skips event summaries.',
  ],
  doctor: ['fleet doctor --agent claude', 'fleet doctor --agent agy --transport acp'],
  'pr notify': [
    'fleet pr notify --channel=feishu --mention=Ada,Lin   Request review of the current Run’s PR',
    'fleet pr notify 42 --channel=feishu --mention=Ada --request=merge   Ask Ada to merge. Fleet never merges here.',
  ],
  notify: [
    'fleet notify --channel=feishu https://open.feishu.cn/open-apis/bot/v2/hook/TOKEN',
    'fleet notify --channel=slack https://hooks.slack.com/services/T000/B000/TOKEN',
    'fleet notify test feishu',
    'fleet notify enable feishu',
    'fleet notify events decision,done',
  ],
  serve: [
    '--allow-page-origin HTTPS_ORIGIN   Trust a page in this tailnet (repeatable with --tailscale)',
    'fleet serve --tailscale   Start private HTTPS. Stop with Ctrl+C',
  ],
  pair: [
    '--page-origin HTTPS_ORIGIN   Bind this code to an approved page',
    'fleet pair --qr --allow read   Follow past and future Conversations and Runs',
    'fleet pair --allow-all   All grants and the workspace Agent policy · full OS account access',
    'fleet pair --qr --allow chat,create --agent-policy   Use the Host policy',
    'Treat approval, terminal and --agent-policy as full OS account access',
  ],
  attach: ['fleet attach', 'fleet attach api   Reconnect, observe or resume the worker'],
  send: ['fleet send api --message "Run checks"', 'fleet send leader --note "Testing"   Active workers only'],
  handoff: [
    'fleet handoff leader --agent claude',
    'fleet handoff api --agent pi --provider deepseek --model MODEL --summary "Continue draft"',
  ],
}
export const bool = new Set(
  'confirm design retained require-ack draft take pending approval retry wait models follow stderr raw ready running blocked watch once verify-only worktree native-stopped owner human managed tailscale qr allow-all agent-policy'.split(
    ' ',
  ),
)
export const many = new Set(['allow-page-origin', 'option', 'protect', 'ack'])
const labels: Record<string, string> = {
  allow: 'chat,create,decision,approval,stop',
  agent: 'TOOL',
  timeout: 'SECONDS',
  resume: 'ID',
  session: 'ID',
  attempt: 'ID',
  'audit-id': 'ID',
  rationale: 'TEXT',
  tail: 'LINES',
  limit: 'COUNT',
  channel: Object.keys(channels)
    .filter((k) => k !== 'off')
    .join('|'),
  mention: 'ALIAS[,ALIAS...]',
  request: 'review|merge',
  transport: 'acp|cli',
  members: 'REPO[,REPO...]',
  permissions: 'auto|ask',
  publish: 'draft|ready|merge',
  message: 'TEXT',
  note: 'TEXT',
  summary: 'TEXT',
  reason: 'TEXT',
  option: 'LABEL',
  plan: 'FILE',
  vendors: 'LIST',
}
// Like Orca's --body-file: text comes from a file, so no shell quoting can change it.
export const fileText = new Set(['message', 'note', 'summary', 'reason', 'body'])
const base = (k: string) => (k.endsWith('-file') && fileText.has(k.slice(0, -5)) ? k.slice(0, -5) : k)
// Display order only. Every command stays at the top level.
const everyday = ['run', 'list', 'status', 'logs', 'diff', 'report', 'doctor']
const groups: [string, string[]][] = [
  ['Sessions', ['tui', 'attach', 'fork', 'history']],
  ['Recovery', ['stop', 'resume', 'handoff', 'recover', 'cleanup']],
  ['Messages', ['send', 'inbox', 'ask', 'reply', 'gates']],
  ['Delivery', ['verify', 'audit', 'gate', 'approve', 'repair', 'pr']],
  ['Setup', ['storage', 'discover', 'notify', 'serve', 'pair', 'skills', 'update']],
  ['Agent protocol', ['init', 'dispatch', 'claim', 'brief', 'bind', 'finish', 'ack', 'wake']],
]
const unscoped = new Set(['storage', 'list', 'doctor', 'discover', 'update', 'skills', 'verify', 'notify', 'tui'])
const globals = ['repo', 'run', 'json', 'help', 'version']
function supported(name: string, key: string) {
  if (key === 'help' || key === 'version') return true
  if (name === 'update' || name === 'skills' || name === 'serve' || name === 'pair') return false
  if (key === 'run') return !!name && !unscoped.has(name)
  return key !== 'json' || (name !== 'tui' && name !== 'fork')
}
const flags = Object.values(commands).flatMap((c) => [c, ...Object.values(c.children ?? {})].flatMap((x) => x.flags))
const options = Object.fromEntries(
  [...globals, ...new Set(flags), ...[...fileText].map((k) => k + '-file')].map((k) => [
    k,
    {
      type: bool.has(k) || ['json', 'help', 'version'].includes(k) ? ('boolean' as const) : ('string' as const),
      multiple: many.has(k),
      ...(k === 'help' ? { short: 'h' } : k === 'version' ? { short: 'V' } : k === 'run' ? { short: 'f' } : {}),
    },
  ]),
)
function lookup(name: string, sub?: string) {
  // A sentence is never run as an objective by itself: a mistyped command must not start paid work.
  need(Object.hasOwn(commands, name), 'Unknown command. Use fleet --help, or fleet run "GOAL" to start work.')
  const c = commands[name]
  if (!sub) return c
  need(c.children && Object.hasOwn(c.children, sub), 'Unknown action. Use fleet ' + name + ' --help')
  return c.children[sub]
}
export function help(name?: string, sub?: string) {
  const common =
    'Options  ' +
    Object.entries({ repo: '--repo PATH', run: '--run NAME (-f)', json: '--json', help: '--help (-h)' })
      .filter(([k]) => supported(name ?? '', k))
      .map(([, label]) => label)
      .join('  ')
  if (!name)
    return [
      'Coding Fleet',
      '  fleet                    Start a fresh chat',
      '  fleet --resume ID        Reopen a chat by name, full Run ID or 8 hex digits',
      '  fleet COMMAND [options]  Use fleet COMMAND --help for flags and examples',
      '  ' + common + '  ·  fleet --version (-V)',
      '',
      'Common commands',
      ...everyday.map((key) => '  ' + (key + ' ' + commands[key].arg).padEnd(18) + commands[key].summary),
      '',
      'More commands',
      ...groups.map(([title, keys]) => '  ' + title.padEnd(18) + keys.join('  ')),
    ].join('\n')
  const c = lookup(name, sub)
  const action = (key: string) =>
    name === 'notify' && Object.hasOwn(channels, key) && key !== 'off' ? '--channel=' + key : key
  const path = [name, sub && action(sub)].filter(Boolean).join(' ')
  return [
    ('fleet ' + path + ' ' + c.arg).trim(),
    c.summary,
    ...c.flags
      .filter((k) => k !== 'dispatch')
      .map(
        (k) =>
          '  --' +
          k +
          (bool.has(k) ? '' : ' ' + (labels[k] ?? k.toUpperCase())) +
          (fileText.has(k) ? '   or --' + k + '-file PATH' : ''),
      ),
    ...Object.entries(c.children ?? {}).map(
      ([k, v]) => '  fleet ' + name + ' ' + action(k) + ' ' + v.arg + '  ' + v.summary,
    ),
    ...(examples[path] ?? []),
    common,
  ].join('\n')
}
export function parseCommand(tty: boolean) {
  const { values, positionals, tokens } = parseArgs({ allowPositionals: true, options, tokens: true })
  const a: Fields = values
  const seen = new Set<string>()
  for (const t of tokens)
    if (t.kind === 'option') {
      need(many.has(t.name) || !seen.has(t.name), 'Duplicate --' + t.name)
      seen.add(t.name)
      need(t.value !== '' || t.name === 'body', 'Empty --' + t.name)
    }
  if (a.version) need(!positionals.length && seen.size === 1, 'Use fleet --version alone')
  // A channel flag selects the same action as the original positional form.
  if (positionals[0] === 'notify' && seen.delete('channel')) {
    need(
      !['test', 'enable', 'disable', 'events', 'off'].includes(positionals[1]),
      'Use a channel name after the action',
    )
    positionals.splice(1, 0, channelName(a.channel))
  }
  const [cmd = a.resume || (tty && !a.json) ? 'tui' : 'status', second, third] = positionals
  need(!a.run || (positionals.length && cmd !== 'tui'), 'Use fleet --resume ID to open a saved Run')
  need(
    positionals.every((x) => x.trim()),
    'Empty argument',
  )
  const sub = Object.hasOwn(commands, cmd) && commands[cmd].children ? second : undefined
  const c = lookup(cmd, sub)
  for (const k of seen)
    need(globals.includes(k) ? supported(cmd, k) : c.flags.includes(base(k)), 'Unsupported --' + k + ' for ' + cmd)
  for (const k of seen)
    if (base(k) !== k) {
      need(a[base(k)] === undefined, 'Use --' + base(k) + ' or --' + k)
      let text: string
      try {
        need(fs.statSync(a[k]).size <= 65536, 'File for --' + k + ' exceeds 64 KiB')
        text = fs.readFileSync(a[k], 'utf8')
      } catch (e) {
        need(e instanceof Error && !('code' in e), 'Cannot read the file for --' + k)
        throw e
      }
      need(text.trim(), 'Empty --' + k)
      a[base(k)] = text.replace(/\n$/, '')
      delete a[k]
    }
  if (!a.help && !a.version) {
    if (cmd === 'pr' && sub === 'notify')
      need(a.channel && a.channel !== 'off' && Object.hasOwn(channels, a.channel), 'Use --channel=' + labels.channel)
    const count = positionals.length - (positionals.length ? 1 : 0) - (sub ? 1 : 0)
    need(
      (cmd === 'ack' && count > 0) || count === (c.arg ? 1 : 0) || (!count && c.arg.startsWith('[')),
      'Use fleet ' + cmd + ' --help',
    )
  }
  if (cmd === 'ack') a.messageIds = positionals.slice(1)
  a.tool = a.agent
  return {
    a,
    cmd,
    sub,
    chatFirst: !positionals.length && cmd === 'tui',
    name: sub ? third : second,
    usage: a.help ? help(positionals[0], sub) : undefined,
  }
}
