import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolvedBlockedIds } from '../lib/notification-resolve.mjs'

const note = (id, sessionId, since, over = {}) => ({ id, kind: 'blocked', read: false, at: 100, dedupeKey: `blocked:${sessionId}:${since}`, ...over })
const row = (sessionId, state, since, over = {}) => ({ sessionId, state, since, ...over })

test('a blocked alert resolves when its session unblocks, ends, or is blocked on something newer', () => {
  const notes = [note('working', 'a', 1), note('gone', 'b', 1), note('again', 'c', 1), note('done', 'd', 1), note('still', 'e', 1)]
  const rows = [row('a', 'working', 5), row('c', 'blocked', 5), row('d', 'blocked', 1, { done: true }), row('e', 'blocked', 1)]
  assert.deepEqual(resolvedBlockedIds(notes, rows), ['working', 'gone', 'again', 'done'])
})

test('only unread blocked alerts older than the scan are resolved', () => {
  const notes = [note('read', 'a', 1, { read: true }), note('other', 'a', 1, { kind: 'pr_event' }), note('newer', 'a', 1, { at: 200 })]
  assert.deepEqual(resolvedBlockedIds(notes, [], { before: 150 }), [])
})

test('the drawer pages, and marks read only the alerts on the shown page', async () => {
  const read = (f) => fsp.readFile(new URL(`../${f}`, import.meta.url), 'utf8')
  const [app, html] = await Promise.all([read('public/app.js'), read('public/index.html')])
  assert.doesNotMatch(app, /markLoadedNotificationsRead/) // no read-everything
  assert.match(app, /list\.replaceChildren\(\.\.\.rows\.slice\(from, to\)\)[\s\S]*?markShownNotificationsRead\(notifItems\.slice\(from, to\)\)/)
  assert.equal((app.match(/\/api\/notifications\/read'/g) || []).length, 1)
  for (const id of ['notifNewer', 'notifRange', 'notifOlder']) assert.match(html, new RegExp(`id="${id}"`))
})

test('server: a blocked alert is marked read once the session unblocks', async () => {
  const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-resolve-'))
  const [home, userHome, desktop] = await Promise.all([tmp(), tmp(), tmp()])
  const id = 'aaaaaaaa-1111-4111-8111-00000000000a'
  const org = path.join(desktop, 'acct', 'org')
  await fsp.mkdir(org, { recursive: true })
  await fsp.writeFile(path.join(org, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, title: 'demo', cwd: userHome, lastActivityAt: Date.now() }))
  const marker = path.join(home, 'blocked', `${id}.json`)
  await fsp.mkdir(path.dirname(marker), { recursive: true })
  await fsp.writeFile(marker, JSON.stringify({ sessionId: id, cwd: userHome, at: Date.now() - 1000, kind: 'question' }))

  const port = 20000 + Math.floor(Math.random() * 20000)
  const p = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url))], {
    env: { ...process.env, HOME: userHome, ZARVIS_HOME: home, ZARVIS_PORT: String(port), ZARVIS_DESKTOP_SESSIONS: desktop, ZARVIS_DRY_OPEN: '1', ZARVIS_COSTS_WARM: '0', ZARVIS_SCM_POLL: '0', ZARVIS_NOTIFY_BLOCKED_AFTER_SEC: '0', ZARVIS_OS_NOTIFICATIONS: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  try {
    await new Promise((res, rej) => {
      p.stdout.on('data', (d) => /Zarvis →/.test(String(d)) && res())
      p.on('exit', () => rej(new Error('server exited')))
    })
    const get = async (route) => (await fetch(`http://127.0.0.1:${port}${route}`)).json()
    await get('/api/queue') // scans
    assert.equal((await get('/api/notifications')).unreadCount, 1)
    await fsp.rm(marker)
    await get('/api/queue')
    const after = await get('/api/notifications')
    assert.equal(after.unreadCount, 0)
    assert.equal(after.notifications.length, 1, 'kept in the list')
  } finally {
    p.kill()
  }
})
