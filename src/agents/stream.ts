import type {Fields,ImageFile,Installed} from '../types.ts'

/** What tells Fleet that a command comes from an agent's turn, and from which one. */
export const turnEnv=['FLEET_ROLE','FLEET_TURN','FLEET_NAME'] as const

export type LiveOptions={old?:string,auto:boolean,token:string,signal?:AbortSignal}
export type OpenLive=(agent:Installed,cwd:string,env:NodeJS.ProcessEnv,opts:LiveOptions)=>Promise<LiveSession>

export interface LiveHooks {
  onSession?: (sid:string)=>void
  onProgress?: (text:string)=>void
  onDelta?: (text:string)=>void
  onTool?: (label:string,id?:string)=>void
  onPhase?: (phase:string)=>void
  onLog?: (event:Fields)=>void
}

export interface LiveTurnResult {
  ok:boolean
  session?:string
  answer:string
  tokens?:number
  error?:string
  failure?:'login_required'|'quota_exhausted'
}

export interface LiveSession {
  readonly tool:string
  readonly token:string
  readonly sessionId?:string
  readonly requestedId?:string
  readonly pid?:number
  readonly closed:boolean
  turn(prompt:string,hooks:LiveHooks,timeoutMs:number,images?:ImageFile[]):Promise<LiveTurnResult>
  interrupt():void
  close():void
}

export function classifyFailure(detail:string):'login_required'|'quota_exhausted'|undefined {
  if (/\b(?:unauthenticated|authentication_error|(?:login|session|token|credentials?)[ _-](?:has |have )?expired|invalid_grant|please (?:log|sign) in again|authentication required)\b/i.test(detail))
    return 'login_required'
  if (/\b(?:quota[ _-](?:has been |is )?(?:exhausted|exceeded|depleted)|insufficient[ _-]quota|out of quota|exhausted (?:your |the )?(?:model )?quota|resource_exhausted)\b/i.test(detail))
    return 'quota_exhausted'
}

export function extractTokens(usage:Fields|undefined) {
  if (!usage || typeof usage!=='object') return undefined
  const input=usage.input_tokens??usage.inputTokens??usage.input
  const output=usage.output_tokens??usage.outputTokens??usage.output
  const count=usage.totalTokens??usage.total_tokens??usage.total??(typeof input==='number' && typeof output==='number'?input+output:undefined)
  return Number.isSafeInteger(count) && count>=0?count:undefined
}

export function killGroup(pid?:number) {
  if (!pid) return
  try {process.kill(-pid,'SIGTERM')} catch {}
  setTimeout(()=>{try {process.kill(-pid,'SIGKILL')} catch {}},400).unref()
}
