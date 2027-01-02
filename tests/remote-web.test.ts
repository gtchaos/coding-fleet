import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { lexer } from 'marked'

// Exercise the page's event handlers and streamed snapshots, without a browser dependency.
class Element extends EventTarget {
  children: Element[] = []
  textContent = ''
  private selected?: string
  get value(): string {
    return this.selected ?? (this.tag === 'select' ? this.children[0]?.value : undefined) ?? ''
  }
  set value(value: string) {
    this.selected = value
  }
  hidden = true
  scrollTop = 0
  scrollHeight = 600
  clientHeight = 300
  parent?: Element
  open = false
  className = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  isConnected = true
  style = {}
  onchange?: () => unknown
  oninput?: () => unknown
  onkeydown?: (event: { key: string; preventDefault(): void }) => unknown
  checked = false
  disabled = false
  onclick?: () => unknown
  classList = { toggle() {} }
  readonly tag: string
  constructor(tag = '') {
    super()
    this.tag = tag
    if (tag === 'select') this.hidden = false
  }
  append(...children: Element[]) {
    for (const child of children) child.parent = this
    this.children.push(...children)
  }
  prepend(child: Element) {
    child.parent = this
    this.children.unshift(child)
  }
  replaceChildren(...children: Element[]) {
    if (this.tag === 'select') this.selected = undefined
    for (const child of this.children) child.parent = undefined
    this.children = []
    this.append(...children)
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this)
    this.parent = undefined
  }
  querySelector(tag: string) {
    if (tag.startsWith('.')) return this.find((child) => child.className.split(' ').includes(tag.slice(1))) ?? null
    return this.find((child) => child.tag === tag) ?? null
  }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap((child) => {
      const descendants = child.querySelectorAll(selector)
      return child.className === selector.slice(1) ? [child, ...descendants] : descendants
    })
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 80 }
  }
  focus() {}
  click() {
    return this.onclick?.()
  }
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

function remotePage(
  t: TestContext,
  hash = '',
  shared = new Map<string, string>(),
  features: string[] = [],
  useStorage = false,
) {
  const location = {
    hostname: 'dev.example.ts.net',
    protocol: hash || useStorage ? 'https:' : 'http:',
    hash,
    origin: 'https://dev.example.ts.net',
  }

  const elements = new Map<string, Element>()
  const element = (key: string) => {
    if (!elements.has(key)) elements.set(key, new Element())
    return elements.get(key)!
  }
  Object.assign(element('form'), { querySelector: element })
  element('nav').append(new Element(), new Element(), new Element())
  const styles = new Map<string, string>()
  const observers = new Map<Element, () => void>()
  const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 })
  const attributes = new Set<string>()
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    documentElement: {
      style: { setProperty: styles.set.bind(styles), removeProperty: styles.delete.bind(styles) },
      toggleAttribute: (name: string, on: boolean) => (on ? attributes.add(name) : attributes.delete(name)),
      removeAttribute: (name: string) => attributes.delete(name),
    },
    querySelector: element,
    createElement: (tag: string) => new Element(tag),
    createTextNode: (textContent: string) => Object.assign(new Element(), { textContent }),
    createElementNS: () => new Element(),
  })
  const window = Object.assign(new EventTarget(), { visualViewport: viewport, innerHeight: 844 })
  const navigator = { onLine: true }
  const requests: {
    method?: string
    url: string
    signal: AbortSignal
    body?: string
    headers: Record<string, string>
    mode?: string
    redirect?: string
    referrerPolicy?: string
    credentials?: string
    reply: (response: Response) => void
  }[] = []
  const storage = shared
  const session = new Map<string, string>()
  const timers = new Set<NodeJS.Timeout>()
  t.after(() => {
    for (const timer of timers) clearTimeout(timer)
  })
  const scripts = [
    'markdown.js',
    '../shared/connection/policy.js',
    '../shared/pairing/invitation.js',
    '../shared/terminal/policy.js',
    'client/target.js',
    'client/inbox.js',
    'client/workspaces.js',
    'client/settings.js',
    'client/overview.js',
    'client/navigation.js',
    'client/composer.js',
    'client/bot-menu.js',
    'client/conversations.js',
    'inbox.js',
    'workbench.js',
    'team.js',
    'app.js',
  ].map((name) => readFileSync(new URL('../src/web/' + name, import.meta.url), 'utf8'))
  const entries: unknown[] = [null]
  const client = runInNewContext(scripts.join('\n') + '\n;globalThis', {
    AbortController,
    AbortSignal,
    Blob,
    FileReader: class {
      result = ''
      onload?: () => void
      async readAsDataURL(file: File) {
        this.result = 'data:' + file.type + ';base64,' + Buffer.from(await file.arrayBuffer()).toString('base64')
        this.onload?.()
      }
    },
    atob,
    crypto,
    document,
    fetch: (url: string, options: Omit<(typeof requests)[number], 'url' | 'reply'>) =>
      new Promise<Response>((reply) => requests.push({ url, ...options, reply })),
    history: {
      get state() {
        return entries.at(-1)
      },
      pushState(state: unknown) {
        entries.push(state)
      },
      back() {
        entries.pop()
        window.dispatchEvent(Object.assign(new Event('popstate'), { state: entries.at(-1) }))
      },
      replaceState(state: unknown, _title: string, url?: string) {
        entries[entries.length - 1] = state
        if (url === '/') location.hash = ''
      },
    },
    localStorage: {
      get length() {
        return shared.size
      },
      key: (i: number) => [...shared.keys()][i],
      getItem: (k: string) => {
        if (useStorage) return storage.get(k) ?? null
        const info = {
          origin: location.origin,
          page: location.origin,
          host: 'server',
          workspace: 'test',
          id: 'phone',
          allow: features.includes('terminals') ? ['read', 'terminal'] : ['read'],
          features,
        }
        const key = 'fleet.grant.v1.' + JSON.stringify([info.host, info.origin, info.workspace, info.id])
        return k === 'fleet.active.v1'
          ? key
          : k === key
            ? JSON.stringify({ token: 'paired-device', info })
            : (storage.get(k) ?? null)
      },
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (key: string) => storage.delete(key),
    },
    location,
    marked: { lexer },
    navigator,
    URL,
    ResizeObserver: class {
      callback: () => void
      constructor(callback: () => void) {
        this.callback = callback
      }
      observe(target: Element) {
        observers.set(target, this.callback)
      }
    },
    sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => {
      const timer = setTimeout(...args)
      timers.add(timer)
      return timer
    },
    clearTimeout(this: { document?: unknown } | undefined, timer: ReturnType<typeof setTimeout>) {
      // Browser timers reject an arbitrary object as their receiver.
      if (this) assert.equal(this.document, document)
      clearTimeout(timer)
    },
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
    const target = { host: 'server', origin: location.origin, page: location.origin, workspace: 'test', id: 'phone' }
    let output: ReadableStreamDefaultController<Uint8Array>
    requests[index].reply(new Response(new ReadableStream({ start: (controller) => (output = controller) })))
    const write = (frame: string) => output.enqueue(new TextEncoder().encode(frame + '\n\n'))
    const snapshotFrame = (
      body: string,
      run?: string,
      allow: string[] = [],
      prompt?: string,
      partial?: string,
      pr?: object,
    ) => {
      const snapshot = {
        runs: [{ id: run ?? 'demo', title: 'Demo', needs: 0, state: 'idle', agents: 1 }],
        current: run && {
          id: run,
          pr,
          decisions: [],
          participants: allow.includes('chat')
            ? [{ name: 'leader', tool: 'codex', state: 'idle', expected: 'turn' }]
            : [],
          active: !body,
          messages: [
            ...(prompt ? [{ from: 'user', to: 'leader', body: prompt }] : []),
            ...(body ? [{ from: 'leader', body }] : []),
          ],
        },
      }
      const preview = partial ? { id: 'turn', body: partial } : undefined
      const frame = {
        workspace: body,
        computerName: 'Home Mac',
        allow,
        snapshot,
        target,
        device: 'phone',
        agents: ['codex'],
        preview,
      }
      write('data: ' + JSON.stringify(frame))
    }
    return Object.assign(snapshotFrame, {
      paired: (workspaceName: string, workspace: string, scope = target.workspace) =>
        write(
          'data: ' +
            JSON.stringify({
              target: { ...target, workspace: scope },
              device: target.id,
              workspaceName,
              workspace,
              allow: ['read'],
              snapshot: { runs: [] },
            }),
        ),
      close: () => output.close(),
      heartbeat: () => write(': alive'),
      team: (busy = true, duplicate = false) => {
        const agents = ['codex', 'claude', 'agy']
        const runs = (duplicate ? ['codex', 'claude', 'claude'] : agents.slice(0, 2)).map((tool, i) => ({
          id: i ? 'peer' + i : 'demo',
          tool,
          team: 'demo',
          title: 'Room',
          needs: 0,
          state: 'idle',
          agents: 1,
        }))
        const peers = runs.slice(1).map((r) => ({
          id: r.id,
          tool: r.tool,
          expected: 'unique-' + r.id,
          queued: busy ? [r.id] : [],
          messages: [{ id: r.id, from: 'user', to: 'leader', body: 'Review', at: '2026-01-01' }],
        }))
        const current = {
          id: 'demo',
          participants: [{ name: 'leader', tool: 'codex', expected: 'turn', state: 'idle' }],
          decisions: [],
          messages: [],
          peers,
        }
        write(
          'data: ' +
            JSON.stringify({
              target,
              device: 'phone',
              workspace: 'shop',
              agents,
              allow: ['chat', 'create'],
              snapshot: { runs, current },
            }),
        )
      },
      chats: (runs: object[], allow: string[] = ['chat', 'create'], agents = ['codex']) =>
        write(
          'data: ' +
            JSON.stringify({ workspace: 'sample', target, device: 'phone', agents, allow, snapshot: { runs } }),
        ),
      folder: (review: boolean, create = false, id = 'task') => {
        const runs = [
          { id: 'chat', title: 'Plain chat', needs: 0, state: 'idle' },
          { id, title: 'Two apps', needs: 0, state: 'idle', code: review },
        ]
        write(
          'data: ' +
            JSON.stringify({
              workspace: 'shop',
              target,
              device: 'phone',
              folder: true,
              allow: ['projects', 'code', ...(create ? ['create'] : [])],
              agents: ['codex'],
              snapshot: { runs },
            }),
        )
      },
      page: (messages: object[], hasMore: boolean, detail = {}, allow: string[] = []) => {
        const current = { id: 'demo', decisions: [], participants: [], questions: [], messages, hasMore, ...detail }
        const snapshot = { current, runs: [{ id: 'demo', title: 'Demo', needs: 0, state: 'idle' }] }
        write('data: ' + JSON.stringify({ snapshot, target, device: 'phone', allow }))
      },
      preview: (body: string) => write('event: reply\ndata: ' + JSON.stringify({ id: 'turn', body })),
    })
  }
  return {
    client,
    element,
    status,
    content,
    requests,
    network,
    navigator,
    select,
    visibility,
    stream,
    location,
    viewport,
    attributes,
    window,
    storage,
    styles,
    observers,
  }
}

test('Remote follows keyboard panning and keeps only a bottom-pinned conversation at the latest reply', (t) => {
  const { client, element, viewport, attributes, styles, observers } = remotePage(t)
  client.document.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }))
  assert.ok(attributes.has('data-touch'))
  client.document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Tab' }))
  assert.ok(!attributes.has('data-touch'))
  viewport.height = 760
  viewport.dispatchEvent(new Event('resize'))
  assert.ok(!attributes.has('data-keyboard'))
  const main = element('main')
  element('#dock').hidden = false
  main.scrollTop = main.scrollHeight - main.clientHeight
  viewport.height = 472
  viewport.dispatchEvent(new Event('resize'))
  assert.ok(attributes.has('data-keyboard'))
  assert.equal(styles.get('--keyboard-bottom'), '372px')
  viewport.offsetTop = 188
  viewport.dispatchEvent(new Event('scroll'))
  assert.equal(styles.get('--remote-height'), '472px')
  assert.equal(styles.get('--remote-top'), '188px')
  assert.equal(styles.get('--keyboard-bottom'), '184px')
  main.clientHeight = 200
  observers.get(main)!()
  assert.equal(main.scrollTop, main.scrollHeight)

  main.scrollTop = 100
  main.clientHeight = 150
  observers.get(main)!()
  assert.equal(main.scrollTop, 100)
  viewport.scale = 2
  viewport.dispatchEvent(new Event('resize'))
  assert.ok(!styles.has('--remote-height'))
  assert.ok(!styles.has('--remote-top'))
  assert.ok(!attributes.has('data-keyboard'))
  assert.ok(!styles.has('--keyboard-bottom'))
  viewport.scale = 1
  viewport.height = 844
  viewport.offsetTop = 0
  viewport.dispatchEvent(new Event('resize'))
  assert.ok(!attributes.has('data-keyboard'))
  assert.equal(styles.get('--remote-height'), '844px')
})

test('Web shows the paired root and clears a stream from a different target on the same origin', async (t) => {
  const { element, status, stream } = remotePage(t)
  const live = stream(0)
  live.paired('Checkout', 'Web')
  await setImmediate()
  assert.equal(status(), 'Live')
  assert.equal(element('#project').textContent, 'Checkout / Web')
  live.paired('Private', 'API', 'other')
  await setImmediate()
  assert.equal(status(), 'Not paired')
  assert.equal(element('#project').textContent, 'Fleet Server')
  assert.doesNotMatch(element('#content').text, /Private|API|Checkout/)
})

test('Remote coalesces foreground events and ignores the superseded stream', async (t) => {
  const { element, status, content, requests, network, select, visibility, stream, window } = remotePage(t)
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
  assert.equal(element('#project').textContent, 'Original')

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

  const scroller = element('main')
  scroller.scrollTop = 120
  visibility(true)
  scroller.scrollTop = 0
  network(false)
  network(true)
  assert.equal(status(), 'Paused')
  assert.equal(requests.length, 3)
  network(false)
  visibility(false)
  assert.equal(status(), 'Offline')
  assert.equal(requests.length, 3)
  network(true)
  visibility(false)
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  network(true)
  assert.equal(requests.length, 4)
  assert.equal(requests[3].signal.aborted, false)
  assert.equal(requests[3].url, '/events/demo')
  stream(3)('Back at the same Run', 'demo')
  await setImmediate()
  assert.equal(scroller.scrollTop, 120)
})

test('Remote backs off failed reads, resets on a snapshot and stops on expired access', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { requests, status, stream } = remotePage(t)
  async function failure(code: number, min: number, max: number) {
    const count = requests.length
    requests.at(-1)!.reply(new Response(null, { status: code }))
    await setImmediate()
    assert.equal(status(), code === 429 ? 'Rate limited' : 'Unavailable')
    t.mock.timers.tick(min - 1)
    assert.equal(requests.length, count)
    t.mock.timers.tick(max - min + 1)
    assert.equal(requests.length, count + 1)
  }
  for (const delay of [200, 1000, 2000, 4000, 8000, 15000]) {
    await failure(503, delay, Math.min(15000, delay * 1.25))
  }
  const live = stream(requests.length - 1)
  live('Ready')
  await setImmediate()
  assert.equal(status(), 'Live')
  live.close()
  await setImmediate()
  t.mock.timers.tick(250)
  assert.equal(status(), 'Connecting')
  await failure(429, 3000, 3750)
  const count = requests.length
  requests.at(-1)!.reply(new Response(null, { status: 401 }))
  await setImmediate()
  t.mock.timers.tick(60000)
  assert.equal(status(), 'Not paired')
  assert.equal(requests.length, count)
  assert.ok(requests.every((r) => r.url === '/events'))
})

test('Heartbeats do not replace the first snapshot and hiding cancels scheduled retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { requests, status, stream, visibility } = remotePage(t)
  const first = stream(0)
  t.mock.timers.tick(10000)
  first.heartbeat()
  await setImmediate()
  assert.equal(status(), 'Connecting')
  t.mock.timers.tick(5000)
  assert.ok(requests[0].signal.aborted)
  first.close()
  await setImmediate()
  assert.equal(status(), 'Reconnecting')
  visibility(true)
  t.mock.timers.tick(60000)
  assert.equal(requests.length, 1)
  assert.equal(status(), 'Paused')
})

test('Remote anchors a visible message across background updates and counts only new replies', async (t) => {
  const { select, stream, element, visibility } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const a = { id: 'a', from: 'leader', body: 'Reading' }
  const b = { id: 'b', from: 'leader', body: 'Reply' }
  stream(1).page([a], false)
  await setImmediate()
  const main = element('main')
  const latest = element('#latest')
  const row = element('#content').querySelector('article')!
  main.scrollTop = 120
  let y = 100
  row.getBoundingClientRect = () => {
    const top = y + (element('#content').querySelector('aside') ? 20 : 0) - main.scrollTop
    return { top, bottom: top + 90 }
  }
  visibility(true)
  assert.ok(latest.hidden)
  main.scrollTop = 0
  y += 90
  visibility(false)
  const live = stream(2)
  live.page([a, b], false)
  await setImmediate()
  assert.equal(main.scrollTop, 210)
  assert.equal(latest.hidden, false)
  assert.match(latest.textContent, /1 new message$/)
  live.page([a, b], false, { decisions: ['Review on host'] })
  await setImmediate()
  assert.equal(main.scrollTop, 230)
  assert.match(latest.textContent, /1 new message$/)
  live.page([a, b, { ...b, id: 'c' }], false)
  await setImmediate()
  assert.match(latest.textContent, /2 new messages/)
  latest.onclick!()
  assert.equal(main.scrollTop, main.scrollHeight)
  assert.ok(latest.hidden)
  main.scrollHeight += 20
  live.page([a, b, { ...b, id: 'c' }, { ...b, id: 'd' }], false)
  await setImmediate()
  assert.equal(main.scrollTop, main.scrollHeight)
  assert.ok(latest.hidden)
})

async function disconnectedReader(t: TestContext) {
  const page = remotePage(t)
  const { select, element, stream, visibility } = page
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const message = (id: string) => ({ id, from: 'leader', body: 'Reply ' + id })
  stream(1).page([message('a')], false)
  await setImmediate()
  const main = element('main')
  main.scrollTop = 100
  const anchor = element('#content').querySelector('article')!
  anchor.getBoundingClientRect = () => ({ top: -25, bottom: 60 })
  visibility(true)
  visibility(false)
  const latest = stream(2)
  latest.page([message('d')], true)
  await setImmediate()
  const earlier = async (id: string, hasMore = true) => {
    page.requests.at(-1)!.reply(Response.json({ messages: [message(id)], hasMore }))
    await setImmediate()
  }
  return { ...page, earlier, latest, main, message }
}

test('A fresh snapshot stays live while missing history is paged back to the reading anchor', async (t) => {
  const { content, requests, earlier, main, latest, message, element } = await disconnectedReader(t)
  assert.match(content(), /Reply d/)
  assert.equal(requests[3].url, '/history/demo/before/d')
  await earlier('c')
  assert.equal(requests[4].url, '/history/demo/before/c')
  latest.page([message('d'), message('e')], true)
  await setImmediate()
  await earlier('b')
  assert.equal(requests[5].url, '/history/demo/before/b')
  await earlier('a', false)
  assert.match(content(), /Reply a.*Reply b.*Reply c.*Reply d.*Reply e/)
  assert.equal(main.scrollTop, 125)
  assert.match(element('#latest').textContent, /4 new messages/)
  assert.equal(requests.length, 6)
})

test('A second network handover resumes the original history search without trusting the old request', async (t) => {
  const { requests, network, stream, message, earlier, content, main } = await disconnectedReader(t)
  const old = requests[3]
  network(false)
  network(true)
  assert.ok(old.signal.aborted)
  stream(4).page([message('d')], true)
  await setImmediate()
  assert.equal(requests[5].url, old.url)
  old.reply(Response.json({ messages: [message('stale')], hasMore: false }))
  await earlier('a', false)
  assert.doesNotMatch(content(), /stale/)
  assert.match(content(), /Reply a.*Reply d/)
  assert.equal(main.scrollTop, 125)
})

test('History recovery is bounded and leaves manual paging available', async (t) => {
  const { requests, earlier, element, content } = await disconnectedReader(t)
  for (const id of ['c', 'b', 'older']) await earlier(id)
  assert.equal(requests.length, 6)
  const manual = click(element('#content'), 'Load earlier messages')
  assert.equal(requests[6].url, '/history/demo/before/older')
  await earlier('a', false)
  await manual
  assert.match(content(), /Reply a.*Reply older.*Reply b.*Reply c.*Reply d/)
})

test('History recovery honors a new reading position and discards late responses on navigation', async (t) => {
  const { earlier, main, requests, element, select, stream, content } = await disconnectedReader(t)
  main.scrollTop = 180
  main.dispatchEvent(new Event('scroll'))
  await earlier('a', true)
  assert.equal(main.scrollTop, 180)
  const pending = click(element('#content'), 'Load earlier messages')
  const old = requests.at(-1)!
  select('other')
  assert.ok(old.signal.aborted)
  stream(requests.length - 1)('New Run', 'other')
  old.reply(Response.json({ messages: [{ id: 'unrelated', body: 'wrong Run' }] }))
  await pending
  await setImmediate()
  assert.match(content(), /New Run/)
  assert.doesNotMatch(content(), /wrong Run/)
})

test('A repeated history cursor stops recovery without duplicating or automatically retrying messages', async (t) => {
  const { earlier, content, requests } = await disconnectedReader(t)
  await earlier('d')
  assert.match(content(), /Retry loading earlier messages/)
  assert.equal(content().split('Reply d').length, 2)
  assert.equal(requests.length, 4)
})

test('An empty chat follows its first reply and reading positions stay local to each Run', async (t) => {
  const { select, stream, element } = remotePage(t)
  const main = element('main')
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  live.page([], false)
  await setImmediate()
  live.page([{ id: 'a', from: 'leader', body: 'First' }], false)
  await setImmediate()
  assert.equal(main.scrollTop, main.scrollHeight)
  const first = element('#content').querySelector('article')!
  first.getBoundingClientRect = () => ({ top: -main.scrollTop, bottom: 150 - main.scrollTop })
  main.scrollTop = 70
  select('other')
  stream(2)('Other chat', 'other')
  await setImmediate()
  assert.equal(main.scrollTop, main.scrollHeight)
  select('demo')
  stream(3).page([{ id: 'a', from: 'leader', body: 'First' }], false)
  await setImmediate()
  assert.equal(main.scrollTop, 70)
})

test('Review shortcut only reveals an authorized pending card and never submits a decision', async (t) => {
  const { requests, select, element, stream, visibility, observers } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  const messages = [{ id: 'a', from: 'leader', body: 'Hello' }]
  const tool = { index: 0, kind: 'tool', task: 'test', body: 'npm test', gate: 'gate', attempt: 'attempt' }
  const prompt = { decisions: ['Approve?'], approvals: [tool] }
  const review = element('#review-pending')
  const main = element('main')
  live.page(messages, false, prompt)
  await setImmediate()
  assert.ok(review.hidden)
  assert.doesNotMatch(element('#content').text, /npm test/)
  live.page(messages, false, prompt, ['approval'])
  await setImmediate()
  assert.ok(review.hidden)
  const card = element('#content').querySelector('aside')!
  let jumped = false
  Object.assign(card, {
    getBoundingClientRect: () => (jumped ? { top: 10, bottom: 70 } : { top: -150, bottom: -10 }),
    scrollIntoView: () => {
      jumped = true
    },
  })
  main.dispatchEvent(new Event('scroll'))
  assert.equal(review.hidden, false)
  assert.equal(review.textContent, 'Review 1 approval')
  review.onclick!()
  assert.ok(jumped)
  observers.get(main)!()
  assert.ok(review.hidden)
  jumped = false
  main.dispatchEvent(new Event('scroll'))
  live.page(messages, false)
  await setImmediate()
  assert.ok(review.hidden)
  review.onclick!()
  assert.equal(jumped, false)
  visibility(true)
  visibility(false)
  assert.ok(requests.every((r) => r.url.startsWith('/events')))
})

test('Shell polling follows new output only while pinned to the bottom', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { requests, element, stream } = remotePage(t)
  stream(0)('Run list', undefined, ['terminal'])
  await setImmediate()
  element('nav').children[2].onclick!()
  const panel = element('#content')
  panel.find((el) => el.tag === 'button' && el.text.includes('Terminal'))!.onclick!()
  const screen = panel.querySelector('.console')!
  const handle = { terminalId: 'shell', daemonEpoch: 'epoch' }
  requests.findLast((r) => r.url === '/terminals')!.reply(Response.json({ items: [handle] }))
  await setImmediate()
  panel.find((el) => el.tag === 'button' && el.text.includes('Shell 1'))!.onclick!()
  async function output(line: string) {
    const req = requests.at(-1)!
    assert.equal(req.url, '/terminals/shell/' + (line === 'Running' ? 'attach' : 'read'))
    req.reply(
      Response.json({
        ...handle,
        status: line === 'Running' ? 'attached' : 'screen',
        controllerId: 'writer',
        generation: 1,
        next: 0,
        lines: [line],
      }),
    )
    await setImmediate()
    assert.equal(screen.textContent, line)
  }
  await output('Running')
  assert.equal(screen.scrollTop, screen.scrollHeight)
  screen.scrollTop = 64
  t.mock.timers.tick(850)
  await output('Testing')
  assert.equal(screen.scrollTop, 64)
  screen.scrollTop = screen.scrollHeight - screen.clientHeight
  t.mock.timers.tick(850)
  await output('Complete')
  assert.equal(screen.scrollTop, screen.scrollHeight)
  click(panel, '40 cols')
  const resize = requests.at(-1)!
  assert.equal(resize.url, '/terminals/shell/resize')
  assert.deepEqual(JSON.parse(resize.body!), {
    daemonEpoch: 'epoch',
    controllerId: 'writer',
    generation: 1,
    cols: 40,
    rows: 26,
  })
  click(panel, 'Detach')
  resize.reply(Response.json({ status: 'screen', lines: ['Late screen'], next: 0 }))
  await setImmediate()
  assert.equal(screen.textContent, 'Complete')
})

test('Remote merges earlier messages with live replies, expands once and ignores late pages after navigation', async (t) => {
  const { element, select, stream, requests } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  const first = { id: 'b', from: 'leader', body: 'short', truncated: true }
  const next = { id: 'c', from: 'leader', body: 'latest' }
  live.page([first, next], true)
  await setImmediate()
  const main = element('main')
  const content = element('#content')
  main.scrollTop = 250
  main.dispatchEvent(new Event('scroll'))
  main.scrollTop = 40
  main.dispatchEvent(new Event('scroll'))
  assert.equal(requests[2].url, '/history/demo/before/b')
  live.page([next, { id: 'd', from: 'leader', body: 'new reply' }], true)
  await setImmediate()
  requests[2].reply(Response.json({ messages: [{ id: 'a', from: 'user', body: 'earlier' }], hasMore: true }))
  await setImmediate()
  assert.match(content.text, /earlier.*short.*latest.*new reply/)
  assert.equal(content.text.split('latest').length, 2)
  const expanding = click(content, 'Show more')
  assert.equal(requests[3].url, '/history/demo/message/b')
  requests[3].reply(Response.json({ messages: [{ id: 'b', body: 'complete answer' }] }))
  await expanding
  assert.match(content.text, /complete answer/)
  await click(content, 'Show less')
  assert.doesNotMatch(content.text, /complete answer/)
  await click(content, 'Show more')
  assert.equal(requests.length, 4)
  const loading = click(content, 'Load earlier messages')
  select('another')
  requests[4].reply(Response.json({ messages: [{ id: 'z', body: 'wrong run' }], hasMore: false }))
  await loading
  assert.doesNotMatch(content.text, /wrong run|complete answer/)
})

test('A reload never retries an incomplete upload and recovers text only after checking the receipt', async (t) => {
  const id = crypto.randomUUID()
  const key = 'fleet.v1.draft.' + JSON.stringify(['phone', 'demo', 'chat-v3', { name: 'leader', expected: 'turn' }])
  const storage = new Map([[key, JSON.stringify({ requestId: id, message: 'Review this', hasFiles: true })]])
  const { element, stream, select, requests } = remotePage(t, '', storage)
  stream(0)('List')
  await setImmediate()
  select('demo')
  stream(1)('Ready', 'demo', ['chat'])
  await setImmediate()
  const dock = element('#dock')
  assert.doesNotMatch(dock.text, /Retry/)
  assert.match(dock.text, /Check delivery/)
  const check = click(element('#content'), 'Check delivery')
  assert.equal(requests[2].url, '/actions/receipt')
  requests[2].reply(Response.json({ status: 'unknown' }))
  await check
  click(element('dialog'), 'Keep text as new draft')
  assert.equal(dock.querySelector('textarea')!.value, 'Review this')
  assert.deepEqual(JSON.parse(storage.get(key)!), { message: 'Review this', hasFiles: true })
  await click(dock, '')
  assert.equal(requests.length, 3)
})

test('Team routing preserves drafts, rejects ambiguous mentions and keeps peer queue status until claimed', async (t) => {
  const { element, select, requests, stream } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  live.team(true, true)
  await setImmediate()
  const dock = element('#dock')
  const field = () => dock.querySelector('textarea')!
  const type = (s: string) => {
    field().value = s
    field().oninput!()
  }
  type('@claude hello')
  await click(dock, '')
  assert.equal(requests.length, 2)
  live.team()
  await setImmediate()
  assert.ok(element('#content').querySelector('.queued-label'))
  live.team(false)
  await setImmediate()
  assert.ok(!element('#content').querySelector('.queued-label'))
  type('Codex draft')
  click(dock, '＋')
  const claude = element('#extras').find((e) => e.tag === 'button' && e.text.includes('@claude'))!
  assert.equal(claude.querySelector('img')?.className, 'brand claude')
  claude.onclick!()
  assert.equal(field().value, '')
  type('@codex ')
  assert.equal(field().value, 'Codex draft')
  type('@cl')
  click(dock, '@claude')
  assert.equal(field().value, '')
  type('review this')
  const sent = click(dock, '')
  const body = JSON.parse(requests[2].body!)
  assert.equal(body.runId, 'peer1')
  assert.equal(body.expected, 'unique-peer1')
  assert.equal(body.message, 'review this')
  requests[2].reply(Response.json({ status: 'queued', id: 'added' }))
  await sent
})

test('Worker activity opens the live team panel without changing the addressed draft or granting controls', async (t) => {
  const { stream, element, select, requests } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  const leader = { name: 'leader', state: 'idle', tool: 'codex', expected: 'current' }
  const worker = { name: 'api', state: 'running', tool: 'claude', expected: 'one', actions: 1, recent: ['started'] }
  const panel = element('#content')
  const show = async (state: string, allow: string[]) => {
    live.page([], false, { participants: [leader, { ...worker, state }] }, allow)
    await setImmediate()
  }
  await show('running', ['chat'])
  const draft = element('#dock').querySelector('textarea')!
  draft.value = 'For the leader'
  draft.oninput!()
  const row = panel.find((n) => n.className === 'agent' && n.text.includes('api'))!
  let revealed = false
  Object.assign(row, {
    scrollIntoView: () => {
      revealed = true
    },
  })
  click(panel, '1 agent working · View activity ↑')
  assert.ok(revealed)
  assert.ok(panel.querySelector('details')!.open)
  assert.equal(element('#dock').querySelector('textarea'), draft)
  assert.equal(draft.value, 'For the leader')
  await show('running', [])
  assert.ok(panel.querySelector('details')!.open)
  assert.doesNotMatch(panel.text, /Message|Stop/)
  await show('done', [])
  assert.doesNotMatch(panel.text, /View activity/)
  assert.equal(requests.length, 2)
})

test('Host shows stream health and interruption type without saving diagnostics or exposing errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { stream, requests, element, network, storage } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  element('nav').children[2].onclick!()
  const panel = element('#content')
  panel.find((el) => el.tag === 'button' && el.text.includes('Host'))!.onclick!()
  const live = stream(requests.length - 1)
  live('Private project')
  await setImmediate()
  const details = () => panel.querySelector('.connection-info')!.text
  assert.match(details(), /Live.*Last update.*First snapshot \d+ ms/)
  network(false)
  assert.match(details(), /Offline/)
  network(true)
  requests.at(-1)!.reply(new Response('private gateway error', { status: 429 }))
  await setImmediate()
  assert.match(details(), /Rate limited/)
  t.mock.timers.tick(3750)
  const recovered = stream(requests.length - 1)
  recovered.heartbeat()
  await setImmediate()
  assert.match(details(), /Connecting/)
  recovered('Private project')
  await setImmediate()
  assert.match(details(), /Live.*Last interruption: Rate limited/)
  assert.doesNotMatch(details(), /private|paired-device|phone/i)
  assert.equal(storage.size, 0)
})

test('Long drafts expand in place, survive live snapshots and cannot submit during IME composition', async (t) => {
  const { element, stream, select, requests } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  live('Ready', 'demo', ['chat'])
  await setImmediate()
  const dock = element('#dock')
  const field = dock.querySelector('textarea')!
  const expand = dock.querySelector('.expand')!
  assert.ok(expand.hidden)
  field.value = '请检查工作区\n'.repeat(40)
  field.oninput!()
  assert.equal(expand.hidden, false)
  click(dock, 'Expand')
  assert.equal(expand.attributes.get('aria-expanded'), 'true')
  live('Updated', 'demo', ['chat'])
  await setImmediate()
  assert.equal(dock.querySelector('textarea'), field)
  field.dispatchEvent(new Event('compositionstart'))
  field.oninput!()
  await click(dock, '')
  assert.equal(requests.length, 2)
  field.dispatchEvent(new Event('compositionend'))
  field.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))
  assert.equal(expand.attributes.get('aria-expanded'), 'false')
  const text = field.value
  const sent = click(dock, '')
  assert.match(dock.text, /Sending…/)
  assert.equal(JSON.parse(requests[2].body!).message, text)
  requests[2].reply(new Response(null, { status: 503 }))
  await setImmediate()
  assert.match(dock.text, /Checking delivery…/)
  assert.equal(requests[3].url, '/actions/receipt')
  requests[3].reply(Response.json({ status: 'queued', id: 'ok' }))
  await sent
  assert.equal(field.value, '')
  assert.ok(expand.hidden)
  assert.equal(requests.filter((r) => r.url === '/actions/chat').length, 1)
})

test('Remote shows queue status only in the conversation until the reply starts', async (t) => {
  const { element, select, requests, stream } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  stream(1)('Ready', 'demo', ['chat'])
  await setImmediate()
  const dock = element('#dock')
  dock.querySelector('textarea')!.value = 'Hello'
  const sent = click(dock, '')
  assert.equal(requests[2].url, '/actions/chat')
  assert.doesNotMatch(dock.text, /Submitting/)
  assert.ok(dock.find((e) => e.attributes.get('aria-busy') === 'true'))
  requests[2].reply(Response.json({ status: 'queued', id: 'message' }))
  await sent
  assert.ok(element('#notice').hidden)
  const live = stream(3)
  live('', 'demo', ['chat'], 'Hello')
  await setImmediate()
  const status = element('#content').find((el) => el.className === 'reply-status')
  assert.equal(status?.textContent, 'Message queued…')
  assert.equal(status.hidden, false)
  live.preview('Hi there!')
  await setImmediate()
  assert.ok(status.hidden)
  assert.ok(element('#notice').hidden)
})

test('Remote replaces a streamed reply in place and reconciles it with the saved reply', async (t) => {
  const { element, select, stream, visibility } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const live = stream(1)
  live('', 'demo', [], 'Test prompt')
  await setImmediate()
  const content = element('#content')
  assert.match(content.text, /Message queued/)
  live.preview('First')
  await setImmediate()
  const reply = content.find((el) => el.className === 'reply')
  assert.ok(reply)
  assert.match(reply.text, /First/)
  live.preview('First words')
  await setImmediate()
  assert.equal(
    content.find((el) => el.className === 'reply'),
    reply,
  )
  assert.match(reply.text, /First words/)

  const main = element('main')
  main.scrollTop = 120
  visibility(true)
  main.scrollTop = 0
  visibility(false)
  const resumed = stream(2)
  resumed('', 'demo', [], 'Test prompt', 'First words')
  await setImmediate()
  assert.equal(main.scrollTop, 120)
  assert.equal(content.children.filter((el) => el.className === 'reply').length, 1)

  main.scrollTop = 300
  visibility(true)
  main.scrollTop = 0
  main.scrollHeight = 800
  visibility(false)
  const pinned = stream(3)
  pinned('', 'demo', [], 'Test prompt', 'First words, now longer')
  await setImmediate()
  assert.equal(main.scrollTop, 800)
  pinned('First words, complete', 'demo', [], 'Test prompt')
  await setImmediate()
  const final = content.children.filter((el) => el.className === 'reply')
  assert.equal(final.length, 1)
  assert.match(final[0].text, /First words, complete/)
  assert.doesNotMatch(final[0].text, /Replying/)
})

test('Remote formats agent prose without interpreting HTML, registering external images, or rewriting user text', async (t) => {
  const { element, stream, select } = remotePage(t)
  stream(0)('Run list')
  await setImmediate()
  select('demo')
  const reply = [
    '## Result',
    '',
    '- **Done**',
    '',
    '| A | B |',
    '| --- | --- |',
    '| one | two |',
    '',
    '```sh',
    'echo hello',
    '```',
    '',
    '[docs](https://example.com) · [bad](data:text/plain,no) · ![image](https://example.com/image.png)',
    '',
    '<div>Literal HTML</div>',
  ].join('\n')
  stream(1)(reply, 'demo', [], '**my original text**')
  await setImmediate()
  const content = element('#content')
  const markdown = content.find((el) => el.className === 'markdown')
  assert.ok(markdown)
  for (const [tag, text] of [
    ['h3', 'Result'],
    ['strong', 'Done'],
    ['table', 'one'],
    ['pre', 'echo hello'],
  ])
    assert.match(markdown.find((el) => el.tag === tag)?.text ?? '', new RegExp(text))
  assert.equal(markdown.find((el) => el.tag === 'a')?.attributes.get('href'), 'https://example.com/')
  assert.equal(
    markdown.find((el) => el.tag === 'a' && el.text.includes('bad')),
    undefined,
  )
  assert.equal(
    markdown.find((el) => el.tag === 'img'),
    undefined,
  )
  assert.match(markdown.text, /image/)
  assert.match(markdown.text, /<div>Literal HTML<\/div>/)
  assert.equal(
    content.find((el) => el.tag === 'p' && el.textContent === '**my original text**')?.textContent,
    '**my original text**',
  )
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
  assert.match(element('#content').text, /Activity/)
  firstLookup.reply(Response.json(result))
  await abandoned
  assert.match(element('#content').text, /Activity/)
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

test('Remote clears scanned codes from history and waits for confirmation before updating a device', async (t) => {
  const code = 'abcdef0123456789'
  const { element, requests, location } = remotePage(t, '#pair=' + code)
  assert.equal(location.hash, '')
  assert.equal(requests.length, 0)
  assert.equal(element('#code').value, code)
  assert.equal(element('form').hidden, false)
  const form = element('form') as Element & { onsubmit: (event: Event) => void }
  form.onsubmit(new Event('submit'))
  assert.equal(requests[0].url, '/pair')
  assert.equal(requests[0].body, code)
  requests[0].reply(new Response(null, { status: 401, headers: { 'X-Fleet-Device': 'expired' } }))
  await setImmediate()
  assert.equal(element('#code').value, code)
  assert.equal(requests.length, 1)
  assert.match(element('#error').textContent, /Previous access expired/)
})

test('offline send requires consent, persists and drains once after the paired stream returns', async (t) => {
  const page = remotePage(t)
  const { dialog } = await draftChat(page, 'Only once')
  Object.assign(page.window, { confirm: () => true })
  page.network(false)
  await click(dialog, '')
  assert.match([...page.storage.values()].join(''), /Only once/)
  page.network(true)
  const send = page.stream(1)
  send('Back', undefined, ['create'])
  send('Another event', undefined, ['create'])
  await setImmediate()
  assert.equal(page.requests.length, 3)
  assert.equal(page.requests[2].url, '/actions/create')
  assert.equal(JSON.parse(page.requests[2].body!).message, 'Only once')
  page.requests[2].reply(Response.json({ status: 'queued', runId: 'demo' }))
  await setImmediate()
  assert.equal([...page.storage.keys()].filter((k) => k.startsWith('fleet.v1.draft.')).length, 0)
})

test('a second tab cannot send a withdrawn offline instruction and the draft survives reload', async (t) => {
  const first = remotePage(t)
  const { dialog } = await draftChat(first, 'Keep this private')
  Object.assign(first.window, { confirm: () => true })
  first.network(false)
  await click(dialog, '')
  const second = remotePage(t, '', first.storage)
  second.stream(0)('Same device', undefined, [])
  await setImmediate()
  first.element('nav').children[1].onclick?.()
  assert.match(first.content(), /Queued on phone/)
  assert.doesNotMatch(first.content(), /All caught up/)
  await click(first.element('#content'), 'Return to drafts')
  assert.match(first.content(), /All caught up/)
  second.network(false)
  second.network(true)
  second.stream(1)('Online', undefined, ['create'])
  await setImmediate()
  assert.equal(second.requests.length, 2)
  const fresh = remotePage(t, '', first.storage)
  fresh.stream(0)('Reload', undefined, ['create'])
  await setImmediate()
  click(fresh.element('#content'), '＋ New chat')
  assert.equal(fresh.element('dialog').find((el) => el.tag === 'textarea')?.value, 'Keep this private')
  assert.equal(fresh.element('dialog').find((el) => el.tag === 'select')?.value, 'codex')
})

test('a project selection survives reload, offline delivery and a gateway rollback', async (t) => {
  const storage = new Map<string, string>()
  const legacy = 'fleet.v1.draft.' + JSON.stringify(['phone', '', 'create', {}])
  storage.set(legacy, JSON.stringify({ message: 'Legacy draft', agent: 'codex' }))
  async function open() {
    const page = remotePage(t, '', storage)
    page.stream(0).folder(false, true)
    await setImmediate()
    click(page.element('#content'), '＋ New chat')
    const dialog = page.element('dialog')
    page.requests[1].reply(Response.json({ members: ['web', 'api'] }))
    await setImmediate()
    const field = dialog.querySelector('textarea')!
    const web = dialog.querySelector('input')!
    return { page, dialog, field, web }
  }
  const first = await open()
  assert.equal(first.field.value, 'Legacy draft')
  assert.match(first.dialog.text, /original folder/)
  first.web.checked = true
  first.web.onchange!()
  first.field.value = ''
  first.field.oninput!()
  assert.equal(storage.has(legacy), false)
  const { page, dialog, field, web } = await open()
  assert.equal(web.checked, true)
  assert.match(dialog.text, /Isolated worktrees · web/)
  field.value = 'Only change web'
  field.oninput!()
  Object.assign(page.window, { confirm: () => true })
  page.network(false)
  await click(dialog, '')
  assert.equal(storage.has(legacy), false)
  const fresh = remotePage(t, '', storage)
  fresh.stream(0).folder(false, true)
  await setImmediate()
  const sent = fresh.requests[1]
  assert.equal(sent.url, '/actions/create')
  assert.equal(JSON.parse(sent.body!).members, 'web')
  assert.equal(storage.has(legacy), false)
  sent.reply(Response.json({ status: 'queued', runId: 'task' }))
  await setImmediate()
  assert.equal(storage.size, 0)
})

test('an offline request queued during rollback remains separate from the project draft', async (t) => {
  const storage = new Map<string, string>()
  const legacy = 'fleet.v1.draft.' + JSON.stringify(['phone', '', 'create', {}])
  const current = 'fleet.v1.draft.' + JSON.stringify(['phone', '', 'create-v3', {}])
  const scoped = JSON.stringify({ message: 'Project work', members: 'web', agent: 'codex' })
  storage.set(current, scoped)
  const body = { requestId: crypto.randomUUID(), message: 'Folder work', agent: 'codex' }
  storage.set(legacy, JSON.stringify({ ...body, outbox: { time: 1, body } }))
  const page = remotePage(t, '', storage)
  page.stream(0).folder(false, true)
  await setImmediate()
  assert.equal(page.requests[1].url, '/actions/create')
  assert.deepEqual(JSON.parse(page.requests[1].body!), body)
  page.requests[1].reply(Response.json({ status: 'queued', runId: 'chat' }))
  await setImmediate()
  assert.deepEqual([...storage], [[current, scoped]])
  click(page.element('#content'), '＋ New chat')
  assert.equal(page.element('dialog').querySelector('textarea')?.value, 'Project work')
  assert.match(page.element('dialog').text, /Isolated worktrees · web/)
})

test('Activity checks both uncertain create receipts without resending either after rollback', async (t) => {
  const storage = new Map<string, string>()
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  for (const [index, kind] of ['create-v2', 'create'].entries()) {
    const key = 'fleet.v1.draft.' + JSON.stringify(['phone', '', kind, {}])
    storage.set(key, JSON.stringify({ message: 'Message ' + index, agent: 'codex', requestId: ids[index] }))
  }
  const page = remotePage(t, '', storage)
  page.stream(0).folder(false, true)
  await setImmediate()
  page.element('nav').children[1].onclick?.()
  const activity = page.element('#content')
  for (const [index, requestId] of ids.entries()) {
    const item = activity.find((el) => el.tag === 'section' && el.text.includes('Message ' + index))
    assert.ok(item)
    const receipt = click(item, 'Check delivery')
    const sent = page.requests.at(-1)!
    assert.equal(sent.url, '/actions/created')
    assert.deepEqual(JSON.parse(sent.body!), { requestId })
    sent.reply(Response.json({ status: 'queued', runId: 'demo' }))
    await receipt
    assert.equal(storage.size, 1 - index)
    if (index === 0) {
      page.stream(page.requests.length - 1)('Run', 'demo', ['create'])
      await setImmediate()
      page.element('nav').children[1].onclick?.()
      page.stream(page.requests.length - 1).folder(false, true)
      await setImmediate()
    }
  }
  assert.ok(page.requests.every((req) => req.url !== '/actions/create'))
})

test('GitHub PR taps use ordinary HTTPS links in chat and in the saved Run', async (t) => {
  const page = remotePage(t)
  page.stream(0)('Run list')
  await setImmediate()
  page.select('demo')
  const live = page.stream(1)
  const url = 'https://github.com/Acme/Example/pull/42'
  const pr = { repo: 'Acme/Example', number: 42 }
  const reply =
    '已提交：' +
    url +
    '、https://github.com/Acme/Example/pull/43，请查收。 [Review](' +
    url +
    '/files#diff-123) [Other](https://github.com.example/abc)'
  live(reply, 'demo', [], undefined, undefined, pr)
  await setImmediate()
  const root = page.element('#content')
  const anchor = (name: string) => root.find((el) => el.tag === 'a' && el.text.trim() === name)
  assert.equal(anchor(url)?.attributes.get('href'), url)
  const other = 'https://github.com/Acme/Example/pull/43'
  assert.equal(anchor(other)?.attributes.get('href'), other)
  // The mock joins elements with spaces. Inline text in a real paragraph has no such separators.
  const paragraph = root.querySelector('article')!.querySelector('p')!
  assert.match(paragraph.children.map((node) => node.text).join(''), /，请查收。/)
  assert.equal(anchor('Review')?.attributes.get('href'), url + '/files#diff-123')
  assert.equal(anchor('Other')?.attributes.get('target'), '_blank')
  assert.equal(anchor('GitHub PR #42'), undefined)
  live(reply, 'demo', ['code'], undefined, undefined, pr)
  await setImmediate()
  for (const [label, path] of [
    [url, ''],
    ['GitHub PR #42', ''],
    ['Files changed', '/files'],
    ['Checks', '/checks'],
  ]) {
    const link = anchor(label)
    assert.equal(link?.attributes.get('href'), url + path)
    assert.equal(link?.attributes.has('target'), false)
    assert.equal(link?.attributes.get('rel'), 'noopener noreferrer')
  }
  live(reply, 'demo', ['code'], undefined, undefined, { ...pr, repo: 'Acme/..' })
  await setImmediate()
  assert.equal(anchor('GitHub PR #42'), undefined)
  assert.equal(page.requests.length, 2)
})

test('going into the background while waiting for a draft lock preserves the offline request', async (t) => {
  const page = remotePage(t)
  const { dialog } = await draftChat(page, 'Later')
  Object.assign(page.window, { confirm: () => true })
  page.network(false)
  await click(dialog, '')
  let unlock!: () => void
  const wait = new Promise<void>((resolve) => {
    unlock = resolve
  })
  Object.assign(page.navigator, { locks: { request: (_key: string, fn: () => unknown) => wait.then(fn) } })
  page.network(true)
  page.stream(1)('Online', undefined, ['create'])
  await setImmediate()
  page.visibility(true)
  unlock()
  await setImmediate()
  assert.equal(page.requests.length, 2)
  assert.match([...page.storage.values()].join(''), /outbox/)
  page.visibility(false)
  page.stream(2)('Back', undefined, ['create'])
  await setImmediate()
  assert.equal(page.requests[3].url, '/actions/create')
  page.requests[3].reply(Response.json({ status: 'queued', runId: 'demo' }))
  await setImmediate()
  assert.equal(page.requests.length, 4)
  assert.doesNotMatch([...page.storage.values()].join(''), /Later/)
})

test('A late model refresh cannot redirect a new chat or lose its text', async (t) => {
  const { element, requests, stream } = remotePage(t)
  const live = stream(0)
  const update = async (agents: string[]) => {
    live.chats([], undefined, agents)
    await setImmediate()
  }
  await update(['codex', 'agy'])
  const content = element('#content')
  const field = content.querySelector('textarea')!
  field.value = '@agy first'
  field.oninput!()
  await update(['codex'])
  field.value += ' more'
  field.oninput!()
  await click(content, '')
  assert.equal(requests.length, 1)
  await update(['codex', 'agy'])
  const sent = click(content, '')
  const body = JSON.parse(requests[1].body!)
  assert.equal(body.agent, 'agy')
  assert.equal(body.message, 'first more')
  requests[1].reply(Response.json({ status: 'queued', runId: 'new' }))
  await sent
})

test('the first chat can start directly with the chosen agent and keeps its delivery receipt', async (t) => {
  const { element, requests, stream } = remotePage(t)
  const send = stream(0)
  send.chats([])
  await setImmediate()
  const first = element('#content')
  const editor = first.querySelector('textarea')!
  assert.ok(editor)
  assert.equal(element('dialog').open, false)
  editor.value = 'Check the frontend'
  editor.oninput!()
  send.chats([], undefined, ['codex', 'agy'])
  await setImmediate()
  assert.equal(first.querySelector('textarea'), editor)
  assert.equal(first.querySelector('select')?.value, 'codex')
  assert.match(first.querySelector('select')!.text, /Antigravity/)

  const sent = click(first, '')
  assert.equal(requests[1].url, '/actions/create')
  const payload = JSON.parse(requests[1].body!)
  assert.equal(payload.agent, 'codex')
  assert.equal(payload.message, 'Check the frontend')
  assert.ok(payload.requestId)
  send.chats([{ id: 'first', title: 'Check the frontend', needs: 0, state: 'running' }])
  await setImmediate()
  assert.equal(first.querySelector('textarea'), editor)
  requests[1].reply(Response.json({ status: 'queued', runId: 'first' }))
  await sent
  assert.equal(requests[2].url, '/events/first')
})

test('an uncertain first message can be retried with its original body and request ID', async (t) => {
  const { element, requests, stream } = remotePage(t)
  const live = stream(0)
  live.chats([])
  await setImmediate()
  const first = element('#content')
  const editor = first.querySelector('textarea')!
  editor.value = 'Check the frontend'
  editor.oninput!()
  const sent = click(first, '')
  requests[1].reply(new Response(null, { status: 503 }))
  await setImmediate()
  requests[2].reply(Response.json({ status: 'unknown' }))
  await sent
  const check = click(first, 'Check delivery')
  requests[3].reply(Response.json({ status: 'unknown' }))
  await check
  const sheet = element('dialog')
  click(sheet, 'Review and retry')
  assert.equal(sheet.querySelector('textarea')!.value, editor.value)
  live.chats([], undefined, ['codex', 'agy'])
  await setImmediate()
  assert.equal(sheet.find((el) => el.textContent === 'Retry')!.disabled, false)
  const retry = click(sheet, 'Retry')
  assert.equal(requests[4].url, '/actions/create')
  assert.equal(requests[4].body, requests[1].body)
  requests[4].reply(Response.json({ status: 'queued', runId: 'first' }))
  await retry
  assert.equal(requests[5].url, '/events/first')
})

test('backgrounding hides project and search text without losing the current filter', async (t) => {
  const { element, stream, visibility } = remotePage(t)
  stream(0)('Private repository')
  await setImmediate()
  element('#search').onclick!()
  const filter = element('#filter')
  filter.value = 'Demo'
  filter.oninput!()
  assert.equal(filter.hidden, false)
  visibility(true)
  assert.equal(filter.hidden, true)
  assert.equal(element('#project').textContent, 'Fleet Server')
  visibility(false)
  stream(1)('Private repository')
  await setImmediate()
  assert.equal(filter.value, 'Demo')
  assert.equal(filter.hidden, false)
  assert.equal(element('#project').textContent, 'Private repository')
})

test('Activity puts decisions and blocked chats before running and completed turns', async (t) => {
  const { element, stream, content, requests } = remotePage(t)
  const runs = ['idle', 'running', 'blocked', 'idle', 'idle'].map((state, i) => ({
    state,
    id: String(i),
    title: ['Finished', 'Building', 'Paused', 'Question', 'Quiet'][i],
    needs: i === 3 ? 1 : 0,
    finished: i === 0,
    agents: 1,
  }))
  stream(0).chats(runs)
  await setImmediate()
  assert.match(content(), /Chats.*Quiet/)
  element('nav').children[1].onclick!()
  assert.match(content(), /Needs you.*Paused.*Question.*In progress.*Building.*Recent.*Finished/)
  assert.doesNotMatch(content(), /Quiet/)
  assert.equal(element('nav').children[1].querySelector('span')!.textContent, '2')
  element('#content').find((e) => e.tag === 'button' && e.text.includes('Question'))!.onclick!()
  assert.equal(requests.at(-1)!.url, '/events/3')
})

test('Code hides non-reviewable chats, redundant selectors and empty local patches for a published PR', async (t) => {
  const { element, stream, requests, content } = remotePage(t)
  const send = stream(0)
  send.folder(false)
  await setImmediate()
  element('nav').children[2].onclick!()
  const panel = element('#content')
  assert.match(content(), /Host/)
  assert.doesNotMatch(content(), /Code|Terminal/)
  stream(1).folder(true)
  await setImmediate()
  const code = panel.find((e) => e.tag === 'button' && e.text.includes('Code'))
  assert.ok(code)
  code.onclick!()
  const picker = (name: string) => panel.find((e) => e.attributes.get('aria-label') === name)!
  assert.ok(picker('Compare changes').hidden)
  assert.doesNotMatch(content(), /Plain chat/)
  const summary = requests.find((r) => r.url === '/actions/repository')!
  assert.equal(JSON.parse(summary.body!).runId, 'task')
  summary.reply(Response.json({ members: ['web'] }))
  await setImmediate()
  assert.ok(picker('Task repository').hidden)
  const member = requests.find((r) => r.body?.includes('"member":"web"'))!
  assert.equal(JSON.parse(member.body!).runId, 'task')
  member.reply(
    Response.json({
      head: 'abcd1234',
      branch: 'fleet/example',
      diff: '',
      files: ['file'],
      total: 1,
      log: 'fix',
      target: { repo: 'Acme/Example', branch: 'fleet/example', base: 'main' },
      pr: { number: 42, head: 'abcd1234', state: 'OPEN' },
    }),
  )
  await setImmediate()
  assert.match(content(), /GitHub PR #42/)
  assert.doesNotMatch(content(), /Uncommitted changes|No changes|Authorize publication/)
  const update = stream(requests.findLastIndex((r) => r.url === '/events'))
  const preview = element('#preview')
  const opened = click(panel, 'file')
  requests.at(-1)!.reply(Response.json({ body: 'one\r\ntwo\n' }))
  await opened
  assert.equal(preview.querySelector('.line-numbers')?.text, '1\n2')
  assert.equal(preview.querySelector('code')?.text.trim(), 'one\ntwo')
  preview.find((el) => el.attributes.get('aria-label') === 'Back to files')!.onclick!()
  const reading = click(panel, 'file')
  const file = requests.at(-1)!
  assert.equal(element('#preview').open, true)
  update.folder(true, false, 'another')
  await setImmediate()
  assert.equal(element('#preview').open, false)
  file.reply(Response.json({ body: 'outdated file' }))
  await reading
  assert.doesNotMatch(element('#preview').text, /outdated file/)
  assert.match(element('#notice').text, /no longer available/)
  panel.find((e) => e.tag === 'button' && e.text.includes('Code'))!.onclick!()
  const refreshed = requests.findLast((r) => r.url === '/actions/repository')!
  assert.equal(JSON.parse(refreshed.body!).runId, 'another')
})

test('Mobile keeps one active tab, reorders destinations per pairing and returns from settings', async (t) => {
  const storage = new Map<string, string>()
  async function home(allow: string[]) {
    const page = remotePage(t, '', storage, ['conversations'])
    page.stream(0)('Workspace', undefined, allow)
    await setImmediate()
    return page
  }
  const allow = ['chat', 'create']
  const page = await home(allow)
  const { element, requests } = page
  const nav = element('nav')
  const panel = element('#more-panel')
  const current = () => nav.children.filter((control) => control.attributes.get('aria-current') === 'true')
  const order = (root: Element) => root.children.filter((el) => !el.hidden).map((el) => el.textContent)
  const feed = nav.querySelector('.feed-tab')!
  const more = nav.querySelector('.more-tab')!
  assert.deepEqual(order(nav), ['Updates', 'Bots', 'Chats', 'Activity', 'More'])
  feed.click()
  requests.at(-1)!.reply(Response.json({ chats: [], bots: [] }))
  await setImmediate()
  assert.match(page.content(), /Home Mac/)
  assert.deepEqual(current(), [feed])
  element('#content').querySelector('.feed-settings')!.click()
  assert.match(page.content(), /Settings.*Home Mac/)
  element('#back').click()
  assert.deepEqual(current(), [feed])
  more.click()
  assert.deepEqual(current(), [more])
  assert.doesNotMatch(panel.text, /Terminal|Code/)
  const grip = panel.find((el) => el.attributes.get('aria-label') === 'Reorder Activity')!
  grip.onkeydown!({ key: 'ArrowDown', preventDefault() {} })
  click(panel, 'Done')
  assert.deepEqual(current(), [feed])
  assert.deepEqual(order(nav), ['Updates', 'Bots', 'Chats', 'Usage', 'More'])
  const fresh = await home(allow)
  assert.deepEqual(order(fresh.element('nav')), order(nav))
  more.click()
  click(panel, 'Reset')
  click(panel, 'Settings')
  assert.match(page.content(), /Settings.*Home Mac/)
  element('#back').click()
  assert.deepEqual(order(nav), ['Updates', 'Bots', 'Chats', 'Activity', 'More'])
  const restricted = await home(['read'])
  const limited = restricted.element('nav')
  limited.querySelector('.more-tab')!.click()
  assert.doesNotMatch(restricted.element('#more-panel').text, /Bots|Code|Terminal/)
})

test('Mobile settings persist for this phone, and a new snapshot preserves the usage filter', async (t) => {
  const storage = new Map<string, string>()
  const page = remotePage(t, '', storage, ['conversations'])
  const { element, requests, styles } = page
  const emit = page.stream(0)
  const frame = () => emit('Workspace', undefined, ['read', 'chat', 'create'])
  frame()
  await setImmediate()
  const menu = (label: string) => {
    element('nav').querySelector('.more-tab')!.click()
    click(element('#more-panel'), label)
  }
  const root = element('#content')
  const back = () => element('#back').click()
  menu('Settings')
  assert.doesNotMatch(root.text, /Terminal/)
  click(root, 'Appearance')
  click(root, 'Dark')
  assert.equal(styles.get('color-scheme'), 'dark')
  back()
  click(root, 'Chat')
  click(root, 'Serif')
  click(root, 'Relaxed')
  const size = root.querySelector('input')!
  size.value = '19'
  size.oninput!()
  back()
  back()
  const fresh = remotePage(t, '', storage, ['conversations'])
  assert.equal(fresh.styles.get('--chat-size'), '19px')
  assert.match(fresh.styles.get('--chat-font')!, /serif/)
  assert.equal(fresh.styles.get('--chat-leading'), '1.85')
  assert.equal(fresh.styles.get('color-scheme'), 'dark')
  assert.ok(!requests.some((request) => request.url === '/conversations/usage'))
  const stats = [
    { tool: 'codex', chats: 2, turns: 4, reported: 3, tokens: 809 },
    { tool: 'pi', chats: 1, turns: 1, reported: 0, tokens: 0 },
  ]
  async function respond(url: string, body: unknown) {
    const request = requests.at(-1)!
    assert.equal(request.url, url ? '/conversations/' + url : '/conversations')
    request.reply(Response.json(body))
    await setImmediate()
  }
  menu('Usage')
  await respond('usage', stats)
  assert.match(root.text, /Overview.*3.*Chats.*5.*Replies.*809.*3 \/ 5/)
  click(root, 'Pi')
  const count = requests.length
  frame()
  await setImmediate()
  assert.equal(requests.length, count)
  assert.match(root.querySelector('.stats')!.text, /Not reported/)
  root.querySelector('.reload')!.click()
  await respond('usage', stats)
  assert.equal(root.querySelector('.pref-section')!.textContent, 'Pi')
  menu('Automations')
  await respond('automations', [{ conversation: 'x', paused: true, minutes: 5 }])
  await respond('', [{ conversation: 'x', title: 'Check' }])
  assert.match(root.text, /Check.*5 min.*Paused/)
  menu('Tasks')
  assert.match(root.text, /No tasks yet/)
  emit.chats([{ id: 'demo', title: 'Release', tasks: 2, done: 1 }])
  await setImmediate()
  assert.match(root.text, /Open.*Release.*1 \/ 2/)
  click(root, 'Release')
  assert.equal(page.client.history.state?.run, 'demo')
})

test('Mobile inbox overlaps startup, validates before paint and catches snapshots during a slow read', async (t) => {
  const page = remotePage(t, '', new Map(), ['conversations'])
  const { requests, element } = page
  const reads = () => requests.filter((r) => r.url === '/conversations/inbox')
  const respond = async (title: string) => {
    reads()
      .at(-1)!
      .reply(Response.json({ bots: [], chats: [{ conversation: 'c', title, agent: { tool: 'pi' } }] }))
    await setImmediate()
  }
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/events', '/conversations/inbox'],
  )
  const live = page.stream(0)
  await respond('Ready')
  assert.doesNotMatch(page.content(), /Ready/)
  live('Host', undefined, ['chat', 'create'])
  await setImmediate()
  assert.match(page.content(), /Ready/)
  assert.equal(reads().length, 1)
  element('#start').click()
  element('#back').click()
  assert.match(page.content(), /Ready/)
  const resumed = page.stream(requests.findLastIndex((r) => r.url === '/events'))
  resumed('Host', undefined, ['chat', 'create'])
  await setImmediate()
  assert.equal(reads().length, 2)
  resumed('Change', undefined, ['chat', 'create'])
  resumed('Another change', undefined, ['chat', 'create'])
  await setImmediate()
  await respond('Obsolete')
  assert.equal(reads().length, 3)
  assert.doesNotMatch(page.content(), /Obsolete/)
  await respond('Latest')
  assert.match(page.content(), /Latest/)
  assert.equal(reads().length, 3)
  page.visibility(true)
  page.visibility(false)
  assert.doesNotMatch(page.content(), /Latest/)
})

test('Mobile search filters completed chats, shows empty results and clears without leaving the tab', async (t) => {
  const page = remotePage(t, '', new Map(), ['conversations'])
  const { element, requests } = page
  page.stream(0)('Test', undefined, ['chat', 'create'])
  await setImmediate()
  element('nav').querySelector('.feed-tab')!.click()
  const inbox = requests.findLast((r) => r.url === '/conversations/inbox')!
  inbox.reply(
    Response.json({
      bots: [],
      chats: [{ conversation: 'c', state: 'idle', title: 'Find report', agent: { tool: 'claude' } }],
    }),
  )
  await setImmediate()
  const field = element('#lookup')
  field.value = 'report'
  field.oninput!()
  assert.match(element('#content').text, /Find report/)
  field.value = 'unknown'
  field.oninput!()
  assert.match(element('#content').text, /No matches/)
  element('#quick .search-field').querySelector('.clear-search')!.click()
  assert.equal(field.value, '')
  assert.match(element('#content').text, /Connection details/)
})

test('Phone filters mixed results locally and restores the same list when a sheet closes', async (t) => {
  const page = remotePage(t, '', new Map(), ['conversations'])
  const { element, requests } = page
  const inbox = {
    bots: [{ id: 'ab', name: 'Javis', role: 'Review changes', home: 'bot-home', previous: ['older'] }],
    chats: [
      { conversation: 'older', title: 'Javis in drawer', archived: true },
      { conversation: 'foreign', title: 'Javis on another device', archived: true },
      { conversation: 'bot-home', title: 'First prompt', unread: true, agent: { tool: 'pi' } },
      { conversation: 'other', title: 'Javis notes', unread: false, agent: { tool: 'pi' } },
    ],
  }
  const field = element('#lookup')
  const root = element('#content')
  const onlyUnread = element('#narrow')
  function search(text: string) {
    field.value = text
    field.oninput!()
  }
  async function respond() {
    requests.findLast((row) => row.url === '/conversations/inbox')!.reply(Response.json(inbox))
    await setImmediate()
  }
  page.stream(0)('Test', undefined, ['chat', 'create'])
  await setImmediate()
  const count = requests.length
  search('ja')
  await respond()
  assert.match(root.text, /Javis notes/)
  assert.doesNotMatch(root.text, /Javis in drawer/)
  assert.match(root.text, /Javis on another device.*Read only/)
  assert.doesNotMatch(root.text, /Demo/)
  search('Demo')
  assert.match(root.text, /Demo/)
  assert.doesNotMatch(root.text, /No matches/)
  search('missing')
  assert.match(root.text, /No matches/)
  search('JAVIS')
  onlyUnread.click()
  assert.match(root.text, /Javis/)
  assert.doesNotMatch(root.text, /Javis notes/)
  assert.equal(requests.length, count)
  element('main').scrollTop = 275
  element('#start').click()
  assert.equal(field.value, '')
  element('#back').click()
  await respond()
  assert.equal(field.value, 'JAVIS')
  assert.equal(onlyUnread.attributes.get('aria-pressed'), 'true')
  assert.equal(element('main').scrollTop, 275)
  assert.match(root.text, /Javis/)
  assert.doesNotMatch(root.text, /Javis notes/)
  element('nav').querySelector('.bots-tab')!.click()
  await respond()
  assert.equal(field.value, '')
  assert.equal(onlyUnread.attributes.get('aria-pressed'), 'false')
  search('changes')
  assert.match(root.text, /Javis/)
  assert.doesNotMatch(root.text, /No matches/)
})

test('A late inbox behind a new chat cannot erase collapsed groups or the return position', async (t) => {
  const page = remotePage(t, '', new Map(), ['conversations'])
  const { element, requests } = page
  const root = element('#content')
  const live = page.stream(0)
  const inbox = {
    bots: [{ id: 'ab', name: 'Javis', home: 'b' }],
    chats: [{ conversation: 'b', title: 'Briefing', agent: { tool: 'pi' } }],
  }
  const respond = async () => {
    requests.findLast((row) => row.url === '/conversations/inbox')!.reply(Response.json(inbox))
    await setImmediate()
  }
  live('Test', undefined, ['chat', 'create'])
  await setImmediate()
  await respond()
  root.querySelector('.chat-group')!.open = false
  element('main').scrollTop = 120
  live('Refresh', undefined, ['chat', 'create'])
  await setImmediate()
  element('#start').click()
  requests
    .findLast((row) => row.url === '/conversations/inbox')!
    .reply(Response.json({ bots: [], chats: [{ conversation: 'wrong', title: 'Late result' }] }))
  await setImmediate()
  assert.match(root.text, /Javis/)
  assert.doesNotMatch(root.text, /Late result/)
  element('#back').click()
  assert.match(root.text, /Javis/)
  assert.equal(root.querySelector('.chat-group')!.open, false)
  assert.equal(element('main').scrollTop, 120)
  await respond()
  assert.equal(root.querySelector('.chat-group')!.open, false)
  assert.equal(element('main').scrollTop, 120)
  root.querySelector('.run')!.click()
  element('#back').click()
  await respond()
  assert.equal(root.querySelector('.chat-group')!.open, false)
  assert.equal(element('main').scrollTop, 120)
})

test('Web opens a local draft, recovers a lost first receipt and reconnects to the exact Conversation', async (t) => {
  const storage = new Map<string, string>()
  const info = {
    host: 'server',
    origin: 'https://dev.example.ts.net',
    workspace: 'test',
    workspaceName: 'Test',
    page: 'https://dev.example.ts.net',
    id: 'phone',
    allow: ['chat', 'create', 'stop', 'approval'],
    uploads: { count: 6, bytes: 8388608 },
    features: ['conversations'],
  }
  const fresh = () => remotePage(t, '', storage, info.features)
  const first = fresh()
  const respond = async (page: typeof first, url: string, value: unknown) => {
    const request = url === '/descriptor' ? page.requests.findLast((row) => row.url === url)! : page.requests.at(-1)!
    assert.equal(request.url, url)
    request.reply(value instanceof Response ? value : Response.json(value))
    await setImmediate()
  }
  first.stream(0)('Host', undefined, info.allow)
  await setImmediate()
  const agent = { tool: 'claude', model: 'sonnet', images: true }
  const options = {
    agents: [
      { tool: 'claude', models: ['sonnet'], images: true, modes: ['ask', 'edit', 'auto'] },
      {
        tool: 'pi',
        provider: 'sample',
        models: ['chat'],
        images: false,
        requiredModel: true,
        modes: ['text'],
        locked: ['read', 'edit', 'auto'],
      },
    ],
    bots: [],
  }
  await respond(first, '/conversations/inbox', { bots: [], chats: [] })
  first.element('#start').onclick!()
  assert.ok(first.element('header').hidden && first.element('nav').hidden)
  assert.ok(first.element('#content').querySelector('.sheet-loading'))
  await respond(first, '/descriptor', info)
  const typing = first.element('#dock').querySelector('textarea')!
  typing.value = 'typing while loading'
  typing.oninput!()
  assert.ok(first.element('#dock').querySelector('.primary')!.disabled)
  const plus = first.element('#dock').querySelector('.add-options')!
  assert.ok(first.requests.every((request) => !request.url.includes('/options')))
  assert.ok(!plus.disabled && !plus.hidden)
  const editor = first.element('#dock')
  plus.click()
  const upload = editor.querySelector('input')!
  Object.assign(upload, { files: [new File(['test'], 'test.png', { type: 'image/png' })] })
  upload.onchange!()
  assert.equal(editor.querySelector('textarea'), typing)
  assert.equal(typing.value, 'typing while loading')
  assert.equal(first.element('#content').querySelector('.sheet-context')!.attributes.get('aria-hidden'), 'true')
  const text = editor.querySelector('textarea')!
  editor.querySelector('.recipient')!.onclick!()
  const selectModel = (label: string) =>
    first
      .element('#extras')
      .find((el) => el.tag === 'button' && el.text.includes(label))!
      .click()
  await respond(
    first,
    '/conversations/tools',
    ['claude', 'pi', 'agy'].map((tool) => ({ tool, installed: true })),
  )
  assert.ok(first.requests.every((request) => !request.url.includes('/options')))
  selectModel('Antigravity')
  const slow = first.requests.at(-1)!
  assert.equal(slow.url, '/conversations/options/agy')
  await first.element('#extras').querySelector('.sheet-back')!.click()
  selectModel('Pi')
  await respond(first, '/conversations/options/pi', { agents: [options.agents[1]] })
  selectModel('sample')
  assert.match(editor.querySelector('.recipient')!.attributes.get('aria-label')!, /Pi · chat · sample/)
  assert.ok(editor.querySelector('.add-options')!.hidden)
  assert.match(editor.text, /Remove photos/)
  assert.ok(editor.querySelector('.primary')!.disabled)
  click(editor, '×')
  assert.doesNotMatch(editor.text, /Remove photos/)
  assert.ok(!editor.querySelector('.primary')!.disabled)
  await editor.querySelector('.recipient')!.click()
  selectModel('Claude Code')
  await respond(first, '/conversations/options/claude', { agents: [options.agents[0]] })
  selectModel('Sonnet')
  const modeButton = editor.querySelector('.execution-mode')!
  assert.equal(modeButton.text.trim(), 'Ask')
  await modeButton.click()
  selectModel('Auto-edit')
  slow.reply(Response.json({ agents: [{ tool: 'agy', requiredModel: true, models: ['gemini'], modes: ['ask'] }] }))
  await setImmediate()
  assert.ok(!first.element('#extras').open)
  assert.equal(typing.value, 'typing while loading')
  assert.equal(first.requests.filter((r) => r.url === '/conversations/tools').length, 1)
  assert.equal(modeButton.text.trim(), 'Auto-edit')
  assert.equal(editor.querySelector('.recipient')!.text.trim(), 'Sonnet')
  text.value = 'check this'
  text.oninput!()
  assert.ok(first.requests.every((r) => !r.body))
  const stale = fresh()
  await respond(stale, '/descriptor', info)
  assert.ok(stale.requests.every((r) => !r.url.includes('/options')))
  const changedPolicy = remotePage(t, '', new Map(storage), info.features)
  await respond(changedPolicy, '/descriptor', info)
  const restored = changedPolicy.element('#dock')
  restored.querySelector('.execution-mode')!.click()
  await respond(changedPolicy, '/conversations/options/claude', {
    agents: [{ ...options.agents[0], modes: ['ask'], locked: ['edit'] }],
  })
  assert.ok(restored.querySelector('.primary')!.disabled)
  assert.equal(restored.querySelector('textarea')!.value, 'check this')
  assert.match(changedPolicy.element('#extras').text, /Select an available mode/)
  assert.equal(
    changedPolicy.element('#extras').find((el) => el.attributes.has('aria-current')),
    undefined,
  )
  const sending = editor.querySelector('.primary')!.onclick!()
  const request = JSON.parse(first.requests.at(-1)!.body!)
  const staleDock = stale.element('#dock')
  assert.equal(staleDock.querySelector('.execution-mode')!.text.trim(), 'Auto-edit')
  await staleDock.querySelector('.primary')!.onclick!()
  assert.match(staleDock.text, /another tab/)
  assert.ok(stale.requests.every((r) => !r.body))
  assert.deepEqual(request, {
    agent: 'claude',
    execution: 'edit',
    model: 'sonnet',
    body: 'check this',
    requestId: request.requestId,
  })
  await respond(first, '/conversations', new Response(null, { status: 503 }))
  const receipt = '/conversations/receipts/' + request.requestId
  await respond(first, receipt, null)
  await sending
  assert.match(editor.text, /unknown/)
  const second = fresh()
  await respond(second, '/descriptor', info)
  await respond(second, receipt, { conversation: 'saved', input: 'i1' })
  await respond(second, '/descriptor', info)
  const history = { send: true, agent, items: [{ id: 'i1', from: 'user', body: 'check this', images: [3] }] }
  await respond(second, '/conversations/saved/history', history)
  assert.ok(second.requests.every((r) => !r.body))
  assert.match(second.content(), /check this/)
  const field = second.element('#dock').querySelector('textarea')!
  field.value = 'next question'
  field.oninput!()
  let out!: ReadableStreamDefaultController<Uint8Array>
  await respond(
    second,
    '/conversations/saved/events',
    new Response(
      new ReadableStream({
        start(c) {
          out = c
        },
      }),
    ),
  )
  click(second.element('#content'), 'View image 3')
  await respond(second, '/conversations/saved/attachments/i1/3', { mimeType: 'image/jpeg', data: '/9j/AQ==' })
  const image = second.element('#content').find((el) => el.tag === 'img') as Element & { src: string; onload(): void }
  assert.match(image.src, /^blob:/)
  image.onload()
  const emit = async (snapshot: object) => {
    out.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ instance: 'runtime', snapshot }) + '\n\n'))
    await setImmediate()
  }
  await emit({
    last: 'i1',
    state: 'running',
    stream: {
      turnId: 'try1',
      streaming: true,
      text: 'ongoing',
      permission: { id: 'req', title: 'pwd', labels: ['Once', 'Always'], once: [0] },
    },
  })
  assert.match(second.content(), /ongoing/)
  assert.doesNotMatch(second.content(), /Attempt try1|Identity|Mark read/)
  second.element('#roster').onclick!()
  assert.match(second.element('#extras').text, /Attempt try1/)
  second.element('#extras').close()
  assert.match(second.content(), /Once/)
  assert.doesNotMatch(second.content(), /Always/)
  await emit({ last: 'a1', state: 'idle' })
  await respond(second, '/conversations/saved/history', {
    ...history,
    items: [...history.items, { id: 'a1', from: 'agent', body: 'finished reply' }],
  })
  assert.match(second.content(), /finished reply/)
  assert.doesNotMatch(second.content(), /ongoing/)
  assert.equal(field.value, 'next question')
  const third = fresh()
  await respond(third, '/descriptor', info)
  await respond(third, '/conversations/saved/history', history)
  assert.equal(third.element('#dock').querySelector('textarea')!.value, 'next question')
  assert.ok(third.requests.every((r) => !r.body))
})

test('Bot headers retain the selected name and distinguish a lost network from server and pairing errors', async (t) => {
  const page = remotePage(t, '', new Map(), ['conversations'])
  const { client, element, network, requests, status } = page
  page.stream(0)('Host', undefined, ['chat', 'create'])
  requests.at(-1)!.reply(
    Response.json({
      chats: [{ conversation: 'saved', title: 'First prompt', agent: { tool: 'pi' } }],
      bots: [{ id: 'ab', name: 'Javis', home: 'saved' }],
    }),
  )
  await setImmediate()
  network(false)
  element('#content').querySelector('.chat-row')!.click()
  assert.equal(element('#topic').textContent, 'Javis')
  assert.ok(!element('#back').hidden && !element('header').hidden)
  assert.match(status(), /check Tailscale/)
  page.location.hostname = 'host.example.org'
  network(false)
  assert.match(status(), /check network/)
  page.location.hostname = 'dev.example.ts.net'
  const fetch = client.fetch
  client.fetch = async () => {
    throw new TypeError('Failed to fetch')
  }
  network(true)
  await setImmediate()
  assert.match(status(), /check Tailscale/)
  page.visibility(true)
  page.visibility(false)
  await setImmediate()
  assert.equal(element('#topic').textContent, 'Chat')
  assert.match(status(), /check Tailscale/)
  client.fetch = fetch
  for (const [code, label] of [
    [503, 'Unavailable'],
    [429, 'Rate limited'],
    [401, 'Not paired'],
  ] as const) {
    void client.connect()
    requests.findLast((r) => r.url === '/descriptor')!.reply(new Response(null, { status: code }))
    await setImmediate()
    assert.equal(status(), label)
  }
  assert.equal(element('#topic').textContent, '')
  assert.equal(element('header').dataset.centered, undefined)
})

test('Bot tabs keep independent chats and drafts separate and load only the chosen catalog', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const info = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations', 'terminals'],
  }
  const { client, requests, element, storage } = remotePage(t, '', new Map(), info.features)
  const reply = async (path: string, body: unknown) => {
    const request = requests.findLast((row) => row.url === path)
    assert.ok(request, path)
    request.reply(Response.json(body))
    await setImmediate()
  }
  const agent = { tool: 'claude', model: 'sonnet', execution: 'ask' }
  const bot = { id: 'ab', name: 'Lin', role: 'Code review', home: 'saved', agent }
  const inbox = {
    bots: [bot, { ...bot, id: 'bb', home: 'another' }],
    chats: [
      { conversation: 'saved', title: 'Bot home', agent },
      { conversation: 'another', title: 'Other Bot', agent },
      { conversation: 'regular', title: 'Research', agent },
    ],
  }
  const open = async (id: string) => {
    await reply('/descriptor', info)
    await reply('/conversations/' + id + '/history', {
      state: 'idle',
      send: true,
      agent,
      bot: id === 'saved' ? bot : undefined,
      title: 'Research',
      items: [],
    })
  }
  const menu = element('#roster')
  const tabs = element('#bot-tabs')
  const panel = element('#extras')
  const dock = element('#dock')
  client.fleetChats.select('saved')
  await open('saved')
  const draft = dock.querySelector('textarea')!
  draft.value = 'Keep this'
  draft.oninput!()
  menu.click()
  click(panel, 'Bot settings')
  assert.match(panel.text, /Lin.*Claude · Sonnet.*Ask.*Code review/)
  assert.ok(!panel.querySelector('.recipient'))
  panel.close()
  tabs.click()
  assert.match(panel.text, /Main chat/)
  click(panel, 'New tab')
  assert.doesNotMatch(panel.text, /Workspace terminal/)
  await reply('/conversations/tools', [{ tool: 'codex', installed: true }])
  assert.ok(!requests.some((request) => request.url.includes('/options/')))
  click(panel, 'Add existing chat')
  await reply('/conversations/inbox', inbox)
  assert.doesNotMatch(panel.text, /Bot home|Other Bot/)
  click(panel, 'Research')
  await open('regular')
  assert.equal(tabs.text.trim(), '2')
  assert.equal(dock.querySelector('textarea')!.value, '')
  assert.ok(dock.querySelector('.recipient'))
  tabs.click()
  await reply('/conversations/inbox', inbox)
  assert.match(panel.text, /Lin.*Main chat.*Research/)
  menu.click()
  assert.doesNotMatch(panel.text, /Bot settings/)
  click(panel, 'Close tab')
  await open('saved')
  assert.equal(tabs.text.trim(), '1')
  assert.equal(dock.querySelector('textarea')!.value, draft.value)
  menu.click()
  click(panel, 'New tab')
  await reply('/conversations/tools', [{ tool: 'codex', installed: true }])
  click(panel, 'Codex')
  await reply('/descriptor', info)
  assert.equal(requests.at(-1)?.url, '/conversations/options/codex')
  assert.ok(tabs.hidden)
  assert.ok(requests.every((request) => (request.method ?? 'GET') === 'GET'))
  assert.ok(!Array.from(storage.values()).some((value) => value.includes('Research')))
})

test('Bot settings stage a new agent and permission mode and pin the saved revision on first send', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const info = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations'],
  }
  const { client, requests, element, network, visibility } = remotePage(t, '', new Map(), info.features)
  const reply = async (path: string, body: unknown, status = 200) => {
    const pending = requests.findLast((row) => row.url === path)
    assert.ok(pending, path)
    pending.reply(Response.json(body, { status }))
    await setImmediate()
  }
  const agent = { tool: 'claude', model: 'sonnet', execution: 'auto' }
  const bot = { id: 'ab', name: 'Lin', role: 'Review', agent, revision: 'original' }
  const panel = element('#extras')
  const dock = element('#dock')
  const pick = (label: string) => {
    const button = panel.find((el) => el.tag === 'button' && el.text.includes(label))
    assert.ok(button?.onclick, label)
    button.click()
  }
  client.fleetChats.select('bot-ab')
  await reply('/descriptor', info)
  await reply('/conversations/inbox', { chats: [], bots: [bot] })
  element('#roster').click()
  click(panel, 'Bot settings')
  assert.ok(!panel.querySelector('.bot-apply'))
  pick('Lin')
  const name = panel.querySelector('input')!
  name.value = 'Mina'
  name.oninput!()
  network(false)
  assert.ok(!panel.open)
  network(true)
  await reply('/descriptor', info)
  assert.ok(!panel.open)
  await reply('/conversations/inbox', { chats: [], bots: [bot] })
  assert.ok(panel.open)
  assert.equal(panel.querySelector('input')!.value, 'Mina')
  click(panel, 'Done')
  const tools = [
    { tool: 'claude', installed: true },
    { tool: 'pi', installed: true },
  ]
  pick('Agent and model')
  await reply('/conversations/tools', tools)
  assert.ok(!requests.some((request) => request.url.includes('/options/')))
  pick('Pi')
  panel.querySelector('.sheet-close')!.click()
  await reply('/conversations/options/pi', { agents: [] })
  assert.match(panel.text, /Mina.*Claude.*Sonnet/)
  pick('Agent and model')
  await reply('/conversations/tools', tools)
  pick('Pi')
  const pi = {
    tool: 'pi',
    provider: 'sample',
    models: ['chat'],
    requiredModel: true,
    modes: ['text', 'read', 'auto'],
    locked: ['edit'],
  }
  await reply('/conversations/options/pi', { agents: [pi] })
  pick('chat')
  assert.match(panel.text, /Pi · chat · sample.*No tools/)
  pick('Permissions')
  await reply('/conversations/options/pi', { agents: [pi] })
  assert.ok(panel.find((el) => el.tag === 'button' && el.text.includes('Auto-edit'))?.disabled)
  pick('Read only')
  pick('Agent and model')
  visibility(true)
  visibility(false)
  await reply('/descriptor', info)
  await reply('/conversations/inbox', { chats: [], bots: [bot] })
  assert.ok(panel.open)
  assert.match(panel.text, /Mina.*Pi · chat · sample.*Read only/)
  assert.ok(requests.every((row) => row.method !== 'POST'))
  click(panel, 'Save changes')
  assert.ok(panel.querySelector('.bot-apply')!.disabled)
  const path = '/conversations/bots/ab/edit'
  assert.equal(requests.at(-1)?.url, path)
  assert.deepEqual(JSON.parse(requests.at(-1)!.body!), {
    revision: 'original',
    expectedHome: null,
    name: 'Mina',
    role: 'Review',
    agent: 'pi',
    model: 'chat',
    provider: 'sample',
    execution: 'read',
  })
  await reply(path, {}, 409)
  assert.match(panel.text, /Mina.*Read only.*latest settings/)
  assert.equal(element('#topic').textContent, 'Lin')
  click(panel, 'Save changes')
  await reply(path, { id: bot.id, revision: 'updated' })
  const edited = {
    ...bot,
    name: 'Mina',
    revision: 'updated',
    agent: { tool: 'pi', provider: 'sample', model: 'chat', execution: 'read' },
  }
  await reply('/descriptor', info)
  await reply('/conversations/inbox', { chats: [], bots: [edited] })
  assert.equal(element('#topic').textContent, 'Mina')
  assert.ok(!dock.querySelector('.recipient') && !dock.querySelector('.execution-mode'))
  const field = dock.querySelector('textarea')!
  field.value = 'Ready?'
  field.oninput!()
  dock.querySelector('.primary')!.click()
  assert.equal(requests.at(-1)?.url, '/conversations')
  const sent = JSON.parse(requests.at(-1)!.body!)
  assert.equal(sent.botRevision, 'updated')
  assert.equal(sent.agent, 'pi')
  assert.equal(sent.model, 'chat')
  assert.equal(sent.execution, 'read')
})

test('An interrupted Bot edit remains read-only if another tab changed the Bot or opened its first chat', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const info = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations'],
  }
  const { client, requests, element, network } = remotePage(t, '', new Map(), info.features)
  const panel = element('#extras')
  const agent = { tool: 'claude', model: 'sonnet', execution: 'ask' }
  const bot = { id: 'ab', name: 'Mina', role: 'Review', agent, revision: 'original' }
  const reply = async (path: string, body: unknown) => {
    const pending = requests.findLast((row) => row.url === path)
    assert.ok(pending, path)
    pending.reply(Response.json(body))
    await setImmediate()
  }
  client.fleetChats.select('bot-ab')
  await reply('/descriptor', info)
  await reply('/conversations/inbox', { chats: [], bots: [bot] })
  const updated = { ...bot, revision: 'updated' }
  for (const next of [updated, { ...updated, home: 'first' }]) {
    element('#roster').click()
    click(panel, 'Bot settings')
    panel.find((el) => el.tag === 'button' && el.text.includes('Mina'))!.click()
    const role = panel.querySelector('textarea')!
    role.value = 'Unsaved role'
    role.oninput!()
    network(false)
    network(true)
    await reply('/descriptor', info)
    await reply('/conversations/inbox', { chats: [], bots: [next] })
    if ('home' in next) {
      await reply('/descriptor', info)
      await reply('/conversations/first/history', {
        bot: next,
        agent,
        state: 'idle',
        send: true,
        items: [{ id: 'other', from: 'user', body: 'Other tab' }],
      })
    }
    assert.ok(panel.open)
    assert.match(panel.text, /Bot changed.*Unsaved role/)
    assert.ok(!panel.querySelector('.bot-apply'))
    assert.ok(requests.every((r) => r.method !== 'POST'))
    panel.close()
  }
})

test('Bot restart confirms the exact Home and keeps its previous messages in read-only history', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const info = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations'],
  }
  const { client, requests, element, content, storage } = remotePage(t, '', new Map(), info.features)
  const reply = async (path: string, body: unknown) => {
    const pending = requests.findLast((row) => row.url === path)
    assert.ok(pending, path)
    pending.reply(Response.json(body))
    await setImmediate()
  }
  const agent = { tool: 'claude', model: 'sonnet', execution: 'ask' }
  const bot = { id: 'ab', name: 'Lin', role: 'Review', agent }
  const saved = {
    state: 'idle',
    send: true,
    agent,
    bot: { ...bot, home: 'first' },
    items: [{ id: 'i1', from: 'user', body: 'You are Lin. Review\n\nOld question' }],
  }
  const past = { ...bot, previous: ['first'] }
  const inbox = {
    bots: [past],
    chats: [{ conversation: 'first', archived: true, preview: 'Previous answer', updatedAt: '2026-12-01T12:34:56Z' }],
  }
  const dock = element('#dock')
  const panel = element('#extras')
  const menu = element('#roster')
  client.fleetChats.select('first')
  await reply('/descriptor', info)
  await reply('/conversations/first/history', { ...saved, state: 'running' })
  let output!: ReadableStreamDefaultController<Uint8Array>
  requests.at(-1)!.reply(
    new Response(
      new ReadableStream({
        start(c) {
          output = c
        },
      }),
    ),
  )
  const update = async (state: string) => {
    const snapshot = { last: 'i1', state }
    output.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ snapshot }) + '\n\n'))
    await setImmediate()
    await reply('/conversations/first/history', { ...saved, state })
  }
  menu.click()
  click(panel, 'Restart main chat')
  const restartButton = panel.querySelector('.primary')!
  assert.ok(restartButton.disabled)
  assert.match(panel.text, /idle/)
  await update('idle')
  assert.ok(!restartButton.disabled)
  assert.doesNotMatch(panel.text, /idle/)
  await update('running')
  assert.ok(restartButton.disabled)
  await update('idle')
  click(panel, 'Cancel')
  const draft = dock.querySelector('textarea')!
  draft.value = 'Finish writing'
  draft.oninput!()
  menu.click()
  click(panel, 'Restart main chat')
  assert.ok(panel.querySelector('.primary')!.disabled)
  click(panel, 'Cancel')
  assert.equal(draft.value, 'Finish writing')
  draft.value = ''
  draft.oninput!()
  menu.click()
  click(panel, 'Restart main chat')
  click(panel, 'Cancel')
  assert.ok(requests.every((request) => request.method !== 'POST'))
  menu.click()
  click(panel, 'Restart main chat')
  click(panel, 'New main chat')
  assert.ok(panel.querySelector('.primary')!.disabled)
  const restart = '/conversations/bots/ab/restart'
  assert.equal(requests.at(-1)?.url, restart)
  assert.deepEqual(JSON.parse(requests.at(-1)!.body!), { home: 'first' })
  await update('running')
  await update('idle')
  assert.ok(panel.querySelector('.primary')!.disabled)
  await reply(restart, { previous: 'first' })
  await reply('/descriptor', info)
  await reply('/conversations/inbox', inbox)
  assert.doesNotMatch(content(), /Old question/)
  assert.equal(dock.querySelector('textarea')!.value, '')
  assert.ok(!dock.querySelector('.recipient'))
  element('#bot-tabs').click()
  await reply('/conversations/inbox', inbox)
  assert.match(panel.text, /Chat history.*Previous answer/)
  const key = client.fleetChats.key(info, 'draft', 'first')
  const requestId = crypto.randomUUID()
  storage.set(key, JSON.stringify({ body: 'Other phone draft', requestId }))
  panel.querySelector('.past-chat')!.parent!.click()
  await reply('/descriptor', info)
  await reply('/conversations/first/history', { ...saved, archived: true, send: false, bot: past })
  assert.match(content(), /Old question/)
  assert.doesNotMatch(content(), /You are Lin/)
  assert.match(content(), /Other phone draft.*Copy draft/)
  const check = () => click(element('#content'), 'Check delivery')
  check()
  await reply('/conversations/receipts/' + requestId, null)
  assert.ok(storage.has(key))
  check()
  await reply('/conversations/receipts/' + requestId, { conversation: 'first' })
  assert.ok(!storage.has(key))
  assert.match(content(), /Delivered to this chat/)
  assert.ok(!dock.querySelector('textarea'))
  menu.click()
  assert.doesNotMatch(panel.text, /Restart main chat/)
  panel.close()
  click(dock, 'Back to main chat')
  assert.notEqual(element('#topic').textContent, 'Lin')
  await reply('/descriptor', info)
  await reply('/conversations/inbox', { ...inbox, bots: [{ ...past, name: 'Mina' }] })
  assert.equal(element('#topic').textContent, 'Mina')
  assert.doesNotMatch(content(), /Old question/)
  assert.equal(requests.filter((request) => request.method === 'POST').length, 1)
})

test('Bot history keeps its name across reconnects and separates approval from tool chatter', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const info = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    allow: ['chat', 'create', 'approval', 'stop'],
    features: ['conversations'],
    uploads: { bytes: 8388608, count: 6 },
  }
  const page = remotePage(t, '', new Map(), info.features)
  const { client, requests, element } = page
  const reply = async (path: string, body: unknown) => {
    const request = requests.findLast((row) => row.url === path)
    assert.ok(request)
    request.reply(Response.json(body))
    await setImmediate()
  }
  const bot = { id: 'lin', name: 'Lin', role: 'Review', home: 'saved' }
  const input = { id: 'i1', from: 'user', body: 'You are Lin. Review\n\nThoughts?' }
  const picture = { id: 'i2', from: 'user', body: '[Image #1]', images: [1] }
  const history = {
    items: [input, picture],
    state: 'running',
    send: true,
    agent: { tool: 'pi', model: 'chat', provider: 'sample', execution: 'text', images: false },
    bot,
    stream: {
      turnId: 'task',
      streaming: true,
      text: 'Planning a search',
      progress: 'Inspecting commits',
      tools: ['$ git log'],
      permission: { id: 'request', title: 'Allow access?', once: [0], labels: ['Once'] },
    },
  }
  client.fleetChats.select('saved')
  assert.deepEqual(
    requests.slice(-2).map((row) => row.url),
    ['/descriptor', '/conversations/saved/history'],
  )
  await reply('/conversations/saved/history', history)
  assert.doesNotMatch(page.content(), /Thoughts|Allow access/)
  assert.ok(element('#dock').hidden)
  await reply('/descriptor', info)
  assert.equal(element('#topic').textContent, bot.name)
  assert.match(page.content(), /Thoughts/)
  const dock = element('#dock')
  assert.ok(!dock.querySelector('.recipient') && !dock.querySelector('.execution-mode'))
  assert.ok(dock.querySelector('.add-options')!.hidden)
  const field = dock.querySelector('textarea')!
  field.value = 'Follow up'
  field.oninput!()
  await reply('/conversations/options/pi', { agents: [{ provider: 'sample', models: ['chat'], images: true }] })
  assert.ok(!dock.querySelector('.add-options')!.hidden)
  assert.equal(field.value, 'Follow up')
  assert.ok(!dock.querySelector('.primary')!.disabled)
  element('#roster').click()
  const details = element('#extras')
  click(details, 'Chat details')
  assert.doesNotMatch(details.text, /Start a new chat|New chat/)
  const technical = details.querySelector('details')!
  assert.ok(!technical.open)
  assert.match(technical.text, /Pi · chat · sample · No tools/)
  details.close()
  assert.match(page.content(), /Replying/)
  assert.match(page.content(), /View image 1/)
  assert.doesNotMatch(page.content(), /Image #1/)
  assert.match(page.content(), /Allow access/)
  assert.match(page.content(), /Stop reply/)
  assert.doesNotMatch(page.content(), /Planning|Inspecting|git log|You are Lin/)
  element('#roster').click()
  click(details, 'New tab')
  assert.ok(details.open)
  const pending = requests.at(-1)!
  assert.equal(pending.url, '/conversations/tools')
  page.network(false)
  assert.ok(!details.open)
  assert.ok(pending.signal.aborted)
  pending.reply(Response.json([{ tool: 'codex', installed: true }]))
  await setImmediate()
  assert.ok(!details.open)
  assert.match(page.status(), /check Tailscale/)
  assert.equal(element('#topic').textContent, bot.name)
  assert.equal(field.value, 'Follow up')
  page.network(true)
  await reply('/descriptor', info)
  assert.equal(element('#topic').textContent, bot.name)
  assert.match(page.content(), /Thoughts/)
  await reply('/conversations/saved/history', {
    ...history,
    stream: undefined,
    state: 'idle',
    items: [input, picture, { id: 'a1', from: 'agent', body: 'Here is my answer' }],
  })
  assert.match(page.content(), /Here is my answer/)
  assert.equal(page.status(), 'Live')
  assert.ok(!dock.querySelector('.recipient') && !dock.querySelector('.execution-mode'))
  assert.equal(dock.querySelector('textarea')!.value, 'Follow up')
  assert.doesNotMatch(page.content(), /Replying|Allow access|Stop reply/)
  client.history.back()
  client.fleetChats.select('saved')
  assert.match(page.content(), /Here is my answer/)
  assert.equal(element('#content').querySelector('.timeline')!.attributes.get('aria-busy'), 'true')
  assert.doesNotMatch(page.content(), /View image|Allow access|Stop reply/)
  assert.ok(element('#dock').hidden)
  await reply('/descriptor', info)
  await reply('/conversations/saved/history', history)
  assert.doesNotMatch(page.content(), /Here is my answer/)
  page.visibility(true)
  page.visibility(false)
  assert.doesNotMatch(page.content(), /Thoughts|Allow access/)
  client.history.back()
  client.fleetChats.select('saved')
  assert.doesNotMatch(page.content(), /Thoughts|Allow access/)
})

test('Workspace switching isolates drafts, blocks stale tabs and forgets every view', async (t) => {
  const origin = 'https://dev.example.ts.net'
  const home = {
    host: 'server',
    origin,
    page: origin,
    workspace: 'test',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations'],
    revision: 1,
  }
  const key = 'fleet.grant.v1.' + JSON.stringify([home.host, origin, home.workspace, home.id])
  const storage = new Map([
    ['fleet.active.v1', key],
    [key, JSON.stringify({ info: home, token: 'paired' })],
  ])
  const view = () => {
    const page = remotePage(t, '', storage, home.features, true)
    Object.assign(page.location, { reload() {} })
    return page.client.fleetTarget
  }
  const stale = view()
  const current = view()
  current.remember('display', 'dark')
  current.remember('bot-form', 'primary draft')
  const child = { ...home, workspace: 'folder', id: 'child', primary: { id: home.id, workspace: home.workspace } }
  current.switchTo(child)
  await assert.rejects(stale.current('/conversations', { method: 'POST' }), /Pairing changed/)
  const folder = view()
  assert.equal(folder.recall('display'), 'dark')
  assert.equal(folder.recall('bot-form'), null)
  folder.remember('bot-form', 'child draft')
  folder.switchTo(home)
  const returned = view()
  assert.equal(returned.recall('bot-form'), 'primary draft')
  returned.forget(true)
  assert.equal(storage.size, 0)
})

test('Mobile Bots create a scoped draft and keep photos out of storage across rejected sends', async (t) => {
  const storage = new Map<string, string>()
  const info = {
    host: 'server',
    origin: 'https://dev.example.ts.net',
    workspace: 'test',
    workspaceName: 'Test',
    page: 'https://dev.example.ts.net',
    id: 'phone',
    allow: ['chat', 'create'],
    features: ['conversations'],
    uploads: { bytes: 8388608, count: 6 },
  }
  const page = remotePage(t, '', storage, info.features)
  const { element, requests } = page
  const respond = async (url: string, value: unknown) => {
    const request = url === '/descriptor' ? requests.findLast((row) => row.url === url)! : requests.at(-1)!
    assert.equal(request.url, url)
    request.reply(value instanceof Response ? value : Response.json(value))
    await setImmediate()
  }
  page.stream(0)('Test', undefined, info.allow)
  await setImmediate()
  await respond('/conversations/inbox', { bots: [], chats: [] })
  element('nav').querySelector('.bots-tab')!.onclick!()
  assert.equal(requests.filter((r) => r.url === '/events').length, 1)
  const inbox = requests.findLast((r) => r.url === '/conversations/inbox')!
  inbox.reply(Response.json({ bots: [], chats: [] }))
  await setImmediate()
  const content = element('#content')
  page.network(false)
  content.querySelector('.index-cta')!.click()
  assert.equal(page.status(), 'Offline')
  assert.ok(!element('header').hidden && element('nav').hidden)
  content.querySelector('.sheet-loading')!.querySelector('button')!.click()
  assert.ok(!element('nav').hidden)
  page.network(true)
  content.querySelector('.phone-title')!.querySelector('button')!.onclick!()
  assert.ok(element('header').hidden && element('nav').hidden)
  assert.match(content.querySelector('.sheet-loading')!.text, /Cancel/)
  assert.ok(!content.querySelector('.bot-form'))
  const agent = { tool: 'claude', images: true, models: ['sonnet'], modes: ['ask', 'edit', 'auto'] }
  await respond('/descriptor', info)
  const pi = {
    tool: 'pi',
    requiredModel: true,
    modes: ['text'],
    locked: ['read', 'edit', 'auto'],
    models: ['chat'],
    images: false,
  }
  const draft = content.querySelector('.bot-form')!
  draft.querySelector('input')!.value = 'Draft'
  draft.querySelector('input')!.oninput!()
  assert.ok(draft.querySelector('.primary')!.disabled)
  draft.querySelector('.bot-template')!.click()
  page.network(false)
  assert.equal(element('header').hidden, false)
  page.network(true)
  assert.ok(element('header').hidden)
  await respond('/descriptor', info)
  assert.equal(content.querySelectorAll('.bot-form').length, 1)
  assert.ok(!element('#extras').open)
  assert.equal(content.querySelector('.bot-form')!.querySelector('input')!.value, 'Draft')
  content.querySelector('.bot-form')!.querySelector('input')!.value = ''
  assert.ok(requests.every((r) => !r.url.includes('/options')))
  const form = content.querySelector('.bot-form')!
  const extras = element('#extras')
  const pick = (label: string) => extras.find((el) => el.tag === 'button' && el.text.includes(label))!
  form.querySelector('.bot-template')!.click()
  assert.ok(extras.open)
  pick('Code reviewer').click()
  assert.ok(!extras.open)
  assert.equal(form.querySelector('input')!.value, 'Code reviewer')
  assert.match(form.querySelector('textarea')!.value, /Review changes/)
  const picker = form.querySelector('.recipient')!
  picker.click()
  await respond('/conversations/tools', [
    { tool: 'claude', installed: true },
    { tool: 'pi', installed: true },
    { tool: 'codex', installed: false },
    { tool: 'agy', installed: true },
  ])
  assert.ok(pick('Codex').disabled)
  pick('Antigravity').click()
  await respond('/conversations/options/agy', { agents: [], blocked: [{ tool: 'agy', reason: 'policy' }] })
  assert.match(extras.text, /Unavailable with this pairing/)
  await extras.querySelector('.sheet-back')!.click()
  pick('Pi').click()
  await respond('/conversations/options/pi', {
    agents: [
      { ...pi, provider: 'alpha' },
      { ...pi, provider: 'beta' },
    ],
  })
  assert.doesNotMatch(extras.text, /Default/)
  pick('beta').click()
  assert.match(picker.attributes.get('aria-label')!, /Pi · chat · beta/)
  const modeButton = form.querySelector('.execution-mode')!
  assert.equal(modeButton.text.trim(), 'No tools')
  await modeButton.click()
  assert.equal(pick('Auto (YOLO)').disabled, true)
  pick('No tools').click()
  await picker.click()
  pick('Claude Code').click()
  await respond('/conversations/options/claude', { agents: [agent] })
  pick('Sonnet').click()
  await modeButton.click()
  pick('Auto (YOLO)').click()
  assert.equal(modeButton.text.trim(), 'YOLO')
  assert.match(modeButton.attributes.get('aria-label')!, /Auto \(YOLO\)/)
  const name = form.querySelector('input')!
  const role = form.querySelector('textarea')!
  name.value = 'Lin'
  role.value = 'Review'
  name.oninput!()
  const creating = click(form, 'Create')
  const bot = JSON.parse(requests.at(-1)!.body!)
  assert.deepEqual(bot, {
    name: 'Lin',
    role: 'Review',
    id: bot.id,
    agent: 'claude',
    model: 'sonnet',
    execution: 'auto',
  })
  await respond('/conversations/bots', { id: bot.id })
  await creating
  await respond('/descriptor', info)
  const configured = { tool: bot.agent, model: bot.model, images: true, execution: bot.execution }
  await respond('/conversations/inbox', { chats: [], bots: [{ ...bot, agent: configured }] })
  const dock = element('#dock')
  assert.ok(!dock.querySelector('.recipient') && !dock.querySelector('.execution-mode'))
  const send = dock.querySelector('.primary')!
  assert.ok(send.disabled)
  function choose() {
    dock.querySelector('.add-options')!.click()
    const input = dock.querySelector('input')!
    Object.assign(input, {
      files: [new File([Buffer.from('/9j/AQ==', 'base64')], 'local.jpg', { type: 'image/jpeg' })],
    })
    input.onchange!()
  }
  choose()
  assert.equal(send.disabled, false)
  click(dock, '×')
  assert.ok(send.disabled)
  choose()
  assert.ok([...storage.values()].every((value) => !value.includes('local.jpg') && !value.includes('/9j/AQ==')))
  const delivery = send.click()
  await setImmediate()
  const body = JSON.parse(requests.at(-1)!.body!)
  assert.equal(body.bot, bot.id)
  assert.equal(body.agent, bot.agent)
  assert.equal(body.model, bot.model)
  assert.equal(body.execution, bot.execution)
  assert.equal(body.body, '[Image #1]')
  assert.deepEqual(body.attachments, [{ name: 'local.jpg', bytes: '/9j/AQ==' }])
  page.visibility(true)
  await respond('/conversations', new Response(null, { status: 422 }))
  await delivery
  const saved = JSON.parse([...storage.entries()].find(([key]) => key.includes('"draft","bot-'))![1])
  assert.equal(saved.requestId, undefined)
  assert.equal(saved.hasFiles, true)
})

test('Cold Web recovers the shell creation receipt but never replays input or substitutes a new epoch', async (t) => {
  const storage = new Map<string, string>()
  const info = {
    origin: 'https://dev.example.ts.net',
    page: 'https://dev.example.ts.net',
    host: 'server',
    workspace: 'test',
    workspaceName: 'Test',
    id: 'phone',
    features: ['terminals'],
    allow: ['read', 'terminal'],
  }
  const fresh = () => remotePage(t, '', storage, info.features)
  const first = fresh()
  async function respond(page: typeof first, url: string, value: unknown) {
    const request = page.requests.at(-1)!
    assert.equal(request.url, url)
    request.reply(Response.json(value))
    await setImmediate()
  }
  first.stream(0)('Run list', undefined, info.allow)
  await setImmediate()
  first.element('nav').children[2].onclick!()
  first.element('#content').find((el) => el.tag === 'button' && el.text.includes('Terminal'))!.onclick!()
  await respond(first, '/descriptor', info)
  await respond(first, '/terminals', { items: [] })
  click(first.element('#content'), 'New Terminal')
  const { requestId } = JSON.parse(first.requests.at(-1)!.body!)
  const handle = { terminalId: 'shell', daemonEpoch: 'epoch' }
  const second = fresh()
  await respond(second, '/descriptor', info)
  await respond(second, '/terminals/receipts/' + requestId, { status: 'ready', ...handle })
  await respond(second, '/terminals', { items: [handle] })
  const attached = {
    ...handle,
    status: 'attached',
    controllerId: 'private-controller',
    generation: 1,
    next: 0,
    lines: ['OK'],
  }
  await respond(second, '/terminals/shell/attach', attached)
  const panel = second.element('#content')
  panel.find((el) => el.tag === 'input')!.value = 'private-input'
  click(panel, 'Enter')
  assert.match(second.requests.at(-1)!.body!, /private-input/)
  assert.doesNotMatch(JSON.stringify([...storage]), /private-controller|private-input/)
  const third = fresh()
  await respond(third, '/descriptor', info)
  await respond(third, '/terminals', { items: [handle] })
  await respond(third, '/terminals/shell/attach', { ...attached, generation: 2 })
  assert.match(third.element('#content').text, /Delivery unknown/)
  assert.ok(third.requests.every((req) => !req.url.endsWith('/input')))
  const fourth = fresh()
  await respond(fourth, '/descriptor', info)
  await respond(fourth, '/terminals', { items: [{ ...handle, daemonEpoch: 'other' }] })
  assert.match(fourth.element('#content').text, /No replacement/)
  assert.ok(fourth.requests.every((req) => !req.body))
})

test('Web never contacts another origin or uses its pairing, drafts or terminal receipts', (t) => {
  const here = 'https://dev.example.ts.net'
  const other = 'https://b.example.ts.net'
  for (const [origin, page] of [
    [other, here],
    [here, other],
  ]) {
    const info = {
      origin,
      page,
      host: 'server',
      workspace: 'test',
      id: 'phone',
      features: ['terminals'],
      allow: ['terminal'],
    }
    const id = JSON.stringify([info.host, origin, info.workspace, info.id])
    const key = 'fleet.grant.v1.' + id
    const storage = new Map([
      ['fleet.active.v1', key],
      [key, JSON.stringify({ token: 'b'.repeat(43), info })],
      ['fleet.v1.draft.' + JSON.stringify([key, 'demo', 'chat-v3']), JSON.stringify({ message: 'unsent' })],
      ['fleet.view.v1.' + id + '.selection', JSON.stringify({ page: 4 })],
      ['fleet.view.v1.' + id + '.shell', JSON.stringify({ terminalId: 'same' })],
    ])
    const before = new Map(storage)
    const browser = remotePage(t, '', storage, [], true)
    assert.equal(browser.requests.length, 0)
    assert.equal(browser.element('form').hidden, false)
    assert.deepEqual(storage, before)
  }
  const scan = remotePage(t, '#pair=abcdef0123456789&target=' + encodeURIComponent(other), new Map(), [], true)
  assert.equal(scan.location.hash, '')
  assert.equal(scan.element('#code').value, '')
  assert.equal(scan.requests.length, 0)
})

test('Pairing and authenticated requests stay on this page and pin the verified Host and workspace', async (t) => {
  const browser = remotePage(t, '#pair=abcdef0123456789', new Map(), [], true)
  const { requests, element, location } = browser
  const form = element('form') as Element & { onsubmit: (event: Event) => Promise<void> }
  const done = form.onsubmit(new Event('submit'))
  assert.equal(requests[0].url, '/pair')
  const token = 'a'.repeat(43)
  requests[0].reply(new Response(token))
  await setImmediate()
  assert.equal(requests[1].url, '/descriptor')
  requests[1].reply(
    Response.json({
      origin: location.origin,
      page: location.origin,
      host: 'one',
      workspace: 'test',
      id: 'phone',
      allow: ['read'],
      features: [],
    }),
  )
  await done
  assert.equal(requests[2].url, '/events')
  assert.equal(requests[2].headers['X-Fleet-Host'], 'one')
  assert.equal(requests[2].headers['X-Fleet-Workspace'], 'test')
  assert.equal(requests[2].headers.Authorization, 'Bearer ' + token)
  for (const req of requests) {
    assert.equal(req.mode, 'same-origin')
    assert.equal(req.referrerPolicy, 'same-origin')
    assert.equal(req.redirect, 'error')
    assert.equal(req.credentials, 'omit')
  }
})

test('Web refuses a descriptor that names a different origin before saving the credential', async (t) => {
  const storage = new Map<string, string>()
  const { requests, element, location } = remotePage(t, '#pair=abcdef0123456789', storage, [], true)
  const form = element('form') as Element & { onsubmit: (event: Event) => Promise<void> }
  const done = form.onsubmit(new Event('submit'))
  requests[0].reply(new Response('a'.repeat(43)))
  await setImmediate()
  requests[1].reply(
    Response.json({
      origin: 'https://other.example.ts.net',
      page: location.origin,
      host: 'other',
      workspace: 'test',
      id: 'phone',
      allow: [],
    }),
  )
  await done
  assert.equal(storage.size, 0)
  assert.equal(requests.length, 2)
  assert.match(element('#error').textContent, /Pairing unavailable/)
})
