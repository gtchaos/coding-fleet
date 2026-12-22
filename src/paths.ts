import {fileURLToPath} from 'node:url'

// Source runs directly in Node. npm installs the emitted CLI under dist/.
const source=import.meta.url.endsWith('.ts')
export const cli=fileURLToPath(new URL(source?'../bin/fleet.ts':'../bin/fleet.js',import.meta.url))
export const references=new URL((source?'../':'../../')+'skills/fleet/references/',import.meta.url)
