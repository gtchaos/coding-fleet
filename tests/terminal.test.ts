import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,spawnSync} from 'node:child_process'
import {repo,root,cli,task,sid} from './helpers.ts'
import {route,invocation,observe} from '../src/agents/agents.ts'

test('fresh install preserves existing commands and checkouts',t=>{
  const r=repo(t)
  const remote=path.join(r.tmp,'origin.git')
  r.git(r.cwd,'init','--bare','-b','main',remote)
  for (const dir of ['bin','src','skills','package.json']) fs.cpSync(path.join(root,dir),path.join(r.cwd,dir),{recursive:true})
  r.git(r.cwd,'branch','-m','main')
  r.commit(r.cwd)
  r.git(r.cwd,'push',remote,'main')
  r.git(r.cwd,'config','--global','url.file://'+remote+'.insteadOf','https://github.com/gtchaos/coding-fleet.git')
  r.stub('agy','process.exit(99)')
  const env={...r.env,FLEET_BIN_DIR:r.bin}
  const install=()=>spawnSync('sh',[path.join(root,'install.sh')],{env,encoding:'utf8'})
  const bin=path.join(r.bin,'fleet')
  fs.writeFileSync(bin,'mine')
  assert.notEqual(install().status,0)
  assert.equal(fs.readFileSync(bin,'utf8'),'mine')
  fs.unlinkSync(bin)
  assert.equal(install().status,0)
  assert.equal(fs.realpathSync(bin),path.join(r.tmp,'.coding-fleet/bin/fleet.ts'))
  assert.match(spawnSync(bin,['--help'],{env,encoding:'utf8'}).stdout,/Coding Fleet/)
  const skill=path.join(r.tmp,'.gemini/config/skills/fleet/SKILL.md')
  assert.ok(fs.existsSync(skill))
  assert.ok(fs.existsSync(path.join(path.dirname(skill),'references/roles.md')))
  fs.writeFileSync(skill,'local')
  assert.notEqual(install().status,0)
  assert.equal(fs.readFileSync(skill,'utf8'),'local')
})
test('real terminal renders, navigates and restores cursor without launching workers',
  {skip:process.platform!=='linux',timeout:12000},async t=>{
  const r=repo(t)
  r.init({tasks:[task(),task('manager')]})
  r.call('gate-create','api','--message','Select shape','--option','array','--option','object')
  const child=spawn('script',['-qec','stty rows 24 cols 120; node "'+cli+'"','/dev/null'],
    {cwd:r.cwd,env:{...r.env,TERM:'xterm-256color'}})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  let out='', step=0
  await new Promise<void>((resolve,reject)=>{
    child.stdout.on('data',chunk=>{
      out+=chunk
      if (step===0 && out.includes('Select shape')) {step++;child.stdin.write('garray\r')}
      if (step===1 && out.includes('Decision recorded')) {step++;child.stdin.write('\x1b[B\r')}
      if (step===2 && out.includes('Implement manager') && out.includes('reportedTokens')) {
        step++
        child.stdin.write('q')
      }
    })
    child.on('exit',code=>code===0?resolve():reject(Error(out)))
  })
  assert.equal(step,3)
  assert.deepEqual(r.call('gates'),[])
  assert.match(out,/\x1b\[\?25h/)
  assert.equal(r.call('history').tasks[1].runs.length,0)
})

for (const tool of ['codex','claude','agy','gemini','pi','opencode']) {
  test(tool+' selects exact session and rejects drift',t=>{
    const r=repo(t)
    r.stub(tool,'process.exit(1)')
    const previous=process.env.PATH
    process.env.PATH=r.env.PATH
    t.after(()=>{process.env.PATH=previous})
    const agent=route({tool,model:'Gemini Test',...(['pi','opencode'].includes(tool)?{provider:'deepseek'}:{})})
    const session=tool==='opencode'?'ses_123':sid
    const event={
      codex:{type:'thread.started',thread_id:session},claude:{type:'result',session_id:session},
      gemini:{type:'init',session_id:session},agy:{event:'init',conversation_id:session},
      pi:{type:'session',id:session},opencode:{sessionID:session}
    }[tool]
    const run={...invocation(agent,{session,evidence:'observed'}),log:r.file(event)}
    assert.ok(run.argv.includes(session))
    assert.ok(!run.argv.includes('--continue'))
    observe(tool,run)
    assert.equal(run.evidence,'confirmed')
    run.requested='different'
    observe(tool,run)
    assert.equal(run.evidence,'mismatch')
    assert.throws(()=>invocation(agent,run))
    assert.throws(()=>invocation(agent,{}))
  })
}
test('read-only CLI lists fleets, requires explicit selection and escapes terminal controls',t=>{
  const r=repo(t)
  r.init()
  r.init({name:'second',tasks:[task('docs')]})
  assert.deepEqual(r.call('list'),['demo','second'])
  r.fail('status')
  assert.equal(r.call('status','-f','demo').fleet,'demo')
  assert.equal(r.invoke('watch').status,2)
  assert.equal(r.invoke('status','-f','demo').status,0)
  assert.match(r.invoke('--help').stdout,/resume/)
})

test('offline npm global install includes the CLI, worker entry and role instructions',t=>{
  const r=repo(t)
  const prefix=path.join(r.tmp,'prefix')
  const env={...r.env,npm_config_cache:path.join(r.tmp,'cache')}
  for(const name of ['package.json','bin','scripts','src','skills'])
    fs.cpSync(path.join(root,name),path.join(r.cwd,name),{recursive:true})
  const npm=(...args:string[])=>{
    const p=spawnSync('npm',['--offline',...args],{cwd:r.cwd,env,encoding:'utf8',timeout:30000})
    assert.equal(p.status,0,p.stderr+p.stdout)
    return p.stdout.trim()
  }
  const archive=npm('pack','--silent')
  npm('install','-g','--ignore-scripts','--prefix',prefix,'./'+archive)
  const bin=path.join(prefix,'bin','fleet')
  assert.match(spawnSync(bin,['--help'],{env,encoding:'utf8'}).stdout,/Coding Fleet/)
  const base=path.dirname(fs.realpathSync(bin))
  const script="import {cli} from '../src/paths.js'; import {instructions} from '../src/governance/brief.js'; console.log(cli, instructions('Leader'))"
  const check=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:base,env,encoding:'utf8'})
  assert.equal(check.status,0,check.stderr)
  assert.ok(check.stdout.startsWith(fs.realpathSync(bin)+' Fleet role: Leader'))
})
