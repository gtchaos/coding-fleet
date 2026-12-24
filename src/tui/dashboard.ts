import type {Fields} from '../types.ts'
import {clean,prLink,prSummary} from './format.ts'
import {spawn} from 'node:child_process'
import {emitKeypressEvents} from 'node:readline'
import {cli} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {recent} from '../orchestration/logs.ts'
import {control,diff} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send} from '../orchestration/leader.ts'
import {resolveGate} from '../orchestration/protocol.ts'
import {channel,outcome,thread,transcript,unreadMail,markRead,publicationHint} from './thread.ts'
import {read,view} from '../store/store.ts'

export function dashboard(dir:string,repo:string,cmd:string,roster:(view:Fields,width:number,style:(key:string,value:string,row:Fields)=>string)=>string[],format:(data:Fields|string)=>string,fit:(value:unknown,width:number)=>string,options:Fields) {
  let refreshing=false
  let snapshot=read(dir), data=view(dir,undefined,snapshot), input:Fields|null=null
  const drafts=new Map<string,string>()
  const positions=new Map<string,number>()
  let chat='', detailKey='', folded=false
  let unread=unreadMail(dir,snapshot.mail??[])
  function attention(t:Fields) {
    if (t.gate) return t.question
    if (t.stale) return 'Process exited · fleet recover '+t.task
    if (data.progress.login.includes(t.task)) return 'Sign in locally · login required'
    if (t.originalHost) return 'Confirm native host change'
    if (data.progress.exhausted.includes(t.task) || t.task==='leader' && t.state==='blocked' && t.budgetExhausted)
      return 'Attempt limit reached · inspect before authorizing more work'
    // A blocked leader moves nothing until a person resumes or hands it off.
    if (t.task==='leader' && (t.phase??t.state)==='blocked') return (t.error||'Leader blocked')+' · fleet resume leader'
    if (t.task==='leader' && data.progress.nextAction==='ready') return publicationHint(snapshot,data.head)
    if (t.task==='review' && data.progress.nextAction==='approval_required') return 'Owner approval required'
  }
  function openChat(next:number) {
    index=next
    chat=channel(data.tasks[index])
  }
  const readOnly=(row:Fields)=>row.task==='review' || row.task==='leader' && row.state==='blocked' ||
    ['done','passed','superseded','host_change_required','checking','verification_failed',
      'inspection_required','modified','mismatch','rejected'].includes(row.phase??row.state)
  const describe=(m:Fields)=>m.body+(m.options?.length?' ['+m.options.join(' / ')+']':'')
  const messages=()=>(snapshot.mail??[]).map(m=>m.from+' → '+m.to+'  '+describe(m)+'  ['+m.type+' · '+m.status+']')
  let index=0, offset=0, page='', notice='', confirm='', top=0, shown=1
  const paint = (text:string, code:string|number) => 'NO_COLOR' in process.env ? text : '\x1b['+code+'m'+text+'\x1b[0m'
  const colors:Record<string,number>={running:36,native:36,done:32,passed:32,pass:32,failed:31,fail:31,
    verification_failed:31,interrupted:33,stale:33,blocked:33,input_required:33,timed_out:33}
  const help=[
    'Navigation','Space       Fold / expand managed team','↑↓ or j k   Select a task or scroll','PgUp PgDn   Move a page · Home / End jump','Enter       Results and session','l / d       Logs / diff',
    'i           Inbox · • new direct message','!           Next task needing you','Esc         Return to roster','q           Quit the dashboard',
    ...(cmd==='tui'?['','Actions','m           Chat · Enter sends · Tab / Shift+Tab switch',
      'n           New objective','g           Decide · type the option or its number','r / s       Resume / stop with confirmation',
      'p / u       Open / refresh PR']:[])
  ].join('\n')
  function wrap(line:string,width:number) {
    const parts=[]
    while (line) {
      const part=fit(line,width).trimEnd()||Array.from(line)[0]
      parts.push(part)
      line=line.slice(part.length)
    }
    return parts.length?parts:['']
  }
  let bottom=0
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
      const content=body.split('\n').flatMap(line=>wrap(line,w))
      if (chat) {
        const changed=chat!==channel(row)
        bottom=Math.max(0,content.length-h)
        const top=Math.min(bottom,positions.get(chat)??bottom)
        if (top===bottom) positions.delete(chat)
        const marker=unread.get(row.task)
        if (!changed && top===bottom && marker) {
          try {
            markRead(dir,row.task,marker)
            unread.delete(row.task)
          } catch { notice='Could not save read marker' }
        }
        const disabled=changed || readOnly(row)
        const mode=changed?'Target changed · Esc to reopen':disabled?'Read only':
          row.task==='leader'?'Send may wake leader':'Async · worker reads inbox'
        screen.push(paint(fit(row.task+'  '+row.vendor+'  '+row.state+'  '+mode,w),'1'))
        const history=content.slice(top,top+h)
        pad(history.length+2)
        screen.push(...history.map(s=>fit(s,w)))
        const draft=drafts.get(chat)??''
        screen.push(paint(fit(notice||(w<51?'Esc back · Tab switch':(disabled?'':'Enter send · ')+'Tab switch · ↑↓ scroll · Esc roster'),w),notice?33:2))
        screen.push(fit(disabled?'':'> '+Array.from(draft).slice(-Math.max(1,Math.floor((w-3)/2))).join('')+'▏',w))
      } else {
        shown=h
        offset = Math.min(Math.max(0,offset), Math.max(0,content.length-h))
        screen.push(...content.slice(offset,offset+h).map(s=>fit(s,w)))
      }
    } else {
      const split=spacious && w>=109
      const tree=data.tasks[0].task==='leader'
      const prefix=tree?6:4
      const left=split?Math.max(47,Math.floor(w*0.42)):w
      const list=folded?{...data,tasks:data.tasks.slice(0,1)}:data
      const [,header,...lines]=roster(list,Math.max(0,left-prefix),(key,cell,t)=>{
        const code=key==='task' && t===row?7:key==='state'?colors[t.state]:undefined
        const value=cell.trimEnd()
        return code?paint(value,code)+cell.slice(value.length):cell
      })
      // Move the window only when the selection leaves it, so one step up does not shift every row.
      shown=h
      if (index<top) top=index
      if (index>=top+h) top=index-h+1
      top=Math.max(0,Math.min(top,list.tasks.length-h))
      const start=top
      if (spacious) screen.push(rule())
      const last=thread(snapshot.mail??[],row.task).at(-1)
      const hint=attention(row)||row.error
      const result=outcome(snapshot,row.task,data.head,true)
      const info=row.vendor+'  '+row.model+' / '+row.effort
      const summary=hint||result.join(' · ')||row.note||(last && describe(last))||row.goal
      const detail=[row.task+' · '+row.state,...(hint?[hint]:[]),...result,row.goal]
      if (row.commit) detail.push('Commit · '+row.commit)
      const preview=split?detail.flatMap(line=>wrap(clean(line),w-left-3)):[]
      const side=(i:number)=>split?paint(' │ ',2)+fit(preview[i]??'',w-left-3):''
      screen.push(paint(' '.repeat(prefix)+header,1)+side(0))
      for(let i=0;i<h;i++) {
        const n=start+i,t=list.tasks[n]
        const marker=(t && attention(t)?'!':' ')+(t && unread.has(t.task)?'•':' ')
        const branch=!tree?'':folded?'▸ ':n===0?'  ':n===lines.length-1?'└─':'├─'
        const line=t?(n===index?'› ':'  ')+marker+branch+lines[n]:' '.repeat(left)
        screen.push(line+side(i+1)+'\x1b[K')
      }
      if (spacious) screen.push(rule())
      screen.push(fit(row.task+'  ·  '+(split?row.note||last?.body||row.state:summary),w),
        fit(info+(w>=72?'   Session '+(row.session??'?'):''),w))
    }
    // Say where the selection is once the roster no longer fits on the screen.
    const place=!folded && data.tasks.length>shown && w>=(row.gate?90:80)?(index+1)+'/'+data.tasks.length+'  ':''
    const keys=page?'Esc back   ↑↓ scroll   q quit':
      w<(row.gate?60:49)?(cmd==='watch'?'Enter details  ? help  q quit':'m chat  ? help  q quit'):
      place+'↑↓ select  Enter details  '+(cmd==='watch'?'':'m chat  ')+(w>=(row.gate?80:70)?'l log  d diff  ':'')+'? help  q quit'
    // Keep room for what is typed when the label lists many options. Cut by character, never inside one.
    const label=input && (Array.from(input.label).length>w-14?Array.from(input.label).slice(0,Math.max(8,w-15)).join('')+'…':input.label)
    const typing=input && label+'> '+Array.from(input.body as string).slice(-Math.max(8,Math.floor((w-Array.from(label).length-3)/2))).join('')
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
      unread=unreadMail(dir,state.mail??[])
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
        const draft=drafts.get(chat)??''
        if (k==='escape') { chat=''; return refresh() }
        if (k==='tab') {folded=false; openChat((index+(key.shift?-1:1)+data.tasks.length)%data.tasks.length)}
        else if (k==='up'||k==='down') positions.set(chat,Math.max(0,(positions.get(chat)??bottom)+(k==='up'?-1:1)))
        else if (chat!==channel(row)) throw Error('Target changed. Esc to reopen.')
        else if (readOnly(row)) notice='Read only · Esc back'
        else if (k==='backspace') {
          const body=Array.from(draft).slice(0,-1).join('')
          if (body) drafts.set(chat,body)
          else drafts.delete(chat)
        }
        else if (k==='return' && draft.trim()) {
          send(dir,row.task,draft,{expected:row.attempt??null,transferId:row.transferId??null})
          drafts.delete(chat)
          positions.delete(chat)
          if (row.task==='leader') background(dir,'wake')
          return refresh()
        } else if (ch && !key.ctrl && !key.meta && clean(ch)===ch && draft.length+ch.length<=4000)
          drafts.set(chat,draft+ch)
      } else if (input) {
        if (k==='escape') input=null
        else if (k==='backspace') input.body=Array.from(input.body).slice(0,-1).join('')
        else if (k==='return') {
          const {body,agent,to,gate,options:offered}=input
          input=null
          if (body.trim() && agent) {
            const nextDir=bootstrap(repo,{...options,fleet:undefined},body,agent)
            drafts.clear()
            positions.clear()
            folded=false
            dir=nextDir
            index=0
            background(dir,'wake')
            return refresh()
          } else if (body.trim() && gate) {
            // A number picks the option in that position, unless an option is that very text.
            const choices:string[]=offered??[], typed=body.trim()
            const answer=!choices.includes(typed) && /^[1-9]$/.test(typed) && choices[Number(typed)-1] || body
            const result=resolveGate(dir,gate,answer)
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
        const choices:string[]=(snapshot.mail??[]).find(m=>m.id===row.gate)?.options??[]
        input={label:'Decide '+row.task+(choices.length?' ['+choices.slice(0,9).map((o,i)=>(i+1)+' '+o).join(' / ')+']':''),
          to:row.task,gate:row.gate,options:choices,body:''}
      } else if (!confirm && !page && cmd==='tui' && k==='m') {
        openChat(index)
      } else if (!confirm && !page && k==='space' && data.tasks[0].task==='leader') {
        folded=!folded
        index=0
      } else if (!confirm && !page && ch==='!') {
        const next=data.tasks.findIndex((t,i)=>i>index && attention(t))
        const target=next<0?data.tasks.findIndex(attention):next
        if (target>=0) {folded=false; index=target}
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
      } else if (k==='escape') {
        if (detailKey) positions.set(detailKey,offset)
        detailKey=page=''
        offset=0
        return refresh()
      }
      else if (['down','j','up','k','pagedown','pageup','home','end'].includes(k)) {
        const step=k==='pagedown'||k==='pageup'?Math.max(1,shown-1):k==='home'||k==='end'?Infinity:1
        const delta = ['down','j','pagedown','end'].includes(k)?step:-step
        if (page) offset = Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,offset+delta))  // draw() clamps to the page's end
        else if (!folded) index = Math.max(0,Math.min(data.tasks.length-1,index+delta))
      } else if (!page && k==='return') {
        detailKey='detail:'+channel(row)+':'+(row.task==='review'?snapshot.audits.at(-1)?.id:row.attempt)
        offset=positions.get(detailKey)??0
        page=[...outcome(snapshot,row.task,data.head),format(row)].join('\n')
      }
      else if (!page && (k==='l'||k==='d')) page = format((k==='l'?recent:diff)(dir,row.task)) || '(empty)'
      else if (!page && cmd==='tui' && (k==='r'||k==='s')) {
        if (!row.attempt || row.tool==='native' || row.task==='review') notice = 'No managed CLI attempt. Use the native host for native tasks.'
        else if (k==='s' && (row.phase??row.state)!=='running' && !row.stale) notice='No running attempt'
        else if (k==='r' && (!row.resumable || row.gate)) notice='No stopped session to resume'
        else confirm = k==='r'?'resume':'stop'
      }
    } catch(e) {if (!(e instanceof Error)) throw e; notice = clean(e) }
    draw()
  })
  draw()
}
