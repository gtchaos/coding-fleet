import {fileURLToPath} from 'node:url'

export const cli=fileURLToPath(new URL('../bin/fleet.ts',import.meta.url))
export const references=new URL('../skills/fleet/references/',import.meta.url)
