import { need, text } from '../governance/git.ts'

export function threadTitle(value: string) {
  need(typeof value === 'string', 'Expected a thread title')
  const title = value.trim()
  need(text(title) && !/[\u0080-\u009f\u2028-\u202e\u2066-\u2069]/u.test(title), 'Use a nonempty, single-line title')
  return title
}
