import type {Fields} from '../types.ts'
import {stdout} from 'node:process'

export function clean(value:unknown) {
  return String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
/** Sanitized text that keeps its line breaks and indentation. */
export function prose(value:unknown) {
  return String(value ?? '').replace(/\r\n?/g,'\n').replace(/\t/g,'    ').split('\n').map(clean).join('\n')
}
// Measure by what the terminal draws as one glyph. An emoji joined by ZWJ or carrying a skin tone
// is one wide cell pair. A symbol such as ☁ is narrow unless U+FE0F asks for its emoji form.
const graphemes=new Intl.Segmenter(undefined,{granularity:'grapheme'})
const wide=/[\p{Emoji_Presentation}\p{Script=Han}\u3000-\u9fff\uac00-\ud7af\uff01-\uff60]/u
function cellWidth(segment:string) {
  return wide.test(segment) || segment.includes('\ufe0f') ? 2 : /^[\p{Mark}\p{Cf}]+$/u.test(segment) ? 0 : 1
}
/** Terminal column width of the sanitized text. */
export function measure(value:unknown) {
  let n=0
  for (const {segment} of graphemes.segment(clean(value))) n+=cellWidth(segment)
  return n
}
/** The text cut to a number of terminal columns and padded to exactly that many. */
export function fit(value:unknown, width:number) {
  let text = '', n = 0
  for (const {segment} of graphemes.segment(clean(value))) {
    const size = cellWidth(segment)
    if (n + size > width) break
    text += segment
    n += size
  }
  return text + ' '.repeat(width - n)
}
/** Lines hung under the line they belong to, as the branches of a tree. */
export const hung=(lines:string[])=>lines.map((line,i)=>(i<lines.length-1?'├ ':'└ ')+line)
export function prSummary(pr:Fields) {
  return 'PR #'+pr.number+' '+pr.state+(pr.draft?' DRAFT':'')+(pr.stale?' STALE':'')+' · Review '+pr.review+' · CI '+pr.ci+' · '+pr.updated
}
export function prLink(pr:Fields,label=pr.url) {
  if (!stdout.isTTY || process.env.TERM==='dumb' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url))
    return clean(label)
  return '\x1b]8;;'+pr.url+'\x1b\\'+clean(label)+'\x1b]8;;\x1b\\'
}
