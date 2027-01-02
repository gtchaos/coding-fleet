import '../../src/shared/connection/policy.js'

export type Model = { name: string; agent: string; images: boolean; mode: string }
export type Target = { host: string; origin: string; workspace: string; device: string }
export type Input = { body: string; photo: boolean; model: Model; thread: string }
export type Receipt = { thread: string; id: string }
export type Entry = { id: string; title: string; role?: string; model: Model }
export type Turn = { id: string; input: Input; reply?: string; approval?: string; tool?: string }
export type Snapshot = { entries: Entry[]; turns: Record<string, Turn[]> }
export interface Transport {
  create(target: Target, name: string, role: string, model: Model): string | undefined
  answer(target: Target, thread: string, id: string, allow: boolean): void
  models(target: Target): Promise<Model[]>
  subscribe(target: Target, signal: AbortSignal, draw: (snapshot: Snapshot) => void): void
  send(target: Target, id: string, input: Input): Promise<Receipt>
  lookup(target: Target, id: string): Promise<Receipt | null>
}
export function scope({ host, origin, workspace, device }: Target) {
  return JSON.stringify([host, origin, workspace, device])
}

type Policy = {
  lifecycle(
    clock: typeof globalThis,
    resume: () => void,
  ): {
    current?: AbortController
    begin(next: AbortController): void
    disconnect(): void
    resume(): void
  }
  confirm(
    submit: undefined | (() => Promise<Receipt>),
    lookup: () => Promise<Receipt | null>,
    active: () => boolean,
  ): Promise<Receipt | null | undefined>
}
const policy = (globalThis as typeof globalThis & { fleetConnection: Policy }).fleetConnection

type Pending = { id: string; checking: boolean }
export type Draft = { body: string; photo: boolean; model?: Model; pending?: Pending }
type Profile = { name: string; role: string; model?: Model; duplicate?: boolean }
type View = { profile: Profile; drafts: Map<string, Draft>; thread?: string; snapshot: Snapshot }

// Every callback belongs to the exact view which started it. A visible draft
// with an unresolved request can only check that request, never send again.
export class Session {
  private views = new Map<string, View>()
  private lifecycle = policy.lifecycle(globalThis, () => this.connect(this.target))
  private transport: Transport
  private notify: () => void
  private makeId: () => string
  target: Target
  options?: Model[]
  private loading?: Promise<void>
  get connection() {
    return this.lifecycle.current
  }
  constructor(transport: Transport, initial: Target, makeId: () => string, notify: () => void) {
    this.transport = transport
    this.target = initial
    this.notify = notify
    this.makeId = makeId
  }
  get view() {
    const key = scope(this.target)
    let view = this.views.get(key)
    if (!view) {
      view = { profile: { name: '', role: '' }, drafts: new Map(), snapshot: { entries: [], turns: {} } }
      this.views.set(key, view)
    }
    return view
  }
  get draft() {
    const { drafts, thread = 'new', snapshot } = this.view
    let draft = drafts.get(thread)
    if (!draft) {
      draft = { body: '', photo: false, model: snapshot.entries.find((e) => e.id === thread)?.model }
      drafts.set(thread, draft)
    }
    return draft
  }
  connect(target: Target) {
    this.target = target
    this.loading = undefined
    this.options = undefined
    const controller = new AbortController()
    this.lifecycle.begin(controller)
    const view = this.view
    this.transport.subscribe(target, controller.signal, (snapshot) => {
      if (controller.signal.aborted) return
      view.snapshot = snapshot
      this.notify()
    })
    for (const [thread, draft] of view.drafts) {
      if (draft.pending) void this.deliver(thread, draft)
    }
    this.notify()
  }
  pause() {
    this.lifecycle.disconnect()
  }
  resume() {
    this.lifecycle.resume()
  }
  async loadModels() {
    const controller = this.lifecycle.current
    if (!controller || this.options) return
    this.loading ??= this.transport.models(this.target).then((rows) => {
      if (controller.signal.aborted) return
      this.options = rows
      this.notify()
    })
    return this.loading
  }
  open(thread?: string) {
    this.view.thread = thread
    this.notify()
  }
  update(patch: Partial<Pick<Draft, 'body' | 'photo' | 'model'>>) {
    if (this.draft.pending) return
    if (patch.model && this.view.thread !== 'new') return
    Object.assign(this.draft, patch)
    this.notify()
  }
  editProfile(patch: Partial<Profile>) {
    Object.assign(this.view.profile, patch)
    this.notify()
  }
  saveProfile() {
    const { name, role, model } = this.view.profile
    if (!model || !name.trim() || !role.trim()) return
    const id = this.transport.create(this.target, name, role, model)
    if (!id) return this.editProfile({ duplicate: true })
    this.view.profile = { name: '', role: '' }
    this.open(id)
    return id
  }
  get canSend() {
    const { model, photo, body, pending } = this.draft
    if (pending) return !pending.checking
    return !!model && (photo ? model.images : !!body.trim())
  }
  async submit() {
    const { thread } = this.view
    if (!thread || !this.canSend || !this.lifecycle.current) return
    const draft = this.draft
    if (draft.pending) return this.deliver(thread, draft)
    const { body, photo, model } = draft
    if (!model) return
    draft.pending = { id: this.makeId(), checking: true }
    return this.deliver(thread, draft, { thread, body, photo, model })
  }
  private async deliver(thread: string, draft: Draft, input?: Input) {
    const pending = draft.pending
    const controller = this.lifecycle.current
    if (!pending || !controller) return
    const { target, view } = this
    const active = () => !controller.signal.aborted && draft.pending === pending
    pending.checking = true
    this.notify()
    try {
      const receipt = await policy.confirm(
        input ? () => this.transport.send(target, pending.id, input) : undefined,
        () => this.transport.lookup(target, pending.id),
        active,
      )
      if (
        !active() ||
        !receipt ||
        receipt.id !== pending.id ||
        (thread !== 'new' && receipt.thread !== thread)
      )
        return
      view.drafts.delete(thread)
      if (view.thread === thread) view.thread = receipt.thread
    } finally {
      if (active()) {
        pending.checking = false
        this.notify()
      }
    }
  }
}
