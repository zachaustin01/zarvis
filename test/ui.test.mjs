import test from 'node:test'
import assert from 'node:assert/strict'
import { boot } from './helpers/dom.mjs'

const session = (sessionId, over = {}) => ({ sessionId, name: sessionId, title: sessionId, project: 'p', branch: 'b', role: 'worker', state: 'working', since: Date.now(), link: 'x', ...over })

const tree = { interface: [], managers: [], orphans: [], unclassified: [], archived: [] }
const alerts = { notifications: [], unreadCount: 0 }
let doneReply = { ok: true }
let costsReply = { status: 500, error: 'boom' }
const app = await boot({ routes: { '/api/tree': tree, '/api/notifications': alerts, '/api/costs': () => costsReply, '/api/done': () => doneReply }, storage: { 'zarvis.desktopAlerts': '1' } })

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

const parked = session('pk', { name: 'custom name', role: 'manager', state: 'idle', children: [], parked: { reason: 'later', parkedAt: 1 } })
tree.managers = [parked]
tree.orphans = [session('rolesonly', { role: 'worker' })] // in the tree but not the queue
const renames = () => app.posts().filter((c) => c.path === '/api/rename')

test('r in Parked draws the rename box, and Enter saves what is in it', async () => {
  await app.key('p')
  await app.key('r')
  assert.match(app.html('#list'), /<input id="renIn" value="custom name"/)
  await app.push({})
  assert.match(app.html('#list'), /id="renIn"/, 'a push keeps the box')
  await app.key('Enter')
  assert.deepEqual(renames().at(-1).body, { sessionId: 'pk', name: 'custom name' })
})

test('switching views mid-rename cancels it: Enter later posts no empty name', async () => {
  const before = renames().length
  await app.key('r')
  await app.click('#list', { '.q': { dataset: { id: 'pk' } }, '.lkc': { dataset: { n: 'job' } } }) // a card's clock chip leaves for Schedule
  await app.key('Enter')
  assert.equal(renames().length, before)
})

test('a queue push does not end a rename in Roles, so the letters typed stay letters', async () => {
  await app.key('t')
  await app.key('r')
  await app.push({ queue: [session('other')] })
  await app.key('q')
  assert.match(app.html('#list'), /id="renIn"/, 'still in Roles, still renaming')
  await app.key('Escape')
})

test('the Roles "parked" and "done" chips keep the project filter', async () => {
  const chip = (data) => ({ '.chip': { dataset: data, classList: { contains: () => false } } })
  await app.key('t')
  await app.click('#projbar', chip({ p: 'p' }))
  for (const data of [{ v: 'parked' }, { dv: '1' }]) {
    await app.click('#projbar', chip(data))
    assert.equal(app.storage['zarvis.project'], '["p"]', JSON.stringify(data))
    await app.click('#projbar', chip(data))
  }
  await app.click('#projbar', chip({ p: '' }))
})

test('a two-key chord is armed only while its hint shows', async () => {
  await app.key('t')
  await app.key('c')
  assert.match(app.toast(), /^Classify:/)
  await app.elapse(60000)
  assert.equal(app.toast(), '')
  const before = app.posts().length
  await app.key('w')
  assert.equal(app.posts().length, before, 'w after the hint faded classifies nothing')
  await app.key('q')
  await app.key('f')
  await app.click('#list', { '.q': { dataset: { id: 'one' } }, '.ern': { dataset: { run: 'x' } } }) // its "Opening…" message replaces the hint
  app.el('#sched').hidden = true
  await app.key('s')
  assert.equal(app.el('#sched').hidden, false, 's is the Schedule view again, not the sub-agents filter')
})

test('desktop notifications fire for alerts raised since the page opened, not for every old unread one', async () => {
  const alert = (id, at) => ({ id, at, kind: 'blocked', title: id, read: false, dedupeKey: id })
  await app.push({ newestNotificationId: 'old' })
  alerts.notifications = [alert('new', Date.now() + 1000), alert('old', Date.now() - 60000)]
  await app.push({ newestNotificationId: 'new' })
  assert.deepEqual(app.notices, ['new'])
})

test('only a row that needs you and may be overdue is marked to escalate', async () => {
  await app.key('q')
  const since = Date.now() - 3600000
  await app.push({ queue: [
    session('late', { state: 'blocked', since }),
    session('parkedone', { state: 'blocked', since, parked: { reason: 'r', parkedAt: 1 } }),
    session('silent', { state: 'unknown', since }),
    session('boss', { state: 'blocked', since, role: 'manager' }),
  ] })
  const marked = [...app.html('#list').matchAll(/data-id="(\w+)"[^>]*data-esc="1"/g)].map((m) => m[1])
  assert.deepEqual(marked, ['late'])
})

test('the 2s tree poll rewrites Roles only when it changed, and waits while the tab is hidden', async () => {
  await app.key('t')
  const poll = async () => { for (const i of app.intervals) if (i.ms === 2000) i.fn(); await app.settle() }
  await poll()
  const writes = app.el('#list').writes
  await poll()
  assert.equal(app.el('#list').writes, writes)
  const fetched = () => app.calls.filter((c) => c.path === '/api/tree').length
  const before = fetched()
  document.hidden = true
  await poll()
  document.hidden = false
  assert.equal(fetched(), before)
})

test('typing more repaints the palette highlight even when the results stay the same', async () => {
  await app.key('q')
  await app.push({ queue: [session('zebra')] })
  await app.key('k', { metaKey: true })
  const type = (value) => app.el('#palIn').fire('input', { target: { value } })
  type('@ze')
  assert.match(app.html('#palList'), /<mark>z<\/mark><mark>e<\/mark>bra/)
  type('@zeb')
  assert.match(app.html('#palList'), /<mark>z<\/mark><mark>e<\/mark><mark>b<\/mark>ra/)
  await app.key('k', { metaKey: true })
})

test('a failed /api/costs reply does not end the Costs polling', async () => {
  await app.key('$')
  assert.ok([...app.timers.values()].some((t) => t.ms === 15000))
  await app.key('q')
  costsReply = { projects: [], managers: [] }
})

test('an undo the server refuses says so', async () => {
  await app.push({ queue: [session('zed')] })
  await app.key('d')
  doneReply = { status: 500, error: 'disk full' }
  await app.key('z')
  assert.equal(app.toast(), 'disk full')
  doneReply = { ok: true }
})

test('opening a manager with a blocked worker names the worker it opens', async () => {
  await app.push({ queue: [session('mgr', { role: 'manager', state: 'waiting_on_child', blockedChildren: [{ sessionId: 'kid', name: 'the worker' }] })] })
  await app.key('Enter')
  assert.equal(app.posts().at(-1).body.sessionId, 'kid')
  assert.match(app.toast(), /“the worker”/)
})

test('a card shows the wake verdict beside its gauge, redrawn when a push changes it; a live "start fresh" offers the handoff', async () => {
  await app.key('q')
  const ctx = { tokens: 210_000, window: 1_000_000, pct: 21, level: '', label: '210k', winLabel: '1M' }
  const wake = (over) => ({ verdict: 'quick', cache: 'warm', tokens: 210_000, respondedAt: Date.now() - 60_000, expiresAt: Date.now() + 3_540_000, cost: 0.042, reason: '210k tokens, cache warm', advice: 'fine for a quick follow-up; start fresh for a new task', ...over })
  const cold = wake({ verdict: 'fresh', cache: 'cold', cost: 1.68, reason: '210k tokens, cache expired', advice: 'start fresh, unless its context is hard to rebuild' })
  await app.push({ queue: [session('wk1', { state: 'idle', ctx, wake: wake() })] })
  assert.match(app.html('#list'), /class="cv cv-quick" title="[^"]*cache warm until[^"]*">quick only</)
  assert.doesNotMatch(app.html('#list'), /class="ho"/)
  await app.push({ queue: [session('wk1', { state: 'idle', ctx, wake: cold })] })
  assert.match(app.html('#list'), /class="cv cv-fresh cv-loud"[^>]*>start fresh · \$1\.68</)
  assert.match(app.html('#list'), /class="ho"/)
  await app.push({ queue: [session('wk1', { state: 'idle', ctx, wake: cold, readyForReview: true })] })
  assert.match(app.html('#list'), /class="cv cv-fresh" [^>]*>start fresh</, 'finished: quiet')
  assert.doesNotMatch(app.html('#list'), /class="ho"/)
})
