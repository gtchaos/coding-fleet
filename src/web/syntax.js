// A slow grammar must never block scrolling or prevent closing a file.
self.Prism = { disableWorkerMessageHandler: true }
const languages = new Map()
for (const [language, extensions] of Object.entries({
  javascript: 'js cjs mjs',
  typescript: 'ts mts cts',
  jsx: 'jsx',
  tsx: 'tsx',
  markup: 'html htm xml svg vue',
  css: 'css',
  json: 'json jsonl',
  yaml: 'yml yaml',
  toml: 'toml',
  python: 'py pyi',
  java: 'java',
  kotlin: 'kt kts',
  swift: 'swift',
  go: 'go',
  rust: 'rs',
  c: 'c h',
  cpp: 'cpp cc cxx hpp hh',
  csharp: 'cs',
  ruby: 'rb',
  sql: 'sql',
  bash: 'sh bash zsh',
  markdown: 'md markdown',
  docker: 'dockerfile',
  diff: 'diff patch',
}))
  for (const ext of extensions.split(' ')) languages.set(ext, language)

self.onmessage = ({ data }) => {
  const language = languages.get(data.extension)
  if (!language) return self.postMessage(null)
  importScripts('/prism.js')
  const prism = self.Prism
  const dependencies = { tsx: ['jsx', 'typescript'], cpp: ['c'] }
  for (const name of [...(dependencies[language] ?? []), language])
    if (!prism.languages[name]) importScripts('/prism/' + name + '.js')
  // Only return ranges. No HTML or source fragments are parsed by the page.
  const ranges = []
  let offset = 0
  function visit(token, kind) {
    if (typeof token === 'string') {
      const end = offset + token.length
      if (kind && kind !== 'punctuation') ranges.push([offset, end, kind])
      offset = end
    } else if (Array.isArray(token)) {
      for (const child of token) visit(child, kind)
    } else visit(token.content, token.type)
  }
  visit(prism.tokenize(data.text, prism.languages[language]))
  self.postMessage(offset === data.text.length && ranges.length <= 16000 ? ranges : null)
}
