import test from 'node:test'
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
  classList = { toggle() {} }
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
  close() {}
  get text(): string {
    return [this.textContent, ...this.children.map((child) => child.text)].join(' ')
  }
}

test('Remote resumes a visible Run when network returns and ignores the superseded stream', async (t) => {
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
    createElement: () => new Element(),
    createElementNS: () => new Element(),
  })
  const window = Object.assign(new EventTarget(), { scrollTo() {} })
  const navigator = { onLine: true }
  const requests: { url: string; signal: AbortSignal; reply: (response: Response) => void }[] = []
  const timers = new Set<NodeJS.Timeout>()
  t.after(() => {
    for (const timer of timers) clearTimeout(timer)
  })
  runInNewContext(readFileSync(new URL('../src/remote/web/app.js', import.meta.url), 'utf8'), {
    AbortController,
    document,
    fetch: (url: string, { signal }: { signal: AbortSignal }) =>
      new Promise<Response>((reply) => requests.push({ url, signal, reply })),
    history: {},
    localStorage: { getItem: () => 'paired-device' },
    location: { protocol: 'http:' },
    navigator,
    ResizeObserver: class {
      observe() {}
    },
    scrollY: 0,
    sessionStorage: { getItem: () => null },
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
    return (body: string, run?: string) => {
      const snapshot = {
        runs: [{ id: 'demo', title: 'Demo', needs: 0, state: 'idle', agents: 1 }],
        current: run && { id: run, decisions: [], participants: [], messages: [{ from: 'leader', body }] },
      }
      output.enqueue(
        new TextEncoder().encode('data: ' + JSON.stringify({ workspace: body, allow: [], snapshot }) + '\n\n'),
      )
    }
  }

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
