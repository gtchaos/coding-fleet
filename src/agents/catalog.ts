import type { Tool } from '../types.ts'

export type Model = { provider: string; model: string }
export function parseCatalog(tool: Tool, output: string) {
  const models: Model[] = []
  let table = false
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (tool === 'pi' && /^provider\s+model\b/i.test(line)) {
      table = true
      continue
    }
    if (tool === 'agy') {
      // Newer CLIs print an ID and a tab-separated display label.
      const label = line.replace(/^[*•-]\s*/, '').split('\t')[0]
      if (/^Gemini[\w .:/()+-]{0,120}$/i.test(label)) models.push({ provider: 'google', model: label })
      continue
    }
    const match = table
      ? /^([a-z0-9_.-]+)\s+([\w./:@+-]+)(?:\s|$)/.exec(line)
      : tool === 'opencode'
        ? /^([a-z0-9_.-]+)\/([\w./:@+-]+)$/.exec(line)
        : null
    if (match) models.push({ provider: match[1], model: match[2] })
  }
  return models
}
