import type { IncomingMessage, ServerResponse } from 'node:http'
import { need } from '../governance/git.ts'
import { phonePermission } from './access.ts'

// Only Tailscale's own verified DNS suffix may widen the page's connect-src.
export function tailnetSuffix(host: string, reported?: string) {
  const suffix = host.slice(host.indexOf('.') + 1)
  need(
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/.test(suffix) &&
      (!reported || reported.toLowerCase().replace(/\.$/, '') === suffix),
    'Cannot verify private tailnet DNS suffix',
  )
  return suffix
}
export function approvedPages(origin: string, suffix?: string, requested: string[] = []) {
  const pages = new Set([origin])
  for (const page of requested) {
    need(
      suffix &&
        typeof page === 'string' &&
        /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(page) &&
        page.endsWith('.' + suffix) &&
        new URL(page).origin === page &&
        page !== origin,
      'Use an exact HTTPS page origin on this tailnet with --allow-page-origin',
    )
    pages.add(page)
  }
  return pages
}

const headers = ['authorization', 'content-type', 'x-fleet-host', 'x-fleet-workspace']
function permits(path: string, method?: string) {
  if (method === 'GET')
    return (
      path === '/descriptor' ||
      /^\/(events|runs)(\/run_[a-f0-9]{24})?$/.test(path) ||
      /^\/history\/run_[a-f0-9]{24}\/(before|message)\/[a-f0-9-]{36}$/.test(path) ||
      /^\/(terminals|conversations)(\/receipts\/[a-zA-Z0-9_-]+)?$/.test(path) ||
      path === '/conversations/agents' ||
      /^\/conversations\/[a-zA-Z0-9_-]+\/(events|history(\/[a-zA-Z0-9_-]+)?|attachments\/[a-zA-Z0-9_-]+\/[0-9]+)$/.test(
        path,
      )
    )
  if (method !== 'POST') return false
  if (path.startsWith('/actions/')) {
    const action = path.slice('/actions/'.length)
    return action !== 'push' && action !== 'pushKey' && !!phonePermission(action)
  }
  return (
    path === '/pair' ||
    path === '/terminals' ||
    path === '/conversations' ||
    /^\/terminals\/[a-zA-Z0-9_-]+\/(attach|stop|read|detach|resize|input|receipt)$/.test(path) ||
    /^\/conversations\/[a-zA-Z0-9_-]+\/(messages|permissions|stop|read)$/.test(path)
  )
}

// Handle preflight without looking up a token or waking Runtime. Actual
// requests still have to authenticate against the exact page on the grant.
export function admitPage(req: IncomingMessage, res: ServerResponse, origin: URL, pages: ReadonlySet<string>) {
  const deny = () => {
    res.writeHead(403).end()
    return undefined
  }
  if (req.headers.host !== origin.host) return deny()
  const page = req.headers.origin ?? origin.origin
  res.setHeader('Vary', 'Origin')
  if (page === origin.origin) return page
  if (!pages.has(page)) return deny()
  const preflight = req.method === 'OPTIONS'
  const method = preflight ? req.headers['access-control-request-method'] : req.method
  if (!permits(req.url ?? '', method)) return deny()
  const requested = req.headers['access-control-request-headers']
  if (
    preflight &&
    requested !== undefined &&
    !requested
      .toLowerCase()
      .split(',')
      .every((h) => headers.includes(h.trim()))
  )
    return deny()
  res.setHeader('Access-Control-Allow-Origin', page)
  if (preflight) {
    res.setHeader('Access-Control-Allow-Methods', method!)
    res.setHeader('Access-Control-Allow-Headers', headers.join(', '))
    res.writeHead(204).end()
    return
  }
  if (req.url === '/pair') res.setHeader('Access-Control-Expose-Headers', 'X-Fleet-Device')
  return page
}
