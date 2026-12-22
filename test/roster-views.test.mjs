// The roster views (#53): the index in ~/.zarvis/roster.md (and `roster -- index`) and a manager's own view
// (`roster -- mine`), over a synthetic tree of 100 managers and 500 workers. No real ~/.zarvis or ~/.claude:
// the CLI runs on an injected world, and claims and resources are passed in as views.
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderRoster, renderIndex, buildIndex, fromTree, managerView, renderManagerView, bucketOf, WORKER_BUCKETS, INDEX_MAX_MANAGERS } from '../lib/roster.mjs'
import { runRoster } from '../lib/roster-cli.mjs'

const NOW = 1_800_000_000_000
const HOUR = 3600_000
const DAY = 24 * HOUR
const sid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const mid = (i) => sid(i) // managers 1..100
const wid = (i) => sid(1000 + i) // workers 1..500
const NOTE = 'Branch feat/x, PR 12 merged. Verified by the full test run and a live check. If reopened: rebase on main first. '.repeat(3)

/**
 * The synthetic world, as a spec per session (state, activity, parked, …):
 *   managers 1-10   active now: 5 workers each, mixed working / idle / blocked / parked
 *   managers 11-50  active in the last week, idle, 5 workers each (idle or parked): more than the cap
 *   managers 51-100 quiet for 30 days, every worker parked (with a long handoff note), except the pinned ones:
 *     51 a blocked worker · 52 a working worker · 53 a worker holding a live checkout · 54 the manager holds
 *     a resource lock · 55 a parked worker with a wake set · 56 the manager itself blocked · 57 a worker queued for a lock
 */
function spec() {
  const managers = []
  const workers = []
  for (let i = 1; i <= 100; i++) {
    const active = i <= 10
    const recent = i > 10 && i <= 50
    managers.push({ i, sessionId: mid(i), name: `Manager ${i}`, project: `proj${i % 20}`, state: i === 56 ? 'blocked' : active ? 'idle' : 'unknown', lastActivityAt: active ? NOW - HOUR : recent ? NOW - (i - 10) * 3 * HOUR : NOW - 30 * DAY })
    for (let k = 0; k < 5; k++) {
      const n = (i - 1) * 5 + k + 1
      const w = { n, sessionId: wid(n), managerId: mid(i), name: `Worker ${n} task${n}x`, project: `proj${i % 20}`, branch: `feat/w${n}`, state: 'unknown', lastActivityAt: active ? NOW - 2 * HOUR : recent ? NOW - 2 * DAY : NOW - 40 * DAY, parked: null }
      const park = (extra = {}) => ({ parkedAt: w.lastActivityAt, parkedBy: mid(i), reason: `finished task${n}x`, wake: null, handoffNote: NOTE, ...extra })
      if (active) {
        if (k === 0) w.state = 'working'
        else if (k === 1) w.state = 'idle'
        else if (k === 2 && i === 1) w.state = 'blocked'
        else w.parked = park()
      } else if (recent) {
        if (k === 0) w.state = 'idle'
        else w.parked = park()
      } else {
        w.parked = park()
        if (k === 0 && i === 51) Object.assign(w, { state: 'blocked', parked: null })
        if (k === 0 && i === 52) Object.assign(w, { state: 'working', parked: null })
        if (k === 0 && i === 53) Object.assign(w, { state: 'idle', parked: null })
        if (k === 0 && i === 55) w.parked = park({ wake: { type: 'date', value: '2027-02-01' } })
      }
      workers.push(w)
    }
  }
  const claims = [
    { id: 'c1', root: '/work/proj13', label: 'PROJ-53', labelKind: 'jira', branch: 'feat/w261', holder: { sessionId: wid(261), name: 'Worker 261', since: NOW - DAY, lastWrite: NOW - 10 * 60_000 }, shared: [], live: true, stale: false },
    { id: 'c2', root: '/work/proj1', label: 'feat/w1', labelKind: 'branch', branch: 'feat/w1', holder: { sessionId: wid(1), name: 'Worker 1', since: NOW - DAY, lastWrite: NOW - 60_000 }, shared: [], live: true, stale: false },
    { id: 'c3', root: '/work/proj2', label: 'old', labelKind: 'branch', branch: 'old', holder: { sessionId: wid(400), name: 'Worker 400', since: NOW - 40 * DAY, lastWrite: NOW - 40 * DAY }, shared: [], live: false, stale: true },
  ]
  const resources = [
    { id: 'r1', key: 'staging:api', holder: { sessionId: mid(54), name: 'Manager 54', since: NOW - HOUR, lastWrite: NOW - HOUR, status: 'held', live: true, stale: false }, queue: [{ sessionId: wid(281), name: 'Worker 281', since: NOW - HOUR, live: true, position: 1 }], free: false },
  ]
  return { managers, workers, claims, resources }
}

/** The spec as the server's role tree (what server.mjs hands renderRoster). */
function treeOf({ managers, workers }) {
  return {
    interface: [{ sessionId: sid(9999), desktopSessionId: 'local_iface', name: 'Interface', state: 'idle' }],
    managers: managers.map((m) => ({ ...m, desktopSessionId: `local_${m.sessionId}`, children: workers.filter((w) => w.managerId === m.sessionId).map((w) => ({ ...w, desktopSessionId: `local_${w.sessionId}`, tasks: { count: 0 } })) })),
    orphans: [],
    unclassified: [],
    archived: [],
  }
}

/** The spec as the CLI's world (desktop records, role registry, state.json, hook markers). */
function worldOf({ managers, workers, claims, resources }) {
  const all = [...managers, ...workers]
  const fresh = (s) => ({ sessionId: s.sessionId, at: NOW - 60_000, seen: NOW - 60_000, cwd: `/work/${s.project}` })
  return {
    records: all.map((s) => ({ sessionId: `local_${s.sessionId}`, cliSessionId: s.sessionId, title: s.name, cwd: `/work/${s.project}`, branch: s.branch || 'main', lastActivityAt: s.lastActivityAt })),
    deleted: new Set(),
    state: { overlays: {}, roles: {}, parked: Object.fromEntries(workers.filter((w) => w.parked).map((w) => [w.sessionId, w.parked])), done: {} },
    roles: Object.fromEntries([...managers.map((m) => [m.sessionId, { role: 'manager' }]), ...workers.map((w) => [w.sessionId, { role: 'worker', parent: w.managerId }])]),
    markers: all.filter((s) => s.state === 'blocked').map((s) => ({ ...fresh(s), kind: 'permission', message: 'allow?' })),
    working: all.filter((s) => s.state === 'working' || s.state === 'idle').map((s) => ({ ...fresh(s), state: s.state })),
    tasks: {},
    links: {},
    reports: {},
    projectTags: {},
    antigravity: [],
    deps: { findTranscript: async () => null, transcriptMeta: async () => ({}), gitBranchOf: async () => '' },
    branchOf: async () => '',
    textOf: async () => null,
    claims: [],
    claimViews: claims,
    resourceViews: resources,
  }
}

async function cli(args, w) {
  const out = []
  const errs = []
  const code = await runRoster(args, { deps: w, now: NOW, env: {}, log: (l) => out.push(l), err: (l) => errs.push(l) })
  return { code, out: out.join('\n'), err: errs.join('\n') }
}

const kb = (s) => Buffer.byteLength(s) / 1024

test('the index of 100 managers and 500 workers stays under 20 KB, from the server tree and from the CLI', async () => {
  const s = spec()
  const md = renderRoster(treeOf(s), s.claims, NOW, s.resources)
  assert.ok(kb(md) < 20, `roster.md is ${kb(md).toFixed(1)} KB`)
  const viaCli = await cli(['index'], worldOf(s))
  assert.equal(viaCli.code, 0, viaCli.err)
  assert.ok(kb(viaCli.out) < 20, `roster index is ${kb(viaCli.out).toFixed(1)} KB`)
  // Capped: the 40 recent idle managers (11-50) fill the rows the 17 pinned ones leave, then "N more"; the 43 quiet unpinned ones are counted.
  assert.match(md, new RegExp(`- ${40 - (INDEX_MAX_MANAGERS - 17)} more active \\(\`npm run roster -- list --role manager\`\\)`))
  assert.match(md, /- 43 quiet for 7\+ days, not listed/)
  assert.ok(!md.includes('Verified by the full test run'), 'no handoff notes')
  assert.ok(!md.includes('finished task'), 'no park reasons')
  assert.ok(!md.includes(wid(5)), 'no parked worker ids')
})

test('adding parked workers adds no lines to the index', () => {
  const s = spec()
  const before = renderRoster(treeOf(s), s.claims, NOW, s.resources)
  for (let n = 501; n <= 800; n++) {
    const i = (n % 100) + 1
    s.workers.push({ n, sessionId: wid(n), managerId: mid(i), name: `Late ${n}`, project: `proj${i % 20}`, branch: '', state: 'idle', lastActivityAt: NOW - 60 * DAY, parked: { parkedAt: NOW - 60 * DAY, reason: 'done', wake: null, handoffNote: NOTE } })
  }
  const after = renderRoster(treeOf(s), s.claims, NOW, s.resources)
  assert.equal(after.split('\n').length, before.split('\n').length)
  assert.ok(kb(after) < 20)
  assert.match(after, /- Manager 1 — idle — 1 blocked · 1 working · 1 idle · 5 parked — proj1\n/, 'only the counts change')
})

test('blocked, working, claim- and lock-holding and wake-set managers are never aged out; plain quiet ones are', () => {
  const s = spec()
  const sessions = fromTree(treeOf(s))
  const idx = buildIndex(sessions, { claims: s.claims, resources: s.resources, now: NOW, max: 0 }) // cap 0: only pinned ones remain
  const listed = new Map(idx.managers.map((r) => [r.manager.sessionId, r.pins]))
  const pinned = { 1: 'blocked', 51: 'blocked', 52: 'working', 53: 'holds a checkout or lock', 54: 'holds a checkout or lock', 55: 'wake set', 56: 'blocked', 57: 'holds a checkout or lock' }
  for (const [i, why] of Object.entries(pinned)) assert.ok(listed.get(mid(Number(i)))?.includes(why), `manager ${i} kept for ${why}`)
  for (const i of [58, 70, 100]) assert.ok(!listed.has(mid(i)), `quiet manager ${i} aged out`)
  assert.equal(idx.managers[0].pins[0], 'blocked', 'blocked first')
  const md = renderIndex(sessions, { claims: s.claims, resources: s.resources, now: NOW, max: 0 })
  assert.match(md, new RegExp(`- Manager 51 — no signal — 1 blocked · 4 parked — proj11\\n  session \`${mid(51)}\` · app \`local_${mid(51)}\` · kept: blocked\\n  blocked: Worker 251 task251x \\(\`${wid(251)}\`\\)`))
  assert.match(md, /- Manager 56 — blocked — 5 parked/)
  // A stale, dead claim holds nothing: manager 80 (its worker 400 is the holder) still ages out.
  assert.ok(!listed.has(mid(80)))
})

test('a manager view has its own workers and no one else\'s, under 10 KB', async () => {
  const s = spec()
  const w = worldOf(s)
  const text = await cli(['mine', '--by', mid(1)], w)
  assert.equal(text.code, 0, text.err)
  assert.ok(kb(text.out) < 10, `manager view is ${kb(text.out).toFixed(1)} KB`)
  const json = JSON.parse((await cli(['mine', '--by', mid(1), '--json'], w)).out)
  assert.equal(json.manager.sessionId, mid(1))
  assert.deepEqual(json.workers.map((x) => x.sessionId).sort(), [wid(1), wid(2), wid(3)])
  assert.deepEqual(json.parked, { count: 2, wakes: [] })
  assert.deepEqual(json.counts, { blocked: 1, ready: 1, working: 1, parked: 2 }) // an idle worker is ready for review (#54)
  assert.deepEqual(json.claims.map((c) => c.id), ['c2'])
  for (const n of [6, 7, 251, 500]) assert.ok(!text.out.includes(wid(n)), `worker ${n} is someone else's`)
  assert.ok(!text.out.includes(wid(4)), 'parked workers are counted, not listed')
  assert.match(text.out, /## Workers\n {2}- Worker 3 task3x — blocked/)
  assert.match(text.out, /- parked: 2\n/)
  // Other active managers of the same project (proj1: managers 1, 21, 41, 61, 81): the active ones, 21 and 41, newest first.
  assert.deepEqual(json.otherManagers.map((m) => m.sessionId), [mid(21), mid(41)])
  assert.match(text.out, /## Other active managers in proj1\n- Manager 21 — no signal — 1 ready for review · 4 parked/)
  // The lock holder sees its lock and the queue; the queued worker's manager sees its worker in the queue.
  const m54 = JSON.parse((await cli(['mine', '--by', mid(54), '--json'], w)).out)
  assert.deepEqual(m54.resources.map((r) => r.key), ['staging:api'])
  const m57 = await cli(['mine', '--by', mid(57)], w)
  assert.match(m57.out, /## Resources\nHeld or queued[^\n]*\n {2}- `staging:api` — held by Manager 54/)
})

test('mine refuses a worker, an unknown id and no id at all', async () => {
  const w = worldOf(spec())
  const worker = await cli(['mine', '--by', wid(1)], w)
  assert.equal(worker.code, 1)
  assert.match(worker.err, /is a worker, not a manager/)
  assert.equal((await cli(['mine', '--by', 'ffffffff'], w)).code, 1)
  const none = await cli(['mine'], w)
  assert.equal(none.code, 1)
  assert.match(none.err, /mine needs --by/)
  // With no --by, the calling session (CLAUDE_CODE_SESSION_ID) is used.
  const out = []
  assert.equal(await runRoster(['mine'], { deps: w, now: NOW, env: { CLAUDE_CODE_SESSION_ID: mid(2) }, log: (l) => out.push(l), err: () => {} }), 0)
  assert.match(out.join('\n'), /manager view for Manager 2/)
})

test('parked and aged-out sessions stay findable with get and list --query', async () => {
  const w = worldOf(spec())
  const got = JSON.parse((await cli(['get', wid(400), '--json'], w)).out) // parked, under a manager quiet for 30 days
  assert.equal(got.parked, true)
  assert.equal(got.managerId, mid(80))
  assert.equal(got.park.handoffNote, NOTE)
  assert.match((await cli(['get', wid(400)], w)).out, /parked: finished task400x — \d{4}-\d{2}-\d{2}\n    note: Branch feat\/x, PR 12 merged/)
  w.state.parked[wid(399)] = { ...w.state.parked[wid(399)], handoffNote: 'Left the zebrafish migration half done.' }
  const byNote = JSON.parse((await cli(['list', '--query', 'zebrafish', '--all', '--json'], w)).out)
  assert.deepEqual(byNote.sessions.map((e) => e.sessionId), [wid(399)], 'the handoff note is searched')
  assert.equal(byNote.sessions[0].park.handoffNote, undefined, 'and only `get` prints it')
  const hit = JSON.parse((await cli(['list', '--query', 'task400x', '--all', '--json'], w)).out)
  assert.deepEqual(hit.sessions.map((e) => e.sessionId), [wid(400)])
  const mgr = JSON.parse((await cli(['list', '--role', 'manager', '--query', 'Manager 80', '--all', '--json'], w)).out)
  assert.ok(mgr.sessions.some((e) => e.sessionId === mid(80)), 'an aged-out manager is still listed')
  const parkedOf = JSON.parse((await cli(['list', '--manager', mid(80), '--all', '--json'], w)).out)
  assert.equal(parkedOf.sessions.length, 5)
})

test('worker buckets: blocked beats parked, background tasks count as working', () => {
  assert.deepEqual(WORKER_BUCKETS.map((b) => b.key), ['blocked', 'ready', 'working', 'idle', 'unknown', 'parked'])
  assert.equal(bucketOf({ state: 'blocked', parked: { reason: 'x' } }), 'blocked')
  assert.equal(bucketOf({ state: 'idle', parked: { reason: 'x' } }), 'parked')
  assert.equal(bucketOf({ state: 'idle', tasks: { count: 2 } }), 'working')
  assert.equal(bucketOf({ state: 'waiting_on_child' }), 'working')
  assert.equal(bucketOf({ state: 'unknown' }), 'unknown')
})

test('the manager view is stable across renders within the minute, and null for a non-manager', () => {
  const s = spec()
  const sessions = fromTree(treeOf(s))
  const v = managerView(sessions, mid(1), { claims: s.claims, resources: s.resources, now: NOW })
  const a = renderManagerView(v, NOW)
  assert.equal(renderManagerView(managerView(sessions, mid(1), { claims: s.claims, resources: s.resources, now: NOW + 20_000 }), NOW + 20_000), a, 'no seconds, so no churn')
  assert.equal(managerView(sessions, wid(1), { now: NOW }), null)
})

test('a blocked or working session with no manager is in the index; an idle one is not', () => {
  const n = (i, extra) => ({ sessionId: sid(i), name: `S${i}`, state: 'idle', project: 'p', lastActivityAt: NOW - 30 * DAY, ...extra })
  const tree = {
    interface: [],
    managers: [{ ...n(1), done: true, children: [n(2, { state: 'blocked' })] }],
    orphans: [n(3, { state: 'working' }), n(4)],
    unclassified: [n(5, { state: 'blocked' }), n(6)],
  }
  const [, loose] = renderRoster(tree, [], NOW).split('## Without a manager')
  for (const i of [2, 3, 5]) assert.ok(loose.includes(sid(i)), `S${i} listed`)
  for (const i of [1, 4, 6]) assert.ok(!loose.includes(sid(i)), `S${i} not listed`)
  assert.ok(!renderRoster({ ...tree, managers: [], orphans: [], unclassified: [] }, [], NOW).includes('Without a manager'))
})

test('a manager with many quiet workers lists every active one, some quiet ones and a count', () => {
  const mk = (i, state) => ({ sessionId: wid(i), name: `W${i}`, state, project: 'p' })
  const children = [...Array.from({ length: 60 }, (_, i) => mk(i + 1, 'unknown')), ...Array.from({ length: 20 }, (_, i) => mk(i + 100, 'working'))]
  const v = managerView(fromTree({ managers: [{ sessionId: mid(1), name: 'M', state: 'idle', project: 'p', children }] }), mid(1), { now: NOW })
  assert.equal(v.workers.filter((w) => w.state === 'working').length, 20)
  assert.equal(v.workers.length + v.moreWorkers, 80)
  const text = renderManagerView(v, NOW)
  assert.match(text, /- 45 more with no signal, not listed/)
  assert.ok(kb(text) < 10)
})

test('archived sessions are in neither CLI view, except parked workers in the count', async () => {
  const w = worldOf(spec())
  for (const r of w.records) if ([mid(11), wid(2), wid(4)].includes(r.cliSessionId)) r.isArchived = true
  w.working = w.working.filter((m) => m.sessionId !== wid(2) && m.sessionId !== mid(11))
  const idx = JSON.parse((await cli(['index', '--json'], w)).out)
  assert.ok(!idx.managers.some((m) => m.sessionId === mid(11)))
  assert.deepEqual(JSON.parse((await cli(['mine', '--by', mid(1), '--json'], w)).out).counts, { blocked: 1, working: 1, parked: 2 })
  assert.match((await cli(['mine', '--by', mid(11)], w)).err, /done or archived/)
})

test('ready for review: counted as such, ranked ahead of merely recent managers so the cap drops it last, never a pin', () => {
  const ready = { readyForReview: true, reviewSummary: 'x'.repeat(300) }
  const mgr = (i, age, child) => ({ sessionId: mid(i), name: `M${i}`, state: 'idle', project: 'p', lastActivityAt: NOW - age, children: [{ sessionId: wid(i), name: `W${i}`, state: 'idle', project: 'p', lastActivityAt: NOW - age, ...child }] })
  const tree = { managers: [mgr(1, HOUR, {}), mgr(2, 6 * DAY, ready), mgr(3, 30 * DAY, {})] }
  const idx = buildIndex(fromTree(tree), { now: NOW, max: 1 })
  assert.deepEqual(idx.managers.map((r) => [r.manager.sessionId, r.pins]), [[mid(2), []]])
  assert.equal(idx.more, 1)
  assert.equal(idx.aged, 1)
  // Background work still running under a ready worker counts as ready, and still pins the manager as working.
  const busy = buildIndex(fromTree({ managers: [mgr(3, 30 * DAY, { ...ready, state: 'working', tasks: { count: 1 } })] }), { now: NOW, max: 0 })
  assert.deepEqual([busy.managers[0].counts, busy.managers[0].pins], [{ ready: 1 }, ['working']])
})

test('a manager view of many ready workers with long summaries stays under 10 KB', () => {
  const children = Array.from({ length: 20 }, (_, i) => ({ sessionId: wid(i + 1), desktopSessionId: `local_${wid(i + 1)}`, name: `Worker ${i + 1}`, state: 'idle', project: 'p', branch: 'feat/x', readyForReview: true, reviewSummary: 'y'.repeat(300) }))
  const v = managerView(fromTree({ managers: [{ sessionId: mid(1), name: 'M', state: 'idle', project: 'p', children }] }), mid(1), { now: NOW })
  assert.ok(kb(renderManagerView(v, NOW)) < 10)
  assert.equal(v.counts.ready, 20)
})
