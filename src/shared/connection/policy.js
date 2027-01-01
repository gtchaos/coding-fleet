// The transport owns each subscription. Foreground signals often arrive as a
// burst, so retire the old subscription and pending retry before opening one.
globalThis.fleetConnection = {
  lifecycle(clock, open) {
    let current, retry, handover
    function disconnect() {
      clock.clearTimeout(retry)
      clock.clearTimeout(handover)
      retry = handover = undefined
      const old = current
      current = undefined
      old?.abort()
    }
    function begin(controller) {
      disconnect()
      current = controller
    }
    function resume(navigation) {
      if (handover !== undefined) return
      open(navigation)
      handover = clock.setTimeout(() => {
        handover = undefined
      }, 150)
    }
    function schedule(controller, delay) {
      if (current !== controller) return
      clock.clearTimeout(retry)
      retry = clock.setTimeout(() => {
        if (current === controller) open(false)
      }, delay)
    }
    return {
      disconnect,
      begin,
      resume,
      schedule,
      get current() {
        return current
      },
    }
  },
  delay(failures, code, jitter) {
    const delay = [200, 1000, 2000, 4000, 8000][failures] ?? 15000
    return Math.min(15000, Math.max(code === 429 ? 3000 : 0, delay) * (1 + jitter / 4))
  },
  async confirm(submit, lookup, active = () => true) {
    if (submit) {
      try {
        return await submit()
      } catch (error) {
        if (['400', '403', '404', '409', '422'].includes(error.message)) throw error
      }
    }
    if (active()) return lookup().catch(() => null)
  },
}
