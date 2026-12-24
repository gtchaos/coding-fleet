/** Security boundary: answer an agent's permission request without a human only for one
 *  shell-safe invocation of this Fleet's own CLI, from a closed list, for the leader.
 *  Anything else, and any doubt, goes to the human. Never selects a standing grant. */
import type {Fields} from '../types.ts'
import {commands} from '../tui/help.ts'
import {cli} from '../paths.ts'

// Excludes user authority (approve, resolve, allow, resume, stop, recover, --once), publication
// (pr create, open, fix) and anything that starts another leader or changes the installation.
// Leader only: its prompt carries the exact argv prefix. Workers call a bare `fleet` from PATH, which this cannot pin.
const allowed:Record<string,string[]|true>={status:true,list:true,history:true,logs:true,diff:true,discover:true,inbox:true,
  ack:true,reply:true,send:true,claim:true,dispatch:true,finish:true,cleanup:true,brief:true,bind:true,init:true,verify:true,
  audit:true,gate:true,handoff:true,repair:true,gates:['','create'],pr:['','checks']}
const inputKeys=['CommandLine','command_line','commandLine','command']

// Words only. Quotes may hold text but nothing a shell expands, and nothing joins two commands.
export function tokenize(line:string) {
  const tokens:string[]=[]
  let token:string|undefined, quote=''
  for (const ch of line) {
    if (ch==='\n' || ch==='\r' || ch==='\0') return
    if (quote) {
      if (ch===quote) quote=''
      else if (quote==='"' && /[$`\\!]/.test(ch)) return
      else token+=ch
    } else if (ch==='"' || ch==="'") {quote=ch;token??=''}
    else if (ch===' ' || ch==='\t') {if (token!==undefined) tokens.push(token);token=undefined}
    else if (/[\w@%+=:,./-]/.test(ch)) token=(token??'')+ch
    else return
  }
  if (quote) return
  if (token!==undefined) tokens.push(token)
  return tokens
}

export function ownCommand(request:Fields,fleet:string,root:string):string|undefined {
  const input=request?.toolCall?.rawInput
  if (!input || typeof input!=='object' || Array.isArray(input)) return
  const lines=inputKeys.filter(k=>input[k]!==undefined).map(k=>input[k])
  if (!lines.length || lines.some(x=>typeof x!=='string' || x!==lines[0])) return
  const tokens=tokenize(lines[0])
  if (!tokens || tokens[0]!==process.execPath || tokens[1]!==cli) return
  const words:string[]=[], flags:string[]=[]
  for (let i=2;i<tokens.length;i++) {
    const t=tokens[i]
    if (t==='-f' || t==='--run') {if (tokens[++i]!==fleet) return}
    else if (t==='--repo') {if (tokens[++i]!==root) return}
    else if (t.startsWith('--')) flags.push(t.slice(2).split('=')[0])
    else if (t.startsWith('-') && t.length>1 && !/^-\d/.test(t)) return
    else words.push(t)
  }
  const [name,second]=words, rule=Object.hasOwn(allowed,name)?allowed[name]:undefined
  if (!rule || !Object.hasOwn(commands,name)) return
  const spec=commands[name], sub=spec.children?(Object.hasOwn(spec.children,second??'')?second:''):undefined
  if (rule!==true && !rule.includes(sub??'')) return
  const known=new Set(['json',...(sub?spec.children![sub].flags:spec.flags)])
  if (flags.some(f=>f==='once' || !known.has(f))) return
  const once=(Array.isArray(request.options)?request.options:[]).filter((o:Fields)=>o?.kind==='allow_once' && typeof o.optionId==='string')
  return once.length===1?once[0].optionId:undefined
}
