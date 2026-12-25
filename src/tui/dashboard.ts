import type {Fields} from '../types.ts'
import {clean,measure,prLink,prSummary} from './format.ts'
import {attach} from '../orchestration/attach.ts'
import {spawn} from 'node:child_process'
import {emitKeypressEvents} from 'node:readline'
import {cli} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {recent,liveActivity} from '../orchestration/logs.ts'
import {createLiveLeader,type LiveLeaderController} from '../orchestration/live-leader.ts'
import {control,diff} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send,chatSendLeader,leaderBlockReason} from '../orchestration/leader.ts'
import {resolveGate} from '../orchestration/protocol.ts'
import {channel,outcome,thread,transcript,unreadMail,markRead} from './thread.ts'
import {read} from '../store/store.ts'
import {view} from '../store/view.ts'

export function dashboard(dir:string,repo:string,cmd:string,roster:(view:Fields,width:number,style:(key:string,value:string,row:Fields)=>string)=>string[],format:(data:Fields|string)=>string,fit:(value:unknown,width:number)=>string,options:Fields,startInChat=false) {
  function windowStart(first:number,height:number,count:number) {
    return Math.max(0,Math.min(Math.max(first,index-height+1),index,count-height))
  }
  let chatTop=0
  let refreshing=false
  let liveLeader:LiveLeaderController|undefined
  let draftAgent=dir?undefined:choose(repo,options)
  const emptyView=(agent:Fields)=>({fleet:'new',head:'        ',pr:undefined,slots:0,audit:'reserved',
    progress:{nextAction:'ready',running:[],stopped:[],exhausted:[],login:[],ready:[],blocked:[],input:[],inspect:[],integrate:[],unacked:0},
    tasks:[{task:'leader',vendor:'• '+agent.vendor,tool:agent.tool,model:agent.model?'~'+agent.model:'?',effort:agent.effort?'~'+agent.effort:'?',state:'ready',tokens:'?',goal:'Enter a message to start a new Run'}]})
  let snapshot:Fields=dir?read(dir):{name:'new',mail:[],tasks:[],audits:[],leader:{id:'leader',agent:draftAgent,runs:[],state:'ready'}},
    data:Fields=dir?view(dir,undefined,snapshot):emptyView(draftAgent!), input:Fields|null=null
  const drafts=new Map<string,string>()
  const cursors=new Map<string,number>()
  const positions=new Map<string,number>()
  let chat=startInChat && data.tasks[0]?channel(data.tasks[0]):'', detailKey='', folded=false
  let unread=dir?unreadMail(dir,snapshot.mail??[]):new Map<string,string>()
  const attention=(t:Fields):string|undefined=>t.attention
  function openChat(next:number) {
    index=next
    chat=channel(data.tasks[index])
  }
  function bindLive() {
    liveLeader?.close()
    liveLeader=undefined
    if (cmd==='tui' && dir && snapshot.leader) {
      // Stream deltas redraw purely in-memory (draw), while turn start/end reloads disk state (refresh).
      liveLeader=createLiveLeader(dir,()=>draw(),()=>refresh())
      liveLeader.warm()
      liveLeader.pump()
    }
  }
  const readOnly=(row:Fields)=>row.task==='leader' ? !!leaderBlockReason(row) :
    row.task==='review' || row.state==='stale' ||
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
    ...(cmd==='tui'?['','Actions','m           Chat · Enter sends · Tab switch · /quit exit',
      'n / /new    New objective','g           Decide · type the option or its number','a / Ctrl+O  Attach native interactive CLI session','r / s       Resume / stop with confirmation',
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
    let cursorPos:[number,number]|undefined
    if (chat || page) {
      const splitChat=!!chat && w>=110
      const sideW=splitChat?26:0
      const bodyW=splitChat?Math.max(20,w-sideW-3):w
      const ls=row.task==='leader'?liveLeader?.stream:undefined
      const isLive=!!(ls?.streaming)
      const activity=chat && !isLive && row.state==='running'?liveActivity(snapshot,row.task,6):[]
      const elapsed=isLive && ls!.startedAt?Math.max(0,Math.floor((Date.now()-ls!.startedAt)/1000)):0
      const liveHeader='Live · '+(ls?.phase||'streaming')+(!ls?.text && elapsed?' ('+elapsed+'s)':'')
      const liveBlock=chat && isLive
        ? ['',liveHeader,...ls!.tools,...(ls!.text?[ls!.text+'▍']:[])]
        : chat && (row.state==='running'||row.state==='queued')
          ? ['',activity.length?'Live · '+row.state:'Live · '+row.state+' (starting agent...)',...activity] : []
      const rawBody=page || (!dir
        ? 'Coding Fleet · '+row.tool+' · enter objective to start\n\nType any message below and press Enter to begin.\nUse Tab to switch between leader and workers once tasks start.'
        : row.task==='review'
          ? outcome(snapshot,row.task,data.head).join('\n')||'No review yet.'
          : [transcript(snapshot.mail??[],row.task),...liveBlock].join('\n'))
      const content=rawBody.split('\n').flatMap(line=>wrap(line,bodyW))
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
        const disabled=changed || (!!dir && readOnly(row))
        const blockReason=row.task==='leader'?leaderBlockReason(row):undefined
        const mode=!dir?'Ready · Enter starts a new Run':changed?'Target changed · Esc to reopen':disabled?(blockReason||'Read only'):
          row.task==='leader'?(isLive?'Streaming · Ctrl+C quit':row.state==='stale'?'Interrupted · Enter message to continue':
            row.state==='blocked'?'Paused · Enter message to continue':'Live session · Tab switch · Ctrl+O attach'):'Async · worker reads inbox'
        const history=content.slice(top,top+h)
        const draft=drafts.get(chat)??''
        const chars=Array.from(draft)
        const cur=Math.max(0,Math.min(chars.length,cursors.get(chat)??chars.length))
        const maxVis=Math.max(4,Math.floor((bodyW-4)/2))
        const sliceStart=Math.max(0,cur-maxVis)
        const beforeCur=chars.slice(sliceStart,cur).join('')
        const shownDraft=beforeCur+chars.slice(cur).join('')
        const hintLine=paint(fit(notice||(bodyW<51?'Esc back · /quit exit':(disabled?'':'Enter send · ')+'Tab switch · /quit exit · Ctrl+O attach · Esc roster'),bodyW),notice?33:2)
        const inputLine=fit(disabled?'':'> '+shownDraft,bodyW)
        if (splitChat) {
          const tree=data.tasks[0]?.task==='leader'
          const capacity=h+2
          chatTop=windowStart(chatTop,capacity,data.tasks.length)
          const sideRows=[paint(fit('TEAM (Tab switch)',sideW),1),...data.tasks.slice(chatTop,chatTop+capacity).map((t,n)=>{
            const i=chatTop+n
            const badge=(attention(t)?'!':' ')+(unread.has(t.task)?'•':' ')
            const dot=t.state==='running'||t.state==='checking'?paint('●',36):t.state==='done'||t.state==='passed'||t.state==='pass'?paint('✓',32):
              attention(t)?paint('!',33):paint('○',2)
            const branch=!tree?'':i===0?' ':i===data.tasks.length-1?'└':'├'
            const name=fit(t.task,Math.max(4,sideW-(tree?6:5)))
            const label=i===index?paint(name.trimEnd(),7)+name.slice(name.trimEnd().length):name
            return (i===index?'›':' ')+badge+branch+dot+' '+label
          })]
          const rightRows=[paint(fit(row.task+'  '+row.vendor+'  '+row.state+'  '+mode,bodyW),'1'),
            ...Array.from({length:Math.max(0,h-history.length)},()=>' '.repeat(bodyW)),
            ...history.map(s=>fit(s,bodyW)),hintLine,inputLine]
          const totalRows=rightRows.length
          for (let i=0;i<totalRows;i++)
            screen.push((sideRows[i]??' '.repeat(sideW))+paint(' │ ',2)+rightRows[i]+'\x1b[K')
        } else {
          screen.push(paint(fit(row.task+'  '+row.vendor+'  '+row.state+'  '+mode,w),'1'))
          pad(history.length+2)
          screen.push(...history.map(s=>fit(s,w)))
          screen.push(hintLine,inputLine)
        }
        // Position the real hardware cursor on the input caret so OS IME candidate boxes follow it.
        if (!disabled) {
          const colOffset=Math.min(Math.max(0,bodyW-1),measure('> '+beforeCur))
          cursorPos=[Math.min(rows,screen.length),(splitChat?sideW+3:0)+colOffset+1]
        }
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
      top=windowStart(top,h,list.tasks.length)
      const start=top
      if (spacious) screen.push(rule())
      const last=thread(snapshot.mail??[],row.task).at(-1)
      const hint=attention(row)||row.error
      const result=outcome(snapshot,row.task,data.head,true)
      const info=row.vendor+'  '+row.model+' / '+row.effort
      const summary=hint||result.join(' · ')||row.note||(last && describe(last))||row.goal
      const activity=split?liveActivity(snapshot,row.task,row.state==='running'?6:3):[]
      const detail=[row.task+' · '+row.state,...(hint?[hint]:[]),...result,row.goal,...activity]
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
      if (typing) cursorPos=[Math.min(rows,screen.length),Math.min(w,measure(typing))+1]
    }
    const cursorSeq=cursorPos?`\x1b[${cursorPos[0]};${cursorPos[1]}H\x1b[?25h`:'\x1b[?25l'
    stdout.write('\x1b[?25l\x1b[H'+screen.slice(0,stdout.rows).join('\r\n')+'\x1b[J'+cursorSeq)
  }
  let timer:NodeJS.Timeout|undefined
  function scheduleRefresh() {
    clearTimeout(timer)
    const active=!liveLeader?.stream.streaming && data.tasks.some((t:Fields)=>['running','checking','queued','dispatching'].includes(t.state))
    timer=setTimeout(()=>{refresh();scheduleRefresh()},active?400:2000)
  }
  function refresh() {
    if (page || confirm || input) return
    if (!dir) {draw();return}
    try {
      const state=read(dir), next=view(dir,undefined,state)
      unread=unreadMail(dir,state.mail??[])
      snapshot=state
      index = Math.max(0,next.tasks.findIndex(r=>r.task===data.tasks[index]?.task))
      data = next
      if (notice.startsWith('Stale:')) notice = ''
      liveLeader?.pump()
    } catch(e) {if (!(e instanceof Error)) throw e; notice = 'Stale: '+clean(e) }
    draw()
  }
  bindLive()
  scheduleRefresh()
  function restore() {
    clearTimeout(timer)
    liveLeader?.close()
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
  function attachSession(row:Fields) {
    liveLeader?.close()
    clearTimeout(timer)
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write('\x1b[?25h\x1b[?1049l')
    try {
      notice='Returned from '+attach(dir,row.task,row.attempt??null)
    } finally {
      stdout.write('\x1b[?1049h\x1b[?25l')
      stdin.setRawMode(true)
      stdin.resume()
      bindLive()
      scheduleRefresh()
    }
    return refresh()
  }
  function startNewRun(goal:string,agent:Fields|undefined,fresh=false) {
    const opts=fresh?{...options,fleet:undefined,publish:undefined,key:undefined}:{...options,fleet:undefined}
    const nextDir=bootstrap(repo,opts,goal,agent)
    drafts.clear()
    cursors.clear()
    positions.clear()
    folded=false
    dir=nextDir
    snapshot=read(dir)
    data=view(dir,undefined,snapshot)
    index=0
    chat=channel(data.tasks[0])
    bindLive()
    scheduleRefresh()
    return refresh()
  }
  function resetComposer() {
    liveLeader?.close()
    liveLeader=undefined
    drafts.clear()
    cursors.clear()
    positions.clear()
    folded=false
    dir=''
    draftAgent=choose(repo,options)
    snapshot={name:'new',mail:[],tasks:[],audits:[],leader:{id:'leader',agent:draftAgent,runs:[],state:'ready'}}
    data=emptyView(draftAgent!)
    index=0
    chat=channel(data.tasks[0])
    scheduleRefresh()
    draw()
  }
  stdin.on('keypress', (ch,key)=>{
    const k = key.name
    if ((!input && !chat && k==='q') || (key.ctrl && k==='c')) return quit()
    notice = ''
    const row = data.tasks[index]
    try {
      if (chat) {
        const draft=drafts.get(chat)??''
        const chars=Array.from(draft)
        const cur=Math.max(0,Math.min(chars.length,cursors.get(chat)??chars.length))
        const setDraft=(nextChars:string[],nextCur:number)=>{
          const body=nextChars.join('')
          if (body) {drafts.set(chat,body);cursors.set(chat,Math.max(0,Math.min(nextChars.length,nextCur)))}
          else {drafts.delete(chat);cursors.delete(chat)}
        }
        if (k==='escape') { if (dir) {chat=''; return refresh()} else return quit() }
        if (key.ctrl && k==='o' && dir) return attachSession(row)
        if (k==='tab') {folded=false; openChat((index+(key.shift?-1:1)+data.tasks.length)%data.tasks.length)}
        else if (k==='up'||k==='down') positions.set(chat,Math.max(0,(positions.get(chat)??bottom)+(k==='up'?-1:1)))
        else if (chat!==channel(row)) throw Error('Target changed. Esc to reopen.')
        else if (dir && readOnly(row)) notice=(row.task==='leader' && leaderBlockReason(row) || 'Read only')+' · Esc back'
        else if (k==='left') cursors.set(chat,Math.max(0,cur-1))
        else if (k==='right') cursors.set(chat,Math.min(chars.length,cur+1))
        else if (k==='home' || (key.ctrl && k==='a')) cursors.set(chat,0)
        else if (k==='end' || (key.ctrl && k==='e')) cursors.set(chat,chars.length)
        else if (key.ctrl && k==='u') setDraft(chars.slice(cur),0)
        else if (key.ctrl && k==='w') {
          let i=cur
          while (i>0 && chars[i-1]===' ') i--
          while (i>0 && chars[i-1]!==' ') i--
          setDraft([...chars.slice(0,i),...chars.slice(cur)],i)
        }
        else if (k==='backspace') {
          if (cur>0) setDraft([...chars.slice(0,cur-1),...chars.slice(cur)],cur-1)
        }
        else if (k==='delete') {
          if (cur<chars.length) setDraft([...chars.slice(0,cur),...chars.slice(cur+1)],cur)
        }
        else if (k==='return' && draft.trim()) {
          const trimmed=draft.trim()
          const slash=trimmed.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i)
          if (slash) {
            const name=slash[1].toLowerCase(), arg=(slash[2]??'').trim()
            if (['quit','exit','q'].includes(name) && !arg) return quit()
            if (['roster','back'].includes(name) && !arg) {
              drafts.delete(chat); cursors.delete(chat)
              if (dir) {chat=''; return refresh()}
              return quit()
            }
            if (name==='attach' && !arg) {
              drafts.delete(chat); cursors.delete(chat)
              if (!dir) {notice='No active session to attach yet'; return draw()}
              return attachSession(row)
            }
            if (name==='new') {
              drafts.delete(chat); cursors.delete(chat)
              if (arg) return startNewRun(arg,choose(repo,options),true)
              return resetComposer()
            }
            if (name==='help' && !arg) {
              drafts.delete(chat); cursors.delete(chat)
              notice='Commands: /quit /exit /new [goal] /attach /roster /help'
              return draw()
            }
          }
          if (!dir) return startNewRun(trimmed,draftAgent,false)
          if (row.task==='leader') chatSendLeader(dir,draft,{transferId:row.transferId??null})
          else send(dir,row.task,draft,{expected:row.attempt??null,transferId:row.transferId??null})
          drafts.delete(chat)
          cursors.delete(chat)
          positions.delete(chat)
          if (row.task==='leader') {
            if (liveLeader) liveLeader.pump()
            else background(dir,'wake')
          }
          scheduleRefresh()
          return refresh()
        } else if (typeof ch==='string' && ch && !key.ctrl && !key.meta) {
          const text=ch.replace(/\r?\n/g,' ')
          if (clean(text)===text && draft.length+text.length<=4000) {
            const add=Array.from(text)
            setDraft([...chars.slice(0,cur),...add,...chars.slice(cur)],cur+add.length)
          }
        }
      } else if (input) {
        if (k==='escape') input=null
        else if (k==='backspace') input.body=Array.from(input.body).slice(0,-1).join('')
        else if (k==='return') {
          const {body,agent,to,gate,options:offered}=input
          input=null
          if (body.trim() && agent) return startNewRun(body,agent,true)
          else if (body.trim() && gate) {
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
      } else if (!confirm && !page && cmd==='tui' && k==='a') {
        return attachSession(row)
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
          if (action==='stop') {
            const res=control(dir,row.task,{attempt:row.attempt},'stop')
            if (row.task==='leader') liveLeader?.interrupt()
            notice=typeof res==='string'?res:(row.task==='leader'?'Leader stopped · press m to continue':(res?.next??row.task+' stopped'))
          }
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
