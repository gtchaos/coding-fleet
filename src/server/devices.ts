import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  grantRepository,
  sameTarget,
  validScope,
  type Access,
  type AgentPolicy,
  type GrantRef,
} from '../store/grants/repository.ts'
import { need } from '../governance/git.ts'

// A restart cancels invitations. Durable grants and revocation evidence belong to Store.
export function registry(dir: string, workspace: string, origin: string) {
  const store = grantRepository(dir, () => Date.now())
  const target = { origin, page: origin, workspace, host: store.initialize() }
  const list = () => store.list().filter((d) => sameTarget(d, target))
  const grant = (id: string) => list().find((d) => d.id === id)
  const authenticate = (token: string) => store.authenticate(target, token)
  let offer: { code: string; expires: number; allow: Access[]; policy?: AgentPolicy; renew?: GrantRef } | undefined
  return {
    target,
    grant,
    authenticate,
    list,
    invite(allow: Access[] = [], policy?: AgentPolicy, renew?: GrantRef) {
      need(validScope(allow, policy), 'Invalid grant scope')
      offer = { allow, policy, renew, code: randomBytes(12).toString('base64url'), expires: Date.now() + 300000 }
      return offer.code
    },
    exchange(code: string, replace?: string, token?: string) {
      if (
        !offer ||
        Date.now() >= offer.expires ||
        Buffer.byteLength(code) !== 16 ||
        !timingSafeEqual(Buffer.from(code), Buffer.from(offer.code))
      )
        return
      const old = replace ? grant(replace) : undefined
      if (replace && !old) return
      if (offer.renew && (!token || !old || old.id !== offer.renew.id || old.revision !== offer.renew.revision)) return
      const issued = offer.renew
        ? store.renew(offer.renew, token!)
        : store.issue(target, offer.allow, offer.policy, old)
      offer = undefined
      return issued.token
    },
    identify: (token: string) => authenticate(token)?.id,
    active: (id: string) => !!grant(id),
    permissions: (id: string) => grant(id)?.allow ?? [],
    revoke(id: string) {
      need(grant(id), 'Unknown device')
      store.revoke(id)
    },
  }
}
