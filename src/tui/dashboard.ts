import type {Fields} from '../types.ts'
import {clean,prLink,prSummary} from './format.ts'
import {spawn} from 'node:child_process'
import {emitKeypressEvents} from 'node:readline'
import {cli} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {recent} from '../orchestration/logs.ts'
import {control,diff} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send,reply} from '../orchestration/leader.ts'
import {resolveGate} from '../orchestration/protocol.ts'
import {channel,outcome,thread,transcript} from './thread.ts'
import {read,view} from '../store/store.ts'

export function dashboard(dir:string,repo:string,cmd:string,roster:(view:Fields,width:number,style:(key:string,value:string,row:Fields)=>string)=>string[],format:(data:Fields|string)=>string,fit:(value:unknown,width:number)=>string,options:Fields) {
  let refreshing=false
  let snapshot=read(dir), data=view(dir,undefined,snapshot), input:Fields|null=null
  const drafts=new Map<string,{body:string,question?:string}>()
  let chat='', scroll=0, cursor=snapshot.mail?.length??0
  const unread=new Set<string>()
  function attention(t:Fields) {
    if (t.gate) return t.question
    if (data.progress.login.includes(t.task)) return 'Sign in locally · login required'
    if (t.originalHost) return 'Confirm native host change'
    if (data.progress.exhausted.includes(t.task) || t.task==='leader' && t.state==='blocked' && t.budgetExhausted)
      return 'Attempt limit reached · inspect before authorizing more work'
    if (t.task==='review' && data.progress.nextAction==='approval_required') return 'Owner approval required'
  }
  function openChat(next:number) {
    index=next
    chat=channel(data.tasks[index])
    scroll=0
  }
  function questionFor(row:Fields) {
    const mail=snapshot.mail??[]
    return mail.find(m=>m.from===row.task && m.attempt===row.attempt && m.kind==='question' &&
      !mail.some(r=>r.reply===m.id))
  }
  const readOnly=(row:Fields)=>row.task==='review' || ['done','passed','superseded','host_change_required'].includes(row.state)
  const describe=(m:Fields)=>m.body+(m.options?.length?' ['+m.options.join(' / ')+']':'')
  const messages=()=>(snapshot.mail??[]).map(m=>m.from+' → '+m.to+'  '+describe(m)+'  ['+m.type+' · '+m.status+']')
  let index=0, offset=0, page='', notice='', confirm=''
  const paint = (text:string, code:string|number) => 'NO_COLOR' in process.env ? text : '\x1b['+code+'m'+text+'\x1b[0m'
  const colors:Record<string,number>={running:36,native:36,done:32,passed:32,pass:32,failed:31,fail:31,
    verification_failed:31,interrupted:33,blocked:33,input_required:33,timed_out:33}
  const help=[
    'Navigation','↑↓ or j k   Select a task or scroll','Enter       Results and session','l / d       Logs / diff',
    'i           Inbox · • new direct message','!           Next task needing you','Esc         Return to roster','q           Quit the dashboard',
    ...(cmd==='tui'?['','Actions','m           Chat · Enter sends · Tab / Shift+Tab switch',
      'n           New objective','g           Decide','r / s       Resume / stop with confirmation',
      'p / u       Open / refresh PR']:[])
  ].join('\n')
  function draw() {
    const w=Math.max(1,stdout.columns-1), rows=Math.max(1,stdout.rows)
    const row=data.tasks[index]
    const pending=data.tasks.filter(attention)
    const bodyOnly=!!(chat || page)
    const spacious=rows>=12 && !bodyOnly
    const title='CODING FLEET  /  '+data.fleet+(w>=64?'   '+data.head.slice(0,8):'')
    const screen=[paint(fit(title+'   '+data.progress.nextAction.replaceAll('_',' '),w),1)]
    if (spacious) {
      const tasks=data.tasks.filter(t=>t.type)
      const counts=data.tasks.filter(t=>t.reportedTokens!=null)
      const sum=counts.reduce((n,t)=>n+t.reportedTokens,0)
      const tokens=counts.length?sum.toLocaleString('en-US')+(data.tasks.some(t=>t.partial)?'+':''):'?'
      const stats=[...(pending.length?['Needs You '+pending.length+' (!)']:[]),tasks.filter(t=>t.state==='done').length+'/'+tasks.length+' done',
        data.progress.running.length+' active',tokens+' tokens','audit '+data.audit,data.slots+' free']
      while (stats.length>1 && stats.join('  ·  ').length>w) stats.pop()
      screen.push(fit(stats.join('  ·  '),w))
    }
    if (data.pr && rows>=9) {
      const label=prSummary(data.pr)+(cmd==='tui'?' · p open · u refresh':'')+'  '+data.pr.url
      screen.push(prLink(data.pr,fit(label,w).trimEnd()))
    }
    const pad=(remaining:number)=>{while(screen.length<rows-remaining) screen.push('\x1b[K')}
    const rule=()=>paint('─'.repeat(w),2)
    const h=Math.max(1,rows-screen.length-(chat?3:page?1:spacious?6:4))
    if (chat || page) {
      const body=page || (row.task==='review'
        ? outcome(snapshot,row.task,data.head).join('\n')||'No review yet.'
        : transcript(snapshot.mail??[],row.task))
      const content = body.split('\n').flatMap(line=>{
        const parts=[]
        while (line) {
          const part=fit(line,w).trimEnd()||Array.from(line)[0]
          parts.push(part)
          line=line.slice(part.length)
        }
        return parts.length?parts:['']
      })
      if (chat) {
        const changed=chat!==channel(row)
        if (!changed && !scroll) unread.delete(row.task)
        const disabled=changed || readOnly(row)
        const mode=changed?'Target changed · Esc to reopen':disabled?'Read only':
          row.task==='leader'?'Send may wake leader':questionFor(row)?'Reply to question':'Async · worker reads inbox'
        screen.push(paint(fit(row.task+'  '+row.vendor+'  '+row.state+'  '+mode,w),'1'))
        scroll=Math.min(scroll,Math.max(0,content.length-h))
        const history=content.slice(Math.max(0,content.length-scroll-h),content.length-scroll)
        pad(history.length+2)
        screen.push(...history.map(s=>fit(s,w)))
        const draft=drafts.get(chat)?.body??''
        screen.push(paint(fit(notice||(w<51?'Esc back · Tab switch':(disabled?'':'Enter send · ')+'Tab switch · ↑↓ scroll · Esc roster'),w),notice?33:2))
        screen.push(fit(disabled?'':'> '+Array.from(draft).slice(-Math.max(1,Math.floor((w-3)/2))).join('')+'▏',w))
      } else {
        offset = Math.min(Math.max(0,offset), Math.max(0,content.length-h))
        screen.push(...content.slice(offset,offset+h).map(s=>fit(s,w)))
      }
    } else {
      const split=spacious && w>=109
      const tree=data.tasks[0].task==='leader'
      const prefix=tree?6:4
      const left=split?Math.min(72,Math.floor(w*0.54)):w
      const [,header,...lines]=roster(data,Math.max(0,left-prefix),(key,cell,t)=>{
        const code=key==='task' && t===row?7:key==='state'?colors[t.state]:undefined
        const value=cell.trimEnd()
        return code?paint(value,code)+cell.slice(value.length):cell
      })
      const start=Math.max(0,index-h+1)
      if (spacious) screen.push(rule())
      const last=thread(snapshot.mail??[],row.task).at(-1)
      const hint=attention(row)||row.error
      const result=outcome(snapshot,row.task,data.head,true)
      const info=row.vendor+'  '+row.model+' / '+row.effort
      const summary=hint||result.join(' · ')||row.note||(last && describe(last))||row.goal
      const detail=[row.task+' · '+row.state,...(hint?[hint]:[]),...result,row.goal]
      if (row.commit) detail.push('Commit · '+row.commit)
      const side=(i:number)=>split?paint(' │ ',2)+fit(detail[i]??'',w-left-3):''
      screen.push(paint(' '.repeat(prefix)+header,1)+side(0))
      for(let i=0;i<h;i++) {
        const n=start+i,t=data.tasks[n]
        const marker=(t && attention(t)?'!':' ')+(t && unread.has(t.task)?'•':' ')
        const branch=!tree?'':n===0?'  ':n===lines.length-1?'└─':'├─'
        const line=t?(n===index?'› ':'  ')+marker+branch+lines[n]:' '.repeat(left)
        screen.push(line+side(i+1)+'\x1b[K')
      }
      if (spacious) screen.push(rule())
      screen.push(fit(row.task+'  ·  '+(split?row.note||last?.body||row.commit||row.goal:summary),w),
        fit(info+(w>=72?'   Session '+(row.session??'?'):''),w))
    }
    const keys=page?'Esc back   ↑↓ scroll   q quit':
      w<49?(cmd==='watch'?'Enter details  ? help  q quit':'m chat  ? help  q quit'):
      '↑↓ select  Enter details  '+(cmd==='watch'?'':'m chat  ')+(w>=70?'l log  d diff  ':'')+'? help  q quit'
    const typing=input && input.label+'> '+input.body.slice(-Math.max(8,Math.floor((w-input.label.length-3)/2)))
    if (!chat) {
      pad(1)
      screen.push(paint(fit(typing || (confirm ? `${confirm} ${row.task}? y confirm / n cancel` : notice || (!page && row.gate && cmd==='tui'?'g decide  ':'')+keys),w),notice||confirm?33:1))
    }
    stdout.write('\x1b[H'+screen.slice(0,stdout.rows).join('\r\n')+'\x1b[J')
  }
  function refresh() {
    if (page || confirm || input) return
    try {
      const state=read(dir), next=view(dir,undefined,state)
      const mail=state.mail??[]
      for (const m of mail.slice(cursor))
        if (m.to==='user' && m.kind==='message') unread.add(m.from)
      cursor=mail.length
      snapshot=state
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
    if ((!input && !chat && k==='q') || (key.ctrl && k==='c')) return quit()
    notice = ''
    const row = data.tasks[index]
    try {
      if (chat) {
        const draft=drafts.get(chat)?.body??''
        if (k==='escape') { chat=''; return refresh() }
        if (k==='tab') openChat((index+(key.shift?-1:1)+data.tasks.length)%data.tasks.length)
        else if (k==='up'||k==='down') scroll=Math.max(0,scroll+(k==='up'?1:-1))
        else if (chat!==channel(row)) throw Error('Target changed. Esc to reopen.')
        else if (readOnly(row)) notice='Read only · Esc back'
        else if (k==='backspace') {
          const body=Array.from(draft).slice(0,-1).join('')
          if (body) drafts.get(chat)!.body=body
          else drafts.delete(chat)
        }
        else if (k==='return' && draft.trim()) {
          const question=questionFor(row)
          if (drafts.get(chat)?.question!==question?.id) throw Error('Question changed. Clear the draft and check the thread.')
          if (question) reply(dir,question.id,draft)
          else send(dir,row.task,draft,{expected:row.attempt??null,transferId:row.transferId??null})
          drafts.delete(chat)
          scroll=0
          if (row.task==='leader') background(dir,'wake')
          return refresh()
        } else if (ch && !key.ctrl && !key.meta && clean(ch)===ch && draft.length+ch.length<=4000)
          drafts.set(chat,{body:draft+ch,question:draft?drafts.get(chat)?.question:questionFor(row)?.id})
      } else if (input) {
        if (k==='escape') input=null
        else if (k==='backspace') input.body=Array.from(input.body).slice(0,-1).join('')
        else if (k==='return') {
          const {body,agent,to,gate}=input
          input=null
          if (body.trim() && agent) {
            const nextDir=bootstrap(repo,{...options,fleet:undefined},body,agent)
            drafts.clear()
            unread.clear()
            cursor=0
            dir=nextDir
            index=0
            background(dir,'wake')
            return refresh()
          } else if (body.trim() && gate) {
            const result=resolveGate(dir,gate,body)
            if (!result.duplicate && data.tasks.some(t=>t.task==='leader')) background(dir,'wake')
            notice='Decision recorded for '+to
            return refresh()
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
        openChat(index)
      } else if (!confirm && !page && ch==='!') {
        const next=data.tasks.findIndex((t,i)=>i>index && attention(t))
        const target=next<0?data.tasks.findIndex(attention):next
        if (target>=0) index=target
        else notice='No pending decisions'
      } else if (!confirm && !page && ch==='?') {
        page=help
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
      } else if (!page && k==='return') page = [...outcome(snapshot,row.task,data.head),format(row)].join('\n')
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
