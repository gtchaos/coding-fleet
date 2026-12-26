import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {cli,openScreen,repo,sid,typesKeys} from './helpers.ts'

function folders(t:import('node:test').TestContext) {
  const r=repo(t)
  const cwd=path.join(r.tmp,'ordinary folder')
  fs.mkdirSync(cwd)
  const env={...r.env,PATH:r.bin}
  function call(...args:string[]) {
    const result=spawnSync(process.execPath,[cli,...args,'--json'],{cwd,env,encoding:'utf8',timeout:20000})
    assert.equal(result.status,0,result.stderr+result.stdout)
    return JSON.parse(result.stdout)
  }
  return {...r,cwd,env,call}
}

test('doctor reports folder capabilities without Git, exposing neither credentials nor raw errors',t=>{
  const r=folders(t)
  r.stub('codex',`
    if(process.argv.slice(2).join(' ')==='login status') console.error('Not logged in')
    else console.error('hidden diagnostic')
    process.exit(1)
  `)
  r.stub('claude',`
    if(process.argv.slice(2).join(' ')!=='auth status --json') process.exit(1)
    console.log(JSON.stringify({loggedIn:true,email:'hidden@example.test'}))
  `)
  const d=r.call('doctor')
  assert.equal(d.mode,'folder')
  assert.match(d.git,/Git unavailable/)
  assert.equal(d.local,'ok')
  assert.ok(d.pty==='ok' || d.pty.includes('Embedded terminal unavailable'))
  assert.equal(d.agents.find((a:{tool:string})=>a.tool==='claude').authorization,'Signed in')
  assert.equal(d.agents.find((a:{tool:string})=>a.tool==='codex').next,'/login codex')
  assert.doesNotMatch(JSON.stringify(d),/hidden/)
  assert.deepEqual(fs.readdirSync(r.cwd),[])
})

test('a blank terminal and native CLI work with no Git or Run', {skip:!typesKeys,timeout:25000},async t=>{
  const r=folders(t)
  const start=()=>openScreen('PATH="$HOME/bin" node "'+cli+'"',110,24,{cwd:r.cwd,env:{...r.env,PATH:r.bin+':/usr/bin:/bin',TERM:'xterm'}})
  const first=start()
  t.after(()=>first.child.kill())
  await first.see('Folder mode')
  first.type('/doctor\r')
  await first.see('Install and sign in')
  first.type('\x1b')
  await first.see('Ask Fleet anything')
  first.type('\x04')
  assert.equal(await first.exited,0)
  r.stub('codex',`
    if (!process.stdin.isTTY || process.argv.length!==2) process.exit(1)
    console.log("Standalone terminal active")
    process.stdin.setRawMode(true)
    process.stdin.on('data',()=>process.exit(0))
  `)
  const s=start()
  t.after(()=>s.child.kill())
  await s.see('Ask Fleet anything')
  s.type('@codex\r')
  await s.see('Standalone terminal active')
  s.type('\x04')
  await s.see('Ask Fleet anything')
  s.type('\x04')
  assert.equal(await s.exited,0)
  assert.deepEqual(r.call('list'),[])
  assert.deepEqual(fs.readdirSync(r.cwd),[])
})

