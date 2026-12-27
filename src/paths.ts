import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const cli = fileURLToPath(new URL('../bin/fleet.ts', import.meta.url))
export const references = new URL('../skills/fleet/references/', import.meta.url)
/** The installed release, as package.json names it. */
export const version = (): string =>
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
