/** Supervision that outlives the supervisor. A controller keeps an attempt's time limit and reads its stop
 *  marker. Killed, it can do neither, and the agent would run on with nobody able to end it. The guard waits
 *  for exactly that and then keeps both. It never acts while the controller lives, and it only ever signals
 *  the group it was started for, by the process that spawned that group. */
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)

/** Start a guard for a process group. Returns its PID and a way to dismiss it once the group is settled.
 *  With a limit, the guard keeps it and reads the stop marker beside the log. Without one, only the controller
 *  could reach the group, as over the pipes of a protocol session, so the group ends when the controller does. */
export function guard(group: number, limit?: { log: string; seconds: number }) {
  const child = spawn(
    process.execPath,
    [script, String(group), ...(limit ? [limit.log, String(Date.now() + limit.seconds * 1000)] : [])],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  )
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  // Neither the guard nor the pipe it watches may keep this process from exiting.
  child.unref()
  ;(child.stdin as unknown as { unref?(): void }).unref?.()
  return {
    pid: child.pid,
    dismiss() {
      try {
        child.kill('SIGKILL')
      } catch {
        /* Already gone. */
      }
    },
  }
}

if (process.argv[1] === script) {
  const group = Number(process.argv[2]),
    log = process.argv[3],
    deadline = Number(process.argv[4])
  const gone = () => {
    try {
      process.kill(-group, 0)
      return false
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH'
    }
  }
  const due = () => !log || fs.existsSync(log + '.stop') || Date.now() >= deadline
  const check = () => {
    if (gone()) process.exit()
    if (due())
      try {
        process.kill(-group, 'SIGKILL')
      } catch {
        /* Gone meanwhile. */
      }
  }
  // The controller holds the other end of this pipe. Only its exit closes it.
  process.stdin.resume()
  process.stdin.once('close', () => {
    check()
    setInterval(check, 300)
  })
}
