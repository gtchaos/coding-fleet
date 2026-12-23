import type {Fields} from '../types.ts'
import {clean,prLink,prSummary} from './format.ts'
import {spawn} from 'node:child_process'
import {emitKeypressEvents} from 'node:readline'
import {cli} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {recent} from '../orchestration/logs.ts'
import {control,diff} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send,reply} from '../orchestration/leader.ts'
import {inbox,resolveGate} from '../orchestration/protocol.ts'
import {view} from '../store/store.ts'

export function dashboard(dir:string,repo:string,cmd:string,roster:(view:Fields,width:number)=>string[],format:(data:Fields|string)=>string,fit:(value:unknown,width:number)=>string,options:Fields) {
  let refreshing=false
  let data=view(dir), input:Fields|null=null
  const describe=(m:Fields)=>m.body+(m.options?.length?' ['+m.options.join(' / ')+']':'')
  const messages=()=>inbox(dir).map(m=>m.from+' → '+m.to+'  '+describe(m)+'  ['+m.type+' · '+m.status+']')
  let index=0, offset=0, page='', notice='', confirm=''
  const paint = (text:string, code:string|number) => 'NO_COLOR' in process.env ? text : '\x1b['+code+'m'+text+'\x1b[0m'
  function draw() {
    const w = Math.max(1, stdout.columns-1), h = Math.max(1, stdout.rows-5-(data.pr?1:0))
    const row = data.tasks[index]
    const [title, header, ...lines] = roster(data, w-2)
    const screen = [paint(fit(title,w),'1;36')]
    if (data.pr) {
      const label=prSummary(data.pr)+(cmd==='tui'?' · p open · u refresh':'')+'  '+data.pr.url
      screen.push(prLink(data.pr,fit(label,w).trimEnd()))
    }
    if (page) {
      const content = page.split('\n').flatMap(line=>{
        const parts=[]
        while (line) {
          const part=fit(line,w).trimEnd()||Array.from(line)[0]
          parts.push(part)
          line=line.slice(part.length)
        }
        return parts.length?parts:['']
      })
      offset = Math.min(Math.max(0,offset), Math.max(0,content.length-h-2))
      screen.push(...content.slice(offset,offset+h+2).map(s=>fit(s,w)))
    } else {
      const start = Math.max(0,index-h+1)
      screen.push(paint(fit('  '+header,w),'1'))
      lines.slice(start,start+h).forEach((s,i)=>{
        const selected = i+start === index
        const text = fit((selected?'› ':'  ')+s,w)
        const phase=data.tasks[i+start].state
        const color=({running:36,native:36,done:32,pass:32,failed:31,fail:31,interrupted:33,blocked:33} as Record<string,number>)[phase]
        screen.push(selected ? paint(text,'7') : color ? paint(text,color) : text)
      })
      const latest=row.gate?row.question:row.error||row.note||messages().at(-1)
      screen.push(fit(latest||row.goal,w), fit(`${row.model} / ${row.effort}   Session ${row.session ?? '?'}   ~ requested`,w))
    }
    const keys = page ? '↑↓ scroll   Esc back   q quit' : cmd==='watch' ? '↑↓ select  Enter details  l logs  d diff  q quit' : '↑↓ Enter  n new  m send  i inbox  g decide  l log  d diff  r resume  s stop  q quit'
    const typing=input && input.label+'> '+input.body.slice(-Math.max(8,Math.floor((w-input.label.length-3)/2)))
    screen.push(paint(fit(typing || (confirm ? `${confirm} ${row.task}? y confirm / n cancel` : notice || keys),w),'33'))
    stdout.write('\x1b[H'+screen.slice(0,stdout.rows).join('\r\n')+'\x1b[J')
  }
  function refresh() {
    if (page || confirm || input) return
    try {
      const next = view(dir)
      index = Math.max(0,next.tasks.findIndex(r=>r.task===data.tasks[index].task))
      data = next
      if (notice.startsWith('Stale:')) notice = ''
    } catch(e) {if (!(e instanceof Error)) throw e; notice = 'Stale: '+clean(e) }
    draw()
  }
  const timer = setInterval(refresh,2000)
  function restore() {
    clearInterval(timer)
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write('\x1b[?25h\x1b[?1049l')
    if (data.pr) stdout.write(prLink(data.pr)+'\n')
  }
  function quit() { process.exit() }
  process.once("exit",restore)
  emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  stdin.once('end',quit)
  stdin.resume()
  stdout.write('\x1b[?1049h\x1b[?25l')
  for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal,quit)
  stdout.on('resize',draw)
  stdin.on('keypress', (ch,key)=>{
    const k = key.name
    if ((!input && k==='q') || (key.ctrl && k==='c')) return quit()
    notice = ''
    const row = data.tasks[index]
    try {
      if (input) {
        if (k==='escape') input=null
        else if (k==='backspace') input.body=Array.from(input.body).slice(0,-1).join('')
        else if (k==='return') {
          const {body,agent,to,attempt,question,gate}=input
          input=null
          if (body.trim() && agent) {
            const nextDir=bootstrap(repo,{...options,fleet:undefined},body,agent)
            dir=nextDir
            index=0
            background(dir,'wake')
            return refresh()
          } else if (body.trim()) {
            if (gate) {
              const result=resolveGate(dir,gate,body)
              if (!result.duplicate && data.tasks.some(t=>t.task==='leader')) background(dir,'wake')
              notice='Decision recorded for '+to
              return refresh()
            }
            if (question) reply(dir,question.id,body)
            else send(dir,to,body,{expected:attempt??null})
            if (to==='leader') background(dir,'wake')
            notice='Queued for '+to
          }
        } else if (ch && !key.ctrl && !key.meta && clean(ch)===ch && input.body.length<4000) input.body+=ch
      } else if (!confirm && !page && cmd==='tui' && k==='u' && !refreshing) {
        refreshing=true
        notice='Refreshing PR'
        const child=spawn(process.execPath,[cli,
          'pr','--repo',repo,'-f',data.fleet],{stdio:'ignore'})
        child.on('error',()=>{notice='Cannot start PR refresh'})
        child.on('close',code=>{
          refreshing=false
          notice=code===0?'PR refreshed':'Refresh failed. Run fleet pr for details.'
          refresh()
        })
      } else if (!confirm && !page && cmd==='tui' && k==='p' && data.pr) {
        background(dir,'pr','open')
        notice='Opening '+data.pr.url
      } else if (!confirm && !page && cmd==='tui' && k==='n') {
        const agent=choose(repo,options)
        input={label:'New · '+agent.tool,agent,body:''}
      } else if (!confirm && !page && cmd==='tui' && k==='g') {
        if (!row.gate) throw Error('No decision pending')
        input={label:'Decide '+row.task,to:row.task,gate:row.gate,body:''}
      } else if (!confirm && !page && cmd==='tui' && k==='m') {
        if (row.task==='review') throw Error('Independent review is read-only')
        const mail=inbox(dir)
        const question=mail.find(m=>m.from===row.task && m.attempt===row.attempt && m.kind==='question' &&
          !mail.some(r=>r.reply===m.id))
        input={label:(question?'Reply to ':'To ')+row.task,to:row.task,attempt:row.attempt,body:'',question}
      } else if (!confirm && !page && k==='i') {
        page=messages().reverse().join('\n')||'(no messages)'
      } else if (confirm) {
        const action = confirm
        confirm = ''
        if (k==='y' && row.attempt) {
          const target = [cli,action,row.task,'--repo',repo,'-f',data.fleet,'--attempt',row.attempt]
          if (action==='stop') notice = String(control(dir,row.task,{attempt:row.attempt},'stop'))
          else {
            const child = spawn(process.execPath,target,{stdio:['ignore','ignore','pipe'], detached:true})
            let error = ''
            child.stderr.on('data',b=>{error += b})
            child.on('error',e=>{ notice = clean(e); draw() })
            child.on('close',code=>{ notice = error || row.task+(code===0?' returned':' failed, check logs'); refresh() })
            notice = 'Requested one resume for '+row.task
          }
        }
      } else if (k==='escape') { page = ''; offset = 0; return refresh() }
      else if (k==='down' || k==='j' || k==='up' || k==='k') {
        const delta = k==='down'||k==='j'?1:-1
        if (page) offset += delta
        else index = Math.max(0,Math.min(data.tasks.length-1,index+delta))
      } else if (!page && k==='return') page = format(row)
      else if (!page && (k==='l'||k==='d')) page = format((k==='l'?recent:diff)(dir,row.task)) || '(empty)'
      else if (!page && cmd==='tui' && (k==='r'||k==='s')) {
        if (!row.attempt || row.tool==='native' || row.task==='review') notice = 'No managed CLI attempt. Use the native host for native tasks.'
        else if (k==='s' && (row.phase??row.state)!=='running') notice='No running attempt'
        else if (k==='r' && (!row.resumable || row.gate)) notice='No stopped session to resume'
        else confirm = k==='r'?'resume':'stop'
      }
    } catch(e) {if (!(e instanceof Error)) throw e; notice = clean(e) }
    draw()
  })
  draw()
}
