import test from 'node:test'
import assert from 'node:assert/strict'
import { LANES, LANE_MIN_W, laneOf, splitLanes, parseLanes, lanesActive, laneSlices, followLanes, turnLane, laneElsewhere, hopLane, shownRange } from '../public/lanes.js'

test('laneOf: needs you and review left, working (and waiting on a worker) middle, idle and no signal right', () => {
  assert.equal(LANES.length, 3)
  for (const s of ['blocked', 'parked_blocked', 'ready_for_review']) assert.equal(laneOf(s), 0, s)
  for (const s of ['working', 'waiting_on_child']) assert.equal(laneOf(s), 1, s)
  for (const s of ['idle', 'unknown']) assert.equal(laneOf(s), 2, s)
  assert.equal(laneOf('something-new'), 2) // an unknown section never vanishes
})

test('splitLanes keeps each lane in the order the rows came in', () => {
  const rows = [
    { id: 'a', s: 'blocked' }, { id: 'b', s: 'working' }, { id: 'c', s: 'ready_for_review' },
    { id: 'd', s: 'idle' }, { id: 'e', s: 'waiting_on_child' }, { id: 'f', s: 'unknown' },
  ]
  const lanes = splitLanes(rows, (r) => r.s)
  assert.deepEqual(lanes.map((l) => l.map((r) => r.id)), [['a', 'c'], ['b', 'e'], ['d', 'f']])
  assert.deepEqual(splitLanes([], (r) => r.s), [[], [], []])
})

test('parseLanes: only "1" is the lanes layout', () => {
  assert.equal(parseLanes('1'), true)
  for (const v of [null, '', '0', 'true', undefined]) assert.equal(parseLanes(v), false)
})

test('lanesActive: chosen, in the Queue, and wide enough beside the rail and the interface panel', () => {
  const wide = 3 * LANE_MIN_W + 200
  assert.equal(lanesActive({ on: true, view: 'queue', width: wide }), true)
  assert.equal(lanesActive({ on: false, view: 'queue', width: wide }), false)
  assert.equal(lanesActive({ on: true, view: 'tree', width: wide }), false)
  assert.equal(lanesActive({ on: true, view: 'queue', width: 700 }), false) // a narrow window falls back to the list
  assert.equal(lanesActive({ on: true, view: 'queue', width: wide, side: 320 }), false) // the interface panel takes room
  assert.equal(lanesActive({ on: true, view: 'queue', width: wide + 320 + 176, side: 320, rail: 176 }), true)
})

test('laneSlices: each lane shows its own page, clamped to the ones it has', () => {
  const lp = [[[0, 3]], [[0, 2], [2, 5], [5, 6]], []]
  assert.deepEqual(laneSlices(lp, [0, 0, 0]), [[0, 3], [0, 2], [0, 0]])
  assert.deepEqual(laneSlices(lp, [5, 2, 1]), [[0, 3], [5, 6], [0, 0]])
})

test('followLanes: the selection is always on screen, other lanes hold their place', () => {
  const lp = [[[0, 2], [2, 4]], [[0, 2], [2, 4]], []]
  const ids = [['a', 'b', 'c', 'd'], ['e', 'f', 'g', 'h'], []]
  assert.deepEqual(followLanes(lp, ids, [0, 1, 0], 'd'), [1, 1, 0]) // the selection's lane turns to it, the other stays
  assert.deepEqual(followLanes(lp, ids, [1, 1, 0], 'e'), [1, 0, 0])
  // a row arrived above lane 1's page: it follows the rows it showed, skipping one that has left
  const grown = [ids[0], ['new', 'e', 'f', 'g'], []]
  assert.deepEqual(followLanes(lp, grown, [0, 1, 0], 'a', [[], ['gone', 'f'], []]), [0, 1, 0])
  assert.deepEqual(followLanes(lp, [ids[0], ['n1', 'n2', 'e', 'f'], []], [0, 1, 0], 'a', [[], ['e'], []]), [0, 1, 0])
  // a lane on its first page stays there as rows arrive
  assert.deepEqual(followLanes(lp, [ids[0], ['n1', 'n2', 'e', 'f'], []], [0, 0, 0], 'a', [[], ['e'], []]), [0, 0, 0])
  assert.deepEqual(followLanes([[[0, 2]], [], []], ids, [3, 2, 0], 'zz'), [0, 0, 0]) // fewer pages now: clamped
})

test('turnLane: the selected lane, else the one with the most pages', () => {
  const two = [[0, 1], [1, 2]]
  const three = [...two, [2, 3]]
  const ids = [['a'], ['b', 'c'], ['d', 'e', 'f']]
  assert.equal(turnLane([[[0, 1]], two, three], ids, 'b'), 1)
  assert.equal(turnLane([[[0, 1]], two, three], ids, 'a'), 2) // the selection's lane fits
  assert.equal(turnLane([[[0, 1]], two, three], ids, 'interface'), 2)
  assert.equal(turnLane([[[0, 1]], [[0, 2]], []], ids, 'a'), -1)
})

test('laneElsewhere flags, lane by lane, the urgent rows that are off screen', () => {
  const lp = [[[0, 2]], [[0, 2], [2, 4]]]
  const flags = [['amber', ''], ['', '', 'red', '']]
  assert.deepEqual(laneElsewhere(lp, flags, [0, 0]), ['', 'red'])
  assert.deepEqual(laneElsewhere(lp, flags, [0, 1]), ['', ''])
})

test('hopLane: same position in the next lane with rows on screen, side panel from the first lane, nowhere past the last', () => {
  const ids = [['', 'a', 'b'], ['', 'c', 'd', 'e'], []]
  const slices = [[0, 3], [0, 4], [0, 0]]
  assert.deepEqual(hopLane(ids, slices, 'b', 1), { id: 'd' })
  assert.deepEqual(hopLane(ids, slices, 'e', -1), { id: 'b' }) // clamped to the last row shown
  assert.equal(hopLane(ids, slices, 'c', 1), null) // the empty last lane is skipped, nothing beyond
  assert.deepEqual(hopLane(ids, slices, 'a', -1), { side: true })
  assert.deepEqual(hopLane(ids, slices, 'iface', 1), { id: 'a' }) // from the interface panel into the lanes
  assert.equal(hopLane(ids, slices, 'iface', -1), null)
  assert.deepEqual(hopLane([[], ['', 'x']], [[0, 0], [0, 2]], 'x', -1), { side: true }) // an empty first lane is skipped
  assert.deepEqual(hopLane(ids, [[0, 2], [2, 4], [0, 0]], 'd', -1), { id: 'a' }) // only rows on screen count
})

test('shownRange: the rows at least half inside a scrolling lane, headings aside', () => {
  const row = (top) => ({ top, bottom: top + 10 })
  const boxes = [null, row(-8), row(4), row(16), row(26)]
  assert.deepEqual(shownRange(boxes, 0, 30), [2, 4])
  assert.deepEqual(shownRange(boxes, 0, 31), [2, 5])
  assert.deepEqual(shownRange([null, row(100)], 0, 30), [0, 0])
})
