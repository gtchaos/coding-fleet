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
          let url
          try {
            url = new URL(token.href)
          } catch {}
          if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
            inline(parent, token)
            break
          }
          const link = element(parent, 'a')
          link.setAttribute('href', url.href)
          link.setAttribute('target', '_blank')
          link.setAttribute('rel', 'noopener noreferrer')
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
