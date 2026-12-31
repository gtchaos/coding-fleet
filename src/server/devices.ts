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
export function registry(workspace: string, origin: string) {
  const store = deviceRegistry()
  const target = { origin, page: origin, workspace, host: store.initialize(fenceRegistryMove) }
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
      need(!renew || sameTarget(renew, target), 'Unknown Device')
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
