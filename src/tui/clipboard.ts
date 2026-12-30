import { imageType } from '../store/images.ts'
import { getNativeClipboard } from '@earendil-works/pi-tui'

// Use Pi's native clipboard directly. On macOS it also converts TIFF screenshots to PNG.
export async function readPaste(clipboard = getNativeClipboard()) {
  if (!clipboard) throw Error('System clipboard unavailable · use terminal paste for text')
  const bytes = await clipboard.getImage()
  if (bytes?.length) {
    const mimeType = imageType(bytes)
    if (!mimeType) throw Error('Unsupported clipboard image · use PNG, JPEG, GIF or WebP')
    return { bytes, mimeType }
  }
  const text = await clipboard.getText()
  if (!text) throw Error('No image or text on the clipboard')
  return text
}

export const imageMarker = (index: number) => '[Image #' + index + ']'
