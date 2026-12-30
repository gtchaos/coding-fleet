// Checked by tsc. These requests must fail before a caller can open a socket.
import type { OperationPayload, Payload } from '../src/runtime/rpc/protocol.ts'

type Rejected<T extends false> = T
type Accepted<T> = T extends Payload | OperationPayload ? true : false

export type WrongReceipt = Rejected<Accepted<{ method: 'ack'; args: { message: string } }>>
export type MissingStorage = Rejected<
  Accepted<{ method: 'conversation'; args: { op: 'send'; conversation: string; request: string; body: string } }>
>
export type UnpinnedDecision = Rejected<Accepted<{ method: 'decision'; args: { dir: string; message: string } }>>
export type MissingRepairPlan = Rejected<Accepted<{ op: 'repair'; args: { commit: string; reason: string } }>>
export type NotificationWithoutWords = Rejected<Accepted<{ op: 'notify'; args: { chat: true } }>>
