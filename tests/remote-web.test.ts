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

test('Remote can reopen a chat created while the phone was in the background without sending again', async (t) => {
  const { element, requests, visibility, stream } = remotePage(t)
  const click = (root: string, label: string) => {
    const button = element(root).find((el) => el.tag === 'button' && el.textContent === label)
    assert.ok(button?.onclick, `expected ${label || 'Send'} in ${root}`)
    return button.onclick()
  }
  stream(0)('Run list', undefined, ['create'])
  await setImmediate()
  click('#content', '＋ New chat')
  const draft = element('dialog').find((el) => el.tag === 'textarea')
  const agent = element('dialog').find((el) => el.tag === 'select')
  assert.ok(draft && agent)
  draft.value = 'Prepare a fix'
  agent.value = 'codex'
  const submitted = click('dialog', '')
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
  const abandoned = click('#content', 'Check delivery')
  assert.equal(requests[3].url, '/actions/created')
  assert.deepEqual(JSON.parse(requests[3].body!), { requestId })
  element('nav').children[1].onclick?.()
  assert.match(element('#content').text, /Needs you/)
  requests[3].reply(Response.json(result))
  await abandoned
  assert.match(element('#content').text, /Needs you/)
  assert.equal(requests.filter(({ url }) => url === '/events/demo').length, 0)

  element('nav').children[0].onclick?.()
  const checked = click('#content', 'Check delivery')
  assert.equal(requests[6].url, '/actions/created')
  assert.deepEqual(JSON.parse(requests[6].body!), { requestId })
  requests[6].reply(Response.json(result))
  await checked
  assert.equal(requests[7].url, '/events/demo')
  assert.equal(requests.filter(({ url }) => url === '/actions/create').length, 1)
})
