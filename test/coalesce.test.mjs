import { test } from 'node:test'
import assert from 'node:assert/strict'
import { coalesce } from '../lib/coalesce.mjs'

test('coalesce never overlaps runs, and a call made during one waits for a run that starts after it', async () => {
  let active = 0
  let runs = 0
  let value = 'old'
  const seen = []
  let release
  const gate = new Promise((r) => (release = r))
  const call = coalesce(async () => {
    assert.equal(++active, 1)
    const read = value
    await gate
    seen.push(read)
    active--
    runs++
  })
  const first = call()
  await new Promise((r) => setImmediate(r))
  value = 'new'
  const later = [call(), call(), call()]
  release()
  await Promise.all([first, ...later])
  assert.equal(runs, 2)
  assert.deepEqual(seen, ['old', 'new'])
  await call()
  assert.equal(runs, 3)
})

test('coalesce runs again after a failed run', async () => {
  let runs = 0
  const call = coalesce(async () => {
    if (++runs === 1) throw new Error('boom')
  })
  const first = call()
  const second = call()
  await assert.rejects(first, /boom/)
  await second
  assert.equal(runs, 2)
})
