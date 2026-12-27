import { getNativeClipboard } from '@earendil-works/pi-tui'

// Use Pi's native clipboard directly. On macOS it also converts TIFF screenshots to PNG.
export async function readPaste(clipboard = getNativeClipboard()) {
  if (!clipboard) throw Error('System clipboard unavailable · use terminal paste for text')
  const bytes = await clipboard.getImage()
  if (bytes?.length) {
    const head = Buffer.from(bytes.subarray(0, 12))
    const mimeType =
      head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        ? 'image/png'
        : head.subarray(0, 3).toString('hex') === 'ffd8ff'
          ? 'image/jpeg'
          : /^GIF8[79]a/.test(head.toString('ascii'))
            ? 'image/gif'
            : head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8) === 'WEBP'
              ? 'image/webp'
              : undefined
    if (!mimeType) throw Error('Unsupported clipboard image · use PNG, JPEG, GIF or WebP')
    return { bytes, mimeType }
  }
  const text = await clipboard.getText()
  if (!text) throw Error('No image or text on the clipboard')
  return text
}

export const imageMarker = (index: number) => '[Image #' + index + ']'
