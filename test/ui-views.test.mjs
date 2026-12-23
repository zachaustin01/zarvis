// The browser app, driven by key presses, clicks and server pushes (test/helpers/dom.mjs).
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { boot } from './helpers/dom.mjs'
import { COMMANDS } from '../public/palette.js'

const MIN = 60_000
const HOUR = 60 * MIN
const session = (sessionId, over = {}) => ({ sessionId, name: sessionId, title: sessionId, project: 'alpha', branch: 'b', role: 'worker', state: 'working', since: Date.now(), link: 'x', ...over })
const node = (sessionId, over = {}) => ({ ...session(sessionId, { state: 'idle', ...over }) })

const boss = node('boss', { role: 'manager', children: [node('kid', { role: 'worker', ctx: { pct: 40, label: '80k', winLabel: '200k' } })] })
const tree = {
  interface: [],
  managers: [boss],
  orphans: [
    node('shelved', { parked: { reason: 'waiting on review', parkedAt: 2 } }),
    node('finished', { done: true, lastActivityAt: Date.now() }),
  ],
  unclassified: [],
  archived: [node('boxed', { archived: true, parked: { reason: 'old', parkedAt: 1 } })],
}
const jobs = [{ name: 'nightly', desc: 'every night', cron: '0 0 * * *', source: 'auto', next: Date.now() + HOUR, runs: [Date.now() + HOUR], owner: { session: 'boss', name: 'boss' } }]
const sum = { cost: 3, totalTokens: 10, tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite5m: 4, cacheWrite1h: 0 }, unpricedTokens: 0 }
const roles = { manager: { cost: 1, sessions: 1 }, worker: { cost: 2, sessions: 1 }, other: { cost: 0 } }
const group = (key, kind, name) => ({ key, kind, managerId: kind === 'manager' ? key : '', name, project: 'alpha', ...sum, sessions: 2, roles, projects: ['alpha'], models: [], days: [], top: [{ sessionId: `${key}-s`, name: `${name} session`, role: 'unclassified', project: 'alpha', ...sum, messages: 1 }] })
const costsReply = {
  managers: [group('boss', 'manager', 'Boss'), group('none', 'unclassified', 'Unclassified'), group('loose', 'unmanaged', 'Unmanaged workers')],
  projects: [group('alpha', 'project', 'alpha')],
  totals: { ...sum, sessions: 3, roles: { manager: 1, worker: 2, other: 0 } },
  unpriced: [],
  approx: [],
  pricing: { source: 's', checked: 'd', overridden: [] },
}
const version = 'v1'
const notes = []
const app = await boot({
  routes: {
    '/api/tree': tree,
    '/api/schedule': () => ({ jobs, now: Date.now(), span: 12 * HOUR }),
    '/api/costs': costsReply,
    '/api/version': () => ({ version }),
    '/api/notifications': () => ({ notifications: notes, unreadCount: notes.filter((n) => !n.read).length }),
    '/api/notifications/read': () => ({ notifications: notes, unreadCount: 0 }),
  },
})

const list = () => app.html('#list')
const last = (path) => app.posts().filter((c) => c.path === path).at(-1)?.body
const queueRows = [
  session('asks', { state: 'blocked', since: Date.now() - HOUR, command: 'rm x', tool: 'Bash' }),
  session('builder', { project: 'beta', ctx: { pct: 130, label: '260k', winLabel: '200k' } }),
  session('manager1', { role: 'manager', state: 'blocked', since: Date.now() - HOUR }),
  session('swarm', { spawnedFrom: 'builder', runtime: 'antigravity' }),
  session('quiet', { state: 'unknown' }),
]

test('the page boots, then drops the boot class; the clock ticks', async () => {
  assert.equal(app.view(), 'queue')
  app.body.classList.add('booting')
  await app.elapse(1600)
  assert.ok(!app.body.classList.contains('booting'))
  for (const i of app.intervals) if (i.ms === 1000) i.fn()
  assert.match(app.el('#clock').textContent, /\d\d:\d\d/)
})

test('an empty Queue with no hook signal says what to do', async () => {
  await app.push({ hook: { status: 'absent' } })
  for (const cmd of ['npm run setup', 'restart', 'npm run doctor']) assert.ok(list().includes(cmd), cmd)
  await app.push({})
  assert.doesNotMatch(list(), /npm run setup/)
})

test('the queue: glow, tab title, fuse, no-signal rows and the context gauge', async () => {
  await app.push({ queue: queueRows })
  assert.ok(app.body.classList.contains('has-od'), 'an overdue worker turns the glow red')
  assert.equal(document.title, '(2!) Zarvis')
  assert.match(list(), /class="fuse"/)
  assert.match(list(), /q ns/)
  assert.match(list(), />No signal</)
  assert.match(list(), /width:100%"><\/i><\/i><span class="cx-tx">260k · ~130%/, 'the bar is clamped, the number is not')
})

test('view keys, Tab and the pills', async () => {
  for (const [key, view] of [['p', 'parked'], ['q', 'queue'], ['t', 'tree'], ['s', 'schedule'], ['$', 'costs'], ['1', 'queue'], ['2', 'tree'], ['3', 'parked'], ['4', 'schedule'], ['5', 'costs'], ['q', 'queue']]) {
    await app.key(key)
    assert.equal(app.view(), view, `${key} → ${view}`)
  }
  await app.key('Tab')
  assert.equal(app.view(), 'tree')
  await app.key('Tab', { shiftKey: true })
  assert.equal(app.view(), 'queue')
  await app.key('Tab', { target: { closest: (s) => (s.startsWith('input') ? {} : null) } })
  assert.equal(app.view(), 'queue', 'a field keeps Tab')
  app.el('#ovHelp').classList.add('on')
  await app.key('Tab')
  assert.equal(app.view(), 'queue', 'so does the key sheet')
  await app.key('Escape')
  assert.ok(!app.el('#ovHelp').classList.contains('on'))
})

test('queue filters: m / w, h, f chords, v, 0; each is remembered and hidden blocked rows are counted', async () => {
  await app.key('m')
  assert.equal(app.storage['zarvis.role'], 'manager')
  assert.doesNotMatch(list(), /data-id="asks"/)
  assert.match(app.html('#projbar'), /1 blocked outside the filters/)
  await app.key('m')
  await app.key('h')
  assert.equal(app.storage['zarvis.harness'], 'claude')
  await app.key('h')
  assert.equal(app.storage['zarvis.harness'], 'antigravity')
  await app.key('h')
  assert.equal(app.storage['zarvis.harness'], '')
  await app.key('v')
  assert.equal(app.storage['zarvis.hideSubagents'], '1')
  assert.doesNotMatch(list(), /data-id="swarm"/)
  assert.match(app.html('#projbar'), /hide sub-agents \(1\)/)
  await app.key('v')
  assert.match(list(), /data-id="swarm"/)
  for (const [second, key, value] of [['c', 'harness', 'claude'], ['a', 'harness', 'antigravity'], ['m', 'role', 'manager'], ['w', 'role', 'worker'], ['s', 'hideSubagents', '1']]) {
    await app.key('f')
    await app.key(second)
    assert.equal(app.storage[`zarvis.${key}`], value, `f ${second}`)
    await app.key('f')
    await app.key('x')
    assert.equal(app.storage[`zarvis.${key}`], key === 'hideSubagents' ? '0' : '', 'f x clears')
  }
  await app.key('w')
  await app.key('0')
  assert.equal(app.storage['zarvis.role'], '')
})

test('lanes: l, the chip and the scroll flag', async () => {
  await app.key('l')
  assert.equal(app.storage['zarvis.lanes'], '1')
  assert.match(list(), /class="lanes"/)
  assert.match(list(), /data-turn="1"/)
  assert.match(app.html('#projbar'), /data-ln="1"/)
  const chip = (data) => ({ '.chip': { dataset: data, classList: { contains: () => false } } })
  await app.click('#projbar', chip({ ls: '1' }))
  assert.equal(app.storage['zarvis.laneScroll'], '1')
  await app.click('#projbar', chip({ ls: '1' }))
  await app.click('#projbar', chip({ ln: '1' }))
  assert.equal(app.storage['zarvis.lanes'], '0')
  assert.doesNotMatch(list(), /class="lanes"/)
})

test('Roles: parked and done sessions are hidden until v / D, and a search shows both', async () => {
  await app.key('t')
  assert.doesNotMatch(list(), /data-id="(shelved|finished|boxed)"/)
  assert.match(list(), /class="cx-tx">80k · ~40%/)
  await app.key('v')
  assert.equal(app.storage['zarvis.showParked'], '1')
  assert.match(list(), /data-id="shelved"/)
  await app.key('D')
  assert.equal(app.storage['zarvis.showDone'], '1')
  assert.match(list(), /data-id="finished"/)
  await app.key('v')
  await app.key('D')
  app.el('#flt').fire('input', { target: { value: 'sh' } })
  assert.match(list(), /data-id="shelved"/)
  app.el('#flt').fire('input', { target: { value: '' } })
  assert.doesNotMatch(list(), /boxed/, 'archived sessions never reach Roles')
})

test('Parked lists archived sessions, tagged, whatever Roles hides; u unparks', async () => {
  await app.key('p')
  assert.match(list(), /data-id="shelved"/)
  assert.match(list(), /pkv arch[^"]*" data-id="boxed"[\s\S]*?<span class="ap">archived<\/span>/)
  await app.key('u')
  assert.deepEqual(last('/api/unpark'), { sessionId: 'shelved' })
})

test('P opens the park dialog, H and R ask for a runtime', async () => {
  await app.key('q')
  await app.key('P')
  assert.ok(app.el('#ovPark').classList.contains('on'))
  app.el('#parkReason').fire('keydown', { key: 'Escape' })
  assert.ok(!app.el('#ovPark').classList.contains('on'))
  await app.key('H')
  assert.match(app.toast(), /^Hand off “asks”/)
  await app.key('c')
  assert.deepEqual([last('/api/handoff').mode, last('/api/handoff').runtime], ['handoff', 'claude'])
  await app.key('R')
  await app.key('a')
  assert.deepEqual([last('/api/handoff').mode, last('/api/handoff').runtime], ['review', 'antigravity'])
  await app.key('n')
  await app.key('w')
  await app.key(' ')
  assert.deepEqual([last('/api/new').role, last('/api/new').runtime], ['worker', 'claude'])
})

test('the ticker: diffed per push, e collapses it, E opens the list, text is never parsed as HTML', async () => {
  await app.push({ queue: queueRows, events: [] })
  await app.key('E')
  await app.key('E') // read what is there
  await app.push({ queue: queueRows, events: [{ at: Date.now(), kind: 'info', text: '<img src=x onerror=1>: detail', name: '<b>n</b>' }] })
  assert.equal(app.el('#tkN').textContent, 1, 'unread count')
  const all = (el) => [el, ...el.children.filter((c) => typeof c === 'object').flatMap(all)]
  const shown = all(app.el('#tkCur'))
  assert.ok(shown.some((e) => e.textContent === '<img src=x onerror=1>'))
  assert.ok(shown.every((e) => !e.innerHTML))
  await app.key('e')
  assert.equal(app.storage['zarvis.ticker'], '0')
  assert.ok(app.body.classList.contains('tk-off'))
  await app.key('e')
  await app.key('E')
  assert.equal(app.el('#tkPanel').hidden, false)
  assert.ok(all(app.el('#tkPanel')).some((e) => e.textContent === 'Today'), 'grouped by day')
  await app.key('E')
  app.el('#tkLbl').fire('click')
  assert.equal(app.el('#tkPanel').hidden, false)
  app.el('#tkLbl').fire('click')
})

test('the interface sits inside a ring with its context arc; b hides the project rail', async () => {
  await app.push({ queue: [session('face', { role: 'interface', ctx: { pct: 40, label: '80k', winLabel: '200k' } }), ...queueRows] })
  assert.match(app.html('#side'), /class="q ifr ifr-working[^"]*" data-id="face"/)
  assert.match(app.html('#side'), /ifr-ctxarc/)
  assert.match(app.html('#side'), /class="ifr-ticks"[^>]*style="animation-delay:-/)
  assert.ok(app.body.classList.contains('rail-on'))
  await app.key('b')
  assert.equal(app.storage['zarvis.rail'], '0')
  assert.ok(!app.body.classList.contains('rail-on'))
  await app.key('b')
})

test('link chips: the URL is re-checked, a file is a button, and a chip click neither selects nor redraws', async () => {
  await app.push({ queue: [session('linked', { links: [{ url: 'https://a.example/?q="><x', label: '<i>' }, { url: 'javascript:alert(1)', label: 'bad' }, { url: 'file:///tmp/100%.html', label: 'f' }] })] })
  assert.match(list(), /<a class="lk" href="https:\/\/a\.example\/\?q=&quot;&gt;&lt;x" target="_blank" rel="noopener noreferrer"/)
  assert.doesNotMatch(list(), /javascript:|<i>/)
  assert.match(list(), /class="lk lkf" data-u="file:\/\/\/tmp\/100%\.html"/)
  const writes = app.el('#list').writes
  await app.click('#list', { '.q': { dataset: { id: 'linked' } }, '.lk': {}, '.lkf': { dataset: { u: 'file:///tmp/100%.html' } } })
  assert.deepEqual(last('/api/open-link'), { sessionId: 'linked', url: 'file:///tmp/100%.html', reveal: false })
  assert.equal(app.el('#list').writes, writes)
})

test('a manager card carries a cost chip; a click opens Costs on that manager', async () => {
  await app.push({ queue: [session('boss', { role: 'manager' })] })
  for (const i of app.intervals) if (i.ms === 30000) i.fn()
  await app.settle()
  assert.match(list(), /class="lk lkc lkk"[^>]*data-m="boss"/)
  assert.match(list(), /class="lk lkc"[^>]*data-n="nightly"/, 'and its schedule')
  await app.click('#list', { '.q': { dataset: { id: 'boss' } }, '.lkk': { dataset: { m: 'boss' } }, '.lkc': { dataset: {} } })
  assert.equal(app.view(), 'costs')
  assert.match(app.html('#csList'), /data-id="boss-s"/)
  assert.equal(app.storage['zarvis.costRange'], '7d')
})

test('Costs: rows by manager, drill in, classify, rename, v groups, - = change the range, Esc backs out', async () => {
  await app.key('Escape')
  assert.match(app.html('#csList'), /Boss/)
  assert.doesNotMatch(app.html('#csList'), /Unmanaged workers/)
  assert.match(app.html('#csSum'), /data-k="loose"/, 'unmanaged workers are a chip')
  await app.key('j')
  await app.key('Enter')
  assert.match(app.html('#csList'), /data-role="interface"[\s\S]*data-role="manager"/)
  await app.key('c')
  await app.key('w')
  assert.deepEqual(last('/api/classify'), { sessionId: 'none-s', role: 'worker' })
  await app.key('c')
  await app.key('x')
  assert.deepEqual(last('/api/classify'), { sessionId: 'none-s', role: '' })
  assert.equal(app.toast(), '“Unclassified session” unclassified')
  app.el('#csList').fire('change', { target: { closest: (s) => (s === '.cs-pick' ? { value: 'boss' } : { dataset: { id: 'none-s' } }) } })
  await app.settle()
  assert.deepEqual(last('/api/classify'), { sessionId: 'none-s', role: 'worker', parent: 'boss' })
  await app.key('r')
  assert.match(app.html('#csList'), /id="renIn" class="cs-rn" value="Unclassified session"/)
  const writes = app.el('#csList').writes
  document.activeElement = { id: 'renIn' }
  for (const i of app.intervals) if (i.ms === 30000) i.fn()
  await app.elapse(15000)
  document.activeElement = app.body
  assert.equal(app.el('#csList').writes, writes, 'a live redraw keeps a half-typed name')
  await app.key('Enter')
  assert.deepEqual(last('/api/rename'), { sessionId: 'none-s', name: 'Unclassified session' })
  await app.key('Escape')
  assert.match(app.html('#csList'), /Boss/)
  await app.key('v')
  assert.equal(app.storage['zarvis.costGroup'], 'project')
  await app.key('v')
  await app.key('-')
  assert.equal(app.storage['zarvis.costRange'], '30d')
  await app.key('=')
  assert.equal(app.storage['zarvis.costRange'], '7d')
  const before = app.el('#csList').writes
  await app.push({ queue: queueRows })
  assert.equal(app.el('#csList').writes, before, 'a push never redraws Costs')
  await app.key('Escape')
  assert.equal(app.view(), 'queue')
})

test('Schedule: lanes, zoom keys, a push leaves it alone, Enter jumps to the owner', async () => {
  await app.key('s')
  assert.match(app.html('#scLanes'), /data-n="nightly"[\s\S]*class="lk sc-own" data-s="boss"/)
  await app.key('-')
  assert.equal(app.storage['zarvis.schedZoom'], '24h')
  await app.key('=')
  await app.key('+')
  assert.equal(app.storage['zarvis.schedZoom'], '3h')
  const writes = app.el('#list').writes
  await app.push({ queue: queueRows })
  assert.equal(app.el('#list').writes, writes)
  await app.key('j')
  await app.click('#scLanes', { '.sc-own[data-s]': { dataset: { s: 'boss' } } })
  assert.equal(app.view(), 'tree', 'the owner is in the tree, not the queue')
})

test('the arc reactor counts what the header says', async () => {
  await app.push({ queue: queueRows })
  assert.match(app.el('#reactor').attributes['aria-label'], /2 need you, 2 working, 0 idle, 2 parked/)
})

test('the command palette: ⌘K opens it, global keys are off under it, every command runs, focus returns', async () => {
  await app.key('q')
  let focused = 0
  const field = { focus: () => focused++, closest: () => null }
  document.activeElement = field
  document.contains = () => true
  await app.key('k', { metaKey: true })
  assert.ok(app.el('#ovPal').classList.contains('on'))
  await app.key('s')
  assert.equal(app.view(), 'queue')
  await app.key('k', { ctrlKey: true })
  assert.ok(!app.el('#ovPal').classList.contains('on'))
  assert.equal(focused, 1)
  document.activeElement = app.body
  const run = async (label) => {
    await app.key('k', { metaKey: true })
    app.el('#palIn').fire('input', { target: { value: `>${label}` } })
    app.el('#palIn').fire('keydown', { key: 'Enter' })
    await app.settle()
    if (label === 'Pick a project filter') app.el('#palIn').fire('keydown', { key: 'Escape' }) // it reopens as the project picker
    assert.ok(!app.el('#ovPal').classList.contains('on'), label)
  }
  for (const c of COMMANDS) {
    await run(c.label)
    await app.key('Escape')
    app.el('#ovUpd').classList.remove('on')
    if (app.el('#ovPark').classList.contains('on')) app.el('#parkReason').fire('keydown', { key: 'Escape' })
    if (app.el('#ovPick').classList.contains('on')) app.el('#pickIn').fire('keydown', { key: 'Escape' })
  }
})

test('the Notification Center: N and the bell, pages that mark only what they show, Enter and focus on its buttons', async () => {
  await app.key('q')
  app.el('#notifDrawer').classList.remove('on')
  if (app.el('#notifBtn').textContent) app.el('#notifBtn').textContent = ''
  for (let i = 0; i < 5; i++) notes.push({ id: `n${i}`, at: Date.now(), kind: 'blocked', title: `t${i}`, read: false, sessionId: 'asks' })
  app.layout.row = 40
  Object.assign(app.el('#notifList'), { scrollHeight: 300, clientHeight: 100 })
  const before = app.posts().length
  await app.key('N')
  assert.equal(app.el('#notifDrawer').hidden, false)
  const reads = app.posts().slice(before).filter((c) => c.path === '/api/notifications/read')
  assert.deepEqual(reads.at(-1).body, { ids: ['n0', 'n1'] })
  assert.equal(app.el('#notifRange').textContent, '1–2 of 5')
  app.el('#notifOlder').fire('click')
  await app.settle()
  assert.equal(app.el('#notifRange').textContent, '3–4 of 5')
  const posts = app.posts().length
  await app.key('Enter', { target: { closest: (s) => (s.includes('#notifDrawer button') ? {} : null) } })
  assert.equal(app.posts().length, posts, 'Enter presses the button, not the selected row')
  let blurred = 0
  const button = { closest: (s) => (s === '#notifDrawer button, #notifBtn' ? { blur: () => blurred++ } : s.includes('#notifDrawer') ? {} : null) }
  app.doc.fire('click', { target: button, detail: 0 })
  assert.equal(blurred, 0, 'a keyboard press keeps its focus')
  app.doc.fire('click', { target: button, detail: 1 })
  assert.equal(blurred, 1)
  app.layout.row = 20
  globalThis.innerHeight = 800
  app.win.fire('resize')
  await app.elapse(120)
  assert.match(app.el('#notifRange').textContent, /of 5/)
  await app.key('Escape')
  assert.equal(app.el('#notifDrawer').hidden, true)
  app.el('#notifBtn').fire('click')
  assert.equal(app.el('#notifDrawer').hidden, false)
  app.el('#notifClose').fire('click')
})

test('update: a banner when the version moves on, and a hard refresh reloads with a fresh URL', async () => {
  await app.push({ queue: queueRows, version: 'v1' })
  await app.push({ queue: queueRows, version: 'v2' })
  assert.equal(app.el('#updBanner').hidden, false)
  app.el('#updGo').fire('click')
  await app.settle()
  assert.match(app.calls.at(-1).url, /^\/\?v=\d+$/)
})

test('view keys: every key the docs give for a view switches to it', async () => {
  const root = new URL('../', import.meta.url)
  const docs = await fsp.readdir(new URL('docs/', root))
  const readme = (await Promise.all(['README.md', ...docs.filter((d) => d.endsWith('.md')).map((d) => `docs/${d}`)].map((f) => fsp.readFile(new URL(f, root), 'utf8')))).join('\n')
  const views = { Queue: 'queue', Roles: 'tree', Parked: 'parked', Schedule: 'schedule', Costs: 'costs', queue: 'queue', 'role tree': 'tree' }
  const claims = [
    ...[...readme.matchAll(/^\| (Queue|Roles|Parked|Schedule|Costs) \| ([^|]*`[^|]*) \|/gm)].map((m) => [m[1], m[2]]), // the README's view table
    ...[...readme.matchAll(/((?:`[^`\n]+`(?: or )?)+) for the (queue|role tree)/g)].map((m) => [m[2], m[1]]), // prose in README and docs
  ]
  assert.ok(claims.length >= 7, 'the view table and the prose mentions were found')
  app.el('#ovUpd').classList.remove('on')
  for (const [name, keys] of claims) {
    for (const [, key] of keys.matchAll(/`([^`\n]+)`/g)) {
      await app.key(key === '$' ? 'q' : '$') // start somewhere else
      await app.key(key)
      assert.equal(app.view(), views[name], `docs give \`${key}\` for ${name}`)
    }
  }
})

test('every palette command has a handler', async () => {
  const { RUN } = await import('../public/palette-ui.js')
  assert.deepEqual(COMMANDS.map((c) => c.id).filter((id) => typeof RUN[id] !== 'function'), [])
})

test('c in Costs never confirms the role suggested for the Queue selection', async () => {
  await app.key('q')
  await app.push({ queue: [session('hidden', { suggested: 'manager' })] })
  await app.key('c')
  assert.match(app.toast(), /c confirm \(manager\)/, 'the Queue row has a suggestion')
  await app.key('Escape')
  await app.key('$')
  await app.key('Enter')
  assert.match(app.html('#csList'), /data-id=/, 'drilled into a row')
  const before = app.posts().length
  for (const k of ['c', 'Enter', 'y']) {
    await app.key('c')
    assert.doesNotMatch(app.toast(), /confirm/)
    await app.key(k)
  }
  assert.equal(app.posts().length, before)
})

test('the second key of c never classifies a session the selection moved to', async () => {
  await app.key('q')
  await app.push({ queue: [session('first'), session('second')] })
  await app.key('c')
  await app.push({ queue: [session('second')] })
  const before = app.posts().length
  await app.key('m')
  assert.equal(app.posts().length, before)
  assert.match(app.toast(), /selection moved/)
  await app.key('c')
  await app.key('m')
  assert.deepEqual(last('/api/classify'), { sessionId: 'second', role: 'manager' })
})

test('a failing server scan is shown in a banner until a push without it', async () => {
  await app.push({ scanError: "EACCES: permission denied, scandir '/x'" })
  assert.equal(app.el('#scanBanner').hidden, false)
  assert.equal(app.el('#scanBanner').textContent, "Not updating: EACCES: permission denied, scandir '/x'")
  await app.push({})
  assert.equal(app.el('#scanBanner').hidden, true)
})
