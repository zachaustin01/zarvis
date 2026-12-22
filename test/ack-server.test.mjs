// POST /api/ack against a real server, with a temp HOME and ZARVIS_HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startServer } from './helpers/server.mjs'

const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-ack-'))
const W = 'aaaaaaaa-1111-4111-8111-00000000000a'
const B = 'bbbbbbbb-2222-4222-8222-00000000000b'

test('server: /api/ack acknowledges a ready session, refuses anything else, and a new turn brings it back', async () => {
  const [home, userHome, desktop] = await Promise.all([tmp(), tmp(), tmp()])
  const org = path.join(desktop, 'acct', 'org')
  const now = Date.now()
  await fsp.mkdir(org, { recursive: true })
  for (const id of [W, B]) await fsp.writeFile(path.join(org, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, title: id, cwd: userHome, branch: 'b', lastActivityAt: now }))
  const marker = async (dir, id, data) => {
    await fsp.mkdir(path.join(home, dir), { recursive: true })
    await fsp.writeFile(path.join(home, dir, `${id}.json`), JSON.stringify({ sessionId: id, cwd: userHome, ...data }))
  }
  await marker('roles', W, { role: 'worker', parent: '', at: now })
  await marker('working', W, { state: 'idle', at: now - 1000, seen: now, resultAt: now - 1000 })
  await marker('blocked', B, { at: now - 1000, kind: 'question' })

  const server = await startServer({ HOME: userHome, ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop })
  try {
    const { base } = server
    const post = async (body) => (await fetch(`${base}/api/ack`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) })).status
    const row = async (id = W) => (await (await fetch(`${base}/api/queue`)).json()).queue.find((r) => r.sessionId === id)

    const ready = await row()
    assert.equal(ready.readyForReview, true)
    assert.equal(await post({ sessionId: B }), 409, 'Needs you is never acknowledged')
    assert.equal(await post({ sessionId: 'cccccccc-3333-4333-8333-00000000000c' }), 404)
    assert.equal(await post({ sessionId: W, resultAt: ready.resultAt - 1 }), 409, 'a result the client has not seen')
    assert.equal((await row()).readyForReview, true)

    assert.equal(await post({ sessionId: W, resultAt: ready.resultAt }), 200)
    const seen = await row()
    assert.equal(seen.readyForReview, false)
    assert.equal(seen.acknowledged, true)
    const stored = JSON.parse(await fsp.readFile(path.join(home, 'state.json'), 'utf8'))
    assert.equal(stored.acked[W].result, ready.resultAt)
    assert.match(await fsp.readFile(path.join(home, 'roster.md'), 'utf8'), /Zarvis roster/)

    assert.equal(await post({ sessionId: W, ack: false }), 200)
    assert.equal((await row()).readyForReview, true)

    assert.equal(await post({ sessionId: W }), 200)
    await marker('working', W, { state: 'idle', at: now - 1000, seen: Date.now(), resultAt: Date.now() })
    const back = await row()
    assert.equal(back.readyForReview, true)
    assert.equal(back.acknowledged, false)
    const { notifications } = await (await fetch(`${base}/api/notifications`)).json()
    assert.ok(notifications.filter((n) => n.sessionId === W && n.kind === 'ready_for_review').length <= 1)
  } finally {
    await server.stop()
  }
})
