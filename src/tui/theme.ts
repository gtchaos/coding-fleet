import {
  backgroundAnsi,
  foregroundAnsi,
  getTerminalColorMode,
  mixColors,
  rgbColor,
  type RgbColor,
  type TerminalColors,
} from '@earendil-works/pi-tui'

// The dashboard's colours, named by what they mean. Hues are the terminal's own sixteen, so the person's theme
// decides how they look. Each style closes only what it opened, so one can sit inside another.
const sgr = (on: number, off: number) => (text: string) =>
  'NO_COLOR' in process.env ? text : '\x1b[' + on + 'm' + text + '\x1b[' + off + 'm'
export const roles = {
  strong: sgr(1, 22),
  muted: sgr(2, 22),
  accent: sgr(36, 39),
  ok: sgr(32, 39),
  bad: sgr(31, 39),
  warn: sgr(33, 39),
  tip: sgr(95, 39),
  selected: sgr(7, 27),
  italic: sgr(3, 23),
  underline: sgr(4, 24),
  struck: sgr(9, 29),
}
export type Role = keyof typeof roles
export const paint = (text: string, role: Role) => roles[role](text)

// A surface is a shade of the terminal's background, and only the terminal knows what that is. Until it has
// said, and on a terminal that never does, a surface is left as it is.
const rgb = ({ r, g, b }: RgbColor) => rgbColor(r, g, b)
let shade = '',
  inactive = '',
  light: boolean | undefined
/** Take the colours the terminal reports for its theme. */
export function adopt({ foreground, background }: TerminalColors) {
  light = background && 299 * background.r + 587 * background.g + 114 * background.b >= 145000
  // A step from the background toward the text reads the same on a light theme and a dark one.
  const tone = (amount: number) =>
    foreground && background && !('NO_COLOR' in process.env)
      ? backgroundAnsi(mixColors(rgb(background), rgb(foreground), amount, 'srgb'), getTerminalColorMode())
      : ''
  shade = tone(0.12)
  inactive = tone(0.055)
}
/** Set a whole line on the shaded surface. */
export const surface = (line: string) => (shade && !('NO_COLOR' in process.env) ? shade + line + '\x1b[49m' : line)

export const subdued = (line: string) =>
  inactive && !('NO_COLOR' in process.env) ? inactive + line + '\x1b[49m' : line

// The same hue has a pastel and a dark ink. Fall back to the terminal's own
// ANSI palette until it tells us which background the text sits on.
type Ink = [darkBackground: number, lightBackground: number, ansi: number]
const identities: Ink[] = [
  [0xb9bdfb, 0x6242a6, 35],
  [0x82b5ff, 0x2256a6, 34],
  [0x8fdae7, 0x006579, 36],
  [0xf3c7c5, 0x983d56, 31],
  [0xffdf9a, 0x825000, 33],
  [0xffae82, 0xa33e0a, 91],
  [0x90e1cc, 0x11634f, 32],
  [0xd4acf6, 0x834288, 95],
]
const foreground = (n: number) => foregroundAnsi(rgbColor(n >> 16, (n >> 8) & 255, n & 255), getTerminalColorMode())
const ink = ([onDark, onLight, ansi]: Ink) => {
  if ('NO_COLOR' in process.env) return ''
  if (light === undefined) return '\x1b[' + ansi + 'm'
  return foreground(light ? onLight : onDark)
}
// Repeat one silhouette so the formation also reads in monochrome.
export function fleetBadge() {
  const tint = (color: Ink, line: string) => ('NO_COLOR' in process.env ? line : ink(color) + line + '\x1b[39m')
  const sky: Ink = [0x9deaff, 0x006579, 96],
    blue: Ink = [0x61aaff, 0x215abd, 94]
  const nose = tint(sky, '▄'),
    cockpit = tint(sky, '▄') + tint([0xffc45c, 0x985000, 33], '█') + tint(sky, '▄')
  const body = tint([0x64d9f8, 0x006c89, 36], '▄███▄')
  const wings = tint(blue, '▄█████████▄'),
    engine = tint(blue, '▀▀  ███  ▀▀')
  const tail = tint([0x508aff, 0x304e99, 34], '▀█ █▀')
  return [
    '              ' + nose + '              ',
    '             ' + cockpit + '             ',
    '            ' + body + '            ',
    '     ' + nose + '   ' + wings + '   ' + nose + '     ',
    '    ' + cockpit + '  ' + engine + '  ' + cockpit + '    ',
    '   ' + body + '    ' + tail + '    ' + body + '   ',
    wings + '       ' + wings,
    engine + '       ' + engine,
    '   ' + tail + '             ' + tail + '   ',
  ]
}

export function identityTitle(run: string, task: string, text: string) {
  let hash = 2166136261
  for (const c of run + '\0' + task) hash = Math.imul(hash ^ c.codePointAt(0)!, 16777619)
  const start = ink(identities[(hash >>> 0) % identities.length])
  return start ? start + text + '\x1b[39m' : text
}

const markers = {
  unread: [0x3b82f6, 0x215abd, 34],
  working: [0x50b97f, 0x146838, 32],
  attention: [0xff8077, 0xb12330, 31],
  error: [0xff8077, 0xb12330, 31],
  idle: [0x808080, 0x686868, 90],
} satisfies Record<string, Ink>
export type Marker = keyof typeof markers
export function statusMark(kind: Marker, selected: boolean) {
  if ('NO_COLOR' in process.env) return { unread: '•', working: '●', attention: '◆', error: '!', idle: '○' }[kind]
  const glyph = kind === 'error' ? '!' : kind === 'idle' ? '○' : '●'
  // The blue selection needs dark ink even on a dark terminal.
  if (selected) {
    const color = { unread: 0x003d9a, working: 0x004329, attention: 0x780b22, error: 0x780b22, idle: 0x243a56 }[kind]
    return foreground(color) + glyph + foreground(0x061123)
  }
  return ink(markers[kind]) + glyph + '\x1b[39m'
}

// Keep both sides of the selection legible regardless of the terminal's default background.
export function selectedCommand(label: string, description: string, padding: string) {
  if ('NO_COLOR' in process.env) return label + description + padding
  const mode = getTerminalColorMode()
  return (
    backgroundAnsi(rgbColor(114, 169, 242), mode) +
    foreground(0x061123) +
    roles.strong(label) +
    description +
    padding +
    '\x1b[39;49m'
  )
}
