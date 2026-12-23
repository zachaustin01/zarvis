import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MAX_NOTIFICATIONS,
  notificationsFile,
  readNotifications,
  appendNotifications,
  markNotificationsRead,
  clearNotifications,
  notifyBlockedAfterSec,
  diffActionableNotifications,
  sendOsNotification,
} from '../lib/notifications.mjs'
import { startServer } from './helpers/server.mjs'

const tmp = () => fsp.mkdtemp(path.join(os.tmpdir(), 'zarvis-notif-'))

test('notifications store: append, deduplicate, cap at 100, validate on read, mark read, clear', async () => {
  const home = await tmp()
  try {
    assert.deepEqual(await readNotifications(home), [])

    // Corrupt file reads as empty without throwing
    await fsp.writeFile(notificationsFile(home), '{not-json')
    assert.deepEqual(await readNotifications(home), [])

    // Append + dedupeKey deduplication + invalid filtering
    const r1 = await appendNotifications(home, [
      { kind: 'blocked', sessionId: 'sess-1', sessionName: 'Worker 1', title: 'Worker 1: Needs permission', detail: 'Run npm test', dedupeKey: 'blocked:sess-1:100', at: 1000 },
      { kind: 'blocked', sessionId: 'sess-1', sessionName: 'Worker 1', title: 'Duplicate', detail: 'Dup', dedupeKey: 'blocked:sess-1:100', at: 1001 },
      { kind: 'unknown_kind', sessionId: 'sess-1', title: 'Bad kind', dedupeKey: 'bad:1', at: 1002 },
      { kind: 'pr_event', sessionId: 'sess-2', sessionName: 'Worker 2', title: 'PR failed', detail: 'CI failed', url: 'javascript:alert(1)', dedupeKey: 'pr:sess-2:1', at: 2000 },
    ])
    assert.equal(r1.added.length, 2)
    assert.equal(r1.unreadCount, 2)
    assert.equal(r1.notifications[0].kind, 'pr_event')
    assert.equal(r1.notifications[0].url, undefined) // javascript: URL stripped

    // Re-appending same dedupeKey across calls is ignored
    const r2 = await appendNotifications(home, [
      { kind: 'blocked', sessionId: 'sess-1', sessionName: 'Worker 1', title: 'Worker 1: Needs permission', detail: 'Run npm test', dedupeKey: 'blocked:sess-1:100', at: 3000 },
    ])
    assert.equal(r2.added.length, 0)
    assert.equal(r2.notifications.length, 2)

    // Mark one read
    const firstId = r2.notifications[0].id
    const m1 = await markNotificationsRead(home, { ids: [firstId] })
    assert.equal(m1.changed, true)
    assert.equal(m1.unreadCount, 1)

    // Mark all read
    const m2 = await markNotificationsRead(home, { all: true })
    assert.equal(m2.changed, true)
    assert.equal(m2.unreadCount, 0)

    // Clear one
    const c1 = await clearNotifications(home, { id: firstId })
    assert.equal(c1.changed, true)
    assert.equal(c1.notifications.length, 1)

    // Clear all
    const c2 = await clearNotifications(home, { all: true })
    assert.equal(c2.changed, true)
    assert.equal(c2.notifications.length, 0)

    // Cap at MAX_NOTIFICATIONS (100) newest
    const batch = Array.from({ length: MAX_NOTIFICATIONS + 20 }, (_, i) => ({
      kind: 'wake_ready',
      sessionId: `sess-${i}`,
      sessionName: `Session ${i}`,
      title: `Wake ${i}`,
      detail: 'Ready',
      dedupeKey: `wake:${i}`,
      at: 10_000 + i,
    }))
    const r3 = await appendNotifications(home, batch)
    assert.equal(r3.notifications.length, MAX_NOTIFICATIONS)
    assert.equal(r3.notifications[0].at, 10_000 + MAX_NOTIFICATIONS + 19)
    assert.equal(r3.notifications[MAX_NOTIFICATIONS - 1].at, 10_000 + 20)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})

test('notifyBlockedAfterSec: defaults to 15, reads state, env overrides', () => {
  assert.equal(notifyBlockedAfterSec({}, {}), 15)
  assert.equal(notifyBlockedAfterSec({ notifyBlockedAfterSec: 30 }, {}), 30)
  assert.equal(notifyBlockedAfterSec({ notifyBlockedAfterSec: 30 }, { ZARVIS_NOTIFY_BLOCKED_AFTER_SEC: '0' }), 0)
  assert.equal(notifyBlockedAfterSec({ notifyBlockedAfterSec: 'bad' }, { ZARVIS_NOTIFY_BLOCKED_AFTER_SEC: '-5' }), 15)
})

test('diffActionableNotifications: emits only actionable categories and honors blocked grace delay', () => {
  const now = 100_000
  const prevRows = [
    { sessionId: 'w-done', role: 'worker', name: 'Worker Done', done: false, state: 'idle', since: 50_000 },
  ]
  const nextRows = [
    // Blocked < 15s -> skipped
    { sessionId: 'w-fast', role: 'worker', name: 'Fast', state: 'blocked', kind: 'permission', since: now - 5_000, waitMs: 5_000, prompt: 'Allow?' },
    // Blocked >= 15s -> emitted
    { sessionId: 'w-slow', role: 'worker', name: 'Slow', state: 'blocked', kind: 'question', since: now - 20_000, waitMs: 20_000, prompt: 'Which branch?' },
    // Manager waiting_on_child -> excluded
    { sessionId: 'mgr-1', role: 'manager', name: 'Mgr', state: 'waiting_on_child', since: now - 30_000, waitMs: 30_000 },
    // Worker transitioned to done -> ready_for_review
    { sessionId: 'w-done', role: 'worker', name: 'Worker Done', done: true, state: 'idle', since: 50_000, parked: { handoffNote: 'PR ready' } },
    // Wake ready
    { sessionId: 'w-wake', role: 'worker', name: 'Parked', wakeReady: true, parked: { reason: 'Check CI', wake: { type: 'date', value: '2026-11-30' }, parkedAt: 1000 } },
    // Context warn (worker only)
    { sessionId: 'w-ctx', role: 'worker', name: 'Big Worker', ctx: { workerWarn: true, label: '220k', warnAt: '200k' } },
    { sessionId: 'mgr-ctx', role: 'manager', name: 'Big Mgr', ctx: { workerWarn: true, label: '220k', warnAt: '200k' } },
    // PR event
    { sessionId: 'w-pr', role: 'worker', name: 'PR Worker', links: [{ url: 'https://github.com/org/repo/pull/1', label: 'PR #1', prState: 'ci_failed' }] },
  ]

  const out = diffActionableNotifications({ prevRows, nextRows, now, blockedAfterSec: 15 })
  assert.deepEqual(
    out.map((n) => [n.kind, n.sessionId]),
    [
      ['blocked', 'w-slow'],
      ['ready_for_review', 'w-done'],
      ['wake_ready', 'w-wake'],
      ['context_warn', 'w-ctx'],
      ['pr_event', 'w-pr'],
    ],
  )
  assert.equal(out[4].url, 'https://github.com/org/repo/pull/1')
})

test('sendOsNotification: uses execFile with argv (no shell interpolation) on darwin', async () => {
  const calls = []
  const mockExec = (cmd, args, opts, cb) => {
    calls.push({ cmd, args, opts })
    cb(null)
  }
  const ok = await sendOsNotification(
    { title: 'Title "with quotes" $(whoami)', detail: 'Detail `rm -rf`', sessionName: 'S' },
    { execFileFn: mockExec, platform: 'darwin' },
  )
  assert.equal(ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'osascript')
  assert.ok(calls[0].args.includes('--'))
  assert.equal(await sendOsNotification({ title: 'x' }, { execFileFn: mockExec, platform: 'linux' }), false)
})

test('server: /api/notifications* endpoints, SSE unreadNotifications, and requestAllowed guard', async () => {
  const home = await tmp()
  const desktop = await tmp()
  const markers = await tmp()
  const cliId = '44444444-4444-4444-8444-444444444444'
  const deskId = `local_${cliId}`

  await fsp.mkdir(path.join(desktop, 'acct', 'org'), { recursive: true })
  await fsp.writeFile(
    path.join(desktop, 'acct', 'org', `${deskId}.json`),
    JSON.stringify({ sessionId: deskId, cliSessionId: cliId, title: 'Blocked Worker', cwd: '/tmp/repo', lastActivityAt: Date.now() }),
  )
  await fsp.writeFile(
    path.join(home, 'blocked-' + cliId + '.json').replace('blocked-', ''),
    '',
  ).catch(() => {})
  // Write a blocked marker in ZARVIS_HOME/blocked/<id>.json
  await fsp.mkdir(path.join(home, 'blocked'), { recursive: true })
  await fsp.writeFile(
    path.join(home, 'blocked', `${cliId}.json`),
    JSON.stringify({ sessionId: cliId, at: Date.now() - 20_000, kind: 'permission', message: 'Allow bash?', cwd: '/tmp/repo' }),
  )

  const server = await startServer({ ZARVIS_HOME: home, ZARVIS_DESKTOP_SESSIONS: desktop, ZARVIS_NOTIFY_BLOCKED_AFTER_SEC: '0' })

  try {
    const { base } = server

    const qRes = await fetch(`${base}/api/queue`)
    assert.equal(qRes.status, 200)
    const q = await qRes.json()
    assert.equal(q.unreadNotifications, 1)
    assert.ok(q.newestNotificationId)

    const listRes = await fetch(`${base}/api/notifications`)
    assert.equal(listRes.status, 200)
    const list = await listRes.json()
    assert.equal(list.unreadCount, 1)
    assert.equal(list.notifications.length, 1)
    assert.equal(list.notifications[0].kind, 'blocked')

    // POST without Origin is rejected by requestAllowed
    const badPost = await fetch(`${base}/api/notifications/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ all: true }),
    })
    assert.equal(badPost.status, 403)

    // Valid POST marks read
    const readRes = await fetch(`${base}/api/notifications/read`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ ids: [list.notifications[0].id] }),
    })
    assert.equal(readRes.status, 200)
    const readData = await readRes.json()
    assert.equal(readData.unreadCount, 0)
    assert.equal(readData.notifications.length, 1)

    // Clear notification
    const clrRes = await fetch(`${base}/api/notifications/clear`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ all: true }),
    })
    assert.equal(clrRes.status, 200)
    const clrData = await clrRes.json()
    assert.equal(clrData.notifications.length, 0)
  } finally {
    await server.stop()
    await Promise.all([
      fsp.rm(home, { recursive: true, force: true }).catch(() => {}),
      fsp.rm(desktop, { recursive: true, force: true }).catch(() => {}),
      fsp.rm(markers, { recursive: true, force: true }).catch(() => {}),
    ])
  }
})

test('a cleared or evicted alert stays gone while its condition holds, and alerts again once it has ended', async () => {
  const home = await tmp()
  try {
    const item = (key, at = 1000) => ({ kind: 'wake_ready', sessionId: 'sess-1', title: key, dedupeKey: key, at })
    const tick = (items, max) => appendNotifications(home, items, { current: true, ...(max ? { max } : {}) })

    await tick([item('wake:a')])
    await clearNotifications(home, { all: true })
    assert.equal((await tick([item('wake:a')])).added.length, 0)
    assert.equal((await tick([item('wake:a')])).notifications.length, 0)
    // A one-off append (the resource CLI) respects the clear and does not end other conditions.
    await appendNotifications(home, [item('resource:x')])
    assert.equal((await appendNotifications(home, [item('wake:a')])).added.length, 0)

    await tick([])
    assert.equal((await tick([item('wake:a')])).added.length, 1, 'the condition ended and came back')

    // More conditions than the list holds: the ones pushed out are not added again every tick.
    await clearNotifications(home, { all: true })
    await tick([])
    const three = [item('k:1', 3000), item('k:2', 2000), item('k:3', 1000)]
    assert.deepEqual((await tick(three, 2)).added.map((n) => n.dedupeKey), ['k:1', 'k:2'])
    assert.equal((await tick(three, 2)).added.length, 0)
  } finally {
    await fsp.rm(home, { recursive: true, force: true })
  }
})
