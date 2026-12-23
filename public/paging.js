// Nothing scrolls: cutting the lists into pages (or lanes) that fit the window, and turning them.
import { $, toast, save } from './dom.js'
import { paginate, pageOfIndex, clampPage, pageFlags, pageLabel, flagElsewhere, wheelGesture, wheelFlip } from './fx.js'
import { followLanes, laneSlices, shownRange, laneElsewhere, turnLane } from './lanes.js'
import { views, S, render, useLanes, hooks } from './state.js'

// ---- Pagination: nothing scrolls. The list is laid out in full, measured, cut into pages that fit the window, and all but the current page is hidden. ----
export const PAGER_RESERVE = 70 // the ticker (30) plus the pager line (28) plus a gap
let page = 0
let pageInfo = { pages: [[0, 0]], heads: [], ids: [], kids: [] }
let lastFlipAt = 0
let anchorId = '' // the first row on the current page: kept on screen when the selection is not in the list

export let laneInfo = null // the lanes' own paging while the queue shows lanes: { pages, heads, ids, kids } per lane; null in the single list
let laneAt = [0, 0, 0] // each lane's page
let laneAnchors = [] // the row ids each lane showed last, so a live push does not slide it

/** Each item's height in the flow, and how much taller it gets when selected (measured, so paging ignores the selection). */
function measure(kids) {
  for (const k of kids) k.hidden = false
  const rows = kids.map((k) => (k.classList.contains('q') ? k : null))
  const was = rows.map((k) => k?.classList.contains('sel'))
  const boxes = (on) => {
    rows.forEach((k) => k?.classList.toggle('sel', on))
    return kids.map((k) => k.getBoundingClientRect())
  }
  const open = boxes(true).map((r) => r.height)
  const rects = boxes(false)
  rows.forEach((k, i) => k?.classList.toggle('sel', was[i]))
  return {
    heights: rects.map((r, i) => (i < kids.length - 1 ? rects[i + 1].top : r.bottom + 8) - r.top),
    extras: rects.map((r, i) => Math.max(0, open[i] - r.height)),
  }
}

export function paginateList() {
  if (!views[S.view].draw) return // Schedule and Costs page themselves
  laneInfo = null
  if (S.view === 'queue' && $('#list > .lanes')) return S.laneScroll ? scrollLanes() : paginateLanes()
  const list = $('#list')
  const kids = [...list.children]
  const { heights, extras } = measure(kids)
  const heads = kids.map((k) => k.classList.contains('hd'))
  const ids = kids.map((k) => k.dataset?.id || '')
  const avail = innerHeight - list.getBoundingClientRect().top - PAGER_RESERVE
  const pages = paginate(heights, heads, avail, extras)
  pageInfo = { pages, heads, ids, kids }
  // The selection (or the row being renamed) is never left off screen; without one here, the page holds its place.
  const follow = S.renaming || S.sel
  const at = follow ? ids.indexOf(follow) : -1
  const anchorAt = anchorId ? ids.indexOf(anchorId) : -1
  if (at >= 0) page = pageOfIndex(pages, at)
  else if (anchorAt >= 0) page = pageOfIndex(pages, anchorAt)
  page = clampPage(page, pages.length)
  const [s0, e0] = pages[page]
  anchorId = ids.slice(s0, e0).find(Boolean) || ''
  kids.forEach((k, i) => { k.hidden = i < s0 || i >= e0 })
  renderPager()
}

/** The lanes page side by side, each on its own: every lane is cut into pages that fit below its own heading. */
function paginateLanes() {
  const bodies = [...document.querySelectorAll('#list .lane-body')]
  const kids = bodies.map((b) => [...b.children])
  const heads = kids.map((ks) => ks.map((k) => k.classList.contains('hd')))
  const ids = kids.map((ks) => ks.map((k) => k.dataset?.id || ''))
  const pages = bodies.map((b, li) => {
    const { heights, extras } = measure(kids[li])
    return paginate(heights, heads[li], innerHeight - b.getBoundingClientRect().top - PAGER_RESERVE, extras)
  })
  laneInfo = { pages, heads, ids, kids }
  laneAt = followLanes(pages, ids, laneAt, S.renaming || S.sel, laneAnchors)
  showLanes()
  renderPager()
}

// ---- Scrolling lanes (the laneScroll flag): each lane scrolls on its own, and a card cut off at the edge shows there is more. ----
let keptScroll = [] // per lane, where it was before the redraw: { top, id, offset, seen }
let followed = '' // the selection the lanes last brought on screen

const fullyIn = (el, box) => el.top >= box.top - 1 && el.bottom <= box.bottom + 1

/** Each scrolling lane's place, read before a redraw replaces it: its first row on screen and whether the selection was whole. */
function snapScroll() {
  return [...document.querySelectorAll('#list .lane-body.scroll')].map((b) => {
    const box = b.getBoundingClientRect()
    const rows = [...b.querySelectorAll('.q[data-id]')]
    const first = rows.find((r) => r.getBoundingClientRect().bottom > box.top)
    const cur = rows.find((r) => r.classList.contains('sel'))
    return { top: b.scrollTop, id: first?.dataset.id, offset: first ? first.getBoundingClientRect().top - box.top : 0, seen: cur && fullyIn(cur.getBoundingClientRect(), box) ? cur.dataset.id : '' }
  })
}

/** Remember where each scrolling lane is, before a redraw replaces it. */
export const keepScroll = () => { keptScroll = snapScroll() }

/** A click never moves the lane under the pointer. */
export const holdLane = (id) => { followed = id }

/** Scroll a lane just far enough to show `el` whole (never the page itself). */
function reveal(body, el) {
  const box = body.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  if (r.top < box.top) body.scrollTop -= box.top - r.top
  else if (r.bottom > box.bottom) body.scrollTop += Math.min(r.bottom - box.bottom, r.top - box.top)
}

/** Size each lane to the window and put it back where it was. A new or still-visible selection is brought on screen. */
function scrollLanes() {
  const bodies = [...document.querySelectorAll('#list .lane-body')]
  const kids = bodies.map((b) => [...b.children])
  const ids = kids.map((ks) => ks.map((k) => k.dataset?.id || ''))
  const follow = S.renaming || S.sel
  bodies.forEach((b, li) => {
    b.classList.add('scroll')
    kids[li].forEach((k) => { k.hidden = false })
    b.style.maxHeight = `${Math.max(120, innerHeight - b.getBoundingClientRect().top - PAGER_RESERVE + 28)}px` // no pager line here
    const was = keptScroll[li]
    // A lane at its top stays there, where new and longest-waiting rows appear.
    if (was?.top > 0) {
      const anchor = kids[li][ids[li].indexOf(was.id)]
      b.scrollTop = was.top
      if (anchor) b.scrollTop += anchor.getBoundingClientRect().top - b.getBoundingClientRect().top - was.offset
    }
    const el = kids[li][ids[li].indexOf(follow)]
    if (el && (!was || follow !== followed || was.seen === follow)) reveal(b, el)
    b.onscroll = () => renderPager() // a redraw that changed nothing keeps the element: don't stack listeners
  })
  followed = follow
  keptScroll = []
  laneInfo = { scroll: true, ids, kids, bodies }
  renderPager()
}

/** The [start, end) of rows each lane has on screen, paged or scrolling. */
export function shownSlices() {
  if (!laneInfo.scroll) return laneSlices(laneInfo.pages, laneAt)
  return laneInfo.bodies.map((b, li) => {
    const box = b.getBoundingClientRect()
    return shownRange(laneInfo.kids[li].map((k) => (k.classList.contains('q') ? k.getBoundingClientRect() : null)), box.top, box.bottom)
  })
}

const overflows = (b) => b.scrollHeight > b.clientHeight + 1

/** A scrolling lane's cues: a fade where there is more, and a dot in the heading when a row that needs you is off screen. */
function renderScrollCues() {
  const flags = laneElsewhere(shownSlices().map((s) => [s]), laneUrgency(), [0, 0, 0])
  document.querySelectorAll('#list .lane').forEach((el, li) => {
    const b = laneInfo.bodies[li]
    b.classList.toggle('more-up', b.scrollTop > 1)
    b.classList.toggle('more-down', b.scrollTop + b.clientHeight < b.scrollHeight - 1)
    const nav = el.querySelector('.lane-nav')
    nav.hidden = !flags[li]
    nav.className = `lane-nav${flags[li] ? ` pg-${flags[li]}` : ''}`
    nav.title = flags[li] ? (flags[li] === 'red' ? 'Overdue further along this lane' : 'Needs you further along this lane') : ''
    nav.querySelectorAll('[data-turn]').forEach((t) => { t.hidden = true })
    nav.querySelector('.lane-pg').textContent = ''
  })
}

/** ] / [ in scrolling lanes: move one lane by most of its height and select the first row then whole. */
function scrollTurn(dir) {
  const lane = turnLane(laneInfo.bodies.map((b) => (overflows(b) ? [0, 0] : [0])), laneInfo.ids, S.sel)
  if (lane < 0) return
  const b = laneInfo.bodies[lane]
  const before = b.scrollTop
  b.scrollTop += dir * b.clientHeight * 0.85
  if (b.scrollTop === before) return
  if (laneInfo.ids[lane].includes(S.sel)) {
    const box = b.getBoundingClientRect()
    const first = laneInfo.kids[lane].find((k) => k.classList.contains('q') && fullyIn(k.getBoundingClientRect(), box))
    if (first) S.sel = first.dataset.id
  }
  render()
}

/** A new lane layout opens at the top, then follows the selection. */
export function resetLanes() {
  laneAt = [0, 0, 0]
  laneAnchors = []
}

/** `queue-scroll` (or the scroll chip): switch the lanes between scrolling and pages; remembered. */
export function toggleLaneScroll() {
  if (S.view !== 'queue') return toast('Lanes apply to the queue (1 / q)')
  S.laneScroll = !S.laneScroll
  save('laneScroll', S.laneScroll ? '1' : '0')
  resetLanes()
  followed = ''
  render()
  toast(`${S.laneScroll ? 'Lanes scroll' : 'Lanes turn pages'}${useLanes() ? '' : ' · shows when the lanes do (l)'}`)
}

/** Show each lane's page and write it in the lane's heading. */
function showLanes() {
  const { pages, ids, kids } = laneInfo
  const shown = laneSlices(pages, laneAt)
  laneAnchors = ids.map((l, li) => l.slice(...shown[li]).filter(Boolean))
  kids.forEach((ks, li) => ks.forEach((k, i) => { k.hidden = i < shown[li][0] || i >= shown[li][1] }))
  document.querySelectorAll('#list .lane').forEach((el, li) => {
    const n = pages[li].length
    const nav = el.querySelector('.lane-nav')
    nav.hidden = n <= 1
    nav.querySelector('.lane-pg').textContent = `${laneAt[li] + 1}/${n}`
    nav.querySelector('[data-turn="-1"]').classList.toggle('dim', laneAt[li] === 0)
    nav.querySelector('[data-turn="1"]').classList.toggle('dim', laneAt[li] === n - 1)
  })
}

/** The next page `dir` steps from `from` that has a row on it (a very short window can leave a heading alone), or -1. */
const nextPage = (pages, ids, from, dir) => {
  for (let p = from + dir; p >= 0 && p < pages.length; p += dir) if (ids.slice(...pages[p]).some(Boolean)) return p
  return -1
}

/** Turn one lane. A selection in that lane moves to the first row of the new page; one elsewhere stays put. */
function flipLane(lane, dir) {
  const pages = laneInfo.pages[lane]
  if (!pages) return
  const ids = laneInfo.ids[lane]
  const to = nextPage(pages, ids, laneAt[lane], dir)
  if (to < 0) return
  laneAt[lane] = to
  laneAnchors[lane] = ids.slice(...pages[to]).filter(Boolean)
  if (ids.includes(S.sel)) S.sel = laneAnchors[lane][0]
  render()
}

/** Each lane's rows' own urgency ('' | 'amber' | 'red'), re-read like pageUrgency. */
const laneUrgency = () => laneInfo.kids.map((ks) => ks.map((k) => (k.classList.contains('od') ? 'red' : k.dataset?.nd ? 'amber' : '')))

/** Per-page urgency from the rows' own state (overdue is toggled by the 1s tick, so this is re-read, not stored). */
function pageUrgency() {
  const { pages, kids } = pageInfo
  return pageFlags(pages, kids.map((k) => (k.classList.contains('od') ? 'red' : k.dataset?.nd ? 'amber' : '')))
}

/** The one pager line under whichever list is showing; `urgent` flags a row needing you on another page. */
export function paintPager(kind, page, pages, urgent = '') {
  const el = $('#pager')
  const key = `${kind}${page}/${pages}/${urgent}`
  if (el.dataset.key === key) return
  el.dataset.key = key
  el.hidden = pages <= 1
  el.className = `pager${urgent ? ` pg-${urgent}` : ''}`
  $('#pgTxt').textContent = pageLabel(page, pages)
  $('#pgAlert').textContent = urgent ? (urgent === 'red' ? 'overdue elsewhere' : 'needs you elsewhere') : ''
  $('#pgPrev').classList.toggle('dim', page === 0)
  $('#pgNext').classList.toggle('dim', page === pages - 1)
}

export function renderPager() {
  if (views[S.view].pager) return views[S.view].pager()
  const el = $('#pager')
  if (laneInfo?.scroll) {
    el.hidden = true
    el.dataset.key = ''
    return renderScrollCues()
  }
  if (laneInfo) {
    // Lanes page from their own headings: each one says when a row that needs you is on another of its pages.
    el.hidden = true
    el.dataset.key = ''
    const flags = laneElsewhere(laneInfo.pages, laneUrgency(), laneAt)
    document.querySelectorAll('#list .lane-nav').forEach((nav, li) => {
      nav.className = `lane-nav${flags[li] ? ` pg-${flags[li]}` : ''}`
      nav.title = flags[li] ? (flags[li] === 'red' ? 'Overdue on another page' : 'Needs you on another page') : ''
    })
    return
  }
  const n = pageInfo.pages.length
  paintPager('l', page, n, n > 1 ? flagElsewhere(pageUrgency(), page) : '')
}

/** Move to the next (1) or previous (-1) page and select its first row, so the selection stays on screen. In lanes, turn one lane. */
export function flipPage(dir) {
  if (views[S.view].flip) return views[S.view].flip(dir)
  if (laneInfo?.scroll) return scrollTurn(dir)
  if (laneInfo) return flipLane(turnLane(laneInfo.pages, laneInfo.ids, S.sel), dir)
  const to = nextPage(pageInfo.pages, pageInfo.ids, page, dir)
  if (to < 0) return
  page = to
  S.sel = anchorId = pageInfo.ids.slice(...pageInfo.pages[to]).find(Boolean)
  render()
}
hooks.paginate = paginateList
hooks.newView = () => {
  page = 0
  anchorId = ''
}
$('#pgPrev').addEventListener('click', () => flipPage(-1))
$('#pgNext').addEventListener('click', () => flipPage(1))
$('#list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-turn]')
  if (b && laneInfo) flipLane(Number(b.closest('.lane').dataset.lane), Number(b.dataset.turn))
})

// Wheel, trackpad and touch swipes turn pages (one per gesture), in lanes the one under the pointer. Never while a
// dialog is open, nor over the ticker, the event list or the Notification Center, which are not the list.
const overlayOpen = () => !!document.querySelector('.ov.on')
const ownsWheel = (el) => !!el.closest?.('#tk, #tkPanel, #notifDrawer')
function turnAt(target, dir) {
  const lane = laneInfo && target.closest?.('.lane')
  return lane ? flipLane(Number(lane.dataset.lane), dir) : flipPage(dir)
}
let gesture = {}
addEventListener('wheel', (e) => {
  if (overlayOpen() || e.ctrlKey || ownsWheel(e.target) || laneInfo?.scroll) return // scrolling lanes scroll natively
  const { dir, state } = wheelGesture(gesture, { dx: e.deltaX, dy: e.deltaY, t: e.timeStamp })
  gesture = state
  if (dir) turnAt(e.target, dir)
}, { passive: true })
let touch0 = null
addEventListener('touchstart', (e) => { touch0 = e.touches.length === 1 && !overlayOpen() && !ownsWheel(e.target) ? { x: e.touches[0].clientX, y: e.touches[0].clientY, el: e.target } : null }, { passive: true })
addEventListener('touchend', (e) => {
  if (!touch0 || laneInfo?.scroll) return
  const t = e.changedTouches[0]
  const dir = wheelFlip({ dx: touch0.x - t.clientX, dy: touch0.y - t.clientY, now: Date.now(), lastFlipAt, threshold: 50, cooldown: 150 })
  const { el } = touch0
  touch0 = null
  if (dir) { lastFlipAt = Date.now(); turnAt(el, dir) }
}, { passive: true })
