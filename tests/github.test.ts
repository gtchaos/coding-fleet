import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {repo,cli,sid,openTerminal,typesKeys} from './helpers.ts'
import {checks} from '../src/integrations/github.ts'

const url='https://github.com/Acme/Example/pull/42'
function fixture(t:Pick<import('node:test').TestContext,'after'>) {
  const r=repo(t)
  const bare=path.join(r.tmp,'remote.git')
  r.git(r.cwd,'init','--bare','-b','main',bare)
  r.git(r.cwd,'remote','add','origin',bare)
  r.git(r.cwd,'push','origin','HEAD:main')
  Object.assign(r.env,{BASE:r.base,PR:path.join(r.tmp,'pr'),CALLS:path.join(r.tmp,'calls')})
  // Keep real git pushes and refs local. Only remote URL discovery is simulated.
  const git=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim()
  fs.writeFileSync(path.join(r.bin,'git'),[
    '#!/bin/sh',
    'case " $* " in',
    '  *" remote get-url --push "*) echo "git@github.com:$PUSH.git";;',
    '  *" remote get-url "*) echo https://github.com/Acme/Example.git;;',
    '  *) exec "'+git+'" "$@";;',
    'esac'
  ].join('\n'),{mode:0o755})
  r.env.PUSH='Acme/Example'
  r.stub('gh',[
    "const fs=require('fs'),a=process.argv.slice(2),file=process.env.PR",
    "fs.appendFileSync(process.env.CALLS,JSON.stringify(a)+'\\n')",
    "const print=x=>console.log(JSON.stringify(x)), get=k=>a[a.indexOf(k)+1]",
    "const p=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):null",
    "if(a[0]==='repo')print({defaultBranchRef:{name:'main'}})",
    "else if(a[0]==='api') console.log(process.env.BASE)",
    "else if(get('--repo')!=='github.com/acme/example')process.exit(9)",
    "else if(a[1]==='list')print(p?[p]:[])",
    "else if(a[1]==='view' && a[2]==='42')print(p)",
    "else if(a[1]==='create'){",
    "const sha=require('child_process').execFileSync('git',['ls-remote','--refs','origin','refs/heads/'+get('--head')],{encoding:'utf8'}).split('\\t')[0]",
    "fs.writeFileSync(file,JSON.stringify({number:42,url:'"+url+"',headRefName:get('--head'),baseRefName:get('--base'),isCrossRepository:false,state:'OPEN',headRefOid:sha,isDraft:a.includes('--draft'),statusCheckRollup:[]}))",
    "if(process.env.LOST)process.exit(1)",
    "}else process.exit(7)"
  ].join('\n'))
  r.init()
  const head=r.develop()
  const audit=()=>r.call('audit','--review',r.review(head))
  const patch=(fields:object)=>fs.writeFileSync(r.env.PR!,JSON.stringify({...JSON.parse(fs.readFileSync(r.env.PR!,'utf8')),...fields}))
  const calls=()=>fs.readFileSync(r.env.CALLS!,'utf8').trim().split('\n').map(line=>JSON.parse(line))
  return {...r,bare,head,audit,patch,calls}
}

test('gate → exact Git push → draft PR → reuse → clickable URL → checks and repair',t=>{
  const r=fixture(t)
  r.fail('pr','create')
  assert.ok(!fs.existsSync(r.env.CALLS!))
  r.audit()
  r.env.LOST='1'
  const p=r.call('pr','create','--draft','--title','My change')
  assert.equal(p.url,url)
  assert.equal(p.draft,true)
  assert.equal(p.ci,'none')
  assert.equal(r.call('pr','checks').ci,'none')
  assert.equal(r.git(r.bare,'rev-parse','integration'),r.head)
  assert.equal(r.call('pr','create').number,42)
  assert.equal(r.calls().filter(a=>a[1]==='create').length,1)
  assert.equal(r.invoke('pr').stdout.trim().split('\n').at(-1),url)
  assert.equal(r.invoke('status').stdout.trim().split('\n').at(-1),url)
  r.call('pr','open')
  assert.ok(r.calls().at(-1).includes('--web'))
  r.fail('pr','fix')
  r.patch({statusCheckRollup:[{name:'unit',conclusion:'FAILURE'}]})
  assert.equal(r.fail('pr','checks').ci,'failed')
  assert.equal(r.call('status').progress.nextAction,'ci_failed')
  r.patch({statusCheckRollup:[{name:'unit',status:'QUEUED'}]})
  assert.equal(r.invoke('pr','checks').status,8)
  r.patch({statusCheckRollup:null})
  assert.equal(r.invoke('pr','checks').status,2)
  r.patch({statusCheckRollup:[{name:'unit',conclusion:'FAILURE'}]})
  assert.match(r.call('pr','fix').action,/original host/)
  r.patch({statusCheckRollup:[],reviewDecision:'CHANGES_REQUESTED'})
  assert.match(r.call('pr','fix').action,/repair/)
  assert.equal(r.call('status').progress.nextAction,'changes_requested')
  assert.equal(r.call('status').pr.review,'CHANGES_REQUESTED')
  r.patch({headRefOid:r.base})
  assert.equal(r.call('pr').stale,true)
  assert.equal(r.invoke('pr','checks').status,2)
  r.fail('pr','fix')
  r.fail('pr','create')
  assert.ok(!r.calls().some(a=>a.includes('merge')))
})

test('wrong target, mismatched remote and changed integration block publication',t=>{
  const r=fixture(t)
  r.audit()
  r.fail('pr','create','--base','integration')
  r.env.PUSH='Acme/Elsewhere'
  assert.match(r.fail('pr','create').message,/destination/)
  assert.equal(r.git(r.cwd,'ls-remote','--refs','origin','refs/heads/integration'),'')
  r.env.PUSH='Acme/Example'
  fs.writeFileSync(path.join(r.cwd,'api'),'after audit')
  r.commit(r.cwd)
  r.fail('pr','create')
  assert.equal(r.git(r.cwd,'ls-remote','--refs','origin','refs/heads/integration'),'')
})

test('missing gh does not block the local gate, and worker cannot publish',t=>{
  const r=fixture(t)
  r.audit()
  r.env.FLEET_ROLE='api'
  r.env.FLEET_NAME='demo'
  r.fail('pr','create')
  delete r.env.FLEET_ROLE
  fs.unlinkSync(path.join(r.bin,'gh'))
  r.env.PATH=r.bin
  assert.equal(r.call('gate').state,'pass')
  assert.match(r.fail('pr').message,/gh auth login/)
})

test('CI distinguishes absent, unknown, pending and failing contexts',()=>{
  assert.equal(checks([]).ci,'none')
  assert.equal(checks(null).ci,'unknown')
  assert.equal(checks([{status:'COMPLETED'}]).ci,'unknown')
  assert.equal(checks([{state:'SUCCESS'},{conclusion:'SKIPPED'}]).ci,'passed')
  assert.equal(checks([{status:'IN_PROGRESS'}]).ci,'pending')
  assert.equal(checks([{state:'PENDING'},{conclusion:'CANCELLED'}]).ci,'failed')
})

test('TUI renders a verified OSC 8 link, refreshes with u and opens it with p',
  {skip:!typesKeys,timeout:60000},async t=>{
  const r=fixture(t)
  r.audit()
  r.call('pr','create')
  r.patch({reviewDecision:'APPROVED'})
  const child=openTerminal('stty rows 26 cols 120; node "'+cli+'" tui',
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null)child.kill()})
  let out='',step=0
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (!step && out.includes('\x1b]8;;'+url+'\x1b\\PR #42')) {step++;child.stdin.write('u')}
      if(step===1 && out.includes('Review APPROVED')) {step++;child.stdin.write('p')}
      if (step===2 && out.includes('Opening '+url)) {step++; child.stdin.write('q')}
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,3)
  assert.ok(out.split('\x1b[?1049l').at(-1)?.includes(url))
  for(let n=0;n<60&&!r.calls().some(a=>a.includes('--web'));n++) await new Promise(resolve=>setTimeout(resolve,100))
  assert.ok(r.calls().some(a=>a.includes('--web')))
})

function managed(r:ReturnType<typeof repo>,code='') {
  r.stub('codex',"console.log(JSON.stringify({type:'thread.started',thread_id:'"+sid+"'}))\n"+code+"\nconsole.log(JSON.stringify({type:'turn.completed'}))")
  const state=r.call('history')
  state.leader={id:'leader',state:'idle',timeout:35,
    agent:{tool:'codex',vendor:'openai',binary:path.join(r.bin,'codex')},
    runs:[{state:'passed',id:'prior',session:sid,evidence:'observed'}]}
  state.mail=[]
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(state))
}

test('grant wakes the original leader to publish one draft on the exact head',async t=>{
  const r=fixture(t)
  r.audit()
  managed(r,"require('child_process').execFileSync(process.execPath,["+JSON.stringify(cli)+",'pr','create','--draft'])")
  assert.equal(r.call('pr','allow','--draft').allowed.head,r.head)
  let s
  const deadline=Date.now()+45000
  while(Date.now()<deadline) {
    s=JSON.parse(fs.readFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),'utf8'))
    if(s.leader.runs.length===2 && s.leader.state!=='running') break
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  assert.equal(s.leader.state,'idle')
  assert.equal(s.publication,undefined)
  assert.equal(s.pr.url,url)
  assert.equal(s.pr.draft,true)
  assert.equal(r.git(r.bare,'rev-parse','integration'),r.head)
  assert.equal(r.calls().filter(a=>a[1]==='create').length,1)
})

test('fix wakes the original managed session once per PR head and does not publish',async t=>{
  const r=fixture(t)
  r.audit()
  r.call('pr','create')
  r.patch({reviewDecision:'CHANGES_REQUESTED'})
  managed(r)
  assert.equal(r.call('pr','fix').action,'queued')
  assert.equal(r.call('pr','fix').action,'already requested')
  for(let n=0;n<40;n++){
    const c=r.call('history').leader
    if(c.runs.length===2 && c.state==='idle') break
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  const c=r.call('history').leader
  assert.equal(c.runs.length,2)
  assert.equal(c.runs[1].evidence,'confirmed')
  assert.equal(r.call('pr','fix','--retry').action,'queued')
  for(let n=0;n<40;n++){
    const c=r.call('history').leader
    if(c.runs.length===3 && c.state==='idle') break
    await new Promise(resolve=>setTimeout(resolve,100))
  }
  assert.equal(r.call('pr','fix','--retry').action,'already requested')
  assert.equal(r.call('history').leader.runs.length,3)
  assert.equal(r.calls().filter(a=>a[1]==='create').length,1)
})

test('leader needs a human one-shot grant bound to audit, head and draft',t=>{
  const r=fixture(t)
  r.audit()
  const s=r.call('history')
  s.leader={state:'running',id:'leader',agent:{tool:'codex',vendor:'openai'},runs:[{id:'turn'}]}
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(s))
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_TURN:'turn',FLEET_NAME:'demo'})
  r.fail('pr','create')
  r.fail('pr','allow')
  delete r.env.FLEET_ROLE
  r.call('pr','allow','--draft')
  r.audit()
  r.env.FLEET_ROLE='leader'
  r.fail('pr','create','--draft')
  delete r.env.FLEET_ROLE
  r.call('pr','allow','--draft')
  r.env.FLEET_ROLE='leader'
  r.fail('pr','create')
  assert.equal(r.git(r.cwd,'ls-remote','origin','refs/heads/integration'),'')
  assert.equal(r.call('pr','create','--draft').url,url)
  r.fail('pr','create','--draft')
})

test('a reverted out-of-scope file in a merged side branch blocks publication',t=>{
  const r=fixture(t)
  r.git(r.cwd,'switch','-c','side')
  const f=path.join(r.cwd,'outside')
  fs.writeFileSync(f,'private')
  r.commit(r.cwd)
  fs.unlinkSync(f)
  r.commit(r.cwd)
  r.git(r.cwd,'switch','integration')
  r.git(r.cwd,'merge','--no-ff','side','-m','merge')
  const head=r.git(r.cwd,'rev-parse','HEAD')
  assert.match(r.fail('audit','--review',r.review(head)).error,/history/)
  r.fail('pr','create')
  assert.equal(r.git(r.cwd,'ls-remote','origin','refs/heads/integration'),'')
})

test('PR refresh distinguishes pending review, closed and merged on the same commit',t=>{
  const r=fixture(t)
  r.audit()
  r.call('pr','create')
  for(const [state,expected] of [['OPEN','awaiting_review'],['CLOSED','pr_closed'],['MERGED','merged']]){
    r.patch({state,reviewDecision:'',statusCheckRollup:[]})
    r.call('pr')
    assert.equal(r.call('status').progress.nextAction,expected)
  }
})

for (const [mode,ready] of [['draft',false],['ready',true]] as const) test('--publish '+mode+' at startup lets the leader publish without a separate grant',t=>{
  const r=fixture(t)
  r.audit()
  const s=r.call('history')
  s.leader={state:'running',id:'leader',agent:{tool:'codex',vendor:'openai'},runs:[{id:'turn'}]}
  s.autoPublish=mode
  fs.writeFileSync(path.join(r.cwd,'.git/fleet-node/demo/state.json'),JSON.stringify(s))
  Object.assign(r.env,{FLEET_ROLE:'leader',FLEET_TURN:'turn',FLEET_NAME:'demo'})
  if (ready) assert.equal(r.call('pr','create').url,url)
  else {
    assert.match(r.invoke('pr','create').stderr,/draft PRs only/)
    assert.equal(r.git(r.cwd,'ls-remote','origin','refs/heads/integration'),'')
    assert.equal(r.call('pr','create','--draft').url,url)
  }
})

test('edits outside Fleet revoke the audit before a push even when the integration SHA is unchanged',t=>{
  const r=fixture(t)
  r.audit()
  const worker=r.call('history').tasks[0]
  const file=path.join(worker.worktree,'api')
  const source=fs.readFileSync(file)
  fs.writeFileSync(file,'manual edit')
  assert.match(r.fail('pr','create').message,/Worker checkout changed/)
  assert.equal(fs.existsSync(r.env.CALLS!),false)
  fs.writeFileSync(file,source)
  assert.equal(r.call('history').audits.at(-1).state,'superseded')
  assert.match(r.fail('gate').message,/stale or failed audit/)
  r.audit()
  assert.equal(r.call('gate').state,'pass')
  fs.writeFileSync(path.join(r.cwd,'api'),'another edit')
  assert.match(r.fail('pr','create').message,/Integration checkout changed/)
  assert.equal(fs.existsSync(r.env.CALLS!),false)
})
