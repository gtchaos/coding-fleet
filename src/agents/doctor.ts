import type { Route, Fields, Tool, Adapter } from '../types.ts'
import { spawnSync, execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { need } from '../governance/git.ts'
import { gitSupport, workspace, workspaceHead } from '../store/workspace.ts'
import { callRuntime, ptyStatus, type WorkspaceUpgrade } from '../runtime/rpc/client.ts'
import { githubStatus } from '../integrations/github.ts'
import { authStatus } from './auth.ts'
import os from 'node:os'
import { adapters } from './adapters.ts'
import { discover, capabilities, execute, tier } from './agents.ts'

// Run the same small write test locally and inside Codex. Never touch a ref,
// create a branch, change sandbox permissions or start a model.
function probe(paths: Record<string, string>, fs: typeof import('node:fs'), path: typeof import('node:path')) {
  for (const [label, target] of Object.entries(paths)) {
    let parent = target
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent)
    try {
      if (fs.realpathSync(parent) !== parent) throw Error('symlink')
      fs.rmdirSync(fs.mkdtempSync(path.join(parent, '.fleet-check-')))
    } catch {
      return label + ': write denied'
    }
  }
  return 'ok'
}

function sandboxArgs(paths: Record<string, string>) {
  const script =
    'process.stdout.write((' +
    probe.toString() +
    ')(JSON.parse(process.argv[1]),require("node:fs"),require("node:path")))'
  return [
    'sandbox',
    '-c',
    'sandbox_mode="workspace-write"',
    '--',
    process.execPath,
    '-e',
    script,
    JSON.stringify(paths),
  ]
}
const sandboxOptions = { encoding: 'utf8', timeout: 6000, maxBuffer: 65536, killSignal: 'SIGKILL' } as const
function sandboxResult(output: string, paths: Record<string, string>) {
  return output === 'ok' || Object.keys(paths).some((k) => output === k + ': write denied')
    ? output
    : 'sandbox probe unavailable'
}

export function stateAccess(home: string) {
  return probe({ 'Fleet state': home }, fs, path)
}

// Startup only needs the Run store and the selected agent. Never poll accounts or load a PTY here.
export function checkStart(repo: string, agent: Route, auto = true) {
  const { root, home } = workspace(repo)
  const local = stateAccess(home)
  need(local === 'ok', local + '. Run fleet doctor.')
  checkSandbox(root, agent, auto)
}

export function checkSandbox(root: string, agent: Route, auto: boolean) {
  if (agent.tool === 'codex' && !auto) {
    const paths = { Workspace: root }
    const binary = discover().codex
    need(binary && binary === agent.binary, 'Codex unavailable or changed')
    const r = spawnSync(binary, sandboxArgs(paths), { ...sandboxOptions, cwd: root })
    const result = sandboxResult(r.status === 0 ? r.stdout : '', paths)
    need(
      result === 'ok',
      'Codex: ' +
        result +
        '. Run fleet doctor. Use the fleet skill in an authorized host or choose another approved agent.',
    )
  }
}

/** The installed CLI's version, where its adapter knows how to ask. Never a prompt, never a model call. */
export async function cliVersion(repo: string, tool: Tool): Promise<string | undefined> {
  const args = adapters[tool].version,
    binary = discover()[tool]
  if (!binary || !args) return
  return new Promise((resolve) => {
    execFile(
      binary,
      args,
      { cwd: repo, timeout: 3500, killSignal: 'SIGKILL', maxBuffer: 32768, encoding: 'utf8' },
      (error, stdout) => resolve(error ? undefined : /\b\d+\.\d+\.\d+(?:[-+][\w.]+)?\b/.exec(stdout)?.[0]),
    ).stdin?.end()
  })
}

/** An adapter's tier and the evidence for it. A CLI other than the one checked is worth a small task first, and
 *  so is an adapter no real CLI has exercised. */
export function support(checked: Adapter['checked'], version?: string) {
  const { name, evidence } = tier(checked)
  const untried = !checked || (!!version && version !== checked.version)
  return [name, evidence + (checked ? ' ' + checked.version : ''), untried && 'try a small task first']
    .filter(Boolean)
    .join(' · ')
}

export function workspaceAccess({ root, home }: ReturnType<typeof workspace>, committed: boolean) {
  const paths: Record<string, string> = { Workspace: root }
  if (committed) {
    const common = path.dirname(home)
    paths['Git refs'] = path.join(common, 'refs', 'heads')
    paths['Git worktrees'] = path.join(common, 'worktrees')
    paths['Worktree parent'] = root + '-fleet'
  }
  return { paths, local: probe({ 'Fleet state': home, ...paths }, fs, path) }
}
export async function doctor(repo: string, tool?: string) {
  const ws = workspace(repo),
    { root } = ws
  const tools = discover()
  if (tool) {
    need(Object.hasOwn(tools, tool), 'Agent not installed')
    for (const name of Object.keys(tools)) if (name !== tool) delete tools[name]
  }
  const mode = !ws.repository ? 'folder' : workspaceHead(ws) ? 'git' : 'unborn'
  const { value } = await callRuntime({ method: 'access', workspace: ws, args: { committed: mode === 'git' } })
  const { paths, local, workspaceUpgrade } = value as ReturnType<typeof workspaceAccess> & {
    workspaceUpgrade: WorkspaceUpgrade
  }
  const git = gitSupport(root)
  const pty = ptyStatus()
  const sandbox = tools.codex
    ? new Promise<string>((resolve) => {
        execFile(tools.codex, sandboxArgs(paths), { ...sandboxOptions, cwd: root }, (err, out) =>
          resolve(sandboxResult(err ? '' : out, paths)),
        ).stdin?.end()
      })
    : undefined
  const [github, codex, agents] = await Promise.all([
    githubStatus(root),
    sandbox,
    Promise.all(
      capabilities(tools)
        .filter((c) => !tool || c.tool === tool)
        .map(async (c) => {
          if (!c.installed) return c
          const id = c.tool as Tool
          const [authorization, version] = await Promise.all([
            adapters[id].auth?.provider ? 'Per provider' : authStatus(root, id),
            cliVersion(root, id),
          ])
          const next = authorization === 'Signed out' || authorization === 'Not ready' ? '/login ' + id : undefined
          return { ...c, authorization, next, version, support: support(c.checked, version) }
        }),
    ),
  ])
  return { root, tools, mode, local, pty, codex, github, git, agents, workspaceUpgrade }
}

export type Diagnosis = Awaited<ReturnType<typeof doctor>>
export function checks(d: Diagnosis) {
  return [
    ['Git', d.git],
    [
      'Project',
      d.mode === 'git'
        ? 'ok'
        : d.mode === 'unborn'
          ? 'No commits · make a first commit for team work'
          : 'Folder mode · open a Git repository for team work',
    ],
    ['Workspace', d.local],
    ['PTY', d.pty],
    ['GitHub', d.github],
    ...(d.codex ? [['Codex ask', d.codex]] : []),
  ]
}
export function agentStatus(agent: Diagnosis['agents'][number]) {
  if (!agent.installed) return 'Not installed'
  if (!('support' in agent)) return agent.authorization
  return [agent.version, agent.authorization, agent.next, agent.support].filter(Boolean).join(' · ')
}

export async function probeAcp({ tools, root }: Pick<Diagnosis, 'tools' | 'root'>, tool: string, catalog = false) {
  need(
    Object.hasOwn(tools, tool) && adapters[tool as keyof typeof adapters]?.acp,
    'No installed ACP adapter for ' + tool,
  )
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-acp-'))
  try {
    const log = path.join(tmp, 'probe')
    const result = await execute(
      [tools[tool], ...adapters[tool as Tool].acp!, ''],
      root,
      log,
      8,
      undefined,
      process.env,
      { tool, probe: !catalog, catalog, env: adapters[tool as Tool].env },
    )
    // The reason is Fleet's own wording, never the agent's output.
    const refused = result.state === 'failed' && 'error' in result && result.error
    need(result.state === 'passed', 'ACP handshake unavailable' + (refused ? ' · ' + refused : ''))
    return JSON.parse(fs.readFileSync(log, 'utf8'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

type Model = { provider: string; model: string }
export function parseCatalog(tool: Tool, output: string) {
  const models: Model[] = []
  let table = false
  for (const raw of output.split('\n')) {
    const line = raw.trim()
    if (tool === 'pi' && /^provider\s+model\b/i.test(line)) {
      table = true
      continue
    }
    if (tool === 'agy') {
      // Newer CLIs print an ID and a tab-separated display label.
      const label = line.replace(/^[*•-]\s*/, '').split('\t')[0]
      if (/^Gemini[\w .:/()+-]{0,120}$/i.test(label)) models.push({ provider: 'google', model: label })
      continue
    }
    const match = table
      ? /^([a-z0-9_.-]+)\s+([\w./:@+-]+)(?:\s|$)/.exec(line)
      : tool === 'opencode'
        ? /^([a-z0-9_.-]+)\/([\w./:@+-]+)$/.exec(line)
        : null
    if (match) models.push({ provider: match[1], model: match[2] })
  }
  return models
}

// Native catalog only. Never send a prompt to detect capabilities.
export function nativeModels(root: string, tool: Tool, binary: string, timeout = 5000) {
  const args = adapters[tool].catalog
  if (!args) return []
  const result = spawnSync(binary, args, {
    cwd: root,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 512 * 1024,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return result.status === 0 ? parseCatalog(tool, result.stdout) : []
}

export async function catalogs(root: string, only?: string, transport?: string) {
  const tools = discover()
  need(!only || Object.hasOwn(tools, only), 'Agent not installed')
  need(!transport || (transport === 'acp' && only && adapters[only as Tool]?.acp), 'Specify an installed ACP tool')
  const rows = []
  for (const tool of Object.keys(tools) as Tool[]) {
    if (only && tool !== only) continue
    const { catalog, vendor, effort } = adapters[tool]
    let models: Model[] = []
    if (transport || (only && !adapters[tool].launch)) {
      const result = await probeAcp({ root: fs.realpathSync(root), tools }, tool, true)
      // agy lists display labels. Other agents accept the option value itself.
      models = result.models
        .map(({ name, value }: Fields) => ({
          provider: vendor!,
          model: tool !== 'agy' || /^gemini/i.test(value) ? value : name,
        }))
        .filter(
          (x: Model) =>
            typeof x.model === 'string' &&
            (tool === 'agy' ? /^gemini[\w .:/()+-]{0,120}$/i : /^[\w][\w.:/@+() -]{0,127}$/).test(x.model),
        )
    } else if (catalog) {
      models = nativeModels(root, tool, tools[tool])
    }
    // An agent may keep the session this opens as an empty conversation in its own history.
    const note =
      transport || (only && !adapters[tool].launch) ? 'Listing models over ACP opened a session in ' + tool : undefined
    rows.push({
      tool,
      provider: vendor,
      note,
      source: models.length
        ? (transport ?? (adapters[tool].launch ? 'cli' : 'acp'))
        : catalog || !adapters[tool].launch
          ? 'unknown'
          : 'default',
      effort: !!effort,
      authorization: 'unknown',
      quota: 'unknown',
      models,
    })
  }
  return rows
}
