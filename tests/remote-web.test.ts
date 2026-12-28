import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

// Exercise the page's event handlers and streamed snapshots, without a browser dependency.
class Element extends EventTarget {
  children: Element[] = []
  textContent = ''
  value = ''
  hidden = true
  open = false
  isConnected = true
  style = {}
  onclick?: () => unknown
  classList = { toggle() {} }
  readonly tag: string
  constructor(tag = '') {
    super()
    this.tag = tag
  }
  append(...children: Element[]) {
    this.children.push(...children)
  }
  prepend(child: Element) {
    this.children.unshift(child)
  }
  replaceChildren(...children: Element[]) {
    this.children = children
  }
  querySelector() {
    return null
  }
  setAttribute() {}
  focus() {}
  close() {
    this.open = false
  }
  showModal() {
    this.open = true
  }
  find(predicate: (node: Element) => boolean): Element | undefined {
    if (predicate(this)) return this
    for (const child of this.children) {
      const match = child.find(predicate)
      if (match) return match
    }
  }
  get text(): string {
    return [this.textContent, ...this.children.map((child) => child.text)].join(' ')
  }
}

function remotePage(t: TestContext) {
  const elements = new Map<string, Element>()
  const element = (key: string) => {
    if (!elements.has(key)) elements.set(key, new Element())
    return elements.get(key)!
  }
  Object.assign(element('form'), { querySelector: element })
  element('nav').append(new Element(), new Element(), new Element())
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector: element,
    createElement: (tag: string) => new Element(tag),
    createElementNS: () => new Element(),
  })
  const window = Object.assign(new EventTarget(), { scrollTo() {} })
  const navigator = { onLine: true }
  const requests: { url: string; signal: AbortSignal; body?: string; reply: (response: Response) => void }[] = []
  const storage = new Map<string, string>()
  const timers = new Set<NodeJS.Timeout>()
  t.after(() => {
    for (const timer of timers) clearTimeout(timer)
  })
  runInNewContext(readFileSync(new URL('../src/remote/web/app.js', import.meta.url), 'utf8'), {
    AbortController,
    AbortSignal,
    crypto,
    document,
    fetch: (url: string, { signal, body }: { signal: AbortSignal; body?: string }) =>
      new Promise<Response>((reply) => requests.push({ url, signal, body, reply })),
    history: { pushState() {} },
    localStorage: { getItem: () => 'paired-device' },
    location: { protocol: 'http:' },
    navigator,
    ResizeObserver: class {
      observe() {}
    },
    scrollY: 0,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => {
      const timer = setTimeout(...args)
      timers.add(timer)
      return timer
    },
    clearTimeout,
    TextDecoderStream,
    window,
  })
  const status = () => element('#status').textContent
  const content = () => element('#content').text
  const select = (run: string) => window.dispatchEvent(Object.assign(new Event('popstate'), { state: { run } }))
  const network = (online: boolean) => {
    navigator.onLine = online
    window.dispatchEvent(new Event(online ? 'online' : 'offline'))
  }
  const visibility = (hidden: boolean) => {
    document.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }
  function stream(index: number) {
    let output: ReadableStreamDefaultController<Uint8Array>
    requests[index].reply(new Response(new ReadableStream({ start: (controller) => (output = controller) })))
    return (body: string, run?: string, allow: string[] = []) => {
      const snapshot = {
        runs: [{ id: 'demo', title: 'Demo', needs: 0, state: 'idle', agents: 1 }],
        current: run && { id: run, decisions: [], participants: [], messages: [{ from: 'leader', body }] },
      }
      const frame = { workspace: body, allow, snapshot, device: 'phone', agents: ['codex'] }
      output.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'))
    }
  }
  return { element, status, content, requests, network, select, visibility, stream }
}

test('Remote resumes a visible Run when network returns and ignores the superseded stream', async (t) => {
  const { status, content, requests, network, select, visibility, stream } = remotePage(t)
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/events'],
  )
  stream(0)('Run list')
  await setImmediate()
  assert.equal(status(), 'Live')
  select('demo')
  const old = stream(1)
  old('Original', 'demo')
  await setImmediate()
  assert.match(content(), /Original/)

  network(false)
  assert.equal(status(), 'Offline')
  assert.equal(requests[1].signal.aborted, true)
  network(true)
  assert.equal(status(), 'Connecting')
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/events', '/events/demo', '/events/demo'],
  )
  stream(2)('Latest message', 'demo')
  old('Stale message', 'demo')
  await setImmediate()
  assert.equal(status(), 'Live')
  assert.match(content(), /Latest message/)
  assert.doesNotMatch(content(), /Stale message/)

  visibility(true)
  network(false)
  network(true)
  assert.equal(status(), 'Paused')
  assert.equal(requests.length, 3)
  visibility(false)
  assert.equal(requests[3].url, '/events/demo')
})

function click(root: Element, label: string) {
  const button = root.find((el) => el.tag === 'button' && el.textContent === label)
  assert.ok(button?.onclick, `expected ${label || 'Send'}`)
  return button.onclick()
}

async function draftChat(page: ReturnType<typeof remotePage>, message: string) {
  page.stream(0)('Run list', undefined, ['create'])
  await setImmediate()
  click(page.element('#content'), '＋ New chat')
  const dialog = page.element('dialog')
  const draft = dialog.find((el) => el.tag === 'textarea')
  const agent = dialog.find((el) => el.tag === 'select')
  assert.ok(draft && agent)
  draft.value = message
  agent.value = 'codex'
  return { dialog, draft }
}

test('Remote can reopen a chat created while the phone was in the background without sending again', async (t) => {
  const page = remotePage(t)
  const { element, requests, visibility, network, stream } = page
  const { dialog } = await draftChat(page, 'Prepare a fix')
  const submitted = click(dialog, '')
  assert.equal(requests[1].url, '/actions/create')
  const { requestId, ...firstMessage } = JSON.parse(requests[1].body!)
  assert.ok(requestId)
  assert.deepEqual(firstMessage, { agent: 'codex', message: 'Prepare a fix' })

  visibility(true)
  assert.equal(element('dialog').open, false)
  const result = { status: 'queued', runId: 'demo' }
  requests[1].reply(Response.json(result))
  await submitted
  assert.equal(requests.length, 2)

  visibility(false)
  assert.equal(requests[2].url, '/events')
  stream(2)('Run list', undefined, ['create'])
  await setImmediate()
  assert.doesNotMatch(element('#content').text, /New chat/)
  network(false)
  await click(element('#content'), 'Check delivery')
  assert.equal(requests.length, 3)
  assert.match(element('#notice').text, /Reconnect to check delivery/)
  network(true)

  const abandoned = click(element('#content'), 'Check delivery')
  const firstLookup = requests.at(-1)!
  assert.equal(firstLookup.url, '/actions/created')
  assert.deepEqual(JSON.parse(firstLookup.body!), { requestId })
  element('nav').children[1].onclick?.()
  assert.match(element('#content').text, /Needs you/)
  firstLookup.reply(Response.json(result))
  await abandoned
  assert.match(element('#content').text, /Needs you/)
  assert.equal(requests.filter(({ url }) => url === '/events/demo').length, 0)

  element('nav').children[0].onclick?.()
  const checked = click(element('#content'), 'Check delivery')
  const secondLookup = requests.at(-1)!
  assert.notEqual(firstLookup, secondLookup)
  assert.equal(secondLookup.url, '/actions/created')
  assert.deepEqual(JSON.parse(secondLookup.body!), { requestId })
  secondLookup.reply(Response.json(result))
  await checked
  assert.equal(requests.at(-1)?.url, '/events/demo')
  assert.equal(requests.filter(({ url }) => url === '/actions/create').length, 1)
})

test('Remote keeps an offline first message editable and only sends it when the user submits online', async (t) => {
  const page = remotePage(t)
  const { requests, network } = page
  const { dialog, draft } = await draftChat(page, 'Keep this draft')
  network(false)
  const offline = click(dialog, '')
  assert.match(dialog.text, /Offline\. Nothing was sent\./)
  await offline
  assert.equal(requests.length, 1)
  assert.equal(draft.value, 'Keep this draft')

  network(true)
  assert.deepEqual(
    requests.map(({ url }) => url),
    ['/events', '/events'],
  )
  draft.value += ' and revise it'
  const sent = click(dialog, '')
  assert.equal(requests[2].url, '/actions/create')
  assert.equal(JSON.parse(requests[2].body!).message, 'Keep this draft and revise it')
  requests[2].reply(Response.json({ status: 'queued', runId: 'demo' }))
  await sent
  assert.equal(requests[3].url, '/events/demo')
})
