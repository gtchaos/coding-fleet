import { need } from '../../governance/git.ts'

export interface BotReference {
  bot: string
  project?: string
  binding: { root: string; generation: number; home: string }
}

// A Project is a preference. Only an independently authorized binding can open Home.
export function botHome(reference: BotReference, grant: { bot: string; root: string; generation: number }) {
  const { bot, binding } = reference
  need(
    bot === grant.bot && binding.root === grant.root && binding.generation === grant.generation,
    'Bot Home unavailable',
  )
  return { bot, ...binding }
}
