import fs from 'node:fs'
import path from 'node:path'
import type { ImageFile, Message } from '../types.ts'
import { need } from '../governance/git.ts'

export interface DraftImage {
  index: number
  mimeType: string
  bytes: Uint8Array
}
function file(dir: string, id: string, { index, mimeType }: Pick<ImageFile, 'index' | 'mimeType'>) {
  need(
    /^[a-f0-9-]{36}$/.test(id) &&
      Number.isSafeInteger(index) &&
      index > 0 &&
      /^image\/(png|jpeg|gif|webp)$/.test(mimeType),
    'Invalid image attachment',
  )
  return path.join(dir, id + '-' + index + '.' + mimeType.slice(6))
}

// Images belong to the Run, like its private logs. Never infer attachments from message text.
export function attachImages(dir: string, message: Message, images: DraftImage[] = []) {
  if (!images.length) return message
  need(message.from === 'user' && !process.env.FLEET_ROLE, 'Only a user can attach images')
  const files: ImageFile[] = []
  try {
    for (const { index, mimeType, bytes } of images) {
      const name = file(dir, message.id, { index, mimeType })
      fs.writeFileSync(name, bytes, { mode: 0o600, flag: 'wx' })
      files.push({ index, mimeType, path: name })
    }
    message.images = files
    return message
  } catch (error) {
    for (const image of files) fs.rmSync(image.path, { force: true })
    throw error
  }
}

export function turnImages(dir: string, batch: Message[]) {
  return batch.flatMap((m) =>
    m.from === 'user'
      ? (m.images ?? []).map((image) => {
          need(
            path.dirname(image.path) === dir &&
              image.path === file(dir, m.id, image) &&
              fs.lstatSync(image.path).isFile(),
            'Missing or invalid image attachment',
          )
          return image
        })
      : [],
  )
}
