import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// The portable release runs TypeScript. npm installs compiled JavaScript under node_modules.
export const npmBuild = import.meta.url.endsWith('.js')
export const entryPoint = (path: string) => fileURLToPath(new URL(path + (npmBuild ? '.js' : '.ts'), import.meta.url))
export const cli = entryPoint('../bin/fleet')
export const references = new URL('../skills/fleet/references/', import.meta.url)
/** The installed release, as package.json names it. */
export const version = (): string =>
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
