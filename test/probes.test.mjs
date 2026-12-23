import { test } from 'node:test'
import assert from 'node:assert/strict'
import { holderLive } from '../lib/claims.mjs'
import { cachedProbes, LSTART_TTL_MS } from '../lib/probes.mjs'

test('a reused pid stops passing for the holder: after its death is seen, or once the cached start time expires', () => {
  let alive = true
  let started = 'Mon 1'
  let asked = 0
  let now = 1_000_000
  const probes = cachedProbes({ kill: () => alive, lstart: () => {
    asked++
    return started
  } }, { now: () => now })
  const live = () => holderLive({ holder: { pid: 42, pidStart: 'Mon 1', lastWrite: now } }, now, probes)

  assert.equal(live(), true)
  assert.equal(live(), true)
  assert.equal(asked, 1, 'one ps while the answer is fresh')

  started = 'Tue 2'
  now += LSTART_TTL_MS
  assert.equal(live(), false, 'expired: asked again')

  started = 'Mon 1'
  now += LSTART_TTL_MS
  assert.equal(live(), true)
  alive = false
  assert.equal(live(), false)
  alive = true
  started = 'Tue 2'
  assert.equal(live(), false, 'seen dead, so the new process is asked about at once')
})
