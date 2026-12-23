import test from 'node:test'
import assert from 'node:assert/strict'
import { boot } from './helpers/dom.mjs'

const session = (sessionId, over = {}) => ({ sessionId, name: sessionId, title: sessionId, project: 'p', branch: 'b', role: 'worker', state: 'working', since: Date.now(), link: 'x', ...over })

const app = await boot()

test('keys that act on the selected session do nothing in Schedule and Costs, which show no session', async () => {
  await app.push({ queue: [session('one')] })
  for (const view of ['s', '$']) {
    await app.key(view)
    const before = app.posts().length
    for (const k of ['d', 'P', 'u', 'y', 'r']) await app.key(k)
    assert.equal(app.posts().length, before, `${view}: nothing posted`)
    assert.ok(!app.el('#ovPark').classList.contains('on'), `${view}: no park dialog`)
  }
  await app.key('q')
  await app.key('d')
  assert.deepEqual(app.posts().at(-1).body, { sessionId: 'one', done: true })
})
