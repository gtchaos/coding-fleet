import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  deviceRegistry,
  sameTarget,
  validScope,
  type Access,
  type AgentPolicy,
  type GrantRef,
} from '../devices/registry.ts'
import { fenceTerminalSwitch } from '../runtime/rpc/client.ts'
import { need } from '../governance/git.ts'

function fenceRegistryMove() {
  try {
    return fenceTerminalSwitch()
  } catch {
    // Retry the move on a later Server start. Offline revocation keeps working in place.
    return undefined
  }
}

// A restart cancels invitations. The Device registry keeps grants and revocation evidence across restarts.
export function registry(workspace: string, origin: string, pages: ReadonlySet<string> = new Set([origin])) {
  const store = deviceRegistry()
  const target = { origin, page: origin, workspace, host: store.initialize(fenceRegistryMove) }
  // Removing a page disables its transport. Retain the grant for recovery and revocation.
  const list = () => store.list().filter((d) => sameTarget(d, { ...target, page: d.page }))
  const grant = (id: string) => list().find((d) => d.id === id)
  const authenticate = (token: string, page = origin) =>
    pages.has(page) ? store.authenticate({ ...target, page }, token) : undefined
  let offer:
    | { page: string; code: string; expires: number; allow: Access[]; policy?: AgentPolicy; renew?: GrantRef }
    | undefined
  return {
    target,
    pages,
    grant,
    authenticate,
    list,
    invite(allow: Access[] = [], policy?: AgentPolicy, renew?: GrantRef, page = origin) {
      need(pages.has(page) && (!renew || renew.page === page), 'Page origin not allowed')
      need(validScope(allow, policy), 'Invalid grant scope')
      offer = { page, allow, policy, renew, code: randomBytes(12).toString('base64url'), expires: Date.now() + 300000 }
      return offer.code
    },
    exchange(code: string, replace?: string, token?: string, page = origin) {
      if (
        !offer ||
        offer.page !== page ||
        !pages.has(page) ||
        Date.now() >= offer.expires ||
        Buffer.byteLength(code) !== 16 ||
        !timingSafeEqual(Buffer.from(code), Buffer.from(offer.code))
      )
        return
      const old = replace ? grant(replace) : undefined
      if (replace && old?.page !== page) return
      if (offer.renew && (!token || !old || old.id !== offer.renew.id || old.revision !== offer.renew.revision)) return
      const issued = offer.renew
        ? store.renew(offer.renew, token!)
        : store.issue({ ...target, page }, offer.allow, offer.policy, old)
      offer = undefined
      return issued.token
    },
    identify: (token: string, page = origin) => authenticate(token, page)?.id,
    active: (id: string) => !!grant(id),
    permissions: (id: string) => grant(id)?.allow ?? [],
    revoke(id: string) {
      need(grant(id), 'Unknown device')
      store.revoke(id)
    },
  }
}
