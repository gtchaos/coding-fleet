import {
  scope,
  type Snapshot,
  type Model,
  type Target,
  type Transport,
  type Input,
  type Receipt,
  type Turn,
} from './session.ts'

export const targets = ['Mac A', 'Mac B'].flatMap((host, i) =>
  ['coding-fleet', 'notes'].map((workspace, j) => ({
    host,
    workspace,
    origin: `https://mac-${i}.invalid`,
    device: `demo-${i}-${j}`,
  })),
)

const models: Model[] = [
  { agent: 'Pi', name: 'deepseek-flash', images: true, mode: '无工具' },
  { agent: 'Codex', name: 'Codex', images: true, mode: '询问' },
  { agent: 'Claude', name: 'Sonnet', images: true, mode: '询问' },
  { agent: 'agy', name: 'Gemini', images: false, mode: '计划' },
]
function sample(target: Target) {
  return {
    entries: [
      { id: 'javis', title: 'javis', role: '项目讨论与代码评审', model: models[1] },
      { id: 'intro', title: '移动端交互复核', model: models[0] },
    ],
    turns: {
      intro: [
        {
          id: 'intro',
          input: { body: '今天先看哪里？', model: models[0], photo: false, thread: 'intro' },
          reply:
            target.host +
            ' · ' +
            target.workspace +
            '\n先试试输入一条消息，然后切换工作区再回来，看看草稿还在不在。',
        },
      ],
    },
  } satisfies Snapshot
}

type Space = {
  snapshot: Snapshot
  receipts: Map<string, Receipt>
  listeners: Set<(snapshot: Snapshot) => void>
  hidden: Set<string>
  dropNext: boolean
  approvals: boolean
}

// This is an in-memory development fixture. The app cannot pair or invoke a CLI.
export class Fixture implements Transport {
  private spaces = new Map<string, Space>()
  private next = 0
  space(target: Target) {
    const key = scope(target)
    let space = this.spaces.get(key)
    if (!space) {
      space = {
        snapshot: sample(target),
        receipts: new Map(),
        listeners: new Set(),
        hidden: new Set(),
        dropNext: false,
        approvals: false,
      }
      this.spaces.set(key, space)
    }
    return space
  }
  subscribe(target: Target, signal: AbortSignal, draw: (snapshot: Snapshot) => void) {
    const space = this.space(target)
    space.listeners.add(draw)
    signal.addEventListener('abort', () => space.listeners.delete(draw), { once: true })
    draw(space.snapshot)
  }
  private draw(space: Space) {
    for (const listener of space.listeners) listener(space.snapshot)
  }
  async models() {
    await new Promise((resolve) => setTimeout(resolve, 600))
    return models
  }
  create(target: Target, name: string, role: string, model: Model) {
    const space = this.space(target)
    const normalized = (value: string) => value.trim().replace(/[A-Z]/g, (c) => c.toLowerCase())
    if (
      !name.trim() ||
      !role.trim() ||
      space.snapshot.entries.some((e) => e.role && normalized(e.title) === normalized(name))
    )
      return
    const id = `bot-${++this.next}`
    space.snapshot.entries.unshift({ id, title: name.trim(), role: role.trim(), model })
    this.draw(space)
    return id
  }
  async send(target: Target, id: string, input: Input) {
    const space = this.space(target)
    const prior = space.receipts.get(id)
    if (prior) return prior
    const { entries, turns } = space.snapshot
    const fresh = input.thread === 'new'
    const thread = fresh ? `chat-${id}` : input.thread
    if (fresh)
      entries.unshift({ id: thread, title: input.body.trim().slice(0, 30) || '图片', model: input.model })
    const turn: Turn = { id, input, tool: 'git log' }
    turns[thread] ??= []
    turns[thread].push(turn)
    const receipt = { thread, id }
    space.receipts.set(id, receipt)
    if (space.approvals) {
      space.approvals = false
      turn.approval = id
    } else {
      setTimeout(() => {
        turn.reply = input.photo
          ? '收到示例图片了。'
          : `已在「${target.workspace}」接收。离线演示不会执行命令或调用模型。`
        this.draw(space)
      }, 900)
    }
    this.draw(space)
    if (space.dropNext) {
      space.dropNext = false
      space.hidden.add(id)
      throw Error('Lost fixture response')
    }
    return receipt
  }
  async lookup(target: Target, id: string) {
    const space = this.space(target)
    if (space.hidden.delete(id)) return null
    return space.receipts.get(id) ?? null
  }
  answer(target: Target, thread: string, id: string, allow: boolean) {
    const space = this.space(target)
    const turn = space.snapshot.turns[thread]?.find((row) => row.id === id && row.approval === id)
    if (!turn) return
    delete turn.approval
    turn.reply = allow ? '已允许这一次。演示中没有执行命令。' : '已拒绝，没有执行命令。'
    this.draw(space)
  }
}
