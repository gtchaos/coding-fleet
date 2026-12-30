import { crc32, deflateSync } from 'node:zlib'
import { detectCapabilities, encodeITerm2, encodeKitty } from '@earendil-works/pi-tui'
import { encode, renderUnicodeCompact } from 'uqr'
import os from 'node:os'
import type { AgentPolicy } from '../store/grants/repository.ts'
import type { Capability } from '../shared/protocol/actions.ts'

// The terminal receiving the invitation may be different from the one running the gateway.
export function imageProtocol() {
  return process.stdout.isTTY ? detectCapabilities(() => false).images : null
}

function chunk(type: string, data: Buffer) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

// Both terminal protocols accept PNG. Use 8-bit grayscale with an unfiltered scanline per row.
function png(link: string) {
  const { data, size } = encode(link, { border: 4 })
  const scale = 6
  const width = size * scale
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(width, 4)
  header[8] = 8
  const pixels = Buffer.alloc((width + 1) * width)
  for (let y = 0; y < width; y++) {
    const row = data[Math.floor(y / scale)]
    for (let x = 0; x < width; x++) pixels[y * (width + 1) + 1 + x] = row[Math.floor(x / scale)] ? 0 : 255
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

function matrix(link: string, protocol: ReturnType<typeof imageProtocol>) {
  if (protocol === 'kitty') return encodeKitty(png(link), { columns: 20 })
  if (protocol === 'iterm2') return encodeITerm2(png(link), { width: 20 })
  return renderUnicodeCompact(link, { border: 2 })
    .split('\n')
    .map((line) => '\x1b[97;40m' + line + '\x1b[0m')
    .join('\n')
}

const labels: Record<Capability, string> = {
  read: 'Read',
  maintain: 'Restart and update Fleet',
  code: 'Repository contents',
  publish: 'Publish and merge',
  terminal: 'Full host shell',
  agents: 'Agent accounts and updates',
  projects: 'Project list, previews and worktrees',
  chat: 'Chat',
  create: 'New chats',
  decision: 'Decisions',
  approval: 'Tool approvals',
  stop: 'Stop attempts',
}
export function pairing(
  workspace: string,
  origin: string,
  access: Capability[],
  code: string,
  qr: boolean,
  protocol: ReturnType<typeof imageProtocol>,
  policy?: AgentPolicy,
  page = origin,
) {
  const lines = [workspace + ' · ' + (access.map((c) => labels[c]).join(', ') || 'Status only')]
  if (access.includes('chat') || access.includes('read'))
    lines.push('Includes past and future Conversations and Runs in this workspace.')
  if (policy)
    lines.push(
      'Agent policy · ' +
        policy.mode +
        ' · ' +
        policy.permissions +
        ' · vendors ' +
        (policy.vendors.join(', ') || 'all configured'),
    )
  if (policy || access.includes('terminal') || access.includes('approval'))
    lines.unshift(
      'Warning · Full OS account access as ' +
        os.userInfo().username +
        ' on ' +
        os.hostname() +
        ' · ' +
        origin +
        ' · ' +
        workspace,
    )
  if (page !== origin)
    lines.push(
      'Trusted page · ' + page + ' → ' + origin,
      'Compromised code on this page could act as the OS user on the target.',
    )
  // A fragment keeps the single-use code out of HTTP request lines and proxy logs.
  if (qr)
    lines.push(
      matrix(page + '/#pair=' + code + (page === origin ? '' : '&target=' + encodeURIComponent(origin)), protocol),
    )
  lines.push(origin, 'Code (5 min)  ' + code)
  return lines.join('\n')
}
