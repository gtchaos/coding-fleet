import { tailnetSuffix } from './pages.ts'
import { execFile, fork } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { entryPoint } from '../paths.ts'
import { need } from '../governance/git.ts'

const execute = promisify(execFile)
async function inspect(...args: string[]) {
  try {
    const { stdout } = await execute('tailscale', [...args, '--json'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
    return JSON.parse(stdout)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error(
        'Tailscale CLI not found. Install from https://tailscale.com/download and add tailscale to PATH. Then run tailscale up and retry fleet serve --tailscale.',
      )
    throw Error(
      'Cannot read tailscale ' +
        args.join(' ') +
        '. Start tailscaled or the Tailscale app, check local permissions and retry fleet serve --tailscale.',
    )
  }
}

type ServeConfig = {
  TCP?: Record<string, { HTTPS?: boolean }>
  Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>
  AllowFunnel?: Record<string, boolean>
  Foreground?: Record<string, ServeConfig>
}

// Tailscale stores temporary listeners under the owning CLI session.
// Require exclusive use of the HTTPS origin, including every path on it.
async function matchingRoute(host: string, target: string) {
  const config: ServeConfig = (await inspect('serve', 'status')) ?? {}
  const routes = [config, ...Object.values(config.Foreground ?? {})]
  const address = host + ':443'
  let matched = false
  for (const route of routes) {
    const on443 = (key: string) => key.endsWith(':443')
    need(
      !Object.entries(route.AllowFunnel ?? {}).some(([key, open]) => on443(key) && open),
      'Tailscale Funnel is public on port 443. Fleet requires private Serve.',
    )
    const sites = Object.keys(route.Web ?? {}).filter(on443)
    const tcp = route.TCP?.['443']
    if (!tcp && !sites.length) continue
    const handlers = route.Web?.[address]?.Handlers
    need(
      !matched &&
        tcp?.HTTPS === true &&
        sites.length === 1 &&
        handlers &&
        Object.keys(handlers).length === 1 &&
        handlers['/']?.Proxy === target,
      'Tailscale port 443 is already in use. Check tailscale serve status. Fleet will not replace existing routes.',
    )
    matched = true
  }
  return matched
}

export async function tailscale(port: number) {
  const status = await inspect('status', '--peers=false')
  need(
    status?.BackendState !== 'NeedsMachineAuth',
    'This device needs approval from a tailnet administrator. Approve it in https://login.tailscale.com/admin/machines and retry fleet serve --tailscale.',
  )
  need(
    status?.BackendState === 'Running' && status.Self?.Online !== false,
    'Tailscale is offline. Run tailscale up, open the sign-in link and retry fleet serve --tailscale.',
  )
  const host = status.Self?.DNSName?.replace(/\.$/, '').toLowerCase()
  need(
    host && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/.test(host) && status.CurrentTailnet?.MagicDNSEnabled !== false,
    'Enable MagicDNS for this Tailscale device.',
  )
  need(status.CertDomains?.includes(host), 'Enable HTTPS certificates for this tailnet in the Tailscale DNS settings.')
  const target = 'http://127.0.0.1:' + port
  const reused = await matchingRoute(host, target)
  return {
    origin: 'https://' + host,
    suffix: tailnetSuffix(host, status.CurrentTailnet?.MagicDNSSuffix),
    verify: () => matchingRoute(host, target),
    async start(signal: AbortSignal, onExit: () => void) {
      // Even a pre-existing rule can be removed or switched to Funnel outside Fleet.
      const timer = setInterval(() => {
        void matchingRoute(host, target)
          .catch(() => false)
          .then((valid) => {
            if (!valid && !signal.aborted) onExit()
          })
      }, 30000)
      timer.unref()
      signal.addEventListener('abort', () => clearInterval(timer), { once: true })
      if (reused) {
        need(await matchingRoute(host, target), 'Tailscale Serve changed. Restart Fleet Remote.')
        return
      }
      // Foreground Serve owns its own temporary rule. Never reset or edit background routes.
      const child = fork(entryPoint('./server/serve-process'), [target], {
        detached: true,
        stdio: 'ignore',
        execArgv: [],
      })
      let exited = false,
        ready = false
      const ended = () => {
        if (exited) return
        exited = true
        if (ready) onExit()
      }
      child.once('error', ended)
      child.once('exit', ended)
      const stop = () => {
        ready = false
        if (!exited && child.connected) child.disconnect()
      }
      signal.addEventListener('abort', stop, { once: true })
      try {
        const deadline = Date.now() + 10000
        while (!signal.aborted && !exited && Date.now() < deadline) {
          await sleep(150)
          if (signal.aborted) return
          if ((await matchingRoute(host, target)) && !exited && !signal.aborted) {
            ready = true
            return
          }
        }
        if (signal.aborted) return
        throw Error(
          'Cannot start private Tailscale Serve. Check tailscale serve status, HTTPS and local operator permissions.',
        )
      } catch (error) {
        stop()
        throw error
      }
    },
  }
}
