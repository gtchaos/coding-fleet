import {Box,CombinedAutocompleteProvider,Container,Editor,fuzzyFilter,HStack,Input,Loader,Markdown,ScrollView,SelectList,Spacer,Text,TruncatedText,VStack,
  parseKey,truncateToWidth,visibleWidth,type Component,type MarkdownTheme,type SelectItem,type TUI} from '@earendil-works/pi-tui'
import {clean,prose} from './format.ts'
import {roles,surface,subdued,selectedCommand} from './theme.ts'
import {channels} from '../orchestration/channels.ts'

const plain=(text:string)=>text, {strong,muted,accent,warn}=roles
/** One line of a patch in the colours a terminal diff uses. */
export const tint=(line:string)=>line.startsWith('+')?roles.ok(line):line.startsWith('-')?roles.bad(line):line.startsWith('@@')?accent(line):line
const listTheme={selectedPrefix:accent,selectedText:accent,description:muted,scrollInfo:muted,noMatch:muted}
// Print link targets: agent text must not hide where a link goes.
const theme:MarkdownTheme={heading:strong,link:accent,linkUrl:muted,code:accent,codeBlock:plain,codeBlockBorder:muted,quote:muted,
  quoteBorder:muted,hr:muted,listBullet:accent,bold:strong,italic:roles.italic,strikethrough:roles.struck,underline:roles.underline,
  showLinkUrls:true,highlightCode:(code,lang)=>code.split('\n').map(lang==='diff'?tint:plain)}
/** Hang a mark in the margin of a component that is drawn two columns in, so its text wraps clear of the mark.
 *  Unchanged lines come back as the same array, which is how whatever holds this knows to keep its own. */
function marked(mark:string,inner:Component):Component {
  let from:readonly string[]|undefined, lines:string[]=[]
  return {invalidate:()=>inner.invalidate?.(),render(width) {
    const next=inner.render(width)
    if (next!==from) {
      lines=[...from=next]
      if (lines[0]?.startsWith('  ')) lines[0]=mark+' '+lines[0].slice(2)
    }
    return lines
  }}
}
/** Set a component on the shaded surface, across the whole width. */
function band(inner:Component):Component {
  const box=new Box(0,1,surface)
  box.addChild(inner)
  return box
}
const rule=(n:number)=>'─'.repeat(Math.max(0,n))
/** A rounded frame with a title set into its top edge. It holds what Fleet itself says, apart from the conversation. */
function framed(title:string,inner:Component):Component {
  return {invalidate:()=>inner.invalidate?.(),render(width) {
    const w=Math.min(width,80)-4
    if (w<12) return [muted(truncateToWidth(title,width,'')),...inner.render(width)]
    const name=truncateToWidth(title,w-2,'')
    return [muted('╭─ ')+strong(name)+muted(' '+rule(w-1-visibleWidth(name))+'╮'),
      ...inner.render(w).map(line=>muted('│')+' '+line+' '.repeat(Math.max(0,w-visibleWidth(line)))+' '+muted('│')),
      muted('╰'+rule(w+2)+'╯')]
  }}
}
// Each line is styled by itself, so wrapping one cannot carry its style into the next.
const faint=(text:string)=>prose(text).split('\n').map(muted).join('\n')
// Shell variables such as $HOME are not math.
const markdown=(text:string)=>new Markdown(text,2,0,theme,undefined,{renderLatex:false})
/** An agent's words: Markdown behind a bullet. */
const reply=(text:string)=>{
  const body=markdown(text)
  return {body,component:marked('●',body)}
}

export const slashCommands=[
  {name:'agents',description:'Switch agent or open a new chat'},
  {name:'new',description:'Start a new objective',argumentHint:'[goal]'},
  {name:'attach',description:'Open the native CLI session'},
  {name:'sidebar',description:'Pin or unpin the team sidebar'},
  {name:'team',description:'Tasks, logs, diffs and decisions'},
  {name:'decide',description:'Answer a decision you set aside'},
  {name:'resume',description:'Open another run in this repository'},
  {name:'notify',description:'Show or choose how Fleet notifies you',argumentHint:'['+Object.keys(channels).join('|')+'|events LIST|test]'},
  {name:'help',description:'Show commands'},
  {name:'quit',description:'Leave the dashboard'}]

/** A component whose lines are computed on every frame. */
export function panel(lines:(width:number)=>string[]):Component {
  return {invalidate() {},
    render:width=>lines(width).map(line=>visibleWidth(line)>width?truncateToWidth(line,width,''):line)}
}

/** A late block is a message nobody has read yet. It is shown below the live reply.
 *  A framed block is Fleet's own notice, with its head as the title. A quiet block records work done, and stays
 *  in the background. */
export interface Block {id:string,head:string,body:string,markdown?:boolean,mine?:boolean,late?:boolean,frame?:boolean,quiet?:boolean,foldableRun?:string,error?:boolean}
/** Something to settle, shown where the person types. With no items the answer is typed, in a field of its own:
 * a message being written and an answer being written never share a draft. */
export interface Choice {id:string,title:string,detail?:string,search?:string,current?:string,items:SelectItem[],hint:string,pick:(value:string)=>void}
export interface Parts {side:Component,sideWidth:number,splitAt:number,hint:Component,
  editable:()=>boolean,submit:(text:string)=>void}

// Like Pi's model selector, keep the search field focused while arrows move through matches.
class SearchPicker extends Input {
  readonly capturesViewportInput=true
  private choice:Choice
  private list:SelectList
  constructor(choice:Choice) {
    super({prompt:'  / ',placeholder:choice.search,placeholderStyle:muted})
    this.choice=choice
    this.list=this.matches('')
  }
  private matches(query:string) {
    const {items,current,pick}=this.choice
    const filtered=query?fuzzyFilter(items,query,item=>item.label+' '+(item.description??'')):items
    const rows=filtered.map((item,i)=>({...item,label:(query?'':(i+1)+'. ')+prose(item.label)}))
    const list=new SelectList(rows,7,{...listTheme,noMatch:()=>muted('  No matches')})
    if (!query && current) list.setSelectedIndex(Math.max(0,items.findIndex(item=>item.value===current)))
    list.onSelect=item=>pick(item.value)
    return list
  }
  override handleInput(raw:string) {
    const key=parseKey(raw)
    if (key && ['up','down','pageUp','pageDown','enter'].includes(key)) return this.list.handleInput(raw)
    const previous=this.getValue()
    super.handleInput(raw)
    if (previous!==this.getValue()) this.list=this.matches(this.getValue().trim())
  }
  override render(width:number) {return [...super.render(width),...this.list.render(width)]}
}

// Port the selection rules of openai/codex codex-rs/tui/src/bottom_pane/command_popup.rs
// (f8cc658d). A redraw never changes the highlighted command. Only editing the token does.
class CommandPopup {
  token=''
  items:typeof slashCommands=[]
  index=0
  update(text:string) {
    if (text===this.token) return
    this.token=text
    const filter=text.slice(1).toLowerCase()
    this.items=/^\/[a-z]*$/i.test(text)?slashCommands.filter(c=>c.name.startsWith(filter)):[]
    if (!this.items.length && /^\/[a-z]+$/i.test(text))
      this.items=fuzzyFilter(slashCommands,filter,c=>c.name)
    const exact=this.items.findIndex(c=>c.name===filter)
    this.index=exact>=0?exact:this.items[0]?.name==='quit'?-1:0
  }
  move(delta:number) {
    const n=this.items.length
    this.index=this.index<0?(delta>0?0:n-1):(this.index+n+delta)%n
  }
  render(width:number,limit:number) {
    const start=Math.max(0,Math.min(this.index-Math.floor(limit/2),this.items.length-limit))
    const column=width>=64?17:13
    return this.items.slice(start,start+limit).map((item,i)=>{
      const selected=i+start===this.index
      const label=truncateToWidth(((selected?'› ':'  ')+'/'+item.name).padEnd(column),width,'…')
      const remaining=Math.max(0,width-visibleWidth(label))
      const description=remaining?truncateToWidth(item.description,remaining,'…'):''
      return selected?selectedCommand(label,description,' '.repeat(remaining-visibleWidth(description))):label+muted(description)
    })
  }
}

// Draw inside pi-tui's padding so its IME cursor, wrapping and completion menu stay aligned.
class Composer extends Editor {
  placeholder='Ask Fleet anything'
  private commands=new CommandPopup()
  private commandOpen() {
    const text=this.getText()
    this.commands.update(text)
    return this.commands.items.length>0 && this.getCursor().col===text.length
  }
  override isShowingAutocomplete() {return this.commandOpen() || super.isShowingAutocomplete()}
  override handleInput(raw:string) {
    if (this.commandOpen()) {
      const k=parseKey(raw), menu=this.commands
      if (k==='escape') {menu.items=[];return}
      if (k==='up' || k==='down') {menu.move(k==='up'?-1:1);return}
      if (k==='enter' || k==='tab') {
        if (menu.index<0 && k==='enter') return
        this.setText('/'+menu.items[Math.max(0,menu.index)].name+' ')
        menu.update('')
        if (k==='tab') return
      }
    }
    super.handleInput(raw)
    this.commands.update(this.getText())
  }
  protected override renderTopBorder(width:number,hidden:number) {
    return hidden?super.renderTopBorder(width,hidden):' '.repeat(width)
  }
  protected override renderBottomBorder(width:number,hidden:number) {
    return hidden?super.renderBottomBorder(width,hidden):' '.repeat(width)
  }
  override render(width:number) {
    const lines=super.render(width)
    if (width>=5 && lines[1]?.startsWith('  ')) lines[1]=(this.focused?strong('❯ '):muted('› '))+lines[1].slice(2)
    // Leave pi-tui's real and simulated cursors in place. Only replace trailing padding.
    if (this.focused && !this.getText() && width>=12) {
      const hint=truncateToWidth(this.placeholder,width-4,'…')
      lines[1]=lines[1].slice(0,-(width-3))+muted(hint)+' '.repeat(width-3-visibleWidth(hint))
    }
    const shaded=lines.map(this.focused?surface:subdued)
    // Grow upward into the scroll area. Keep the input and IME cursor on the same row.
    if (this.commandOpen()) shaded.unshift(...this.commands.render(width,Math.min(8,Math.max(1,(process.stdout.rows??24)-8))))
    return shaded
  }
}

/** One thread with its own draft and reading position, which survive switching to another participant. */
export function conversation(tui:TUI,cwd:string,parts:Parts) {
  // As in Pi's interactive mode, queue previews and status have their own
  // space above the editor. Only conversation content belongs to ScrollView.
  const log=new Container(), live=new Container(), stream=new Container()
  const waiting=new Container()
  // A completed reply ends in a spacer. Use that row for the spinner while
  // streaming, and reserve the first reply line before the host connects.
  let working=false, awaitingReply=false
  const status=panel(width=>working?loader.render(width).slice(1,2):[])
  stream.addChild(log)
  stream.addChild({invalidate:()=>live.invalidate(),render(width) {
    const lines=live.render(width)
    if (awaitingReply && !lines.length) return working?['']:['','']
    return lines
  }})
  const scroll=new ScrollView(stream,{follow:'end',primary:true,scrollbar:'hidden'})
  const composer=()=>{
    const field=new Composer(tui,{borderColor:muted,selectList:listTheme},{paddingX:2})
    field.setAutocompleteMaxVisible(5)
    field.setAutocompleteProvider(new CombinedAutocompleteProvider([],cwd))
    return field
  }
  const editor=composer()
  // A choice waits where the person types: it takes the editor's place until it is settled or set aside.
  const asking=new Container(), heading=new Text('',0,0), hint=new Text('',2,0), edge=panel(w=>[warn(rule(w))])
  let asked:Choice|undefined, choices:SelectList|SearchPicker|undefined, answer:Composer|undefined, withdrawn=false
  // An answer set aside half written is kept with its question.
  const drafts=new Map<string,string>()
  editor.onSubmit=parts.submit
  const root=new HStack([
    {component:parts.side,basis:parts.sideWidth,shrink:0,visible:v=>v.width>=parts.splitAt},
    {component:new VStack([
      {component:scroll,basis:0,grow:1,minSize:1},
      {component:status,shrink:0},
      {component:waiting,shrink:0},
      {component:asking,shrink:0,visible:()=>!!asked},
      {component:editor,shrink:1,minSize:1,visible:()=>!asked && parts.editable()},
      {component:parts.hint,shrink:0}
    ]),basis:0,grow:1}
  ])
  // Keep a finished message's component, so a refresh neither parses nor wraps it again.
  let shown=new Map<string,{block:Block,box:Container}>()
  // A turn in progress: what has been said so far, then the steps under way, then one line that shows it is alive.
  const liveText=reply(''), liveSteps=new Text('',2,0), loader=new Loader(tui,accent,plain,'')
  loader.stop()
  const expanded=new Set<string>()
  return {root,editor,scroll,expanded,
    toggleSteps(width:number,active?:string) {
      // At the prompt target the newest turn. When reading back, target the first visible recap.
      let target=scroll.isFollowingEnd?active:undefined
      if (!target) {
        let y=0
        for (const {block,box} of shown.values()) {
          if (block.late) continue
          if (y>=scroll.scrollTop+scroll.viewportHeight) break
          y+=box.render(width).length
          if (y<=scroll.scrollTop || !block.foldableRun) continue
          target=block.foldableRun
          if (!scroll.isFollowingEnd) break
        }
      }
      target??=active
      if (target && !expanded.delete(target)) expanded.add(target)
    },
    /** The choice on screen. */
    get asked() {return asked},
    /** The list of choices, while one is shown. It takes the keyboard. */
    get choices() {return choices},
    get filtering() {return choices instanceof SearchPicker && !!choices.getValue()},
    /** What takes the keyboard in the editor's place: a list to pick from or the field an answer is typed in. */
    get input() {return choices??answer},
    /** The field being typed in. */
    get field() {return answer??editor},
    /** Whether the answer on screen has lost its question. It stays until the person dismisses it. */
    get withdrawn() {return withdrawn},
    dismiss() {answer?.setText('')},
    /** Put away what is being answered, so that asking for it again finds the answer as it was left. */
    setAside() {
      if (asked && answer && !withdrawn) drafts.set(asked.id,answer.getText())
      answer?.setText('')
    },
    ask(choice?:Choice) {
      if (choice?.id===asked?.id) return
      // An answer being typed is never swapped for something else under the person's hands. It says that nobody is
      // waiting for it any more, and stays until they dismiss it.
      if (answer?.getText()) {
        withdrawn=true
        heading.setText(warn('◆ ')+strong('This is no longer waiting for an answer'))
        hint.setText(muted('Nothing was sent · Enter or Esc to dismiss'))
        return
      }
      asked=choice
      choices=answer=undefined
      withdrawn=false
      asking.clear()
      if (!choice) return
      heading.setText(warn('◆ ')+strong(prose(choice.title)))
      hint.setText(muted(choice.hint))
      asking.addChild(edge)
      asking.addChild(heading)
      if (choice.detail) asking.addChild(new Text(prose(choice.detail),2,0))
      if (choice.items.length) {
        if (choice.search) choices=new SearchPicker(choice)
        else {
          choices=new SelectList(choice.items.map((item,i)=>({...item,label:(i+1)+'. '+prose(item.label)})),9,listTheme)
          choices.onSelect=item=>choice.pick(item.value)
        }
        asking.addChild(choices)
        asking.addChild(hint)
      } else {
        asking.addChild(hint)
        answer=composer()
        answer.placeholder='Type your answer'
        answer.setText(drafts.get(choice.id)??'')
        drafts.delete(choice.id)
        answer.onSubmit=text=>{if (text.trim()) choice.pick(text)}
        asking.addChild(answer)
      }
    },
    sync(blocks:Block[]) {
      const next=new Map<string,{block:Block,box:Container}>()
      const before=[...shown.keys()]
      let changed=blocks.length!==shown.size
      for (const [i,block] of blocks.entries()) {
        if (before[i]!==block.id) changed=true
        const old=shown.get(block.id)
        if (old && old.block.head===block.head && old.block.body===block.body && old.block.late===block.late && old.block.error===block.error && old.block.foldableRun===block.foldableRun) {next.set(block.id,old);continue}
        changed=true
        const box=new Container()
        if (block.late) {
          box.addChild(new TruncatedText(muted(block.head+' · ')+clean(block.body),2))
          next.set(block.id,{block,box})
          continue
        }
        const said=block.error?marked(roles.bad('■'),new Text(roles.bad(prose(block.body)),2,0)):
          block.markdown?reply(prose(block.body)).component:
          block.mine?band(marked(strong('❯'),new Text(prose(block.body),2,0))):
          block.quiet?new Text(faint(block.body),4,0):new Text(prose(block.body),0,0)
        if (block.frame) box.addChild(framed(prose(block.head),said))
        else {
          if (block.head) box.addChild(new Text(muted(prose(block.head)),0,0))
          box.addChild(said)
        }
        box.addChild(new Spacer(1))
        next.set(block.id,{block,box})
      }
      shown=next
      if (!changed) return
      awaitingReply=!!blocks.findLast(block=>!block.late)?.mine
      log.clear()
      waiting.clear()
      const pending=[]
      for (const {block,box} of next.values()) {
        if (block.late) pending.push(box)
        else log.addChild(box)
      }
      // Bound the preview even when a long paste or several follow-ups arrive.
      for (const box of pending.slice(-2)) waiting.addChild(box)
    },
    /** Draw everything again after the theme changed: a finished message keeps the colours it was drawn in. */
    restyle() {stream.invalidate()},
    /** Show a turn in progress: the reply so far, the steps under way, and one line that says what is happening now
     *  with whatever else is worth knowing after it. Nothing happening ends it. */
    setLive(now='',notes:string[]=[],steps:string[]=[],text='') {
      liveText.body.setText(prose(text))
      liveSteps.setText(steps.length?faint(steps.join('\n')):'')
      if (now) loader.setMessage(strong(prose(now))+muted(notes.length?' ('+notes.map(prose).join(' · ')+')':''))
      if (!!now===working) return
      working=!!now
      if (working) {
        live.addChild(liveText.component)
        live.addChild(liveSteps)
        loader.start()
      } else {
        loader.stop()
        live.clear()
      }
    }}
}
export type Conversation=ReturnType<typeof conversation>
