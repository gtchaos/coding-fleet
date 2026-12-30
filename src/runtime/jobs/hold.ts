let held = 0
let idle: (() => void) | undefined
let acquireAgents: (() => void) | undefined
export function onJobsIdle(callback: () => void, acquire: () => void) {
  idle = callback
  acquireAgents = acquire
}

// A sleeping timer keeps the listener available but must not block explicit
// Runtime retirement or an agent update. Reserve agent access only on a tick.
let timers = 0
export const scheduled = () => timers > 0
export function keepOnline() {
  timers++
  return () => {
    timers--
  }
}
export function beginTick() {
  acquireAgents?.()
  return hold()
}
/** Work the Runtime still has to look after. It does not leave for want of clients until each hold is released. */
export const holding = () => held > 0
export function hold() {
  let done = false
  held++
  return () => {
    if (done) return
    done = true
    if (--held === 0) idle?.()
  }
}
