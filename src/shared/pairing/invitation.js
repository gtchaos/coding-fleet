globalThis.fleetInvitation = (protocol, hash) => {
  if (protocol !== 'https:' || !hash.startsWith('#pair=')) return
  const code = hash.slice(6)
  return /^[A-Za-z0-9_-]{16}$/.test(code) ? code : ''
}
