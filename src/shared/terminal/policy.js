globalThis.fleetTerminal = {
  matches(a, b) {
    return a.terminalId === b.terminalId && a.daemonEpoch === b.daemonEpoch
  },
  // Both outcomes consume a sequence. An unknown result requires a fresh
  // snapshot before more input. Never infer delivery from a new writer.
  next(sequence, status) {
    return status === 'accepted' || status === 'refused' ? sequence + 1 : undefined
  },
}
