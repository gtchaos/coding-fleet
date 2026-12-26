// External JSON and optional provider-specific fields are validated at their use sites.
export type Fields = Record<string, any>
export type Checks = Record<string,string[]>
export type Tool = keyof typeof import('./agents/adapters.ts').adapters
export interface Route {
  tool: Tool|'native'
  provider: string
  vendor: string
  binary?: string
  model?: string
  effort?: string
  transport?: 'acp'|'cli'
}
export type Installed = Route & {binary:string}
export interface AcpOptions { old?:string; model?:string; effort?:string; probe?:boolean; catalog?:boolean; env?:Record<string,string> }
export interface AgentEvent {
  sid?:string
  ok?:boolean
  usage?:Fields
  actual?:string
  answer?:string
  delta?:string
  error?:unknown
}
export type AuthState='Signed in'|'Signed out'|'Ready'|'Not ready'|'Unknown'
export interface Adapter {
  auth?:{
    provider?:boolean
    supported?:(binary:string,cwd:string)=>boolean
    check:(provider:string)=>string[]
    parse:(code:number,output:string)=>AuthState
    args:(action:'login'|'logout',provider:string)=>string[]
  }
  openLive?:import('./agents/stream.ts').OpenLive
  vendor?:string
  resume:string
  // Interactive CLI capabilities are distinct from managed (including ACP) resume.
  session?:{
    attach:string
    autoOpen?:boolean
    idPattern?:RegExp
    aliases?:string[]
    fork?:(id:string)=>string[]
    nativeWorktree?:boolean
    storage?:(home:string)=>string
    active?:(binary:string,root:string,id:string)=>boolean
  }
  effort?:boolean
  assign?:boolean
  modelHint?:RegExp
  modelPattern?:RegExp
  catalog?:string[]
  modelHints?:(binary:string,cwd:string)=>{provider:string,model:string,efforts?:string[]}[]
  terminal?:boolean
  acp?:string[]
  // Use ACP unless a route asks for the CLI.
  acpDefault?:boolean
  // Executable name when it differs from the tool ID.
  command?:string
  env?:Record<string,string>
  // Omitted by agents that Fleet drives over ACP alone.
  launch?(agent:Installed & {folder?:boolean},old:string|undefined,session:string|null,review:boolean,auto?:boolean):string[]
  event?(e:Fields):AgentEvent|undefined
  // A reply chunk that is the agent's own failure notice, not model prose.
  notice?(text:string):unknown
}
export type Phase = 'pending'|'claimed'|'dispatching'|'dispatch_failed'|'native'|'running'|'interrupted'|
  'failed'|'timed_out'|'no_output'|'inspection_required'|'modified'|'mismatch'|'passed'|'verification_failed'|'done'
export interface Run extends Fields {
  id:string
  state?:Phase
  agent?:Route
  session?:string|null
  requested?:string|null
  evidence?:'unknown'|'requested'|'observed'|'confirmed'|'unverified'|'mismatch'|'host'|'ephemeral'
  failure?:'login_required'|'quota_exhausted'
  unexpectedModel?:string
  incomplete?:boolean
  success?:boolean
  tokens?:number
}
export interface Task extends Fields {
  id:string
  agent:Route
  type:'implement'|'verify'
  goal:string
  state:Phase
  paths:string[]
  after:string[]
  contracts:string[]
  skills?:string[]
  runs:Run[]
}
export interface ImageFile {index:number,path:string,mimeType:string}
export interface Message extends Fields {
  images?:ImageFile[]
  id:string
  attempt?:string
  required?:boolean
  approval?:boolean
  duplicate?:boolean
  from:string
  to:string
  kind:string
  status:'cancelled'|'queued'|'claimed'|'unconfirmed'|'uncertain'|'processed'
  body:string
  turn?:string
  ack?:{by:string,at:string}
}
export interface Audit extends Fields {
  id:string
  commit:string
  state:'running'|'pass'|'fail'|'superseded'|'review_required'
  checks:Fields[]
  run?:Run
}
export interface Fleet extends Fields {
  name:string
  title?:string
  root:string
  base:string
  limit:number
  tasks:Task[]
  routes:Route[]
  reviewer:Route
  checks:Checks
  audits:Audit[]
  mail:Message[]
}
