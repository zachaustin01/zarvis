// Boot: the live stream, the clock, and clicks on the lists.
import { startHandoff, ackSel, openSel } from './actions.js'
import { renderRail, updateAmbient, updateTelemetry, live, setHook, setScanError } from './ambient.js'
import { openLk, openRep, openBg, fmt } from './cards.js'
import { $, post, toast, openFile } from './dom.js'
import { notifOpen, renderNotifDrawer, handleSseNotifications } from './notifications.js'
import { holdLane, renderPager } from './paging.js'
import { palette, renderPalette } from './palette-ui.js'
import { render, S, setView, OVERDUE_MS } from './state.js'
import { initTheme } from './theme.js'
import { pushEvents, pushPushed } from './ticker.js'
import { fitHelp, noteVersion } from './update-help.js'
import { renderCosts, openManagerCost } from './view-costs.js'
import { groupByManager } from './view-queue.js'
import { reconcileProject, loadTree } from './view-roles.js'
import { renderSchedule, selectLane, tickSchedule } from './view-schedule.js'
import './keys.js' // registers the global keys

// A resize (or a header that wraps differently) changes how many rows fit: re-measure only when the room really changed.
let lastAvail = ''
let resizeTick = 0
addEventListener('resize', () => {
  clearTimeout(resizeTick)
  resizeTick = setTimeout(() => {
    const room = `${innerWidth}x${innerHeight}`
    if (room !== lastAvail) { lastAvail = room; render(); renderSchedule(true); renderCosts(true); fitHelp(); renderRail(true); if (palette) renderPalette(true); if (notifOpen) renderNotifDrawer() }
  }, 120)
})

function setQueue(q) {
  S.queue = groupByManager(q)
  // New arrivals draw the eye once; the very first load is not an arrival.
  S.fresh = new Set(S.first ? [] : q.filter((r) => !S.seen.has(r.sessionId)).map((r) => r.sessionId))
  S.seen = new Set(q.map((r) => r.sessionId))
  S.first = false
  pushEvents(S.queue)
  updateAmbient()
  reconcileProject()
  if (S.renaming && S.view === 'queue' && !q.some((r) => r.sessionId === S.renaming)) S.renaming = null
  render()
  renderPalette()
}

document.querySelectorAll('.pill[data-view]').forEach((p) => p.addEventListener('click', () => setView(p.dataset.view)))
for (const el of [$('#list'), $('#side')]) {
  el.addEventListener('click', (e) => {
    const q = e.target.closest('.q')
    if (!q || e.target.tagName === 'INPUT') return
    const ho = e.target.closest('.ho')
    if (ho) {
      e.stopPropagation()
      S.sel = ho.dataset.id
      startHandoff('handoff', ho.dataset.id)
      return
    }
    const ack = e.target.closest('.ack')
    if (ack) {
      e.stopPropagation()
      S.sel = ack.dataset.id
      return void ackSel()
    }
    const kk = e.target.closest('.lkk')
    if (kk) return openManagerCost(kk.dataset.m)
    const ck = e.target.closest('.lkc')
    if (ck) return selectLane(ck.dataset.n)
    const er = e.target.closest('.ern')
    if (er) {
      post('/api/open', { sessionId: er.dataset.run }).then(({ ok, data }) => toast(ok ? 'Opening the earlier run…' : data.error || 'Could not open that run'))
      return
    }
    if (e.target.closest('.lk')) {
      // A web link chip opens its own tab; a file chip asks the server to open the file. Neither is a click on the row.
      const f = e.target.closest('.lkf')
      if (f) openFile({ sessionId: q.dataset.id, url: f.dataset.u, reveal: e.shiftKey })
      return
    }
    S.sel = q.dataset.id
    holdLane(S.sel)
    if (e.target.closest('.lkm')) openLk.has(S.sel) ? openLk.delete(S.sel) : openLk.add(S.sel)
    if (e.target.closest('.rp.has-det')) openRep.has(S.sel) ? openRep.delete(S.sel) : openRep.add(S.sel)
    if (e.target.closest('.bg')) openBg.has(S.sel) ? openBg.delete(S.sel) : openBg.add(S.sel)
    render()
  })
  el.addEventListener('dblclick', (e) => { if (e.target.closest('.ho, .ack')) return; if (e.target.closest('.q') && !e.target.closest('.lk, .lkm')) openSel({ toWorker: e.shiftKey }) })
}

// Wait timers tick locally; the server only pushes when the queue changes.
setInterval(() => {
  const now = Date.now()
  document.querySelectorAll('.wt[data-since]').forEach((el) => {
    const since = Number(el.dataset.since)
    el.textContent = fmt(now - since)
    const q = el.closest('.q')
    q.classList.toggle('od', q.dataset.esc === '1' && now - since > OVERDUE_MS)
  })
  updateAmbient(now)
  updateTelemetry(now)
  renderPager() // an overdue row on another page turns the pager red
  tickSchedule(now)
}, 1000)

initTheme()

// Boot-up: the header stagger and the scan line run once; then the class comes off so nothing replays.
setTimeout(() => document.body.classList.remove('booting'), 1600)
const es = new EventSource('/api/events')
es.onmessage = (m) => {
  const d = JSON.parse(m.data)
  live(true)
  noteVersion(d.version)
  setHook(d.hook)
  setScanError(d.scanError)
  S.claims = Array.isArray(d.claims) ? d.claims : []
  S.resources = Array.isArray(d.resources) ? d.resources : []
  pushPushed(d.events)
  handleSseNotifications(d)
  setQueue(d.queue)
}
es.onerror = () => live(false)
render()
loadTree()
