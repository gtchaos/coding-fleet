import { resolveRunAgent } from '../worker/dispatch.ts'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { need } from '../../../../governance/git.ts'
import { start, send } from '../../../orchestration/leader.ts'
import { control } from '../../../orchestration/workers.ts'
import { resolveGate } from '../../../orchestration/protocol.ts'
import { remoteAction, methods, validRequest, type RemoteMethod } from '../../../../shared/protocol/actions.ts'
import { settings } from '../../../../store/settings.ts'
import { deviceGrant } from '../../../../devices/scope.ts'
import { loadRun, deviceRunDirectory, runId } from '../../../../store/db/runs/run-store.ts'
import { requireCurrentGrant } from '../../../../devices/registry.ts'
import { binding, writeGuard } from '../../../../store/db/runs/binding.ts'
import { lookupLaunch, remoteRuns } from '../../../../store/store.ts'
import { withWriteSlot } from '../../../../store/lock.ts'
import type { RuntimeRequest, RuntimeResult } from '../../protocol.ts'

function uploads(input?: { name: string; bytes: string }[]) {
  if (!input) return
  const hash = createHash('sha256')
  const files = input.map(({ name, bytes: encoded }, i) => {
    hash.update(JSON.stringify([name, encoded]))
    const bytes = Buffer.from(encoded, 'base64')
    const prefix = bytes.subarray(0, 12).toString('hex')
    const mimeType = prefix.startsWith('89504e470d0a1a0a')
      ? 'image/png'
      : prefix.startsWith('ffd8ff')
        ? 'image/jpeg'
        : /^47494638(37|39)61/.test(prefix)
          ? 'image/gif'
          : /^52494646.{8}57454250/.test(prefix)
            ? 'image/webp'
            : undefined
    return mimeType ? { index: i + 1, bytes, mimeType } : { index: i + 1, bytes, name }
  })
  return { digest: hash.digest('hex'), files }
}

export async function remoteRequest(
  req: RuntimeRequest<RemoteMethod>,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<RuntimeResult> {
  const { input, device, origin } = req.args
  const request = { action: remoteAction(req.method), input }
  need(
    !req.role &&
      !req.turn &&
      !Object.hasOwn(req.args, 'action') &&
      !Object.hasOwn(req.args, 'agent') &&
      validRequest(request) &&
      req.runId === input.runId,
    'Invalid remote request',
  )
  const { action, input: a } = request
  const authorize = () => {
    const grant = deviceGrant(req.workspace, origin, device, req.args.revision)
    need(grant, 'Access revoked')
    const permissions = grant.allow
    need(permissions.includes(methods[action].permission), 'Access revoked')
    if ('members' in a && a.members !== undefined) need(permissions.includes('projects'), 'Access revoked')
    // A managed Run can wake workers and reuse existing native approvals.
    // Only the explicit Workers policy covers that execution surface.
    if (action === 'create' || action === 'chat') {
      const profile = settings()
      const policy = grant.policy
      need(
        policy?.mode === 'workers' &&
          policy.permissions === 'auto' &&
          profile.workMode === 'workers' &&
          profile.chatPermissions === 'auto',
        'Run execution not authorized',
      )
      return { grant, vendors: policy.vendors, liveWake: permissions.includes('approval') }
    }
    return { grant, vendors: [], liveWake: permissions.includes('approval') }
  }
  const permission = authorize()
  const checkWrite = () => requireCurrentGrant(permission.grant)
  const ws = req.workspace
  if (action === 'create' || action === 'created') {
    const { vendors, liveWake } = permission
    const key =
      'mobile.' +
      createHash('sha256')
        .update(JSON.stringify([origin, device, a.requestId]))
        .digest('hex')
    if (action === 'created') {
      const receipt = existsSync(ws.home) ? lookupLaunch(ws, key) : undefined
      const visible = remoteRuns(ws)
      if (!receipt || !visible.list.includes(receipt.name) || visible.runDir(receipt.name) !== receipt.dir)
        return { value: { status: 'unknown' } }
      need(runId(receipt.dir) === receipt.id, 'Run changed')
      return { value: { status: 'queued', runId: receipt.id } }
    }
    const { team, agent } = a
    // Recheck the room under the same launch lock as the keyed start. A tool
    // joins with a fresh session, never by attaching a similarly named Run.
    function admit() {
      authorize()
      if (!team) return
      const root = deviceRunDirectory(ws, team)
      const owner = loadRun(root, 'none')
      need(
        owner.id === team &&
          !owner.state.remoteTeam &&
          !!owner.state.leader &&
          !owner.state.project &&
          owner.state.root === ws.root,
        'Project unavailable',
      )
      // Archived members retain their alias if restored. A moved unrelated
      // conversation must not prevent new conversations elsewhere.
      const all = remoteRuns(req.workspace, false)
      const peers = all.list
        .flatMap((name) => {
          try {
            return [loadRun(all.runDir(name), 'none')]
          } catch {
            return []
          }
        })
        .filter((r) => r.id === team || r.state.remoteTeam === team)
      need(
        peers.length < 8 &&
          !peers.some((r) => r.state.leader?.agent.tool === agent || r.state.tasks.some((t) => t.id === agent)),
        'Recipient changed',
      )
    }
    const { dir, duplicate } = await writeGuard.run(checkWrite, () =>
      start(
        ws.root,
        {
          key,
          team: a.team,
          members: a.members,
          agent: a.agent,
          vendors: vendors.join(',') || undefined,
          permissions: 'ask',
          timeout: 900,
          multiline: true,
        },
        a.message,
        {
          agent: () => resolveRunAgent(ws.root, agent, vendors, env),
          home: ws.home,
          authorize: admit,
          uploads: uploads(a.attachments),
        },
      ),
    )
    const id = runId(dir)
    if (duplicate) {
      authorize()
      need(deviceRunDirectory(ws, id) === dir, 'Unknown Run')
    }
    return { value: { status: 'queued', runId: id, duplicate }, runId: id, liveWake, wake: duplicate ? undefined : dir }
  }
  const id = a.runId
  const dir = deviceRunDirectory(ws, id)
  return writeGuard.run(checkWrite, () =>
    binding.run({ dir, id }, () =>
      withWriteSlot(
        dir,
        () => {
          // Recheck both the grant and the visible Run after waiting for the writer.
          const { vendors, liveWake } = authorize()
          need(deviceRunDirectory(ws, id) === dir, 'Unknown Run')
          if (action === 'approval') {
            const answer = resolveGate(dir, a.gate, a.choice, () => {}, { attempt: a.attempt, device })
            return { value: { status: 'recorded', duplicate: !!answer.duplicate } }
          }
          if (action === 'decision') {
            let wake
            const answer = resolveGate(
              dir,
              a.gate,
              a.message,
              () => {
                wake = dir
              },
              'remote',
            )
            return { value: { status: 'recorded', duplicate: !!answer.duplicate }, liveWake, wake }
          }
          if (action === 'stop') {
            control(dir, a.name, { attempt: a.attempt, remote: true }, 'stop')
            return { value: { status: 'requested' } }
          }
          // Device identity comes from the gateway. Run identity is part of the
          // existing SQLite receipt fingerprint. Lookup never submits a new message.
          const key =
            'remote.' +
            createHash('sha256')
              .update(JSON.stringify([device, a.requestId]))
              .digest('hex')
          if (action === 'receipt') {
            const { replay } = loadRun(dir, { limit: 1 }, { from: 'user', key })
            return { value: replay ? { status: 'queued', id: replay } : { status: 'unknown' } }
          }
          if (vendors.length) {
            const { state } = loadRun(dir, 'none')
            need(
              state.vendors?.length && state.vendors.every((v: string) => vendors.includes(v)),
              'Run execution not authorized',
            )
          }
          const batch = uploads(a.attachments)
          const message = send(dir, a.name, a.message, {
            key,
            multiline: true,
            remoteTarget: a.expected,
            images: batch?.files,
            attachmentDigest: batch?.digest,
          })
          const wake = a.name === 'leader' && !message.duplicate ? dir : undefined
          return { value: { status: 'queued', id: message.id, duplicate: !!message.duplicate }, liveWake, wake }
        },
        signal,
      ),
    ),
  )
}
