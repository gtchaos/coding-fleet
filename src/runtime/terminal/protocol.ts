// Private Runtime ↔ Daemon protocol. Agent launch never goes over the public shell API.
export const protocolVersion = 4
export const leaseMs = 15000
export const receiptMs = 60000
export const maxInput = 4096
export const maxShells = 8
export const maxFrame = 256 * 1024

export type Handle = Pick<import('../../types.ts').TerminalBinding, 'terminalId' | 'daemonEpoch'>
export interface Controller extends Handle {
  controllerId: string
  generation: number
}
export type TerminalCall =
  | { op: 'list' }
  | { op: 'create' | 'lookup'; requestId: string }
  | ({ op: 'attach' | 'stop' } & Handle)
  | ({ op: 'read' | 'detach' } & Controller)
  | ({ op: 'resize'; cols: number; rows: number } & Controller)
  | ({ op: 'input'; sequence: number; input: string } & Controller)
  | ({ op: 'receipt'; sequence: number } & Controller)

export interface Launch {
  cwd: string
  directory: string
  shell: string
  env: Record<string, string>
}
export interface Request {
  inventory?: true
  releaseGeneration?: number
  owner: string
  rootId?: string
  device?: { id: string; revision: number }
  call: TerminalCall
  launch?: Launch
}
export type TerminalInfo = Handle & { pid: number; state: 'running' | 'stopping' | 'exited' }
export type Screen = { revision: number; lines: string[]; next: number }
export type Reply =
  | { status: 'inventory'; active: number; scopedShells?: true }
  | { status: 'list'; items: TerminalInfo[] }
  | ({ status: 'ready' } & TerminalInfo)
  | { status: 'unknown' | 'failed' | 'exited' | 'stopping' | 'detached' | 'accepted' | 'refused' }
  | { status: 'busy'; retryMs: number; holder?: { id: string; revision: number; generation: number } }
  | ({ status: 'attached'; leaseMs: number; renewMs: number } & Controller & Screen)
  | ({ status: 'screen' } & Screen)
