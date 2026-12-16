import test from 'node:test'
import assert from 'node:assert/strict'
import { LANES, LANE_MIN_W, laneOf, splitLanes, parseLanes, lanesActive, lanePageCount, laneSlices, lanePageFor, laneElsewhere, firstLaneRow, hopLane } from '../public/lanes.js'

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

test('lanePageCount and laneSlices: the longest lane sets the count, a shorter lane keeps its last page', () => {
  const lp = [[[0, 3]], [[0, 2], [2, 5], [5, 6]], []]
  assert.equal(lanePageCount(lp), 3)
  assert.equal(lanePageCount([[], [], []]), 1)
  assert.deepEqual(laneSlices(lp, 0), [[0, 3], [0, 2], [0, 0]])
  assert.deepEqual(laneSlices(lp, 2), [[0, 3], [5, 6], [0, 0]])
})

test('lanePageFor: stays when the item already shows, else turns to its lane page', () => {
  const lp = [[[0, 3]], [[0, 2], [2, 5], [5, 6]], [[0, 1], [1, 2]]]
  assert.equal(lanePageFor(lp, 0, 1, 2), 2) // lane 0 shows its only page everywhere
  assert.equal(lanePageFor(lp, 1, 3, 0), 1)
  assert.equal(lanePageFor(lp, 1, 5, 0), 2)
  assert.equal(lanePageFor(lp, 2, 1, 2), 2) // lane 2's last page is still shown on page 2
  assert.equal(lanePageFor(lp, 2, 9, 1), 1) // not in the lane: no move
})

test('laneElsewhere flags only items that are off screen, not a short lane repeated on later pages', () => {
  const lp = [[[0, 2]], [[0, 2], [2, 4]]]
  const flags = [['amber', ''], ['', '', 'red', '']]
  assert.equal(laneElsewhere(lp, flags, 0), 'red') // lane 1's second page holds a red one
  assert.equal(laneElsewhere(lp, flags, 1), '') // lane 0's amber is on screen on page 1 too
  assert.equal(laneElsewhere([[[0, 1], [1, 2]], [[0, 1]]], [['', 'amber'], ['red']], 0), 'amber')
})

test('firstLaneRow prefers the selection\'s lane, skips headings, falls back to another lane that has the page', () => {
  const lp = [[[0, 2]], [[0, 3], [3, 5]], [[0, 2], [2, 4]]]
  const ids = [['', 'a'], ['', 'b', 'c', '', 'd'], ['', 'e', 'f', 'g']]
  assert.equal(firstLaneRow(lp, ids, 1, 1), 'd')
  assert.equal(firstLaneRow(lp, ids, 1, 2), 'f')
  assert.equal(firstLaneRow(lp, ids, 1, 0), 'd') // lane 0 has no page 1
  assert.equal(firstLaneRow(lp, ids, 0, 0), 'a')
  assert.equal(firstLaneRow(lp, ids, 5, 0), '')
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
