import test from 'node:test'
import assert from 'node:assert/strict'
import { projectsOf, filterRows, hiddenBlocked, filterTreeByProject, cycleProject, projectHue } from '../public/projects.js'

const row = (project, state, extra = {}) => ({ project, state, role: 'unclassified', ...extra })
const rows = [row('zarvis', 'blocked'), row('zarvis', 'working'), row('ais', 'blocked'), row('ais', 'blocked', { parked: {} }), row('ais', 'idle'), row('brain', 'working', { role: 'interface' })]

test('projectsOf counts unparked blocked and working per project, skipping the interface', () => {
  assert.deepEqual(projectsOf(rows, ['quiet']), [
    { project: 'ais', blocked: 1, working: 0, total: 3 },
    { project: 'quiet', blocked: 0, working: 0, total: 0 },
    { project: 'zarvis', blocked: 1, working: 1, total: 2 },
  ])
})

test('filterRows keeps the interface always; empty filter keeps all', () => {
  assert.equal(filterRows(rows, '').length, rows.length)
  assert.deepEqual(filterRows(rows, 'zarvis').map((r) => r.project), ['zarvis', 'zarvis', 'brain'])
})

test('hiddenBlocked counts only unparked blocked sessions outside the filter', () => {
  assert.equal(hiddenBlocked(rows, 'zarvis'), 1) // ais one; the parked one is not counted
  assert.equal(hiddenBlocked(rows, 'ais'), 1)
  assert.equal(hiddenBlocked(rows, ''), 0)
})

test('filterTreeByProject keeps the interface and managers with a matching worker', () => {
  const w = (project) => ({ project, role: 'worker' })
  const t = { interface: [{ project: 'brain' }], managers: [{ project: 'a', children: [w('b')] }, { project: 'c', children: [w('c')] }], orphans: [w('b'), w('a')], unclassified: [w('b')] }
  const f = filterTreeByProject(t, 'b')
  assert.equal(f.interface.length, 1)
  assert.deepEqual(f.managers.map((m) => m.project), ['a'])
  assert.equal(f.managers[0].children.length, 1)
  assert.equal(f.orphans.length, 1)
  assert.equal(filterTreeByProject(t, ''), t)
})

test('cycleProject goes All -> projects -> All and both ways; unknown means All', () => {
  assert.equal(cycleProject(['a', 'b'], ''), 'a')
  assert.equal(cycleProject(['a', 'b'], 'b'), '')
  assert.equal(cycleProject(['a', 'b'], '', -1), 'b')
  assert.equal(cycleProject(['a', 'b'], 'gone'), 'a')
  assert.equal(cycleProject([], ''), '')
})

test('projectHue is stable and in range', () => {
  assert.equal(projectHue('zarvis'), projectHue('zarvis'))
  assert.ok(projectHue('x') >= 0 && projectHue('x') < 360)
})

import { liveProjectNames, chipProjects, resolveProjects, hiddenParked, ago } from '../public/projects.js'

test('chip set is the same before and after the tree loads, and a stale remembered project stays All', () => {
  const queue = [row('zarvis', 'blocked'), row('ais', 'working'), row('brain', 'working', { role: 'interface' })]
  // Sessions the hook never saw (state unknown) and an interface-only repo: no chips.
  const tree = [
    row('scratch-notes', 'unknown'),
    row('zarvis', 'unknown', { role: 'interface' }),
    row('zarvis', 'blocked'),
    row('ais', 'working'),
  ]
  const before = chipProjects(queue, [])
  const after = chipProjects(queue, tree)
  assert.deepEqual(before.map((c) => c.project), ['ais', 'zarvis'])
  assert.deepEqual(after.map((c) => c.project), ['ais', 'zarvis'])
  // The repro: 'scratch-notes' remembered, no chip: All before and after the tree is opened.
  assert.deepEqual(resolveProjects('scratch-notes', before), [])
  assert.deepEqual(resolveProjects('scratch-notes', after), [])
  assert.deepEqual(resolveProjects('zarvis', after), ['zarvis'])
  assert.deepEqual(resolveProjects('', after), [])
})

test('a project with only parked or archived sessions has no chip; a live one keeps it; a remembered filter on it resets', () => {
  const P = { reason: 'x' }
  const parkedOnly = [row('scratch', 'unknown', { parked: P }), row('scratch', 'unknown', { parked: P, archived: true }), row('old', 'idle', { parked: P })]
  // parked-only and archived-parked projects are gone; the live one stays
  const queue = [row('zarvis', 'blocked'), row('old', 'idle', { parked: P })]
  assert.deepEqual(chipProjects(queue, parkedOnly).map((c) => c.project), ['zarvis'])
  assert.deepEqual(chipProjects([], parkedOnly), [])
  // a hook-signalled, unparked tree node keeps its project alive; one the hook never saw does not
  assert.deepEqual(chipProjects([], [row('a', 'idle'), row('b', 'unknown')]).map((c) => c.project), ['a'])
  // an archived or done node never keeps a project alive
  assert.deepEqual(chipProjects([], [row('a', 'idle', { archived: true }), row('b', 'idle', { done: true })]), [])
  // the exact report: scratch was remembered, its only session got parked/archived -> its chip vanishes -> All
  assert.deepEqual(resolveProjects('scratch', chipProjects(queue, parkedOnly)), [])
  // started again (a live row), the chip is back
  assert.deepEqual(resolveProjects('scratch', chipProjects([...queue, row('scratch', 'working')], parkedOnly)), ['scratch'])
})

test('liveProjectNames: queue rows that are not parked, plus live tree nodes; never the interface', () => {
  const names = liveProjectNames([row('a', 'working'), row('b', 'idle', { parked: {} }), row('c', 'working', { role: 'interface' })], [row('d', 'blocked'), row('e', 'idle', { parked: {} })])
  assert.deepEqual([...names].sort(), ['a', 'd'])
})

test('hiddenParked counts parked, not done, non-interface sessions outside the filter', () => {
  const nodes = [row('a', 'idle', { parked: {} }), row('b', 'idle', { parked: {} }), row('b', 'idle', { parked: {}, done: true }), row('b', 'idle'), row('b', 'idle', { parked: {}, role: 'interface' })]
  assert.equal(hiddenParked(nodes, 'a'), 1)
  assert.equal(hiddenParked(nodes, 'b'), 1)
  assert.equal(hiddenParked(nodes, ''), 0)
})

test('ago gives a compact relative age', () => {
  const now = 10_000_000_000
  assert.equal(ago(now - 5_000, now), 'just now')
  assert.equal(ago(now - 5 * 60_000, now), '5m ago')
  assert.equal(ago(now - 2 * 3600_000, now), '2h ago')
  assert.equal(ago(now - 3 * 86400_000, now), '3d ago')
})

import { toggleRole, resolveRole, ROLE_FILTERS } from '../public/projects.js'

test('role filter: toggle, resolve, and composition with the project filter', () => {
  assert.deepEqual(ROLE_FILTERS, ['manager', 'worker'])
  assert.equal(toggleRole('', 'manager'), 'manager')
  assert.equal(toggleRole('manager', 'manager'), '') // again clears
  assert.equal(toggleRole('manager', 'worker'), 'worker') // other key switches
  assert.equal(toggleRole('', 'interface'), '')
  assert.equal(resolveRole('worker'), 'worker')
  assert.equal(resolveRole('bogus'), '')
  const rs = [row('a', 'blocked', { role: 'manager' }), row('a', 'blocked', { role: 'worker' }), row('b', 'blocked', { role: 'worker' }), row('b', 'working', { role: 'unclassified' }), row('x', 'idle', { role: 'interface' })]
  assert.deepEqual(filterRows(rs, '', 'worker').map((r) => r.project + r.role[0]), ['aw', 'bw', 'xi'])
  assert.deepEqual(filterRows(rs, 'a', 'worker').map((r) => r.project + r.role[0]), ['aw', 'xi'])
  assert.equal(filterRows(rs, '', '').length, rs.length)
  assert.equal(hiddenBlocked(rs, '', 'worker'), 1) // the manager's prompt is not lost silently
  assert.equal(hiddenBlocked(rs, 'a', 'worker'), 2)
  assert.equal(hiddenBlocked(rs, '', ''), 0)
})

import { toggleHarness, resolveHarness, HARNESS_FILTERS } from '../public/projects.js'

test('filterRows and hiddenBlocked can hide sub-agents (spawnedFrom) while keeping interface and counting blocked ones', () => {
  const rs = [
    row('a', 'working', { role: 'manager' }),
    row('a', 'working', { role: 'worker', spawnedFrom: 'mgr-1' }),
    row('a', 'blocked', { role: 'worker', spawnedFrom: 'mgr-1' }),
    row('a', 'working', { role: 'worker' }),
    row('x', 'idle', { role: 'interface', spawnedFrom: 'root' }),
  ]
  assert.equal(filterRows(rs, '', '', true).length, 3)
  assert.deepEqual(filterRows(rs, '', '', true).map((r) => r.role + (r.spawnedFrom ? '*' : '')), ['manager', 'worker', 'interface*'])
  assert.equal(hiddenBlocked(rs, '', '', true), 1)
  assert.equal(hiddenBlocked(rs, '', '', false), 0)
})

test('toggleHarness, resolveHarness, filterRows, and hiddenBlocked filter by harness (claude | antigravity)', () => {
  assert.deepEqual(HARNESS_FILTERS, ['claude', 'antigravity'])
  assert.equal(toggleHarness('', 'claude'), 'claude')
  assert.equal(toggleHarness('claude', 'claude'), '')
  assert.equal(toggleHarness('claude', 'antigravity'), 'antigravity')
  assert.equal(toggleHarness('', 'bogus'), '')
  assert.equal(resolveHarness('antigravity'), 'antigravity')
  assert.equal(resolveHarness('bogus'), '')
  const rs = [
    row('a', 'blocked', { role: 'worker', runtime: 'claude' }),
    row('a', 'working', { role: 'worker', runtime: 'antigravity' }),
    row('b', 'blocked', { role: 'manager', runtime: 'antigravity' }),
    row('x', 'idle', { role: 'interface', runtime: 'claude' }),
  ]
  assert.deepEqual(filterRows(rs, '', '', false, 'antigravity').map((r) => r.project + (r.runtime || '')[0]), ['aa', 'ba', 'xc'])
  assert.deepEqual(filterRows(rs, '', '', false, 'claude').map((r) => r.project + (r.runtime || '')[0]), ['ac', 'xc'])
  assert.equal(hiddenBlocked(rs, '', '', false, 'antigravity'), 1)
  assert.equal(hiddenBlocked(rs, '', '', false, 'claude'), 1)
  assert.equal(hiddenBlocked(rs, '', '', false, ''), 0)
})

import { hideParked } from '../public/projects.js'

test('hideParked drops parked sessions, keeps a manager with an unparked worker, and counts what it hid', () => {
  const n = (project, extra = {}) => ({ project, role: 'worker', ...extra })
  const P = { reason: 'x' }
  const t = {
    interface: [n('i', { role: 'interface', parked: P })], // never hidden
    managers: [
      { ...n('a', { role: 'manager' }), children: [n('a', { parked: P }), n('a')] }, // one worker stays
      { ...n('b', { role: 'manager' }), children: [n('b', { parked: P }), n('b', { parked: P })] }, // all parked: manager stays, empty
      { ...n('c', { role: 'manager', parked: P }), children: [n('c', { parked: P })] }, // parked with only parked workers: gone
      { ...n('d', { role: 'manager', parked: P }), children: [n('d')] }, // parked manager with a live worker: stays
    ],
    orphans: [n('e', { parked: P }), n('e')],
    unclassified: [n('f', { parked: P, done: true })], // done ones are not counted
  }
  const { tree, hidden } = hideParked(t)
  assert.equal(tree.interface.length, 1)
  assert.deepEqual(tree.managers.map((m) => [m.project, m.children.length]), [['a', 1], ['b', 0], ['d', 1]])
  assert.equal(tree.orphans.length, 1)
  assert.equal(tree.unclassified.length, 0)
  assert.equal(hidden, 1 + 2 + 2 + 1) // a's worker, b's two, c and its worker, e
})

import { hideDone, DONE_RECENT_MS } from '../public/projects.js'

test('hideDone hides done sessions, or with show only the old ones, keeps a done manager with a worker left, and counts the recent ones it hid', () => {
  const now = 1_000_000_000_000
  const fresh = now - 3600 * 1000
  const old = now - DONE_RECENT_MS - 1
  const n = (project, extra = {}) => ({ project, role: 'worker', lastActivityAt: fresh, ...extra })
  const t = {
    interface: [n('i', { role: 'interface' })],
    managers: [
      { ...n('a', { role: 'manager' }), children: [n('a', { done: true }), n('a'), n('a', { done: true, lastActivityAt: old })] },
      { ...n('b', { role: 'manager', done: true }), children: [n('b', { done: true })] }, // done with only done workers
      { ...n('c', { role: 'manager', done: true, lastActivityAt: old }), children: [n('c')] }, // old done manager, live worker: stays
    ],
    orphans: [n('e', { done: true }), n('e', { done: true, lastActivityAt: 0 })], // no activity time counts as old
    unclassified: [n('f')],
    archived: [n('g', { parked: { reason: 'x' } })],
  }
  const hid = hideDone(t, { now })
  assert.deepEqual(hid.tree.managers.map((m) => [m.project, m.children.length]), [['a', 1], ['c', 1]])
  assert.equal(hid.tree.orphans.length, 0)
  assert.equal(hid.tree.unclassified.length, 1)
  assert.equal(hid.tree.archived, t.archived) // passed through for the Parked view
  assert.equal(hid.hidden, 1 + 2 + 1) // a's recent done worker, b and its worker, e's recent one
  const shown = hideDone(t, { show: true, now })
  assert.deepEqual(shown.tree.managers.map((m) => [m.project, m.children.length]), [['a', 2], ['b', 1], ['c', 1]])
  assert.equal(shown.tree.orphans.length, 1)
  assert.equal(shown.hidden, 0)
  assert.equal(shown.tree.managers[0].children.some((c) => c.lastActivityAt === old), false) // old done stays hidden
})

import { nextView, VIEWS } from '../public/projects.js'

test('nextView cycles Queue -> Roles -> Parked -> Schedule -> Costs and loops, both ways', () => {
  assert.deepEqual(VIEWS, ['queue', 'tree', 'parked', 'schedule', 'costs'])
  assert.equal(nextView('queue'), 'tree')
  assert.equal(nextView('tree'), 'parked')
  assert.equal(nextView('parked'), 'schedule')
  assert.equal(nextView('schedule'), 'costs')
  assert.equal(nextView('costs'), 'queue')
  assert.equal(nextView('queue', -1), 'costs')
  assert.equal(nextView('tree', -1), 'queue')
  assert.equal(nextView('bogus'), 'tree')
})

test('the project filter applies to archived parked sessions too', () => {
  const t = { interface: [], managers: [], orphans: [], unclassified: [], archived: [row('a', 'unknown'), row('b', 'unknown')] }
  assert.deepEqual(filterTreeByProject(t, 'b').archived.map((n) => n.project), ['b'])
  assert.equal(filterTreeByProject(t, '').archived.length, 2)
})

import { asProjects, inProjects, toggleProject, parseProjects } from '../public/projects.js'

test('multi-project filter: rows, tree, hidden counts and cycling take a list of projects', () => {
  const rs = [row('a', 'blocked'), row('b', 'working'), row('c', 'blocked'), row('x', 'idle', { role: 'interface' })]
  assert.deepEqual(filterRows(rs, ['a', 'b']).map((r) => r.project), ['a', 'b', 'x'])
  assert.deepEqual(filterRows(rs, []).map((r) => r.project), ['a', 'b', 'c', 'x'])
  assert.equal(hiddenBlocked(rs, ['a', 'b']), 1)
  assert.equal(hiddenBlocked(rs, []), 0)
  const w = (project) => ({ project, role: 'worker' })
  const t = { interface: [], managers: [{ project: 'a', children: [w('b'), w('c')] }, { project: 'c', children: [w('c')] }], orphans: [w('a'), w('c')], unclassified: [], archived: [w('b'), w('c')] }
  const f = filterTreeByProject(t, ['a', 'b'])
  assert.deepEqual(f.managers.map((m) => [m.project, m.children.map((c) => c.project)]), [['a', ['b', 'c']]])
  assert.deepEqual(f.orphans.map((n) => n.project), ['a'])
  assert.deepEqual(f.archived.map((n) => n.project), ['b'])
  const parked = [{ project: 'a', parked: {} }, { project: 'b', parked: {} }, { project: 'c', parked: {} }]
  assert.equal(hiddenParked(parked, ['a', 'b']), 1)
  // several selected cycles as if All; one selected cycles from it
  assert.equal(cycleProject(['a', 'b', 'c'], ['a', 'b']), 'a')
  assert.equal(cycleProject(['a', 'b', 'c'], ['b']), 'c')
})

test('multi-project filter helpers: normalise, toggle, parse the stored value, resolve stale names', () => {
  assert.deepEqual(asProjects(''), [])
  assert.deepEqual(asProjects('a'), ['a'])
  assert.deepEqual(asProjects(['a', '', 'b']), ['a', 'b'])
  assert.ok(inProjects([], 'z') && inProjects(['z'], 'z') && !inProjects(['a'], 'z'))
  assert.deepEqual(toggleProject([], 'b'), ['b'])
  assert.deepEqual(toggleProject(['b'], 'a'), ['a', 'b'])
  assert.deepEqual(toggleProject(['a', 'b'], 'a'), ['b'])
  assert.deepEqual(toggleProject('b', 'b'), [])
  assert.deepEqual(parseProjects(null), [])
  assert.deepEqual(parseProjects('zarvis'), ['zarvis']) // what the one-project filter stored
  assert.deepEqual(parseProjects('["a","b","a",3]'), ['a', 'b'])
  assert.deepEqual(parseProjects('[broken'), [])
  const chips = [{ project: 'a' }, { project: 'b' }]
  assert.deepEqual(resolveProjects(['a', 'gone', 'b'], chips), ['a', 'b'])
})
