// Explicit local opt-in only. Never send a repository or fixture to the agent.
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {parseArgs} from 'node:util'
import {execute,identified,invocation,observe,route} from '../src/agents/agents.ts'
import {git,need} from '../src/governance/git.ts'
import type {Run,Launched} from '../src/types.ts'

const {values}=parseArgs({options:{
  live:{type:'boolean'},agent:{type:'string'},model:{type:'string'},
  provider:{type:'string'},transport:{type:'string'}
}})
need(values.live && values.agent && values.agent!=='native','Explicit --live --agent TOOL required. Two prompts may consume quota.')
const agent=route({...values,tool:values.agent})
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fleet-smoke-'))
try {
  git(dir,'init','-q')
  const nonce=randomUUID()
  let previous:Run|undefined
  for(const prompt of ['Remember this random identifier and reply with it only: '+nonce,
    'Repeat only the random identifier from my previous message.']){
    const run:Launched={...invocation(agent,previous),id:randomUUID(),log:path.join(dir,randomUUID()+'.log')}
    Object.assign(run,await execute([...run.argv,'Do not use tools or files. '+prompt],dir,run.log,90,undefined,process.env,run.acp))
    const answer=observe(agent.tool,run)
    need(run.state==='passed' && run.success!==false && identified(run) && answer.includes(nonce),
      previous?'Resume identity or recall failed':'Initial session or response failed')
    previous=run
  }
  console.log(agent.tool+' session and recall confirmed')
} finally {fs.rmSync(dir,{recursive:true,force:true})}
