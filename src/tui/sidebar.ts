import {truncateToWidth,visibleWidth} from '@earendil-works/pi-tui'
import type {Fields} from '../types.ts'
import {clean} from './format.ts'
import {mark,nextLabel} from './words.ts'
import {identityTitle,paint,selectedCommand,statusMark,subdued} from './theme.ts'

export const sideWidth=34
const width=sideWidth-3
const muted=(s:string)=>paint(s,'muted')
const strong=(s:string)=>paint(s,'strong')
const clip=(s:string,w=width)=>truncateToWidth(clean(s),w,'…')
const pad=(s:string)=>s+' '.repeat(Math.max(0,width-visibleWidth(s)))

// Keep the highlight separate from the open chat. Browsing must not mark messages read.
export class Sidebar {
  focused=false
  private cursor=''
  private first=0
  private pending=false
  private goals=false
  private help=false
  private list(rows:Fields[]) {return this.pending?rows.filter(t=>t.attention):rows}
  focus(row:Fields) {
    this.focused=true
    this.cursor=row.task
    this.pending=false
  }
  blur() {this.focused=this.pending=this.help=false}
  key(k:string,rows:Fields[],open:(index:number)=>void) {
    if (this.help) {this.help=false;return}
    if (k==='escape') {this.blur();return}
    if (k==='?') {this.help=true;return}
    if (k==='ctrl+g') {this.goals=!this.goals;return}
    if (k==='right' || k==='left' || k==='tab') {
      this.pending=k==='tab'?!this.pending:k==='right'
      this.cursor=this.list(rows)[0]?.task??''
      return
    }
    const list=this.list(rows)
    if (!list.length) return
    const at=list.findIndex(t=>t.task===this.cursor)
    if (k==='enter') {
      if (at>=0) {this.blur();open(rows.indexOf(list[at]))}
      return
    }
    const next=k==='home'?0:k==='end'?list.length-1:k==='up'?at-1:k==='down'?at+1:at
    this.cursor=list[Math.max(0,Math.min(next,list.length-1))].task
  }
  render(rows:Fields[],current:number,height:number,run:string,path:string,branch:string,unread:Map<string,string>,activity:(task:string)=>string|undefined) {
    const list=this.list(rows), focused=this.focused
    const active=focused?this.cursor:rows[current].task
    const index=list.findIndex(t=>t.task===active)
    const tab=(s:string,on:boolean)=>on?paint(' '+s+' ','selected'):muted(' '+s+' ')
    const lines=[
      (this.goals?muted:strong)('Command Center')+'  '+(this.goals?strong:muted)('Project')+(focused?muted('  ^G'):''),
      tab('All '+rows.length,!this.pending)+'  '+tab('Needs you '+rows.filter(t=>t.attention).length,this.pending)+muted('  ›'),
      muted('─'.repeat(width))]
    if (height>=12) lines.push('')
    const folder=visibleWidth(path)>width-5?'…/'+path.split('/').at(-1):path
    if (height>=9) lines.push(muted(clip(folder,width-5)+'  '+list.length))
    const room=Math.max(1,height-lines.length-1)
    const step=room>=4?2:1, count=Math.floor(room/step)
    this.first=Math.max(0,Math.min(Math.max(this.first,index-count+1),index,list.length-count))
    if (this.first>0 && !this.help) lines[lines.length-1]=muted('↑ '+this.first+' above')
    if (!list.length && !this.help) lines.push(muted('  Nothing needs you'))
    if (this.help) {
      lines.push(...['↑↓ move · Enter open','← All · → Needs you','^G names / goals','Home / End jump','t team · Esc back'].map(muted))
    } else for (const t of list.slice(this.first,this.first+count)) {
      const selected=t.task===active
      const dot=statusMark(mark(t.state,!!t.attention,unread.has(t.task)),selected && focused)
      const name=clip(this.goals && t.goal?t.goal:t.task,width-4)
      const prefix=(selected?'› ':'  ')+dot+' '
      const busy=t.state==='running' && t!==rows[current]?activity(t.task):undefined
      const state=t.interactive?'interactive':t.state==='running'?'working':nextLabel(t.state) || 'unknown'
      const model=t.model!=='?'?t.model:''
      const role=t.task==='leader'?'Leader':t.task==='review'?'Review':t.type==='verify'?'Verify':'Worker'
      const detail=busy || [state[0].toUpperCase()+state.slice(1),this.goals?t.task:t.tool,model||role].filter(Boolean).join(' · ')
      const second='    '+clip(detail,width-4)
      const shade=(s:string)=>focused?selectedCommand(pad(s),'',''):subdued(pad(s))
      lines.push(selected?shade(prefix+name):prefix+identityTitle(run,t.task,name))
      if (step===2) lines.push(selected?shade(second):muted(second))
      if (!this.goals && t.type && t.goal && room>=3*list.length) lines.push(muted('    '+clip(t.goal,width-4)))
    }
    const footer=this.help?strong('?')+' close':focused?strong('?')+muted(' help · ')+strong('esc')+muted(' back · ')+strong('↑↓')+muted(' move'):strong('^X A')+muted(' focus Command Center')
    const more=list.length-this.first-count
    if (more>0 && !this.help && lines.length<height-1) lines.push(muted('↓ '+more+' more'))
    return Array.from({length:height},(_,i)=>{
      const line=i===height-1?footer:lines[i]??''
      return pad(line)+muted(' │ ')
    })
  }
}
