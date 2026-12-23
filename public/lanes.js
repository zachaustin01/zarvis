'use strict'
// The Queue's three-lane layout: pure helpers, no DOM, so node:test can check them.

/**
 * The lanes, left to right, and the queue sections each holds. A manager waiting on its worker is active work,
 * so it sits with Working; a section not listed here falls into the last lane.
 */
export const LANES = [
  { id: 'attn', title: 'Needs you · review', sections: ['blocked', 'parked_blocked', 'ready_for_review'] },
  { id: 'work', title: 'Working', sections: ['waiting_on_child', 'working'] },
  { id: 'rest', title: 'Idle · no signal', sections: ['idle', 'unknown'] },
]

/** Narrowest a lane may get before the queue falls back to the single list. */
export const LANE_MIN_W = 280
/** Room a lane layout needs besides the lanes: the gaps between them plus the page's own padding. */
const LANE_GAPS = 2 * 14 + 40

/** The lane (0, 1, 2) a queue section belongs in. */
export function laneOf(section) {
  const i = LANES.findIndex((l) => l.sections.includes(section))
  return i < 0 ? LANES.length - 1 : i
}

/** Rows split into one array per lane, each keeping the order it came in. */
export function splitLanes(rows, sectionOf) {
  const out = LANES.map(() => [])
  for (const r of rows) out[laneOf(sectionOf(r))].push(r)
  return out
}

/** The stored choice ('1' means lanes) read back; anything else is the single list. */
export const parseLanes = (v) => v === '1'

/**
 * Whether the lanes are drawn: chosen, in the Queue, and wide enough for three lanes beside the interface panel
 * and the rail. Otherwise the queue is the single list, whatever was chosen.
 */
export function lanesActive({ on, view, width, rail = 0, side = 0 }) {
  if (!on || view !== 'queue') return false
  return width - rail - side >= LANES.length * LANE_MIN_W + LANE_GAPS
}

const clampAt = (pages, p) => Math.max(0, Math.min(p || 0, pages.length - 1))

/** The [start, end) each lane shows, `at[lane]` being that lane's page. */
export const laneSlices = (lanePages, at) => lanePages.map((p, i) => (p.length ? p[clampAt(p, at[i])] : [0, 0]))

/**
 * Each lane's page after a redraw. The selection's lane turns to the selection, so it is never off screen. Another
 * lane holds its place: the page with the first still-present row of `anchors[lane]` (what it showed last), though a
 * lane on its first page stays there, where new and longest-waiting rows appear. `ids[lane][i]` is '' for a heading.
 */
export function followLanes(lanePages, ids, at, sel, anchors = []) {
  return lanePages.map((pages, lane) => {
    const pageOf = (id) => {
      const i = id ? ids[lane].indexOf(id) : -1
      return i < 0 ? -1 : pages.findIndex(([a, b]) => i >= a && i < b)
    }
    let to = pageOf(sel)
    if (to < 0 && at[lane] > 0) to = (anchors[lane] || []).map(pageOf).find((p) => p >= 0) ?? -1
    return to < 0 ? clampAt(pages, at[lane]) : to
  })
}

/**
 * The lane that ] / [ turn: the selection's, or, when that one fits on a page (or the selection is outside the
 * lanes), the one with the most pages. -1 when every lane fits.
 */
export function turnLane(lanePages, ids, sel) {
  const own = ids.findIndex((l) => l.includes(sel))
  if (own >= 0 && lanePages[own].length > 1) return own
  const counts = lanePages.map((p) => p.length)
  const most = Math.max(0, ...counts)
  return most > 1 ? counts.indexOf(most) : -1
}

const RANK = { '': 0, amber: 1, red: 2 }

/** Per lane, the most urgent flag among its rows off screen. `flags[lane][i]` is row i's own ('' | 'amber' | 'red'). */
export function laneElsewhere(lanePages, flags, at) {
  const shown = laneSlices(lanePages, at)
  return flags.map((fl, lane) => {
    const [s, e] = shown[lane] || [0, 0]
    return fl.reduce((worst, f, i) => ((i < s || i >= e) && RANK[f] > RANK[worst] ? f : worst), '')
  })
}

/**
 * The [start, end) of a scrolling lane's rows on screen: those at least half inside the lane's `top`..`bottom`.
 * `boxes[i]` is row i's { top, bottom }, or null for a heading.
 */
export function shownRange(boxes, top, bottom) {
  const seen = boxes.map((b) => Boolean(b) && Math.min(b.bottom, bottom) - Math.max(b.top, top) >= (b.bottom - b.top) / 2)
  const first = seen.indexOf(true)
  return first < 0 ? [0, 0] : [first, seen.lastIndexOf(true) + 1]
}

/**
 * ← / → between lanes. From the row `sel`, the lane `dir` steps away (skipping lanes with nothing on screen), at the
 * same position among the rows shown, or the last one. Returns { id } for a row, { side: true } when ← leaves the
 * first lane (the interface panel takes over), or null when there is nowhere to go. A selection outside every lane
 * (an interface ring) enters at the first lane with a row on screen when dir is 1.
 */
export function hopLane(ids, slices, sel, dir) {
  const shown = ids.map((l, lane) => {
    const [s, e] = slices[lane] || [0, 0]
    return l.slice(s, e).filter(Boolean)
  })
  const from = shown.findIndex((l) => l.includes(sel))
  if (from < 0) {
    if (dir < 0) return null
    const to = shown.findIndex((l) => l.length)
    return to < 0 ? null : { id: shown[to][0] }
  }
  const pos = shown[from].indexOf(sel)
  for (let lane = from + dir; lane >= 0 && lane < shown.length; lane += dir) {
    if (shown[lane].length) return { id: shown[lane][Math.min(pos, shown[lane].length - 1)] }
  }
  return dir < 0 ? { side: true } : null
}
