import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'

const assets = new Map([
  ['/shared/connection/policy.js', ['../shared/connection/policy.js', 'text/javascript']],
  ['/shared/pairing/invitation.js', ['../shared/pairing/invitation.js', 'text/javascript']],
  ['/shared/terminal/policy.js', ['../shared/terminal/policy.js', 'text/javascript']],
  ['/client/workspaces.js', ['client/workspaces.js', 'text/javascript']],
  ['/client/inbox.js', ['client/inbox.js', 'text/javascript']],
  ['/client/settings.js', ['client/settings.js', 'text/javascript']],
  ['/client/settings.css', ['client/settings.css', 'text/css']],
  ['/client/overview.js', ['client/overview.js', 'text/javascript']],
  ['/client/navigation.js', ['client/navigation.js', 'text/javascript']],
  ['/client/composer.js', ['client/composer.js', 'text/javascript']],
  ['/client/bot-menu.css', ['client/bot-menu.css', 'text/css']],
  ['/client/bot-menu.js', ['client/bot-menu.js', 'text/javascript']],
  ['/client/conversations.js', ['client/conversations.js', 'text/javascript']],
  ['/client/target.js', ['client/target.js', 'text/javascript']],
  ['/team.js', ['team.js', 'text/javascript']],
  ['/syntax.js', ['syntax.js', 'text/javascript']],
  ['/prism.js', [import.meta.resolve('prismjs'), 'text/javascript']],
  ['/workbench.js', ['workbench.js', 'text/javascript']],
  ['/inbox.js', ['inbox.js', 'text/javascript']],
  ['/push.js', ['push.js', 'text/javascript']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/markdown.js', ['markdown.js', 'text/javascript']],
  ['/marked.js', [new URL('./lib/marked.umd.js', import.meta.resolve('marked/package.json')).href, 'text/javascript']],
  ['/client/chat.css', ['client/chat.css', 'text/css']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.webmanifest', ['app.webmanifest', 'application/manifest+json']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/apple-touch-icon.png', ['apple-touch-icon.png', 'image/png']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
])

// Never resolve a browser-provided path on the host.
for (const name of [
  'typescript',
  'jsx',
  'tsx',
  'json',
  'yaml',
  'toml',
  'python',
  'java',
  'kotlin',
  'swift',
  'go',
  'rust',
  'c',
  'cpp',
  'csharp',
  'ruby',
  'sql',
  'bash',
  'markdown',
  'docker',
  'diff',
]) {
  assets.set('/prism/' + name + '.js', [
    import.meta.resolve('prismjs/components/prism-' + name + '.min.js'),
    'text/javascript',
  ])
}

for (const file of readdirSync(new URL('../web/brands/', import.meta.url))) {
  if (!/^[a-z0-9-]+\.svg$/.test(file)) continue
  const path = 'brands/' + file
  assets.set('/' + path, [path, 'image/svg+xml'])
}

const directory = new URL('../web/', import.meta.url)
function source(path: string) {
  const asset = assets.get(path)
  if (!asset) throw Error('Unknown Web asset')
  return readFileSync(new URL(asset[0], directory))
}

// Keep script order and CSS precedence in index.html. Only versioned static
// bytes can be cached. HTML and all authenticated requests remain no-store.
function buildPage() {
  const bundles = new Map<string, { type: string; body: Buffer; gzip: Buffer }>()
  function bundle(paths: string[], type: string, extension: string) {
    const contents = paths.map((path) => source(path).toString())
    const body = Buffer.from(contents.join(extension === 'js' ? '\n;\n' : '\n'))
    const hash = createHash('sha256').update(body).digest('hex').slice(0, 24)
    const path = '/fleet-' + hash + '.' + extension
    bundles.set(path, { type, body, gzip: gzipSync(body) })
    return path
  }
  const html = source('/').toString()
  const script = /<script src="([^"]+)" defer><\/script>/g
  const style = /<link rel="stylesheet" href="([^"]+)">/g
  const js = bundle(
    Array.from(html.matchAll(script), (m) => m[1]),
    'text/javascript',
    'js',
  )
  const css = bundle(
    Array.from(html.matchAll(style), (m) => m[1]),
    'text/css',
    'css',
  )
  const index = html
    .replace(script, '')
    .replace(style, '')
    .replace('</head>', '<link rel="stylesheet" href="' + css + '">\n<script src="' + js + '" defer></script>\n</head>')
  return { bundles, index }
}

let page: ReturnType<typeof buildPage> | undefined
export function serveWeb(path: string, req: IncomingMessage, res: ServerResponse) {
  if (path === '/' || /^\/fleet-[a-f0-9]{24}\.(?:css|js)$/.test(path)) {
    page ??= buildPage()
    if (path === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page.index)
      return true
    }
    const asset = page.bundles.get(path)
    if (!asset) return false
    const compress = req.headers['accept-encoding']?.split(',').some((value) => value.trim() === 'gzip')
    if (compress) res.setHeader('Content-Encoding', 'gzip')
    res.setHeader('Vary', 'Accept-Encoding')
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
    res.writeHead(200, { 'Content-Type': asset.type }).end(compress ? asset.gzip : asset.body)
    return true
  }
  const asset = assets.get(path)
  if (!asset) return false
  res.writeHead(200, { 'Content-Type': asset[1] }).end(source(path))
  return true
}
