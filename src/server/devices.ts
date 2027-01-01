import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  deviceRegistry,
  sameTarget,
  validScope,
  type Access,
  type AgentPolicy,
  type GrantRef,
} from '../devices/registry.ts'
import { scope, gitDirectory, type GitDirectory, type Workspace } from '../devices/target.ts'
import { fenceTerminalSwitch, withGrantUpgrade } from '../runtime/rpc/client.ts'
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
export function registry(ws: Workspace, origin: string) {
  const store = deviceRegistry(ws)
  const target = { origin, page: origin, workspace: scope(ws, origin), host: store.initialize(fenceRegistryMove) }
  const list = (id?: string) => store.list({ id }).filter((d) => sameTarget(d, target))
  const grant = (id: string) => list(id).find((d) => d.id === id)
  const authenticate = (token: string, upgraded?: () => void) => store.admit(target, token, withGrantUpgrade, upgraded)
  let offer:
    | { code: string; expires: number; allow: Access[]; policy?: AgentPolicy; renew?: GrantRef; git?: GitDirectory }
    | undefined
  return {
    target,
    grant,
    authenticate,
    list,
    invite(allow: Access[] = [], policy?: AgentPolicy, renew?: GrantRef) {
      need(!renew || sameTarget(renew, target), 'Unknown Device')
      need(validScope(allow, policy), 'Invalid grant scope')
      offer = {
        allow,
        policy,
        renew,
        git: ws.repository ? gitDirectory(ws) : undefined,
        code: randomBytes(12).toString('base64url'),
        expires: Date.now() + 300000,
      }
      return offer.code
    },
    async exchange(code: string, replace?: string, token?: string) {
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
      const current = offer
      function issue(fenced = false) {
        need(offer === current && Date.now() < current.expires, 'Invitation expired')
        const issued = current.renew
          ? store.renew(current.renew, token!)
          : store.issue(target, current.allow, current.policy, old, { fenced, expected: current.git })
        offer = undefined
        return issued.token
      }
      return store.needsUpgrade() ? withGrantUpgrade(() => issue(true)) : issue()
    },
    identify: (token: string) => store.authenticate(target, token)?.id,
    active: (id: string) => !!grant(id),
    // A pending grant cannot receive pushes. Keep its subscription until
    // authentication succeeds or the credential is retired.
    registered: (id: string) =>
      deviceRegistry()
        .list({ id })
        .some((d) => sameTarget(d, target)),
    revoke(id: string) {
      need(grant(id), 'Unknown device')
      store.revoke(id)
    },
  }
}
