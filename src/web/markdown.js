// Keep the original user tap on a normal HTTPS anchor so the phone can hand
// it to GitHub. Preserve the web route if the app isn't installed.
const githubUrl = /^https:\/\/github\.com\//i
function externalAnchor(link, url) {
  link.setAttribute('href', url.href)
  if (url.origin !== 'https://github.com') link.setAttribute('target', '_blank')
  link.setAttribute('rel', 'noopener noreferrer')
}

globalThis.githubPull = (parent, { repo, number }) => {
  if (
    !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) ||
    /\/\.{1,2}$/.test(repo) ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return
  const base = 'https://github.com/' + repo + '/pull/' + number
  const row = add(parent, 'div', '', 'pr-links')
  for (const [label, path] of [
    ['GitHub PR #' + number, ''],
    ['Files changed', '/files'],
    ['Checks', '/checks'],
  ]) {
    const link = add(row, 'a', label)
    externalAnchor(link, new URL(base + path))
    link.setAttribute('aria-label', repo + ' #' + number + ' · ' + label)
  }
}

// Render token contents into explicit DOM nodes. Agent output is never HTML.
globalThis.renderMarkdown = (root, source) => {
  const text = (parent, value) => parent.append(document.createTextNode(value))
  function element(parent, tag) {
    const child = document.createElement(tag)
    parent.append(child)
    return child
  }
  function inline(parent, token) {
    if (token.tokens) render(parent, token.tokens)
    else text(parent, token.text ?? '')
  }
  function render(parent, tokens) {
    for (const token of tokens) {
      switch (token.type) {
        case 'space':
          break
        case 'heading':
          inline(element(parent, 'h' + Math.min(6, token.depth + 1)), token)
          break
        case 'paragraph':
          inline(element(parent, 'p'), token)
          break
        case 'strong':
        case 'em':
        case 'del':
        case 'blockquote':
          inline(element(parent, token.type), token)
          break
        case 'code':
          text(element(element(parent, 'pre'), 'code'), token.text)
          break
        case 'codespan':
          text(element(parent, 'code'), token.text)
          break
        case 'br':
        case 'hr':
          element(parent, token.type)
          break
        case 'list': {
          const list = element(parent, token.ordered ? 'ol' : 'ul')
          if (token.ordered && token.start !== 1) list.setAttribute('start', String(token.start))
          for (const item of token.items) {
            const li = element(list, 'li')
            if (item.task) text(li, item.checked ? '☑ ' : '☐ ')
            render(li, item.tokens)
          }
          break
        }
        case 'table': {
          const scroll = element(parent, 'div')
          scroll.className = 'table-scroll'
          const table = element(scroll, 'table')
          function row(section, cells, tag) {
            const tr = element(section, 'tr')
            for (const cell of cells) render(element(tr, tag), cell.tokens)
          }
          row(element(table, 'thead'), token.header, 'th')
          const body = element(table, 'tbody')
          for (const cells of token.rows) row(body, cells, 'td')
          break
        }
        case 'link': {
          // GFM can consume consecutive GitHub links and adjacent CJK prose
          // as one bare URL. Never split an explicit Markdown destination.
          const bare = token.raw === token.href && githubUrl.test(token.href)
          if (bare) {
            for (const part of token.href.split(/([，。；！？、：）】》」』])/u)) {
              if (!part) continue
              if (githubUrl.test(part)) {
                const link = element(parent, 'a')
                externalAnchor(link, new URL(part))
                text(link, part)
              } else text(parent, part)
            }
            break
          }
          let url
          try {
            url = new URL(token.href)
          } catch {}
          if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
            inline(parent, token)
            break
          }
          const link = element(parent, 'a')
          externalAnchor(link, url)
          inline(link, token)
          break
        }
        case 'html':
          text(parent, token.raw)
          break
        default:
          // Includes images: display their description, never fetch an agent-supplied resource.
          inline(parent, token)
      }
    }
  }
  const lexer = globalThis.marked?.lexer
  if (lexer) render(root, lexer(source))
  else text(root, source)
}
