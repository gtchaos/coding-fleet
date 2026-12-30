import { need } from '../governance/git.ts'
export function previewOrigins(values: string[] = []) {
  return values.map((value) => {
    const url = new URL(value)
    need(url.protocol === 'https:' && url.origin === value, 'Use a dedicated HTTPS preview origin')
    return url.origin
  })
}
