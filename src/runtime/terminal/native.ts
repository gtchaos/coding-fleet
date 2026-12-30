import type { Controller, Handle } from './protocol.ts'

// The reservation owns the child. A controller owns only one viewer lease.
export interface TerminalBinding extends Handle {
  reservationId: string
}
export type PaneSize = [number, number, boolean]
export type PaneCommand = { size: PaneSize } | { input: string } | { scroll: number } | { stop: true }
export interface NativeLaunch {
  cwd: string
  directory: string
  argv: string[]
  env: Record<string, string>
  size: PaneSize
}
export type NativeRequest = TerminalBinding &
  (
    | { op: 'launch'; launch: NativeLaunch }
    | { op: 'lookup' | 'attach' | 'settled' }
    | (Controller & ({ op: 'detach' | 'read' } | { op: 'command'; command: PaneCommand; sequence: number }))
  )
export interface ChildEvidence {
  pid: number
  startedAt: string
}
export type NativeExit = ChildEvidence & { exitCode: number; signal?: number }
export type NativeReply =
  | { status: 'unknown' | 'failed' | 'detached' | 'accepted' | 'stopping' | 'busy' }
  | ({ status: 'exited' } & NativeExit)
  | ({ status: 'running' } & ChildEvidence)
  | ({ status: 'attached'; leaseMs: number } & Controller & PaneFrame)
  | ({ status: 'frame' } & PaneFrame)
export type PaneFrame = { lines: string[]; cols: number; revision: number }
