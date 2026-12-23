// The footer event ticker.
import { load, $, save, reduceMotion } from './dom.js'
import { evKindClass, evImportant, evParts, safeUrl, evTime, TICKER_LIST_MAX, groupByDay, evClock, TICKER_SLIDE_MS, mergeTicker, TICKER_MAX, diffEvents, snapshot } from './fx.js'

// Event ticker: a footer strip showing the newest event as plain text, and a short list of recent ones (newest first, by day)
// that opens from the EVENTS label. Fed by diffed state transitions and by events pushed through `npm run event`. Lives outside #list.
let tickerSnap = null
export let tickerOpen = load('ticker') !== '0' // the strip itself (the e key); the label and its list stay available when it is collapsed
let tickerItems = [] // newest first
let tickerUnread = 0 // events that arrived since the list was last opened
export let listOpen = false
function paintTickerState() {
  document.body.classList.toggle('tk-off', !tickerOpen)
  $('#tkLbl').setAttribute('aria-expanded', String(listOpen))
}
export function setTicker(open) {
  tickerOpen = open
  save('ticker', open ? '1' : '0')
  paintTickerState()
}
/** One event as markup-free DOM: time, kind chip, session name, what happened, then the dimmed detail and a link. */
function eventEl(ev, time) {
  const el = document.createElement('span')
  el.className = `ev${ev.pushed ? ` pushed k-${evKindClass(ev.kind)}` : ` ${ev.kind}`}${evImportant(ev) ? ' hot' : ''}`
  el.append(Object.assign(document.createElement('time'), { textContent: time }))
  const kd = document.createElement('i')
  kd.className = 'kd'
  kd.textContent = ev.kind
  el.append(kd)
  if (ev.name) el.append(Object.assign(document.createElement('em'), { textContent: ev.name }))
  const { head, detail } = evParts(ev.text)
  el.append(Object.assign(document.createElement('b'), { textContent: head }))
  if (detail) el.append(Object.assign(document.createElement('span'), { className: 'dt', textContent: detail }))
  const href = ev.pushed ? safeUrl(ev.url) : ''
  if (href) {
    const a = Object.assign(document.createElement('a'), { href, target: '_blank', rel: 'noopener noreferrer', textContent: '↗', title: href })
    a.setAttribute('aria-label', 'open link')
    el.append(a)
  }
  return el
}
function paintCount() {
  const n = $('#tkN')
  n.textContent = tickerUnread || tickerItems.length || ''
  n.classList.toggle('un', tickerUnread > 0)
  n.title = tickerUnread ? `${tickerUnread} new` : `${tickerItems.length} recent`
}
function paintStrip(ev) {
  const box = $('#tkCur')
  if (!ev) { box.replaceChildren(Object.assign(document.createElement('span'), { className: 'none', textContent: 'No events yet' })); return }
  box.replaceChildren(eventEl(ev, evTime(ev.at)))
}
function paintList() {
  const now = Date.now()
  const pn = $('#tkPanel')
  pn.replaceChildren()
  if (!tickerItems.length) { pn.append(Object.assign(document.createElement('div'), { className: 'none', textContent: 'No events yet' })); return }
  let left = TICKER_LIST_MAX
  for (const g of groupByDay(tickerItems.slice(0, TICKER_LIST_MAX), now)) {
    pn.append(Object.assign(document.createElement('h4'), { textContent: g.label }))
    for (const ev of g.items) { if (left-- <= 0) break; pn.append(eventEl(ev, evClock(ev.at))) }
  }
  // Nothing scrolls in Zarvis: drop the oldest rows that do not fit, and any day heading left with no rows under it.
  while (pn.scrollHeight > pn.clientHeight + 1 && pn.children.length > 2) pn.lastElementChild.remove()
  if (pn.lastElementChild?.tagName === 'H4') pn.lastElementChild.remove()
}
export function setList(open) {
  listOpen = open
  $('#tkPanel').hidden = !open
  if (open) { tickerUnread = 0; paintList(); paintCount() }
  paintTickerState()
}
// A new event slides into the strip. Several at once show in turn (oldest first) and settle on the newest.
let slideTimers = []
function showLatest(added, seed) {
  slideTimers.forEach(clearTimeout)
  slideTimers = []
  const latest = tickerItems[0]
  if (seed || reduceMotion.matches || !added.length) { paintStrip(latest); return }
  const seq = added.slice().reverse() // `added` is newest first
  seq.forEach((ev, i) => {
    const show = () => {
      paintStrip(ev)
      const el = $('#tkCur').firstElementChild
      el?.classList.add('new')
    }
    if (i === 0) show()
    else slideTimers.push(setTimeout(show, i * TICKER_SLIDE_MS))
  })
}
function mergeInto(incoming, seed = false) {
  const r = mergeTicker(tickerItems, incoming, TICKER_MAX)
  if (!r.added.length && r.items.length === tickerItems.length) return
  tickerItems = r.items
  if (!seed) tickerUnread = listOpen ? 0 : tickerUnread + r.added.length
  paintCount()
  showLatest(r.added, seed)
  if (listOpen) paintList()
}
export function pushEvents(rows) {
  const events = diffEvents(tickerSnap, rows)
  tickerSnap = snapshot(rows)
  const at = Date.now()
  mergeInto(events.map((ev) => ({ ...ev, text: ev.name && ev.text.startsWith(`${ev.name} `) ? ev.text.slice(ev.name.length + 1) : ev.text, at, key: `t${at}|${ev.id}|${ev.text}`, sessionId: ev.id })))
}
/** Events pushed by sessions and scripts (server payload). The first batch seeds the strip without animating or counting as unread. */
let pushedSeeded = false
export function pushPushed(list) {
  if (!Array.isArray(list)) return
  mergeInto(list.filter((e) => e && typeof e.text === 'string').map((e) => ({ ...e, pushed: true })), !pushedSeeded)
  pushedSeeded = true
}
$('#tkLbl').addEventListener('click', () => setList(!listOpen))
document.addEventListener('click', (e) => { if (listOpen && !e.target.closest('#tk, #tkPanel')) setList(false) })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && listOpen) setList(false) })
paintTickerState()
paintStrip(null)
