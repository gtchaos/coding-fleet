import fs from 'node:fs'
export function directory(root: string) {
  return directoryIdentity(fs.statSync(root, { bigint: true }))
}
export function directoryIdentity({ dev, ino }: fs.BigIntStats) {
  return dev + ':' + ino
}
