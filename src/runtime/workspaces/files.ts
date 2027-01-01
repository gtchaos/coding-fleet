import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { need } from '../../governance/git.ts'
import { directory, directoryId, fileIdentity, type RunLocation } from '../../store/db/runs/home.ts'
import { originId, registeredRoots } from '../../store/db/workspaces/access.ts'
import { overlap } from '../../store/db/workspaces/catalog.ts'

function within(root: string, file: string) {
  const relative = path.relative(root, file)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}

function nestedRoots(root: string) {
  return registeredRoots().filter((entry) => entry.path !== root && within(root, entry.path))
}

// Git reads committed blobs by ID. Only working tree operations walk the live
// checkout. Apply the same literal exclusions to its patch and untracked files.
export function workingTree(root: string) {
  const identity = directory(root)
  function boundaries() {
    const nested = nestedRoots(root)
    for (const other of nested) {
      need(
        directoryId(other.path) === other.identity && fs.realpathSync(other.path) === other.path,
        'Nested workspace changed',
      )
    }
    return nested
  }
  const nested = boundaries()
  return {
    exclude: nested.map((entry) => ':(top,exclude,literal,icase)' + path.relative(root, entry.path)),
    verify() {
      need(directory(root) === identity && isDeepStrictEqual(nested, boundaries()), 'Workspace changed')
    },
  }
}

type Operation = { op: 'read' | 'create' | 'remove'; path: string } | { op: 'rename'; path: string; to: string }

function inspect(root: string, action: Operation) {
  const nested = nestedRoots(root)
  const parents = new Map<string, string>()
  function endpoint(name: string, op: 'read' | 'create' | 'remove' | 'destination') {
    need(
      typeof name === 'string' && name.isWellFormed() && !name.includes('\0') && !path.isAbsolute(name),
      'Invalid file path',
    )
    const parts = name.split(path.sep)
    need(
      parts.every((part) => part && part !== '.' && part !== '..'),
      'Invalid file path',
    )
    let parent = root
    let links = 0
    while (parts.length) {
      parents.set(parent, directory(parent))
      const part = parts.shift()!
      const file = path.join(parent, part)
      const entry = !parts.length && (op === 'remove' || op === 'destination')
      need(
        !nested.some((other) => (entry ? overlap(other.path, file) : within(other.path, file))),
        'Separate workspace required',
      )
      const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
      if (!stat) {
        need(op === 'create' || (entry && op === 'destination'), 'Missing file')
        const target = path.join(file, ...parts)
        need(!nested.some((other) => within(other.path, target)), 'Separate workspace required')
        return { parent, parts: [part, ...parts] }
      }
      const id = fileIdentity(stat)
      need(!nested.some((other) => other.identity === id), 'Separate workspace required')
      if (entry) return { parent, parts: [part], id }
      if (stat.isSymbolicLink()) {
        need(op === 'read' && ++links <= 40, 'Unsafe file link')
        const target = path.resolve(parent, fs.readlinkSync(file))
        need(within(root, target) && target !== root, 'Outside workspace')
        need(fs.realpathSync.native(file) === fs.realpathSync.native(target), 'Unsafe file link')
        parts.unshift(...path.relative(root, target).split(path.sep))
        parent = root
        continue
      }
      if (!parts.length) {
        need(op === 'read' && stat.isFile(), 'Expected a regular file or an unused name')
        return { parent, parts: [part], id }
      }
      need(stat.isDirectory(), 'Invalid file parent')
      parent = file
    }
    throw Error('Invalid file path')
  }
  const source = endpoint(action.path, action.op === 'rename' ? 'remove' : action.op)
  const destination = action.op === 'rename' ? endpoint(action.to, 'destination') : undefined
  return { parents, source, destination }
}

// Admission never hands out an absolute pathname for a later write. A consumer
// needs a descriptor-relative primitive for mutation. No such RPC is exposed.
export function admitFile(ws: RunLocation, request: Operation) {
  const action = { ...request }
  const scope = originId(ws)
  const expected = inspect(ws.root, action)
  return function verify() {
    const handles: number[] = []
    const { O_DIRECTORY, O_NOFOLLOW, O_RDONLY, O_NONBLOCK } = fs.constants
    need(O_NOFOLLOW && O_DIRECTORY && O_NONBLOCK, 'Safe file access unavailable')
    function pin(file: string, id: string, flags: number) {
      const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | flags)
      handles.push(fd)
      need(fileIdentity(fs.fstatSync(fd, { bigint: true })) === id, 'File changed')
      return fd
    }
    try {
      for (const [dir, id] of expected.parents) pin(dir, id, O_DIRECTORY)
      const { source } = expected
      const fd =
        action.op === 'read' ? pin(path.join(source.parent, ...source.parts), source.id!, O_NONBLOCK) : undefined
      originId(ws, scope)
      need(isDeepStrictEqual(expected, inspect(ws.root, action)), 'File changed')
      if (fd !== undefined) return fs.readFileSync(fd)
    } finally {
      for (const fd of handles) fs.closeSync(fd)
    }
  }
}
