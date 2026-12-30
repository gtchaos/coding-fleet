import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

function policies() {
  const context: Record<string, any> = {}
  for (const name of ['connection/policy', 'pairing/invitation', 'terminal/policy'])
    runInNewContext(readFileSync(new URL('../src/shared/' + name + '.js', import.meta.url), 'utf8'), context)
  return context
}

test('One foreground subscription wins over stale signals and scheduled reconnects without a DOM', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { fleetConnection } = policies()
  const streams: AbortController[] = []
  const lifecycle = fleetConnection.lifecycle({ setTimeout, clearTimeout }, () => {
    const next = new AbortController()
    streams.push(next)
    lifecycle.begin(next)
  })
  lifecycle.resume()
  lifecycle.resume()
  assert.equal(streams.length, 1)
  const [first] = streams
  lifecycle.schedule(first, 400)
  t.mock.timers.tick(200)
  lifecycle.resume()
  assert.ok(first.signal.aborted)
  assert.equal(streams.length, 2)
  lifecycle.schedule(first, 10)
  t.mock.timers.tick(500)
  assert.equal(streams.length, 2)
  const second = streams[1]
  lifecycle.schedule(second, fleetConnection.delay(0, 429, 0))
  t.mock.timers.tick(2999)
  assert.equal(streams.length, 2)
  t.mock.timers.tick(1)
  assert.equal(streams.length, 3)
  lifecycle.schedule(streams[2], 100)
  lifecycle.disconnect()
  t.mock.timers.tick(500)
  assert.ok(streams.every((s) => s.signal.aborted))
  assert.equal(streams.length, 3)
})

test('A transport failure only queries the receipt and unknown input cannot advance a writer', async () => {
  const { fleetConnection, fleetTerminal, fleetInvitation } = policies()
  let sends = 0,
    reads = 0
  const submit = async () => {
    sends++
    throw Error('lost response')
  }
  const lookup = async () => {
    reads++
    return { status: 'accepted' }
  }
  const result = await fleetConnection.confirm(submit, lookup)
  assert.equal(fleetTerminal.next(3, result.status), 4)
  assert.equal(fleetTerminal.next(3, 'refused'), 4)
  assert.equal(fleetTerminal.next(3, 'unknown'), undefined)
  await fleetConnection.confirm(undefined, lookup)
  assert.equal(sends, 1)
  assert.equal(reads, 2)
  await assert.rejects(
    fleetConnection.confirm(async () => {
      throw Error('403')
    }, lookup),
    /403/,
  )
  assert.equal(reads, 2)
  assert.equal(fleetInvitation('https:', '#pair=abcdefgh12345678'), 'abcdefgh12345678')
  assert.equal(fleetInvitation('http:', '#pair=abcdefgh12345678'), undefined)
  assert.equal(fleetInvitation('https:', '#pair=abcdefgh12345678&target=other'), '')
})
