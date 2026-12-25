import {CombinedAutocompleteProvider,Container,Editor,HStack,Loader,Markdown,ScrollView,SelectList,Spacer,Text,VStack,
  truncateToWidth,visibleWidth,type Component,type MarkdownTheme,type TUI} from '@earendil-works/pi-tui'
import {prose} from './format.ts'
import {channels} from '../orchestration/channels.ts'

export const paint=(text:string,code:string|number)=>'NO_COLOR' in process.env ? text : '\x1b['+code+'m'+text+'\x1b[0m'
const style=(on:number,off:number)=>(text:string)=>'NO_COLOR' in process.env ? text : '\x1b['+on+'m'+text+'\x1b['+off+'m'
const plain=(text:string)=>text, bold=style(1,22), dim=style(2,22), cyan=style(36,39), yellow=style(33,39)
const green=style(32,39), red=style(31,39)
/** One line of a patch in the colours a terminal diff uses. */
export const tint=(line:string)=>line.startsWith('+')?green(line):line.startsWith('-')?red(line):line.startsWith('@@')?cyan(line):line
const listTheme={selectedPrefix:cyan,selectedText:cyan,description:dim,scrollInfo:dim,noMatch:dim}
// Print link targets: agent text must not hide where a link goes.
const theme:MarkdownTheme={heading:bold,link:cyan,linkUrl:dim,code:cyan,codeBlock:plain,codeBlockBorder:dim,quote:dim,
  quoteBorder:dim,hr:dim,listBullet:cyan,bold,italic:style(3,23),strikethrough:style(9,29),underline:style(4,24),showLinkUrls:true,
  highlightCode:(code,lang)=>code.split('\n').map(lang==='diff'?tint:plain)}
/** Hang a mark in the margin of a component that is drawn two columns in, so its text wraps clear of the mark. */
function marked(mark:string,inner:Component):Component {
  return {invalidate:()=>inner.invalidate?.(),render(width) {
    const lines=[...inner.render(width)]
    if (lines[0]?.startsWith('  ')) lines[0]=mark+' '+lines[0].slice(2)
    return lines
  }}
}
// Shell variables such as $HOME are not math.
const markdown=(text:string)=>new Markdown(text,2,0,theme,undefined,{renderLatex:false})
/** An agent's words: Markdown behind a bullet. */
const reply=(text:string)=>{
  const body=markdown(text)
  return {body,component:marked('●',body)}
}

export const slashCommands=[
  {name:'new',description:'Start a new objective',argumentHint:'[goal]'},
  {name:'attach',description:'Open the native CLI session'},
  {name:'team',description:'Tasks, logs, diffs and decisions'},
  {name:'decide',description:'Answer a decision you set aside'},
  {name:'notify',description:'Show or choose how Fleet notifies you',argumentHint:'['+Object.keys(channels).join('|')+'|events LIST|test]'},
  {name:'help',description:'Show commands'},
  {name:'quit',description:'Leave the dashboard'}]

/** A component whose lines are computed on every frame. */
export function panel(lines:(width:number)=>string[]):Component {
  return {invalidate() {},
    render:width=>lines(width).map(line=>visibleWidth(line)>width?truncateToWidth(line,width,''):line)}
}

/** A late block is a message nobody has read yet. It is shown below the live reply. */
export interface Block {id:string,head:string,body:string,markdown?:boolean,mine?:boolean,late?:boolean}
/** Something only a person can settle. With options it is a choice. Without, the answer is typed. */
export interface Decision {id:string,from:string,question:string,options:string[]}
export interface Parts {title:Component,side:Component,sideWidth:number,splitAt:number,hint:Component,
  editable:()=>boolean,submit:(text:string)=>void,decide:(decision:Decision,answer:string)=>void}

// Draw inside pi-tui's padding so its IME cursor, wrapping and completion menu stay aligned.
class Composer extends Editor {
  override render(width:number) {
    const lines=super.render(width)
    if (width>=5 && lines[1]?.startsWith('  ')) lines[1]=bold('❯ ')+lines[1].slice(2)
    return lines
  }
}

/** One thread with its own draft and reading position, which survive switching to another participant. */
export function conversation(tui:TUI,cwd:string,parts:Parts) {
  const log=new Container(), live=new Container(), waiting=new Container(), stream=new Container()
  for (const part of [log,live,waiting]) stream.addChild(part)
  const scroll=new ScrollView(stream,{follow:'end',primary:true,scrollbar:'hidden'})
  const editor=new Composer(tui,{borderColor:dim,selectList:listTheme},{paddingX:2})
  // A decision waits where the person types: its choices take the editor's place until one is picked or it is set aside.
  const asking=new Container()
  let asked:Decision|undefined, choices:SelectList|undefined
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider(slashCommands,cwd))
  editor.onSubmit=parts.submit
  const root=new VStack([
    {component:parts.title,shrink:0},
    {component:new HStack([
      {component:parts.side,basis:parts.sideWidth,shrink:0,visible:v=>v.width>=parts.splitAt},
      {component:new VStack([
        {component:scroll,basis:0,grow:1,minSize:1},
        {component:asking,shrink:0,visible:()=>!!asked},
        {component:editor,shrink:1,minSize:1,visible:()=>asked?!choices:parts.editable()},
        {component:parts.hint,shrink:0}
      ]),basis:0,grow:1}
    ]),basis:0,grow:1,minSize:1}])
  // Keep a finished message's component, so a refresh neither parses nor wraps it again.
  let shown=new Map<string,{block:Block,box:Container}>()
  // A turn in progress: what has been said so far, then the steps under way, then one line that shows it is alive.
  const liveText=reply(''), liveSteps=new Text('',2,0), loader=new Loader(tui,cyan,dim,'')
  loader.stop()
  let working=false
  live.addChild(liveText.component)
  return {root,editor,scroll,
    /** The list of choices, while one is shown. It takes the keyboard. */
    get choices() {return choices},
    ask(decision?:Decision) {
      if (decision?.id===asked?.id) return
      asked=decision
      choices=undefined
      asking.clear()
      if (!decision) return
      asking.addChild(new Text(yellow('◆ ')+bold(prose(decision.from)+' needs your decision'),0,0))
      asking.addChild(new Text(prose(decision.question),2,0))
      if (decision.options.length) {
        choices=new SelectList(decision.options.map((option,i)=>({value:option,label:(i+1)+'. '+prose(option)})),9,listTheme)
        choices.onSelect=item=>parts.decide(decision,item.value)
        asking.addChild(choices)
      }
      asking.addChild(new Text(dim(decision.options.length?'↑↓ choose · Enter confirm · Esc later':'Type your answer · Enter sends it · Esc later'),2,0))
    },
    sync(blocks:Block[]) {
      const next=new Map<string,{block:Block,box:Container}>()
      const before=[...shown.keys()]
      let changed=blocks.length!==shown.size
      for (const [i,block] of blocks.entries()) {
        if (before[i]!==block.id) changed=true
        const old=shown.get(block.id)
        if (old && old.block.head===block.head && old.block.body===block.body && old.block.late===block.late) {next.set(block.id,old);continue}
        changed=true
        const box=new Container()
        if (block.head) box.addChild(new Text(dim(prose(block.head)),0,0))
        box.addChild(block.markdown?reply(prose(block.body)).component:
          block.mine?marked(bold('❯'),new Text(prose(block.body),2,0)):new Text(prose(block.body),0,0))
        box.addChild(new Spacer(1))
        next.set(block.id,{block,box})
      }
      shown=next
      if (!changed) return
      log.clear()
      waiting.clear()
      for (const {block,box} of next.values()) (block.late?waiting:log).addChild(box)
    },
    /** Show a turn in progress: its status line, the steps under way and the reply so far. No status ends it. */
    setLive([status,...steps]:string[],text='') {
      liveText.body.setText(prose(text))
      liveSteps.setText(steps.map(line=>dim(prose(line))).join('\n'))
      if (status) loader.setMessage(prose(status))
      if (!!status===working) return
      working=!!status
      if (working) {
        live.addChild(liveSteps)
        live.addChild(loader)
        // Keep the turn apart from a message waiting below it.
        live.addChild(new Spacer(1))
        loader.start()
      } else {
        loader.stop()
        live.clear()
        live.addChild(liveText.component)
      }
    }}
}
export type Conversation=ReturnType<typeof conversation>
