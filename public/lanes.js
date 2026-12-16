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

/** How many pages the lanes take together: the longest lane's count. */
export const lanePageCount = (lanePages) => Math.max(1, ...lanePages.map((p) => p.length))

/**
 * The [start, end) each lane shows on page `page`. A lane with fewer pages keeps showing its last one, so a lane that
 * fits (usually Needs you) never disappears while the long one is turned.
 */
export const laneSlices = (lanePages, page) => lanePages.map((p) => (p.length ? p[Math.min(page, p.length - 1)] : [0, 0]))

/** Which page puts item `index` of lane `lane` on screen: the current one if it already shows, else the lane's own page for it. */
export function lanePageFor(lanePages, lane, index, current) {
  const pages = lanePages[lane] || []
  const [s, e] = laneSlices(lanePages, current)[lane] || [0, 0]
  if (index >= s && index < e) return current
  const at = pages.findIndex(([a, b]) => index >= a && index < b)
  return at < 0 ? current : at
}

const RANK = { '': 0, amber: 1, red: 2 }

/**
 * The most urgent flag among items not on screen at `page`: what the pager has to signal. `flags[lane][i]` is item i's
 * own ('' | 'amber' | 'red'). Unlike flagElsewhere, a lane's last page shown again on later pages is not "elsewhere".
 */
export function laneElsewhere(lanePages, flags, page) {
  const shown = laneSlices(lanePages, page)
  let worst = ''
  flags.forEach((fl, lane) => {
    const [s, e] = shown[lane] || [0, 0]
    fl.forEach((f, i) => { if ((i < s || i >= e) && RANK[f] > RANK[worst]) worst = f })
  })
  return worst
}

/**
 * The row to select after turning to `page`: the first row of `prefer` (the selection's lane) on that page when that
 * lane has such a page, else the first row of the first lane that does. `ids[lane][i]` is '' for a heading. '' if none.
 */
export function firstLaneRow(lanePages, ids, page, prefer = 0) {
  const order = [prefer, ...LANES.map((_, i) => i).filter((i) => i !== prefer)]
  for (const lane of order) {
    const pages = lanePages[lane] || []
    if (page >= pages.length) continue
    const [s, e] = pages[page]
    const id = (ids[lane] || []).slice(s, e).find(Boolean)
    if (id) return id
  }
  return ''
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
