import type {Fields} from '../types.ts'
import {stdout} from 'node:process'

export function clean(value:unknown) {
  return String(value ?? '—').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, ' ')
}
export function prSummary(pr:Fields) {
  return 'PR #'+pr.number+' '+pr.state+(pr.draft?' DRAFT':'')+(pr.stale?' STALE':'')+' · Review '+pr.review+' · CI '+pr.ci+' · '+pr.updated
}
export function prLink(pr:Fields,label=pr.url) {
  if (!stdout.isTTY || process.env.TERM==='dumb' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr.url))
    return clean(label)
  return '\x1b]8;;'+pr.url+'\x1b\\'+clean(label)+'\x1b]8;;\x1b\\'
}
