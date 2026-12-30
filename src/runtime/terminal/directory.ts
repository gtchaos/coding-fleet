import fs from 'node:fs'
export function directory(root: string) {
  const { dev, ino } = fs.statSync(root, { bigint: true })
  return dev + ':' + ino
}
