import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startServer } from './helpers/server.mjs'
import { resolvedBlockedIds, confirmMisses } from '../lib/notification-resolve.mjs'

const note = (id, sessionId, at, over = {}) => ({ id, sessionId, kind: 'blocked', read: false, at: 100, title: 's: Needs permission', dedupeKey: `blocked:${sessionId}:${at}`, ...over })
const question = (id, sessionId, at) => note(id, sessionId, at, { question: true, title: 's: Needs an answer' })
const row = (sessionId, state, over = {}) => ({ sessionId, state, ...over })
const marker = (sessionId, at) => ({ sessionId, at })

test('a blocked alert is over when its marker is gone or replaced, or the session is marked done', () => {
  const notes = [note('working', 'a', 1), note('gone', 'b', 1), note('again', 'c', 1), note('done', 'd', 1), note('still', 'e', 1)]
  const rows = [row('a', 'working'), row('c', 'blocked'), row('d', 'blocked', { done: true }), row('e', 'blocked')]
  const markers = [marker('c', 5), marker('d', 1), marker('e', 1)]
  assert.deepEqual(resolvedBlockedIds(notes, { rows, markers }), ['working', 'gone', 'again', 'done'])
})

test('a marker still on disk keeps its alert after the row ages out of the queue', () => {
  const notes = [note('permission', 'a', 1), question('question', 'b', 1)]
  assert.deepEqual(resolvedBlockedIds(notes, { rows: [], markers: [marker('a', 1), marker('b', 1)] }), [])
})

test('a question is not over just because its session ended or vanished', () => {
  const legacy = note('legacy', 'd', 1, { title: 's: Needs an answer' }) // written before `question` was stored
  const notes = [question('vanished', 'a', 1), question('ended', 'b', 1), question('pinned', 'c', 1), legacy, question('answered', 'e', 1), question('asked-again', 'f', 1)]
  const rows = [row('b', 'idle', { ended: true }), row('c', 'unknown'), row('e', 'working'), row('f', 'blocked')]
  assert.deepEqual(resolvedBlockedIds(notes, { rows, markers: [marker('f', 5)] }), ['answered', 'asked-again'])
})

test('only unread blocked alerts older than the scan are judged', () => {
  const notes = [note('read', 'a', 1, { read: true }), note('other', 'a', 1, { kind: 'pr_event' }), note('newer', 'a', 1, { at: 200 })]
  assert.deepEqual(resolvedBlockedIds(notes, { rows: [], markers: [], before: 150 }), [])
})

test('an alert has to be missed by two consecutive scans', () => {
  const first = confirmMisses(new Map(), ['a'], { startedAt: 10, now: 20 })
  assert.deepEqual(first.confirmed, [])
  assert.deepEqual(confirmMisses(first.next, ['a'], { startedAt: 15, now: 25 }).confirmed, [], 'a scan that overlapped the first')
  assert.deepEqual(confirmMisses(first.next, ['a'], { startedAt: 30, now: 40 }).confirmed, ['a'])
  const seenAgain = confirmMisses(first.next, [], { startedAt: 30, now: 40 })
  assert.deepEqual(confirmMisses(seenAgain.next, ['a'], { startedAt: 50, now: 60 }).confirmed, [], 'not consecutive')
})

test('the drawer pages, and marks read only the alerts on the shown page', async () => {
  const read = (f) => fsp.readFile(new URL(`../${f}`, import.meta.url), 'utf8')
  const [app, html] = await Promise.all([read('public/app.js'), read('public/index.html')])
  assert.doesNotMatch(app, /markLoadedNotificationsRead/) // no read-everything
  assert.match(app, /list\.replaceChildren\(\.\.\.rows\.slice\(from, to\)\)[\s\S]*?markShownNotificationsRead\(notifItems\.slice\(from, to\)\)/)
  assert.equal((app.match(/\/api\/notifications\/read'/g) || []).length, 1)
  for (const id of ['notifNewer', 'notifRange', 'notifOlder']) assert.match(html, new RegExp(`id="${id}"`))
})

test('Enter on a drawer button presses it, and a resize repaginates the drawer', async () => {
  const app = await fsp.readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  const guard = app.indexOf("e.target.closest?.('#notifDrawer button, #notifBtn')) return")
  assert.ok(guard > 0 && guard < app.indexOf("e.key === 'Enter') { e.preventDefault(); openSel() }"))
  assert.match(app, /addEventListener\('resize'[\s\S]{0,400}if \(notifOpen\) renderNotifDrawer\(\)/)
})

test('server: an unblocked permission alert is marked read; aged-out and ended-question alerts stay unread', async () => {
  const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-resolve-'))
  const [home, desktop] = await Promise.all([tmp(), tmp()])
  const [answered, aged, asked] = ['a', 'b', 'c'].map((c) => `${c.repeat(8)}-1111-4111-8111-00000000000a`)
  const org = path.join(desktop, 'acct', 'org')
  await fsp.mkdir(org, { recursive: true })
  await fsp.mkdir(path.join(home, 'blocked'), { recursive: true })
  const markerFile = (id) => path.join(home, 'blocked', `${id}.json`)
  for (const id of [answered, aged, asked]) await fsp.writeFile(path.join(org, `local_${id}.json`), JSON.stringify({ sessionId: `local_${id}`, cliSessionId: id, title: id, cwd: home, lastActivityAt: Date.now() }))
  const write = (id, at, kind) => fsp.writeFile(markerFile(id), JSON.stringify({ sessionId: id, cwd: home, at, kind }))
  const now = Date.now()
  const old = now - 13 * 60 * 60 * 1000 // past the queue's 12 h
  await write(answered, now - 1000, 'permission')
  await write(aged, old, 'permission')
  await write(asked, now - 1000, 'question')
  await fsp.writeFile(path.join(home, 'notifications.json'), JSON.stringify([{ id: 'aged', at: old, kind: 'blocked', sessionId: aged, title: 's: Needs permission', dedupeKey: `blocked:${aged}:${old}` }]))

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop, ZARVIS_NOTIFY_BLOCKED_AFTER_SEC: '0' })
  try {
    const get = async (route) => (await fetch(server.base + route)).json()
    const unread = async () => (await get('/api/notifications')).notifications.filter((n) => !n.read).map((n) => n.sessionId).sort()
    await get('/api/queue') // scans
    assert.deepEqual(await unread(), [answered, aged, asked])
    await Promise.all([fsp.rm(markerFile(answered)), fsp.rm(markerFile(asked))])
    for (let i = 0; i < 3; i++) await get('/api/queue')
    assert.deepEqual(await unread(), [aged, asked])
    assert.equal((await get('/api/notifications')).notifications.length, 3, 'all kept in the list')
  } finally {
    await server.stop()
    await Promise.all([home, desktop].map((d) => fsp.rm(d, { recursive: true, force: true })))
  }
})

test('a mouse click leaves no focus on the bell or drawer buttons, so Enter goes back to the list', async () => {
  const app = await fsp.readFile(new URL('../public/app.js', import.meta.url), 'utf8')
  const line = /document\.addEventListener\('click', \(e\) => \{ if \(e\.detail\) e\.target\.closest\?\.\('#notifDrawer button, #notifBtn'\)\?\.blur\(\) \}, true\)/
  assert.match(app, line) // detail 0 is a keyboard press: that one keeps its focus
})
