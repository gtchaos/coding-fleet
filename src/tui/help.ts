// One command catalog for help and positional validation.
export const commands:Record<string,string[]> = {
  update:['','Install the latest stable GitHub Release'],
  version:['','Print the installed version'],
  pr:['[allow|create|open]','View, authorize once, publish [--draft] or open the PR'],
  checks:['','Show GitHub checks for the PR'],
  fix:['','Request local PR repair [--retry]'],
  doctor:['','Check Git and agent support [--agent agy for ACP handshake]'],
  run:['GOAL','Start a leader [--key KEY] [--agent TOOL] [--vendors LIST]'],
  send:['TO','--message TEXT [--require-ack] [--key KEY] or leader --note TEXT'],
  inbox:['','Inspect events [--pending] or claim new mail [--take]'],
  ack:['ID','Confirm processing an event'],
  'gate-create':['TASK','Pause [--approval] --message TEXT [--option LABEL] [--key KEY]'],
  gates:['','Show unresolved decisions'],
  'gate-resolve':['ID','Record a human decision --message TEXT'],
  ask:['TEXT','Worker waits for a decision [--human|--approval] [--key KEY]'],
  reply:['ID','Answer a question with --message TEXT'],
  wake:['','Drain pending events in the same leader session'],
  dispatch:['TASK','Launch worker [--wait] [--verify-only]'],
  tui:['','Interactive terminal (default when attached)'],
  watch:['','Read-only live roster'],
  list:['','List local runs'],
  status:['[TASK]','Roster or details [--ready | --running | --blocked]'],
  usage:['[TASK]','Reported tokens across attempts'],
  logs:['TASK','[--follow] [--tail N] [--stderr] [--raw]'],
  diff:['TASK','Patch and untracked names'],
  stop:['TASK','Request stop of one managed attempt'],
  resume:['TASK','Resume worker or leader [--session ID] [--verify-only] [--once]'],
  history:['','Private evidence and audit history'],
  discover:['','Find local CLI paths'],
  init:['FILE','Pin a trusted plan'],
  claim:['TASK','Reserve a worktree'],
  brief:['TASK|review','Get instructions for a native session'],
  bind:['TASK','Record native --session REF --brief ID [--tokens N]'],
  finish:['TASK','Accept a scoped commit [--session REF]'],
  handoff:['TASK|review','--agent TOOL --summary TEXT [--reviewer TOOL] [--once]'],
  recover:['TASK','Inspect abandoned worker or review'],
  cleanup:['TASK','Remove a clean integrated worktree'],
  verify:['','--base SHA (--head SHA | --worktree)'],
  audit:['','Run checks and peer review [--review FILE]'],
  gate:['','Require current passing evidence'],
  approve:['','Record human approval --commit SHA --reason TEXT'],
  repair:['','Add scoped work --plan FILE --commit SHA --reason TEXT']
}
const groups={
  'Daily use':'run list status tui watch send inbox usage history logs diff stop resume handoff',
  'GitHub':'pr checks fix',
  'Setup':'discover doctor update version',
  'Coordination':'ask reply ack gates gate-create gate-resolve wake dispatch init claim brief bind finish recover cleanup',
  'Governance':'verify audit gate approve repair'
}
const examples:Record<string,string[]>={
  run:['fleet run "Fix login" --key login-1 --vendors openai,google','Optional --agent TOOL --provider ID --model MODEL --effort LEVEL --transport acp --timeout SEC'],
  dispatch:['fleet dispatch api','fleet dispatch api --wait   Wait for this worker only'],
  resume:['fleet resume api','fleet resume api --session ID --verify-only','fleet resume api --once   Grant one extra attempt as a human'],
  logs:['fleet logs api --follow','fleet logs api --tail 20 --stderr','Default 100 lines within 64 KiB. --raw skips event summaries.'],
  discover:['fleet discover --models','fleet discover --models --agent agy --transport acp'],
  status:['fleet status --ready','fleet status api --json'],
  send:['fleet send api --message "Run checks"','fleet send leader --note "Testing"   Active workers only'],
  handoff:['fleet handoff api --agent pi --provider deepseek --model MODEL --summary "Continue draft"'],
  list:['fleet list --json']
}
export function help(name?:string) {
  const common='Global options  --repo PATH  --json  --run NAME (optional for a single run)'
  if (name) {
    if (!Object.hasOwn(commands,name)) throw Error('Unknown command')
    const [args,description]=commands[name]
    return [('fleet '+name+' '+args).trim(),description,'',...(examples[name]??[]),common].join('\n')
  }
  return ['Coding Fleet','fleet [command] [TASK] [options]',common,
    ...Object.entries(groups).flatMap(([title,names])=>['',title,...names.split(' ').map(key=>{
      const [args,description]=commands[key]
      return '  '+(key+' '+args).padEnd(26)+description
    })]),'','Use fleet COMMAND --help. Native controls stay in the host. ~ denotes requested settings.'].join('\n')
}
