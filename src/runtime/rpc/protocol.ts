import type { DraftImage } from '../../store/images.ts'
import type { Fields } from '../../types.ts'
import type { workspace } from '../../store/workspace.ts'
export const methods = ['inbox', 'ack', 'send', 'reply'] as const
export type MailboxMethod = (typeof methods)[number]
export function isMailboxMethod(cmd: string): cmd is MailboxMethod {
  return methods.some((m) => m === cmd)
}
export type DashboardMethod =
  'chat' | 'catalog' | 'create' | 'snapshot' | 'list' | 'usage' | 'decision' | 'rename' | 'stop' | 'dispatch'
export interface RuntimeRequest {
  method: MailboxMethod | DashboardMethod
  workspace: ReturnType<typeof workspace>
  fleet?: string
  role?: string
  turn?: string
  name?: string
  args: Fields
}
export interface RuntimeResult {
  value: unknown
  wake?: string
  notice?: { title: string; body: string; run: string; root: string }
}
export const requestTimeout = (method: string) => (method === 'dispatch' ? 120000 : 30000)
export const requestLimit = 48 * 1024 * 1024

export function images(input: { index: number; mimeType: string; bytes: string }[] = []): DraftImage[] {
  return input.map(({ index, mimeType, bytes }) => ({ index, mimeType, bytes: Buffer.from(bytes, 'base64') }))
}
