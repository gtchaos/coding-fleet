import fs from 'node:fs'
import path from 'node:path'
import type { ImageFile, Message } from '../types.ts'
import { need } from '../governance/git.ts'

export interface DraftImage {
  index: number
  mimeType: string
  bytes: Uint8Array
}
export type DraftAttachment = DraftImage | { index: number; name: string; bytes: Uint8Array }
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

// Use host-generated file names only. Display names are never resolved as paths.
const created = new WeakMap<Message, string[]>()
export function discardAttachments(message: Message) {
  for (const name of created.get(message) ?? []) fs.rmSync(name, { force: true })
  created.delete(message)
}

export function attachFiles(dir: string, message: Message, attachments: DraftAttachment[] = []) {
  if (!attachments.length) return message
  need(message.from === 'user' && !process.env.FLEET_ROLE, 'Only a user can attach files')
  const paths: string[] = []
  created.set(message, paths)
  try {
    for (const item of attachments) {
      const { index, bytes } = item
      need(/^[a-f0-9-]{36}$/.test(message.id) && Number.isSafeInteger(index) && index > 0, 'Invalid attachment')
      const dest =
        'name' in item ? path.join(dir, message.id + '-' + index + '.attachment') : file(dir, message.id, item)
      fs.writeFileSync(dest, bytes, { mode: 0o600, flag: 'wx' })
      paths.push(dest)
      if ('name' in item) (message.files ??= []).push({ index, name: item.name, path: dest })
      else (message.images ??= []).push({ index, mimeType: item.mimeType, path: dest })
    }
    return message
  } catch (error) {
    discardAttachments(message)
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

export function imageType(bytes: Uint8Array) {
  const head = Buffer.from(bytes.subarray(0, 12))
  return head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    ? 'image/png'
    : head.subarray(0, 3).toString('hex') === 'ffd8ff'
      ? 'image/jpeg'
      : /^GIF8[79]a/.test(head.toString('ascii'))
        ? 'image/gif'
        : head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8) === 'WEBP'
          ? 'image/webp'
          : undefined
}
