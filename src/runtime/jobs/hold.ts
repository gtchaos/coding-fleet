let held = 0
let idle: (() => void) | undefined
export function onJobsIdle(callback: () => void) {
  idle = callback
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
