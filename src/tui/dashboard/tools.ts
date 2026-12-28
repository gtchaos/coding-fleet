import { capabilities, vendorList } from '../../agents/agents.ts'
import type { DashboardState } from './state.ts'

/** The installed agents this dashboard may offer. */
export function agentTools(ui: DashboardState) {
  const installed = capabilities().filter((c) => c.installed)
  const allowed = vendorList(ui.options.vendors)
  const local = () =>
    installed.filter((c) =>
      [allowed, ui.snapshot.vendors].every((vendors) => !vendors?.length || vendors.includes(c.vendor)),
    )
  // A backend CLI can only be checked against --vendors after a provider has been chosen.
  const eligible = () =>
    (ui.dir ? local() : installed).filter(
      (c) =>
        (!ui.options.transport || c.transports.includes(ui.options.transport)) &&
        (!allowed.length || c.vendor === 'backend' || allowed.includes(c.vendor)),
    )
  return { installed, allowed, local, eligible }
}
