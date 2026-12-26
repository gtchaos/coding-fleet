import type {DraftImage} from '../store/images.ts'
import type {AuthState,Fields,Fleet,Route,Tool} from '../types.ts'
import {HStack,getKeybindings,wrapTextWithAnsi,visibleWidth,Input,ProcessTerminal,TuiAltScreen,truncateToWidth,decodePrintableKey,isKeyRelease,parseKey,type Component,type TerminalColors} from '@earendil-works/pi-tui'
import {conversation,panel,slashCommands,tint,type Block,type Choice,type Conversation} from './chat.ts'
import {adopt,paint,type Role} from './theme.ts'
import {clean,hung,measure,prLink,prSummary,tokenCount,tokenLabel} from './format.ts'
import {alive,capabilities,nativeSession,vendorList} from '../agents/agents.ts'
import {authStatus,authenticate} from '../agents/auth.ts'
import {authPicker,diagnostics,modelPicker,statuses} from './agent-controls.ts'
import {directWorker} from '../orchestration/dispatch.ts'
import {connectTerminal,existingTerminal,forkNames} from '../orchestration/terminal-host.ts'
import {attach,attachMode,newFork} from '../orchestration/attach.ts'
import {spawn} from 'node:child_process'
import {homedir} from 'node:os'
import {basename,resolve} from 'node:path'
import {git} from '../governance/git.ts'
import {cli,version} from '../paths.ts'
import {stdin,stdout} from 'node:process'
import {recent,liveActivity,record,activity,recordedUsage,type TokenUsage} from '../orchestration/logs.ts'
import {connectLeader,type LeaderConnection} from '../orchestration/leader-host.ts'
import {control,diff} from '../orchestration/workers.ts'
import {choose,bootstrap,background,send,chatSendLeader,leaderBlockReason} from '../orchestration/leader.ts'
import {resolveGate} from '../orchestration/protocol.ts'
import {configure} from '../orchestration/notify.ts'
import {away,channel,outcome,recap,lasted,thread,transcript,unreadMail,markRead} from './thread.ts'
import {lastSeen,watch} from '../store/presence.ts'
import {Sidebar,sidebarStatus,sideWidth} from './sidebar.ts'
import {nextLabel} from './words.ts'
import {inProgress} from '../store/rules.ts'
import {location,read,renameRun} from '../store/store.ts'
import {summaries,view} from '../store/view.ts'

interface View extends Fields {tasks:Fields[]}
interface Prompt {field:Input,to?:string,gate?:string,options?:string[]}

export function dashboard(dir:string,repo:string,cmd:string,roster:(view:Fields,width:number,style:(key:string,value:string,row:Fields)=>string)=>string[],format:(data:Fields|string)=>string,fit:(value:unknown,width:number)=>string,options:Fields,startInChat=false,reconnect?:{target:string,attempt:string}|ReturnType<typeof newFork>) {
  function windowStart(first:number,height:number,count:number) {
    return Math.max(0,Math.min(Math.max(first,index-height+1),index,count-height))
  }
  const side=new Sidebar()
  let chord=false
  let refreshing=false
  let liveLeader:LeaderConnection|undefined
  let draftAgent=dir?undefined:choose(repo,options,true)
  const emptyView=(agent?:Route):View=>({fleet:'new',head:'        ',pr:undefined,slots:0,audit:'reserved',
    progress:{nextAction:'ready',running:[],stopped:[],exhausted:[],login:[],ready:[],blocked:[],input:[],inspect:[],integrate:[],unacked:0},
    tasks:[{task:'leader',vendor:'• '+(agent?.vendor??'—'),tool:agent?.tool??'/model',model:agent?.model?'~'+agent.model:'?',effort:agent?.effort?'~'+agent.effort:'?',state:'ready',tokens:'?',goal:'Enter a message to start a new Run'}]})
  const emptyRun=(agent?:Route)=>({name:'new',mail:[],tasks:[],audits:[],leader:{id:'leader',agent,runs:[],state:'ready'}}) as unknown as Fleet
  let snapshot:Fleet=dir?read(dir):emptyRun(draftAgent),
    data:View=dir?view(dir,undefined,snapshot):emptyView(draftAgent), input:Prompt|undefined
  const conversations=new Map<string,Conversation>()
  const positions=new Map<string,number>()
  let chat=startInChat && data.tasks[0]?channel(data.tasks[0]):'', detailKey='', folded=false
  let unread=dir?unreadMail(dir,snapshot.mail??[]):new Map<string,string>()
  const attention=(t:Fields):string|undefined=>t.attention
  // While a dashboard has the run open, nobody needs a notification about it.
  let leave=()=>{}, absent:Block|undefined
  function present(returning=false) {
    leave()
    leave=()=>{}
    absent=undefined
    if (cmd!=='tui' || !dir) return
    if (returning) absent=away(lastSeen(dir),snapshot)
    leave=watch(dir)
  }
  present(true)
  const terminals=new Map<string,ReturnType<typeof connectTerminal>&{task:string}>()
  // Worker panes use the managed channel key. Independent CLIs are keyed by @tool.
  let native=''
  const pane=()=>terminals.get(native)
  const installed=capabilities().filter(c=>c.installed)
  const allowed=vendorList(options.vendors)
  const localTools=()=>installed.filter(c=>[allowed,snapshot.vendors].every(
    vendors=>!vendors?.length || vendors.includes(c.vendor)))
  function openChat(next:number) {
    native=''
    index=next
    chat=channel(data.tasks[index])
  }
  const workerSession=(row:Fields)=>row.type?nativeSession(row.tool,row.transport):undefined
  const workerTarget=(row:Fields)=>({cwd:dir,name:row.task,attempt:row.attempt})
  function workerPane(row:Fields) {
    if (!row.interactive || !workerSession(row) || !row.attempt) return
    const owner=snapshot.tasks.find(t=>t.id===row.task)?.attachment
    if (!owner) return
    try {return existingTerminal(workerTarget(row),owner.pid)}
    catch(e) {notice=clean(e)}
  }
  const localTarget=(name:string)=>({cwd:name.startsWith('fork:')?dir:root,name})
  function enterTerminal(tool?:string,expected?:string,attempt?:string) {
    const row=data.tasks[index], key=tool?'@'+tool:chat
    if (!terminals.has(key)) {
      if (!tool) {
        if (!workerSession(row)) throw Error('Use @tool for a new CLI or /attach for a saved session')
        if (row.interactive && !expected) {
          expected=workerPane(row)
          if (!expected) throw Error('Session already attached in another terminal')
        }
        if (changed() || !row.attempt || (!expected && row.gate) || row.state==='done') throw Error('Select a confirmed, unfinished worker session')
      }
      const closed=(message:string)=>{
        terminals.delete(key)
        if (native===key) {native='';side.blur()}
        notice=clean(message)
        refresh()
      }
      const cols=chatWidth(), rows=Math.max(1,rowCount()-1)
      const redraw=()=>{if (native===key) tui.requestRender()}
      const target=tool?{...localTarget(tool),attempt}:workerTarget(row)
      const screen=connectTerminal(target,cols,rows,closed,redraw,expected)
      terminals.set(key,{task:tool??row.task,...screen})
    }
    native=key
    refresh()
  }
  function selectAgent(next:number) {
    openChat(next)
    const row=data.tasks[next]
    // A running protocol turn is observable but has no interactive PTY to join.
    if (terminals.has(chat) || row.attempt && (row.interactive && workerSession(row) ||
        workerSession(row)?.autoOpen && row.failure!=='login_required' && !row.gate && ['passed','failed','interrupted','timed_out','no_output'].includes(row.state))) {
      try {enterTerminal()} catch(e) {notice=clean(e)}
    }
  }
  function bindLive() {
    liveLeader?.detach()
    liveLeader=undefined
    if (cmd==='tui' && dir && snapshot.leader) {
      // Like Pi's message_update, a delta only touches the active reply.
      // Turn boundaries arrive separately and refresh the durable transcript.
      liveLeader=connectLeader(dir,()=>{
        const row=data.tasks[index]
        if (!activeChat || row?.task!=='leader' || attaching) return
        syncLive(row,activeChat)
        tui.requestRender()
      },refresh)
    }
  }
  const readOnly=(row:Fields)=>row.interactive || (row.task==='leader' ? !!leaderBlockReason(row) :
    row.task==='review' || row.state==='stale' ||
    ['done','passed','superseded','host_change_required','checking','verification_failed',
      'inspection_required','modified','mismatch','rejected'].includes(row.phase??row.state))
  const describe=(m:Fields)=>m.body+(m.options?.length?' ['+m.options.join(' / ')+']':'')
  const messages=()=>(snapshot.mail??[]).map(m=>m.from+' → '+m.to+'  '+describe(m)+'  ['+m.type+' · '+m.status+']')
  let index=0, offset=0, page='', patch=false, notice='', confirm='', top=0, shown=1, resume:number|undefined
  const colors:Record<string,Role>={running:'accent',native:'accent',done:'ok',passed:'ok',pass:'ok',failed:'bad',fail:'bad',
    verification_failed:'bad',interrupted:'warn',stale:'warn',blocked:'warn',input_required:'warn',timed_out:'warn'}
  // Each view's keys. Help shows the view it was opened from first.
  const chatHelp=cmd==='tui'?['Chat','Enter       Send · Shift+Enter or Ctrl+J new line · / commands','Esc         Interrupt the leader · back to the leader from a worker',
    'Ctrl+C      Clear the draft, interrupt, then press again to quit','Ctrl+D      Quit · agents keep working',
    '!command    Run locally · Ctrl+C interrupt · Ctrl+R history',
    'F2          View Needs You or active agents when shown','/sidebar    Toggle Command Center','Ctrl+X A    Focus Command Center · Esc returns to chat',
    'Ctrl+X J    Worker terminal / chat · Ctrl+X F Fleet',
    '@agent      Open a teammate or installed CLI · add a message to assign work','←           Focus Command Center at an empty prompt','Alt+←/→     Switch agents with an empty prompt','Tab         Queue a message during a turn','Ctrl+R      Search prompt history','Ctrl+T      Transcript · F3 find · F4 activity · /team team view','PgUp PgDn   Scroll · ↑↓ recall what you sent before']:[]
  const teamHelp=[
    'Team','Space       Fold / expand managed team','↑↓ or j k   Select a task or scroll','PgUp PgDn   Move a page · Home / End jump','Enter       Results and session','l / d       Logs / diff',
    'i           Inbox · • new direct message','!           Next task needing you','Esc         Back','q           Quit · agents keep working',
    ...(cmd==='tui'?['g           Decide · type the option or its number','a           Reconnect, observe or resume','r / s       Resume / stop with confirmation',
      'p / u       Open / refresh PR','m           Chat with the selected participant']:[])
  ]
  const keys=getKeybindings()
  keys.setUserBindings({...keys.getUserBindings(),'tui.altScreen.search':['f3',...keys.getKeys('tui.altScreen.search')]})
  // In the alternate screen, disabling mouse reporting turns wheel gestures into ↑↓ on
  // some terminals. Let Pi route wheel events to the ScrollView and keep ↑↓ for history.
  const tui=new TuiAltScreen(new ProcessTerminal(),true,undefined,{mouse:true,wheelScrollLines:'auto'})
  const rowCount=()=>Math.max(1,stdout.rows)
  function titleLines(w:number,rows:number,spacious:boolean) {
    const title='CODING FLEET  /  '+data.fleet
    const lines=[paint(fit(title+'   '+nextLabel(data.progress.nextAction),w),'strong')]
    if (spacious) {
      const pending=data.tasks.filter(attention)
      const tasks=data.tasks.filter(t=>t.type)
      const counts=data.tasks.filter(t=>t.reportedTokens!=null)
      const sum=counts.reduce((n,t)=>n+t.reportedTokens,0)
      const tokens=counts.length?sum.toLocaleString('en-US')+(data.tasks.some(t=>t.partial)?'+':''):'?'
      const stats=[...(pending.length?['Needs You '+pending.length+' (!)']:[]),tasks.filter(t=>t.state==='done').length+'/'+tasks.length+' done',
        data.progress.running.length+' active',tokens+' tokens']
      while (stats.length>1 && stats.join('  ·  ').length>w) stats.pop()
      lines.push(fit(stats.join('  ·  '),w))
    }
    if (data.pr && rows>=9) {
      const label=prSummary(data.pr)+(cmd==='tui'?' · p open · u refresh':'')+'  '+data.pr.url
      lines.push(prLink(data.pr,fit(label,w).trimEnd()))
    }
    return lines
  }

  // Keep Git off the streaming redraw path.
  const root=resolve(snapshot.root??repo), project=basename(root)
  const directory=root.startsWith(homedir()+'/')?'~'+root.slice(homedir().length):root
  const branch=git(repo,'rev-parse','--abbrev-ref','HEAD').trim()
  const chatWidth=()=>Math.max(1,stdout.columns-(stdout.columns>=parts.splitAt?sideWidth:0))
  function compact(width:number,items:string[]) {
    let line=''
    for (const item of items) {
      if (!item) continue
      const next=line?line+' · '+item:item
      if (!line || measure(next)<=width) line=next
    }
    return fit(line,width)
  }
  // Use the same target for the right-hand hint and F2. Never change the open thread on preview.
  const quietFooter=(talk:Conversation)=>side.focused || !!talk.asked || talk.field.isShowingAutocomplete()
  function footerTarget() {
    if (!dir) return
    const pending=data.tasks.filter(attention)
    if (pending.length) return {row:pending[0],pending:true,label:'! Needs You '+pending.length}
    const active=sidebarRows().filter(t=>sidebarStatus(t)==='Working')
    if (active.length) return {row:active[0],pending:false,label:active.length+' active'}
  }
  function canQueue(talk:Conversation) {
    return !talk.asked && !talk.editor.shellMode && !locked() && data.tasks[index].task==='leader' && leaderBusy() && !!talk.editor.getText().trim()
  }
  // The line under the prompt starts where the prompt's text does.
  let shortcutsOpen=false, sidebarPinned:boolean|undefined, reading=false
  const sidebarMin=111
  const standalone=(key:string)=>key.startsWith('@') && !key.startsWith('@fork:')
  const localPanes=()=>[...terminals.keys()].filter(key=>key.startsWith('@'))
  function otherPanes() {
    const found=new Map<string,string>()
    if (process.env.FLEET_ROLE) return found
    const names=localTools().map(t=>t.tool)
    if (dir) names.push(...forkNames(dir))
    for (const tool of names) {
      if (terminals.has('@'+tool)) continue
      try {
        const address=existingTerminal(localTarget(tool))
        if (address) found.set('@'+tool,address)
      } catch(e) {notice=clean(e);break}
    }
    return found
  }
  // Discover on demand. Opening a fresh chat never claims a background terminal.
  let availablePanes=new Map<string,string>()
  function focusSidebar(row:Fields,pending=false) {
    availablePanes=otherPanes()
    side.focus(row,pending)
  }
  function runningShells() {
    return data.tasks.flatMap(row=>{
      const key=channel(row), talk=conversations.get(key)
      return talk?.shell.running?[{key,talk,task:row.task}]:[]
    })
  }
  function terminalHint(room:number) {
    if (locked() || reading || quietFooter(thisChat())) return ''
    const count=terminals.size+runningShells().length
    if (!count) return ''
    const label=count+' terminal'+(count===1?'':'s')
    return [count+' background terminal'+(count===1?'':'s')+' running · /ps to view · /stop to close',
      label+' · /ps · /stop','/ps · /stop','/ps'].find(text=>text.length<=room)??''
  }
  const showSidebar=()=>sidebarPinned??(localPanes().length>0 || data.tasks.filter(t=>t.task!=='review').length>1)
  function toggleSidebar() {
    if (stdout.columns<sidebarMin) {focusSidebar(data.tasks[index]);return}
    side.blur()
    sidebarPinned=!showSidebar()
  }
  let tokenStats:TokenUsage|undefined
  const footer=(width:number)=>status(Math.max(1,width-2)).map(line=>'  '+line)
  function status(w:number) {
    if (reading) return ['Transcript · PgUp/PgDn scroll · F3 find · Esc back']
    if (chord) return [paint('A focus Command Center · J terminal · F Fleet · Esc cancel','strong'),'']
    if (shortcutsOpen) return ['@agent open chat or CLI · @agent message assign work','Ctrl+X A focus Command Center · /sidebar toggle','Ctrl+X J worker terminal / chat · Ctrl+X F Fleet','← focus Command Center · Alt+←/→ switch at empty prompt','!command run locally · Ctrl+C interrupt','Tab queue while busy · / commands · /team team view','Ctrl+T transcript · F3 find · F4 activity',
      'Ctrl+V paste image · Ctrl+R search prompts · ↑↓ history · PgUp/PgDn scroll','F2 view Needs You or active agents when shown','Shift+Enter newline','Ctrl+C clear · Ctrl+D quit · ? close']
      .map(line=>paint(fit(line,w),'muted'))
    if (notice) return [paint(fit(notice,w),'warn')]
    const row=data.tasks[index]
    const ref=snapshot.ref?.replace(/^refs\/heads\//,'')??branch
    const talk=thisChat(), quiet=quietFooter(talk)
    const target=quiet?undefined:footerTarget()
    const small=rowCount()<18
    const model=[row.model==='?'?row.tool:row.model,row.effort==='?'?'':row.effort].filter(Boolean).join(' ')
    const usage=tokenStats?tokenLabel(tokenStats,w-measure(model)-3):
      row.reportedTokens==null?'':tokenCount(row.reportedTokens)+(row.partial?'+':'')+' tokens'
    const participant=row.task!=='leader'?row.task+'  '+row.vendor:''
    const pr=!quiet && !small && !target && data.pr
    const right=target?paint(target.label,target.pending?'warn':'muted')+paint(' · ','muted')+paint('F2','strong')+paint(' to view','muted'):
      pr?truncateToWidth(clean(prSummary(pr)),Math.max(0,w-37),'…'):''
    const size=visibleWidth(right)
    const room=right?Math.max(0,w-size-2):w
    function withTail(left:string) {
      if (!right) return left
      if (size>w) return paint(fit('F2 to view',w),'strong')
      return left+' '.repeat(w-room-size)+(pr?prLink(pr,right):right)
    }
    const waiting=decisions()
    if (waiting.length && !deciding()) {
      const next=waiting.find(d=>!later.has(d.id))
      const prompt=next?'◆ '+next.from+' needs your decision · send or clear your message to answer':'◆ Decision pending · /decide'
      return [withTail(paint(fit(next && measure(prompt)>room?'◆ Clear draft to answer':prompt,room),'warn'))]
    }
    if (row.attention && locked() && !choice()) return [withTail(paint(fit(row.attention,room),'warn'))]
    const state=mode() || (quiet?'':talk.inlineStatus)
    const local=quiet?'':talk.shell.running?'Local shell · Ctrl+C interrupt':
      talk.editor.shellMode?(room<42?'Shell · Enter run locally':'Shell · Enter run locally · Ctrl+R history'):''
    const jobs=talk.showingLoader?'':terminalHint(room-[local,state].reduce((n,s)=>n+(s?measure(s)+3:0),0))
    const hint=quiet || !dir || local?'':canQueue(talk)?'Tab to queue':talk.field.getText()?'':small?'← agents · ? shortcuts':'← for agents · ? for shortcuts'
    if (small) return [withTail(paint(compact(room,[local,state,jobs,usage,participant,model,hint,ref]),'muted'))]
    const path=measure([model,usage,directory,ref].filter(Boolean).join(' · '))<=w?directory:project
    const subject=participant || (dir?clean(snapshot.title??row.goal??'').trim():'')
    const fields:[string,Role][]=[[model,'warn'],[path,'ok'],[ref,'accent'],[usage,'muted']]
    let line='',used=0
    for (const [value,role] of fields) {
      if (!value) continue
      const size=measure(value)+(line?3:0)
      const reserve=tokenStats && (role==='ok' || role==='accent')?measure(usage)+3:0
      if (line && used+size+reserve>w) continue
      line+=(line?paint(' · ','muted'):'')+paint(clean(value),role)
      used+=size
    }
    if (subject && used+7<=w) line+=paint(' · ','muted')+paint(truncateToWidth(subject,w-used-3,'…'),'accent')
    if (side.focused) return [paint(fit([model,path,ref,subject].filter(Boolean).join(' · '),w),'muted'),'']
    if (quiet) return [line,'']
    const keys=compact(room,[local,state,jobs,hint]).split(/(←|\?|Tab|Ctrl\+C|Ctrl\+R|Enter|esc(?= to interrupt))/).map((part,i)=>paint(part,i%2?'strong':'muted')).join('')
    return [line,withTail(keys)]
  }
  // Chat
  const changed=()=>chat!==channel(data.tasks[index])
  const needsLogin=()=>!!dir && data.tasks[index].failure==='login_required'
  const locked=()=>changed() || (!!dir && readOnly(data.tasks[index]) && !needsLogin())
  function mode() {
    const row=data.tasks[index]
    return !dir?'':changed()?'Target changed · Esc to reopen':
      terminals.has(chat)?'Interactive · Ctrl+X J terminal':
      workerPane(row)?'Interactive · Ctrl+X J reconnect':
      row.interactive?'Interactive in another terminal':
      needsLogin()?'/login '+row.tool+' to sign in':
      row.type && row.state==='running'?'Observe':
      readOnly(row)?(row.task==='leader' && leaderBlockReason(row) || 'Read only'):
      row.task!=='leader'?'':row.state==='stale'?'Interrupted · Enter message to continue':
      row.state==='blocked'?'Paused · Enter message to continue':''
  }
  function sidebarRows():Fields[] {
    // The empty leader's onboarding hint is not an assignment.
    const participants=dir?[...data.tasks]:[{...data.tasks[0],goal:undefined}]
    const leader=participants[0]
    if (leader?.task==='leader' && leader.state==='idle' && liveFor(leader)?.streaming)
      participants[0]={...leader,state:'running'}
    const panes=localPanes()
    if (side.focused) for (const key of availablePanes.keys()) if (!terminals.has(key)) panes.push(key)
    return [...participants,...panes.map(task=>({task,tool:task.slice(1),
      model:terminals.has(task)?'Native CLI':'Reconnect',interactive:true,state:'ready'}))]
  }
  const sidebarIndex=(rows:Fields[])=>native.startsWith('@')?rows.findIndex(t=>t.task===native):index
  function sideLines() {
    const rows=sidebarRows()
    return side.render(rows,sidebarIndex(rows),rowCount(),data.fleet,directory,branch,unread,
      task=>dir?liveActivity(snapshot,task,1)[0]:undefined)
  }
  // Decisions this thread can settle: its own, and in the leader's thread everyone's, the leader's first.
  // Without an editor there is nothing else to do in the thread, so a decision cannot be set aside there.
  interface Decision {id:string,from:string,question:string,options:string[]}
  const later=new Set<string>()
  function decisions():Decision[] {
    const row=data.tasks[index]
    if (!dir || changed()) return []
    return data.tasks.filter(t=>t.gate && (t===row || row.task==='leader')).flatMap(t=>{
      const m=(snapshot.mail??[]).find(m=>m.id===t.gate)
      return m?[{id:m.id,from:t.task,question:m.body,options:m.options??[]}]:[]
    })
  }
  // What a person is typing never changes its destination. A decision takes the keyboard from an empty message box
  // only, and once on screen it stays there until it is settled or set aside.
  function deciding() {
    const waiting=decisions().filter(d=>locked() || !later.has(d.id)), talk=conversations.get(chat)
    return waiting.find(d=>d.id===talk?.asked?.id)??(!locked() && talk?.editor.getText()?undefined:waiting[0])
  }
  function decide({id,from}:Decision,chosen:string) {
    resolveGate(dir,id,chosen,nudge)
    notice='Decision recorded for '+from
    refresh()
  }
  // What stands in the editor's place: a list the person asked for, otherwise a decision that is waiting.
  let menu:Choice|undefined
  function choice():Choice|undefined {
    const open=deciding()
    return menu??(open && {id:open.id,title:open.from+' needs your decision',detail:open.question,
      items:open.options.map(option=>({value:option,label:option})),
      hint:open.options.length?'↑↓ choose · Enter confirm · Esc later':'Type your answer · Enter sends it · Esc later',
      pick:guard((answer:string)=>{if (open.options.length || !command(answer)) decide(open,answer)})})
  }
  const parts={sideWidth,get splitAt(){return showSidebar() || side.focused?sidebarMin:Infinity},
    side:panel(sideLines),hint:panel(footer),terminalHint,canInterrupt,
    agents:()=>{
      const team=dir?data.tasks.map(t=>({value:'@'+t.task,label:'@'+t.task,
        description:clean([t.tool,nextLabel(t.state),t.goal].filter(Boolean).join(' · '))})):[]
      return team.concat(localTools().filter(c=>!team.some(t=>t.value==='@'+c.tool)).map(({tool})=>({
        value:'@'+tool,label:'@'+tool,description:terminals.has('@'+tool)?'Return to native terminal':'Open native terminal'
      })))
    },
    editable:()=>!reading && !locked(),submit}
  // Merge only for local recall. No shell output or command goes into the mailbox.
  function prompts(talk:Conversation) {
    const to=data.tasks[index]?.task
    const messages=(snapshot.mail??[]).filter(m=>m.from==='user' && m.to===to && ['objective','message'].includes(m.kind))
    return [...messages,...talk.shell.history].sort((a,b)=>String(a.at).localeCompare(String(b.at))).map(m=>m.body)
  }
  function searchPrompts(talk:Conversation) {
    const shell=talk.editor.shellMode
    const history=shell?talk.shell.history.map(e=>e.body):prompts(talk)
    const items=[...new Set(history.reverse())].map(value=>({value,label:clean(value)}))
    if (!items.length) {notice=shell?'No local commands yet':'No prompts yet in this chat';return}
    menu={id:'history',title:shell?'Shell history':'Prompt history',search:shell?'Search commands':'Search prompts',items,
      hint:'Ctrl+R next · ↑↓ select · Enter edit · Esc cancel',
      pick:guard((value:string)=>{
        menu=undefined
        if (talk===thisChat() && !locked()) talk.editor.setText(value)
      })}
  }
  function thisChat() {
    let found=conversations.get(chat)
    if (!found) {
      conversations.set(chat,found=conversation(tui,repo,parts))
      for (const prompt of prompts(found)) found.editor.addToHistory(prompt)
    }
    return found
  }
  function blocks(row:Fields):Block[] {
    if (!dir) return [{id:'welcome',head:'Coding Fleet v'+version(),body:
      (draftAgent?'Ask a question or describe a task.':
        'Check installed agents with /doctor. Use /login to sign in and /model to choose a leader.')+
      (options.publish?'\nPR publication enabled · '+options.publish:'')}]
    if (row.task==='review') return [{id:'review',head:'',body:outcome(snapshot,row.task,data.head).join('\n')||'No review yet.'}]
    // A finished turn leaves what it did in the thread. The turn under way shows its steps as they happen.
    const runs=(row.task==='leader'?snapshot.leader:snapshot.tasks.find(t=>t.id===row.task))?.runs??[]
    const expanded=thisChat().expanded
    const mail=transcript(snapshot.mail??[],row.task,runs,run=>{
      if (run.state==='running' && run===runs.at(-1)) return ''
      const work=record(run)
      return {body:recap(work,expanded.has(run.id)),foldable:work.calls.length>1}
    })
    // The host can be connecting before it claims the first message. Only a
    // previous turn in flight should push queued input below the live reply.
    if (row.task==='leader' && runs.at(-1)?.state!=='running') {
      for (const block of mail) if (block.late) {
        block.late=false
        if (['queued','idle'].includes(row.state)) block.head=''
      }
    }
    // A worker's thread opens with what it was asked to do, so it is never an empty screen.
    if (row.task!=='leader' && row.goal)
      mail.unshift({id:'goal',head:'Task',body:clean(row.goal)+(row.paths?.length?'\nPaths · '+row.paths.join(', '):'')})
    if (row.task!=='leader' && ['passed','done','failed','verification_failed'].includes(row.state)) {
      // The worker's completion message already contains its report.
      const result=outcome(snapshot,row.task,data.head,true).filter(line=>!line.startsWith('Agent report · ')).slice(0,3)
      if (!result.length && row.error) result.push(clean(row.error))
      if (result.length) mail.push({id:'result',head:'Result · '+row.state,error:['failed','verification_failed'].includes(row.state),body:result.join('\n')})
    }
    // The thread itself says why the leader stopped, unless the person stopped it.
    if (row.task==='leader' && (row.phase??row.state)==='blocked' && row.error && !row.userStopped)
      mail.push({id:'stopped',head:'',error:true,body:'Leader stopped · '+clean(row.error)})
    if (absent && row.task==='leader') mail.push(absent)
    return mail.length?mail:[{id:'empty',head:'',body:'No messages yet.'}]
  }
  /** Whether a participant's latest run is still taking steps. */
  function liveFor(row:Fields) {
    if (row.task!=='leader' || row.userStopped) return
    const live=liveLeader?.stream
    // The persisted reply can arrive before the host's final stream update.
    if (live?.runId) {
      const run=snapshot.leader?.runs.at(-1)
      if (run?.id!==live.runId || run.state!=='running') return
    }
    return live
  }
  const working=(row:Fields)=>!!dir && (row.state==='running' || !!liveFor(row)?.streaming)
  let activeChat:Conversation|undefined, renderedRow:Fields|undefined
  function syncChat() {
    const row=data.tasks[index], talk=thisChat()
    // A new view gives each participant a new row. Editing and navigating
    // within the same view need no mail sort or reads of finished tool logs.
    if (!changed() && (talk!==activeChat || row!==renderedRow)) {
      talk.sync(blocks(row))
      renderedRow=row
    }
    talk.ask(choice())
    syncLive(row,talk)
    const marker=unread.get(row.task)
    if (!changed() && talk.scroll.isFollowingEnd && marker) {
      try {
        markRead(dir,row.task,marker)
        unread.delete(row.task)
      } catch { notice='Could not save read marker' }
    }
    return talk
  }
  function syncLive(row:Fields,talk:Conversation) {
    const live=liveFor(row)
    const owner=row.task==='leader'?snapshot.leader:snapshot.tasks.find(t=>t.id===row.task)
    const run=owner?.runs.at(-1)
    tokenStats=run?.state==='running'?undefined:recordedUsage(run)
    // A warm leader can still be idle between accepting a message and claiming it.
    const pendingTurn=row.task==='leader' && row.state==='idle' &&
      snapshot.mail?.findLast(m=>m.from==='user' && m.to==='leader')?.status==='queued'
    if (!row.userStopped && (live?.streaming || dir && (pendingTurn || ['running','queued','checking'].includes(row.state)))) {
      const start=live?.streaming?live.startedAt:Date.parse(owner?.checking?.startedAt??(run?.state==='running'?run.startedAt:''))
      const seconds=start?Math.max(0,Math.floor((Date.now()-start)/1000)):0
      const current=row.state==='running' && run?activity(run,!!live?.streaming):undefined
      if (current) tokenStats=current.stats
      const tools=current?.lines.length?current.lines:live?.streaming?live.tools:[]
      const expanded=!!run && talk.expanded.has(run.id)
      const phase=live?.streaming?live.phase:pendingTurn?'queued':row.state
      const action=phase && !['running','thinking'].includes(phase)?phase[0].toUpperCase()+phase.slice(1):'Working'
      // In the leader's thread the line also counts the workers at it, since their own threads are elsewhere.
      const others=row.task==='leader'?data.tasks.filter(t=>t.type && t.state==='running').length:0
      const pending=talk.queued
      let shortcut:[string,string]|undefined
      if (rowCount()>=20 && chatWidth()>=68 && !live?.text && !reading && !talk.asked && !side.focused &&
          !talk.field.isShowingAutocomplete() && !locked()) {
        if (tools.length>1) shortcut=['Ctrl+O',expanded?'collapse tool details':'expand tool details']
        else if (seconds>=8 && canInterrupt() && !talk.shell.running)
          shortcut=talk.shell.history.length || talk.editor.getText()?['Ctrl+R','search previous prompts']:
            row.task==='leader' && !snapshot.title && owner.runs.length%2===0?['/rename <name>','find this thread later']:['!','run a local command, e.g. !ls']
      }
      const notes=[seconds>=1?lasted(seconds*1000):'',pending?pending+' queued':'',others?others+(others>1?' workers':' worker')+' active':'',
        tools.length>1 && !shortcut?'Ctrl+O '+(expanded?'collapse':'+'+(tools.length-1)):''].filter(Boolean)
      // A step folded to one line leaves room for the margin and for the branch it hangs on.
      const width=Math.max(1,chatWidth()-10)
      const steps=expanded?tools:tools.slice(-1).map(line=>fit(line,width).trimEnd())
      const details=expanded?hung(steps):steps.map(line=>'▸ '+line)
      talk.setLive(action,notes,{steps:details,text:live?.text,progress:live?.progress,shortcut})
    } else talk.setLive()
  }

  // Roster and detail pages
  function boardLines(width:number) {
    const w=Math.max(1,width-1), rows=rowCount()
    const row=data.tasks[index]
    const spacious=rows>=12 && !page
    const screen=titleLines(w,rows,spacious)
    const rule=()=>paint('─'.repeat(w),'muted')
    const h=Math.max(1,rows-screen.length-(page?1:spacious?6:4))
    if (page) {
      const content=page.split('\n').flatMap(line=>wrapTextWithAnsi(clean(line),w))
      shown=h
      offset = Math.min(Math.max(0,offset), Math.max(0,content.length-h))
      screen.push(...content.slice(offset,offset+h).map(line=>patch?tint(fit(line,w)):fit(line,w)))
    } else {
      const split=spacious && w>=109
      const tree=data.tasks[0].task==='leader'
      const prefix=tree?6:4
      const left=split?Math.max(47,Math.floor(w*0.42)):w
      const list=folded?{...data,tasks:data.tasks.slice(0,1)}:data
      const [,header,...lines]=roster(list,Math.max(0,left-prefix),(key,cell,t)=>{
        const role=key==='task' && t===row?'selected':key==='state'?colors[t.state]:undefined
        const value=cell.trimEnd()
        return role?paint(value,role)+cell.slice(value.length):cell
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
      const preview=split?detail.flatMap(line=>wrapTextWithAnsi(clean(line),w-left-3)):[]
      const side=(i:number)=>split?paint(' │ ','muted')+fit(preview[i]??'',w-left-3):''
      screen.push(paint(' '.repeat(prefix)+header,'strong')+side(0))
      for(let i=0;i<h;i++) {
        const n=start+i,t=list.tasks[n]
        const marker=(t && attention(t)?'!':' ')+(t && unread.has(t.task)?'•':' ')
        const branch=!tree?'':folded?'▸ ':n===0?'  ':n===lines.length-1?'└─':'├─'
        const line=t?(n===index?'› ':'  ')+marker+branch+lines[n]:' '.repeat(left)
        screen.push(line+side(i+1))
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
    while (screen.length<rows-1) screen.push('')
    screen.length=Math.max(0,rows-1)
    screen.push(input?input.field.render(w)[0]:
      paint(fit(confirm ? `${confirm} ${row.task}? y confirm / n cancel` : notice || (!page && row.gate && cmd==='tui'?'g decide  ':'')+keys,w),notice||confirm?'warn':'strong'))
    return screen
  }
  const board:Component={...panel(boardLines),capturesViewportInput:true,handleInput:onKey(boardKey)}
  // Holds the keyboard while a thread cannot take a message.
  const lockedChat:Component={...panel(()=>[]),handleInput:onKey(()=>{
    if (changed()) throw Error('Target changed. Esc to reopen.')
    const row=data.tasks[index]
    notice=row.task==='leader' && leaderBlockReason(row) || 'Read only · Esc back to the leader'
  })}
  const terminalPane=panel(width=>{
    const screen=pane()
    if (!screen) return []
    const keys=native.startsWith('@')?(chord?'A agents · F Fleet':'^X F Fleet · ^X A agents'):
      chord?'A agents · J chat · F Fleet':'^X F Fleet · ^X A agents · ^X J chat'
    return [...screen.render(width,rowCount()-1,!side.focused),paint(' '+keys+' · Interactive @'+screen.task,'muted')]
  })
  terminalPane.handleMouse=event=>{
    if (event.type!=='wheel' || !event.wheelDelta) return
    pane()?.scroll(event.wheelDelta)
    return {handled:true,render:false}
  }
  const terminalLayout=new HStack([
    {component:parts.side,basis:sideWidth,shrink:0,visible:v=>v.width>=parts.splitAt},
    {component:terminalPane,basis:0,grow:1}
  ])
  let focused:Component|undefined
  let deferLeader=!!reconnect && 'name' in reconnect
  function draw() {
    if (deferLeader && !native) {
      deferLeader=false
      bindLive()
    }
    const narrow=side.focused && stdout.columns<sidebarMin
    const terminal=pane()
    const talk=chat && !terminal && !narrow?syncChat():undefined
    if (activeChat!==talk) {
      activeChat?.setLive()
      activeChat=talk
    }
    tui.setLayoutRoot(narrow?parts.side:terminal?terminalLayout:talk?.root??board)
    const target=terminal || side.focused || reading?lockedChat:talk?(talk.input??(locked()?lockedChat:talk.editor)):input?.field??board
    if (target!==focused) tui.setFocus(focused=target)
    tui.requestRender()
  }
  function ask(label:string,fields:Omit<Prompt,'field'>) {
    // Keep room for what is typed when the label lists many options. Cut by character, never inside one.
    const chars=Array.from(label), room=Math.max(8,stdout.columns-16)
    const field=new Input({prompt:(chars.length>room+1?chars.slice(0,room).join('')+'…':label)+'> '})
    field.onEscape=()=>{input=undefined;draw()}
    field.onSubmit=guard((body:string)=>answer(body))
    input={field,...fields}
  }
  /** Report a failure in the footer instead of losing the dashboard. */
  function guard<T extends unknown[]>(run:(...args:T)=>void) {
    return (...args:T)=>{
      try {run(...args)} catch(e) {if (!(e instanceof Error)) throw e; notice=clean(e)}
      draw()
    }
  }
  function onKey(run:(key:string,ch:string)=>void) {
    const act=guard(run)
    return (raw:string)=>{
      // A paste is text for a composer, never a series of shortcuts.
      if (raw.startsWith('\x1b[200~')) return
      act(parseKey(raw)??'',decodePrintableKey(raw)??raw)
    }
  }
  let timer:NodeJS.Timeout|undefined
  function scheduleRefresh() {
    clearTimeout(timer)
    const active=!liveLeader?.stream.streaming && data.tasks.some((t:Fields)=>inProgress(t.state))
    timer=setTimeout(()=>{refresh();scheduleRefresh()},active?400:2000)
  }
  /** Have the leader take up what is waiting for it, through its live session when there is one. */
  function nudge() {
    if (liveLeader?.connected) liveLeader.pump()
    else background(dir,'wake')
  }
  let reported=''
  let resuming:{dir:string,task:string,attempt:string,session:string,pid:number}|undefined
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
      if (resuming && resuming.dir!==dir) resuming=undefined
      if (resuming) {
        const {task,attempt,session,pid}=resuming
        const target=next.tasks.find(t=>t.task===task)
        if (target?.attempt!==attempt || !alive(pid)) {
          resuming=undefined
          if (notice==='Resume requested · '+task) notice=target?.attempt===attempt?
            'Still paused · inspect fleet status '+task:''
          // Follow only the confirmed continuation, never a replacement assignment.
          const run=state.tasks.find(t=>t.id===task)?.runs.at(-1)
          if (chat && !native && target===next.tasks[index] && run?.resuming && run.requested===session &&
              run.id!==attempt && !thisChat().editor.getText()) openChat(index)
        }
      }
      // Something that died without reporting is news for the leader. It hears of it when it next wakes.
      const dead=next.tasks.filter(t=>t.stale && t.task!=='leader').map(t=>t.task+':'+t.attempt).join()
      if (!deferLeader && dead && dead!==reported && state.leader && cmd==='tui') nudge()
      else liveLeader?.pump()
      reported=dead
    } catch(e) {if (!(e instanceof Error)) throw e; notice = 'Stale: '+clean(e) }
    draw()
  }
  if (reconnect && 'name' in reconnect) {
    enterTerminal(reconnect.name,undefined,reconnect.attempt)
  } else if (reconnect) {
    const next=data.tasks.findIndex(row=>row.task===reconnect.target && row.attempt===reconnect.attempt)
    const address=next>=0 && workerPane(data.tasks[next])
    if (!address) throw Error('Session already attached elsewhere or terminal closed')
    openChat(next)
    enterTerminal(undefined,address)
  }
  if (!deferLeader) bindLive()
  scheduleRefresh()
  function restore() {
    for (const talk of conversations.values()) talk.shell.stop(true)
    clearTimeout(timer)
    // A completed turn may already be on disk while its last stream frame is still visible.
    let working=leaderBusy()
    if (working) try {working=read(dir).leader?.state==='running'} catch { /* keep the last known state */ }
    liveLeader?.detach()
    leave()
    tui.stop({preserveScreen:true})
    if (working) stdout.write('The leader keeps working. Run fleet --resume '+data.fleet+' to return, or fleet stop leader -f '+data.fleet+' to stop it.\n')
    const local=localPanes().filter(standalone)
    if (local.length) stdout.write('Still running · '+local.join(', ')+' · reopen Fleet here and use /ps to return or /stop to close.\n')
    const workers=[...terminals].filter(([key])=>!standalone(key)).map(([,screen])=>'@'+screen.task)
    if (workers.length) stdout.write((workers.some(k=>k.startsWith('@fork:'))?'Run terminal':'Worker terminal')+' · '+workers.join(', ')+' · fleet --resume '+data.fleet+' then /ps to return or /stop to close.\n')
    if (data.pr) stdout.write(prLink(data.pr)+'\n')
  }
  function detachWorkers() {
    for (const [key,screen] of terminals) if (!standalone(key)) {
      screen.detach()
      terminals.delete(key)
    }
  }
  function quit() {process.exit()}
  process.once("exit",restore)
  stdin.once('end',quit)
  for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal,quit)
  let attaching=false
  function attachSession(row:Fields) {
    if (attaching) return
    const {mode,attempt}=attachMode(read(dir),row.task)
    if (attempt!==(row.dispatchId??row.attempt??null)) throw Error('Assignment changed. Reopen the conversation.')
    if (mode==='reconnect') {
      const address=workerPane(row)
      if (!address) throw Error('Session already attached elsewhere')
      openChat(index)
      return enterTerminal(undefined,address)
    }
    if (mode==='observe' || row.task==='leader' && liveLeader?.stream.streaming) {
      openChat(index)
      notice='Observing '+row.task+' · task still running'
      return
    }
    void resumeSession(row)
  }
  async function resumeSession(row:Fields) {
    if (terminals.size) {notice='Exit embedded terminals before a full-screen attach';draw();return}
    attaching=true
    clearTimeout(timer)
    if (row.task==='leader') await liveLeader?.release()
    tui.stop({preserveScreen:true})
    try {
      notice='Returned from '+attach(dir,row.task,row.attempt??null)
    } catch(e) {
      if (!(e instanceof Error)) throw e
      notice=clean(e)
    }
    attaching=false
    tui.start()
    if (row.task==='leader') bindLive()
    scheduleRefresh()
    refresh()
    // pi-tui 1.11 never draws again if a frame was waiting when it stopped. A forced frame clears that.
    tui.requestRender(true)
  }
  function startNewRun(goal:string,agent:Route|undefined,fresh=false,images?:DraftImage[]) {
    const opts=fresh?{...options,fleet:undefined,publish:undefined,key:undefined}:{...options,fleet:undefined}
    const draft=!dir && !fresh?conversations.get(chat):undefined
    return openRun(bootstrap(repo,{...opts,multiline:true},goal,agent,undefined,images),draft)
  }
  /** Put another Run on screen, on its leader's conversation. */
  function openRun(next:string,draft?:Conversation) {
    detachWorkers()
    menu=undefined
    later.clear()
    side.reset()
    for (const talk of conversations.values()) if (talk!==draft) talk.shell.stop(true)
    conversations.clear()
    positions.clear()
    folded=false
    dir=next
    snapshot=read(dir)
    data=view(dir,undefined,snapshot)
    index=0
    chat=channel(data.tasks[0])
    if (draft) conversations.set(chat,draft)
    present(true)
    bindLive()
    scheduleRefresh()
    return refresh()
  }
  function terminalMenu(stop:boolean) {
    // Bind each choice to the original process. A terminal can exit while the picker is open.
    const targets=[...terminals].map(([key,screen])=>({
      label:'@'+screen.task,description:key.startsWith('@fork:')?'Isolated fork':key.startsWith('@')?'Native CLI':'Worker terminal',
      select() {
        if (terminals.get(key)!==screen) throw Error('Terminal already closed')
        if (stop) return screen.stop()
        if (!key.startsWith('@')) {
          const next=data.tasks.findIndex(row=>channel(row)===key)
          if (next>=0) openChat(next)
        }
        native=key
      }
    }))
    for (const row of data.tasks) {
      if (terminals.has(channel(row))) continue
      const address=workerPane(row)
      if (address) targets.push({label:'@'+row.task,description:'Worker terminal · reconnect',select() {
        const next=data.tasks.findIndex(t=>channel(t)===channel(row))
        if (next<0) throw Error('Worker changed. Reopen the conversation.')
        if (stop) {
          // Close the original terminal without leaving the current conversation.
          const screen=connectTerminal(workerTarget(row),chatWidth(),Math.max(1,rowCount()-1),
            message=>{notice=clean(message);refresh()},()=>{},address)
          return screen.stop()
        }
        openChat(next)
        enterTerminal(undefined,address)
      }})
    }
    for (const [key,address] of otherPanes()) {
      targets.push({label:key,description:key.startsWith('@fork:')?'Isolated fork · reconnect':'Native CLI · reconnect',select() {
        enterTerminal(key.slice(1),address)
        if (stop) {native='';terminals.get(key)?.stop()}
      }})
    }
    for (const {key,talk,task} of runningShells()) {
      const entry=talk.shell.history.at(-1)!
      targets.push({label:'! @'+task,description:clean(entry.body.slice(1).trim()),select() {
        const next=data.tasks.findIndex(row=>channel(row)===key)
        if (next<0 || !talk.shell.running || talk.shell.history.at(-1)!==entry) throw Error('Command already finished')
        if (stop) return talk.shell.stop()
        openChat(next)
        talk.scroll.scrollToEnd()
      }})
    }
    if (!targets.length) {notice='No background terminals';return}
    const items=targets.map(({label,description},i)=>({value:String(i),label,description}))
    if (stop) items.unshift({value:'cancel',label:'Cancel',description:'Keep all terminals running'})
    menu={id:stop?'stop':'ps',title:stop?'Close a background terminal':'Background terminals',items,
      hint:stop?'↑↓ select · Enter close selected · Esc cancel':'↑↓ select · Enter view · Esc cancel',
      pick:guard((value:string)=>{
        menu=undefined
        if (value!=='cancel') targets[Number(value)].select()
      })}
  }
  function show(choice:Choice) {
    menu={...choice,pick:guard((value:string)=>{menu=undefined;choice.pick(value)})}
  }
  function participant(task:string):Route|undefined {
    return task==='leader'?snapshot.leader?.agent:task==='review'?snapshot.reviewer:snapshot.tasks.find(t=>t.id===task)?.agent
  }
  let inputSequence=0
  function signIn(action:'login'|'logout',tool:Tool,provider:string) {
    const pending=data.tasks.filter(t=>t.failure==='login_required' && t.tool===tool &&
      (!provider || participant(t.task)?.provider===provider) && t.task!=='review' && !t.budgetExhausted &&
      t.attempt && t.session && t.resumable && !t.stale && !t.interactive)
    const original=dir, conversation=chat, request=inputSequence
    const current=()=>request===inputSequence && dir===original && !menu && chat===conversation && chat && !native
    const complete=guard((state:AuthState)=>{
      if (!current()) return
      notice=tool+' · '+state
      if (action!=='login' || !pending.length || !['Signed in','Ready'].includes(state)) return
      show({id:'signed-in',title:'Confirm the same account before resuming',hint:'Enter select · Esc leave paused',
        detail:'Fleet cannot verify account identity. Only continue if the original account is active.',
        items:[{label:'Leave paused',value:''},...pending.map(t=>({label:'Resume '+t.task,value:t.task,description:tool+' · '+t.session}))],
        pick:name=>{
          const target=pending.find(t=>t.task===name)
          if (!target) return
          const pid=background(original,'resume',name,'--attempt',target.attempt,'--session',target.session)
          if (!pid) throw Error('Cannot start resume')
          resuming={dir:original,task:name,attempt:target.attempt,session:target.session,pid}
          notice='Resume requested · '+name
        }})
    })
    function handOff() {
      attaching=true
      clearTimeout(timer)
      tui.stop({preserveScreen:true})
      let ok=false
      try {ok=authenticate(repo,tool,action,provider)}
      finally {
        attaching=false
        tui.start()
        tui.requestRender(true)
        scheduleRefresh()
      }
      if (!ok) {notice=tool+' · '+action+' cancelled or failed';return}
      notice=tool+' · checking credentials…'
      void authStatus(repo,tool,provider).then(complete)
    }
    if (action==='logout') return handOff()
    // Reuse an existing login, including one completed outside Fleet. Any input cancels the pending handoff.
    notice=tool+' · checking credentials…'
    void authStatus(repo,tool,provider).then(guard(state=>{
      if (!current()) return
      if (state==='Signed in') complete(state)
      else handOff()
    }))
  }
  function pickModel(tool?:string) {
    modelPicker(repo,options,participant('leader'),!!dir,show,agent=>{
      checkDrafts()
      resetComposer(agent)
    },draw,tool)
  }
  function switchAgent() {
    const status=statuses(repo,draw)
    const items=data.tasks.map((t,i)=>({value:'chat:'+t.task,label:t.task+' · '+t.tool,
      get description(){return (i===index?'Current chat':nextLabel(t.state))+' · '+status(t.tool,participant(t.task)?.provider)}}))
    // Existing runs stay pinned to their leader. A different CLI starts with an empty prompt.
    const routes=new Map<string,Route>()
    for (const c of localTools()) {
      if (c.tool===data.tasks[0]?.tool) continue
      if (c.requiresModel || options.model || options.provider ||
        options.transport && !c.transports.includes(options.transport) ||
        options.effort && !c.effort) {
        items.push({value:'model:'+c.tool,label:c.tool,get description(){return '/model · '+status(c.tool)}})
        continue
      }
      const key='new:'+c.tool
      routes.set(key,choose(repo,{...options,agent:c.tool}))
      items.push({value:key,label:c.tool,get description(){return 'New chat · '+c.vendor+' · '+status(c.tool)}})
    }
    menu={id:'agents',title:'Switch agent',items,current:items[index]?.value,search:'Search agents',hint:'↑↓ select · Enter open · Esc cancel',
      pick:guard((value:string)=>{
        menu=undefined
        if (value.startsWith('model:')) return pickModel(value.slice(6))
        const agent=routes.get(value)
        if (agent) {
          checkDrafts()
          resetComposer(agent)
        } else {
          const next=data.tasks.findIndex(t=>'chat:'+t.task===value)
          if (next<0) throw Error('Agent no longer available')
          selectAgent(next)
        }
      })}
  }
  function checkDrafts() {
    if ([...conversations.values()].some(c=>c.editor.getText())) throw Error('Send or clear drafts before starting a new chat')
  }
  function resetComposer(agent?:Route) {
    detachWorkers()
    liveLeader?.detach()
    liveLeader=undefined
    side.reset()
    for (const talk of conversations.values()) talk.shell.stop(true)
    conversations.clear()
    positions.clear()
    folded=false
    dir=''
    present()
    options={...options,publish:undefined,key:undefined}
    draftAgent=agent??choose(repo,options,true)
    snapshot=emptyRun(draftAgent)
    data=emptyView(draftAgent)
    index=0
    chat=channel(data.tasks[0])
    scheduleRefresh()
    draw()
  }
  function submit(text:string) {
    // The editor clears itself first. Put the text back when it could not be sent.
    try {
      const images=thisChat().editor.attachments(text)
      if (images.length && /^[!/]/.test(text)) throw Error('Send images in a chat message, not a command')
      if (text.startsWith('!')) {
        const talk=thisChat()
        talk.shell.run(text,repo,()=>{
          if (attaching) return
          if (conversations.get(chat)!==talk) {if (!talk.shell.running) draw();return}
          renderedRow=undefined
          draw()
        })
        renderedRow=undefined
        talk.scroll.scrollToEnd()
      } else if (text) sendChat(text,images)
      if (text && chat && !recipient.test(text) && !/^\/(?:rename|login|logout)(?:\s|$)/i.test(text)) thisChat().editor.addToHistory(text)
    } catch(e) {
      if (!(e instanceof Error)) throw e
      thisChat().editor.setText(text)
      notice=clean(e)
    }
    draw()
  }
  /** Run a line that is a command, wherever it was typed. Anything else is for whoever the line was typed to. */
  function command(text:string):boolean {
    const row=data.tasks[index]
    const slash=text.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i)
    const name=slash?.[1].toLowerCase()??'', arg=(slash?.[2]??'').trim()
    if (name==='login' || name==='logout') {
      const routes=data.tasks.flatMap(t=>participant(t.task)??[])
      authPicker(repo,name,arg,routes,show,draw,(tool,provider)=>signIn(name,tool,provider))
      return true
    }
    if (name==='usage' || name==='doctor' || name==='model') {
      if (arg) throw Error('Use /'+name+' without arguments')
      if (name==='model') pickModel()
      else diagnostics(repo,data.tasks,name==='usage',show,draw)
      return true
    }
    if (name==='ps' || name==='stop') {
      if (arg) throw Error('Use /'+name+' without arguments to select a terminal')
      terminalMenu(name==='stop')
      return true
    }
    if (name==='rename') {
      if (!dir) throw Error('Start or resume a thread before renaming it')
      const save=(value:string)=>{
        snapshot.title=renameRun(dir,value)
        menu=undefined
        notice='Renamed thread to '+snapshot.title
      }
      if (arg) save(arg)
      else menu={id:'rename',title:'Rename thread',items:[],hint:'Enter save · Esc cancel',
        initial:clean(snapshot.title??snapshot.leader?.goal??snapshot.tasks[0]?.goal??data.fleet).trim(),
        pick:guard(save)}
      return true
    }
    if (name==='fork') {
      if (!dir) throw Error('Open a saved conversation before forking')
      const target=arg?arg.replace(/^@/,''):row.task
      if (target===row.task && changed()) throw Error('Worker changed. Reopen the conversation.')
      const fork=newFork(read(dir),target,data.tasks.find(t=>t.task===target)?.attempt)
      enterTerminal(fork.name,undefined,fork.attempt)
      return true
    }
    if (name==='new') {
      if (arg) startNewRun(arg,choose(repo,options),true)
      else resetComposer()
      return true
    }
    if (name==='notify') {
      // Saving a channel sends a test, which can take a few seconds. The result replaces this line.
      notice='Notifications: working…'
      void configure(arg?arg.split(/\s+/):[]).then(text=>{notice=text},e=>{notice=clean(e)}).finally(()=>draw())
      return true
    }
    if (arg) return false
    const run:Record<string,()=>void>={
      quit,exit:quit,q:quit,team:leaveChat,agents:switchAgent,sidebar:toggleSidebar,
      decide() {
        if (!decisions().length) throw Error('No pending decisions')
        later.clear()
        refresh()
      },
      resume() {
        const {home,list}=location(repo)
        const runs=summaries(home,list).filter(r=>r.state!=='unavailable' && (!dir || r.fleet!==data.fleet))
        if (!runs.length) throw Error('No other runs in this repository')
        menu={id:'resume',title:'Open a run',search:'Search runs',hint:'↑↓ choose · Enter open · Esc cancel',
          items:runs.map(r=>({value:r.fleet,label:clean(r.title??r.objective??r.fleet),
            description:[nextLabel(r.state),r.tasks?r.done+'/'+r.tasks+' done':'',r.fleet,r.title && r.objective?clean(r.objective):''].filter(Boolean).join(' · ')})),
          pick:guard((name:string)=>openRun(location(repo,name).dir!))}
        draw()
      },
      help() {
        // A page opened from a conversation closes back into it.
        page=['Commands',...slashCommands.map(c=>('/'+c.name).padEnd(12)+c.description+(c.argumentHint?' · '+c.argumentHint:'')),'',...chatHelp,'',...teamHelp].join('\n')
        resume=index
        chat=''
        refresh()
      },
      attach() {
        if (!dir) throw Error('No active session to attach yet')
        attachSession(row)
      }}
    if (!Object.hasOwn(run,name)) return false
    run[name]()
    return true
  }
  const recipient=/^@([a-z0-9-]+)(?:\s+([\s\S]*))?$/i
  function sendChat(text:string,images:DraftImage[]) {
    if (command(text)) return
    if (needsLogin() && !recipient.test(text)) throw Error('Sign in locally · /login '+data.tasks[index].tool)
    if (text.trim()==='@') throw Error('Type @ followed by an agent name')
    const address=recipient.exec(text)
    const name=address?.[1].toLowerCase(), body=address?(address[2]??''):text
    let target=name?data.tasks.findIndex(t=>t.task===name):index
    // Explicit team IDs always win. Never deliver a task by typing into a PTY.
    if (name && target<0) {
      const cli=localTools().find(c=>c.tool===name)
      if (!cli) {
        if (installed.some(c=>c.tool===name)) throw Error('@'+name+' is outside the allowed vendors')
        throw Error('Unknown agent @'+name+' · type @ for available agents')
      }
      if (!body.trim()) return enterTerminal(name)
      if (snapshot.leader?.agent?.tool===name) target=0
      else {
        checkDrafts()
        if (options.model || options.provider) throw Error('Start fleet --agent '+name+' with compatible model settings')
        if (cli.requiresModel) throw Error('Start fleet --agent '+name+' with explicit model settings')
        return startNewRun(body,choose(repo,{...options,agent:name}),!!dir,images)
      }
    }
    const row=data.tasks[target]
    if (address && !body.trim()) return selectAgent(target)
    if (!dir && !draftAgent) throw Error('Choose a leader with /model · /doctor checks installed agents')
    if (!dir) return startNewRun(body,draftAgent,false,images)
    if (address && readOnly(row)) throw Error('@'+row.task+' is read only · ask the leader about this task')
    const worker=address && snapshot.tasks.find(t=>t.id===row.task)
    let delivery='queued'
    if (row.task==='leader') chatSendLeader(dir,body,{transferId:row.transferId??null,images})
    else if (worker) delivery=directWorker(dir,worker,body,options.timeout??900,images)
    else send(dir,row.task,body,{expected:row.attempt??null,multiline:true,images})
    absent=undefined
    if (address) {
      conversations.get(channel(row))?.editor.addToHistory(body)
      notice='@'+row.task+' · '+delivery
    }
    if (target===index) thisChat().scroll.scrollToEnd()
    if (row.task==='leader') nudge()
    scheduleRefresh()
    refresh()
  }
  function leaveChat() {
    native=''
    if (!dir) throw Error('No team yet. Send a message to start.')
    chat=''
    refresh()
  }
  /** Whether the leader has a turn under way that a person can stop. One they already stopped is on its way out. */
  const leaderBusy=()=>!!dir && data.tasks[0]?.task==='leader' && !data.tasks[0].userStopped &&
    (!!liveLeader?.stream.streaming || data.tasks[0].state==='running')
  function canInterrupt():boolean {
    if (data.tasks[index].task!=='leader' || !leaderBusy() || changed() || reading || shortcutsOpen || chord) return false
    const talk=thisChat()
    return !quietFooter(talk) && !talk.editor.shellMode
  }
  /** Stop one participant's running attempt. Its session stays, so a message or a resume continues it. */
  function stop(row:Fields) {
    // A live turn may be answering before the Run records it as running. Then only the live session has anything to stop.
    const live=row.task==='leader' && row.state!=='running' && !!liveLeader?.stream.streaming
    const result=live?undefined:control(dir,row.task,{attempt:row.attempt},'stop')
    if (row.task==='leader') liveLeader?.interrupt()
    notice=row.task==='leader'?'Interrupted · send a message to continue':
      typeof result==='string'?result:result?.next??row.task+' stopped'
    refresh()
  }
  function answer(body:string) {
    const {to,gate,options:offered}=input!
    input=undefined
    if (!body.trim() || !gate) return
    // A number picks the option in that position, unless an option is that very text.
    const choices=offered??[], typed=body.trim()
    const chosen=!choices.includes(typed) && /^[1-9]$/.test(typed) && choices[Number(typed)-1] || body
    decide({id:gate,from:to!,question:'',options:choices},chosen)
  }
  // Keys that mean the same whatever part of a chat has the focus. Everything else belongs to the editor.
  function chatKey(raw:string):boolean {
    const talk=thisChat(), {scroll}=talk, k=parseKey(raw)
    if (reading) {
      if (k==='escape' || k==='ctrl+t' || k==='ctrl+c') reading=false
      else if (k==='up' || k==='down') scroll.scrollBy(k==='up'?-1:1)
      return true
    }
    if (shortcutsOpen) {
      shortcutsOpen=false
      if (raw==='?' || k==='escape') return true
    } else if (raw==='?' && !talk.asked && !talk.field.getText()) {shortcutsOpen=true;return true}
    if (k==='f2') {
      const target=quietFooter(talk)?undefined:footerTarget()
      if (target) focusSidebar(target.row,target.pending)
      return true
    }
    if (k==='ctrl+o' || k==='f4') {
      const row=data.tasks[index]
      const owner=row.task==='leader'?snapshot.leader:snapshot.tasks.find(t=>t.id===row.task)
      talk.toggleSteps(chatWidth(),working(row)?owner?.runs.at(-1)?.id:undefined)
      renderedRow=undefined
      return true
    }
    if (k==='ctrl+v' && !talk.asked && !locked() && !talk.editor.shellMode) {
      void talk.editor.paste().catch(error=>{if (activeChat===talk) notice=clean(error)}).finally(()=>draw())
      return true
    }
    if (k==='ctrl+r') {
      if (menu?.id==='history') talk.choices?.handleInput('\x1b[B')
      else if (!talk.asked && !locked()) searchPrompts(talk)
      return true
    }
    if (!talk.asked && talk.editor.shellMode) {
      if (k==='tab') return true
      if (k==='escape') {talk.editor.setText('');return true}
    }
    if (k==='ctrl+t' && !talk.asked) {reading=true;return true}
    if (!talk.choices && talk.field.isShowingAutocomplete()) return false
    if (k==='left' && !talk.input && !talk.asked && !talk.field.getText()) {
      focusSidebar(data.tasks[index])
      return true
    }
    if (talk.withdrawn && (k==='enter' || k==='escape')) {talk.dismiss();return true}
    // A choice on screen takes Escape to close it or set aside what is pending, and a digit to pick. Its list takes the rest.
    const open=choice()
    if (open && k==='escape' && (menu || !locked())) {
      if (menu) menu=undefined
      else {
        talk.setAside()
        for (const d of decisions()) later.add(d.id)
      }
      return true
    }
    if (open && thisChat().choices) {
      if (k==='tab' || k==='shift+tab') return true
      const picked=open.id!=='history' && !talk.filtering && /^[1-9]$/.test(raw)?open.items[Number(raw)-1]:undefined
      if (picked) {
        // A decision may have appeared between keystrokes. Only Enter commits it.
        if (!menu) talk.highlight(Number(raw)-1)
        else open.pick(picked.value)
        return true
      }
      if (k!=='escape') return false
    }
    // Escape stops or steps back, and never opens another screen: it interrupts the leader's turn, reopens a thread
    // whose participant changed, and returns from a worker to the leader.
    if (k==='escape') {
      const row=data.tasks[index], leader=data.tasks[0]?.task==='leader'
      if (changed()) openChat(index)
      else if (row.task==='leader') {if (canInterrupt()) stop(row)}
      else if (leader) openChat(0)
      else leaveChat()
      return true
    }
    if (k==='ctrl+d' && !talk.field.getText()) {quit();return true}
    if (k==='tab' && canQueue(talk)) {
      talk.editor.handleInput('\r')
      return true
    }
    if ((k==='alt+left' || k==='alt+right') && !talk.asked && !talk.field.getText()) {
      if (data.tasks.length<2) return true
      folded=false
      selectAgent((index+(k==='alt+right'?1:-1)+data.tasks.length)%data.tasks.length)
      return true
    }
    // Up and Down belong to the editor: they move through a draft and recall what was sent before.
    // With no editor on screen they scroll the thread, as PgUp and PgDn always do.
    if ((k==='up' || k==='down') && locked() && !talk.input) {
      scroll.scrollBy(k==='up'?-1:1)
      return true
    }
    return false
  }
  // Ctrl+C backs out one step at a time: the draft, then the leader's turn, then the dashboard on a second press.
  let leaving=false
  function cancel(again:boolean) {
    const field=chat?thisChat().field:undefined
    const talk=conversations.get(chat)
    if (talk?.shell.running && !talk.asked) talk.shell.stop()
    else if (field?.getText()) field.setText('')
    else if (chat && data.tasks[index].task==='leader' && !changed() && leaderBusy()) stop(data.tasks[index])
    else if (again) quit()
    else {
      leaving=true
      notice='Press Ctrl+C again to quit · agents keep working'
    }
  }
  tui.addInputListener(raw=>{
    if (isKeyRelease(raw) || tui.hasOverlay()) return
    if (attaching) return {consume:true}
    inputSequence++
    const again=leaving
    leaving=false
    notice=''
    const key=parseKey(raw)
    if (chat && !reading && (chord || key==='ctrl+x' || /^\x18[ajf]$/i.test(raw))) {
      const next=raw.replace(/^\x18/,'').toLowerCase()
      if (!chord && key==='ctrl+x') {chord=true;draw();return {consume:true}}
      chord=false
      if (next==='a') {
        if (side.focused) side.blur()
        else {
          shortcutsOpen=false
          menu=undefined
          const rows=sidebarRows()
          focusSidebar(rows[sidebarIndex(rows)])
        }
      } else if (next==='f') {
        side.blur()
        menu=undefined
        if (data.tasks[0].task==='leader') openChat(0)
        else if (native.startsWith('@')) native=''
        else leaveChat()
      } else if (next==='j' && !side.focused && !menu) {
        if (native) native=''
        else guard(enterTerminal)()
      } else if (key!=='escape') {
        const active=pane()
        if (active) active.input('\x18'+raw)
        else {draw();return}
      }
      draw()
      return {consume:true}
    }
    if (chat && side.focused) {
      guard(()=>{
        if (key==='t') {side.blur();leaveChat()}
        else if (key==='ctrl+c') side.blur()
        else {
          const rows=sidebarRows()
          side.key(raw==='?'?'?':key??'',rows,next=>{
            if (next<data.tasks.length) selectAgent(next)
            else {
              const key=rows[next].task
              enterTerminal(key.slice(1),availablePanes.get(key))
            }
          })
        }
      })()
      return {consume:true}
    }
    const screen=pane()
    if (screen) {screen.input(raw);return {consume:true}}
    if (!reading && key==='ctrl+c') {
      if (chat && menu) {menu=undefined;draw();return {consume:true}}
      guard(()=>cancel(again))()
      return {consume:true}
    }
    if (!chat) return
    let taken=true
    guard(()=>{taken=chatKey(raw)})()
    return taken?{consume:true}:undefined
  })
  function boardKey(k:string,ch:string) {
    const row=data.tasks[index]
    if (k==='q' || k==='ctrl+d') return quit()
    if (!confirm && !page && cmd==='tui' && k==='escape') return openChat(index)
    if (!confirm && !page && cmd==='tui' && k==='u' && !refreshing) {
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
    } else if (!confirm && !page && cmd==='tui' && k==='g') {
      if (!row.gate) throw Error('No decision pending')
      const choices:string[]=(snapshot.mail??[]).find(m=>m.id===row.gate)?.options??[]
      ask('Decide '+row.task+(choices.length?' ['+choices.slice(0,9).map((o,i)=>(i+1)+' '+o).join(' / ')+']':''),
        {to:row.task,gate:row.gate,options:choices})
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
      page=[...teamHelp,'',...chatHelp].join('\n')
    } else if (!confirm && !page && k==='i') {
      page=messages().reverse().join('\n')||'(no messages)'
    } else if (confirm) {
      const action = confirm
      confirm = ''
      if (k==='y' && row.attempt) {
        const target = [cli,action,row.task,'--repo',repo,'-f',data.fleet,'--attempt',row.attempt]
        if (action==='stop') {
          return stop(row)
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
      patch=false
      offset=0
      const from=resume
      resume=undefined
      return from===undefined?refresh():openChat(from)
    }
    else if (['down','j','up','k','pageDown','pageUp','home','end'].includes(k)) {
      const step=k==='pageDown'||k==='pageUp'?Math.max(1,shown-1):k==='home'||k==='end'?Infinity:1
      const delta = ['down','j','pageDown','end'].includes(k)?step:-step
      if (page) offset = Math.max(0,Math.min(Number.MAX_SAFE_INTEGER,offset+delta))  // draw() clamps to the page's end
      else if (!folded) index = Math.max(0,Math.min(data.tasks.length-1,index+delta))
    } else if (!page && k==='enter') {
      detailKey='detail:'+channel(row)+':'+(row.task==='review'?snapshot.audits.at(-1)?.id:row.attempt)
      offset=positions.get(detailKey)??0
      page=[...outcome(snapshot,row.task,data.head),format(row)].join('\n')
    }
    else if (!page && (k==='l'||k==='d')) {
      page = format((k==='l'?recent:diff)(dir,row.task)) || '(empty)'
      patch=k==='d'
    }
    else if (!page && cmd==='tui' && (k==='r'||k==='s')) {
      if (!row.attempt || row.tool==='native' || row.task==='review') notice = 'No managed CLI attempt. Use the native host for native tasks.'
      else if (k==='s' && (row.phase??row.state)!=='running' && !row.stale) notice='No running attempt'
      else if (k==='r' && (!row.resumable || row.gate)) notice='No stopped session to resume'
      else confirm = k==='r'?'resume':'stop'
    }
  }
  // The terminal says what its colours are after the first frame, and again when its theme changes. What was drawn
  // without them is drawn again.
  function retheme(colors:TerminalColors) {
    adopt(colors)
    for (const talk of conversations.values()) talk.restyle()
    draw()
  }
  const askColors=()=>void tui.queryTerminalColors({timeoutMs:1000,onLateReply:retheme}).then(retheme)
  tui.onTerminalColorSchemeChange(askColors)
  tui.setTerminalColorSchemeNotifications(true)
  tui.start()
  askColors()
  draw()
}
