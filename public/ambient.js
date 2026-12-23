// What shows state outside the lists: edge glow, tab title and favicon, header dials, reactor, clock and project rail.
import { fmt } from './cards.js'
import { $, flicker, save } from './dom.js'
import { glowState, attention, waitDial, hookDial, dialDash, projectGauges, fitCount, railGauges, reactorCounts, reactorState, reactorText, reactorArcs, tabTitle, faviconState, clockText, pushSample, sparkPoints } from './fx.js'
import { S, OVERDUE_MS, allNodes, activeProjects, render } from './state.js'

/** Ambient edge glow on <body>: amber while anything needs you, red once any worker wait is overdue (managers stay amber). Not filtered: it is the attention signal. */
export function updateAmbient(now = Date.now()) {
  const g = glowState(S.queue, now, OVERDUE_MS)
  document.body.classList.toggle('has-blocked', g !== '')
  document.body.classList.toggle('has-od', g === 'overdue')
  const att = attention(S.queue, now, OVERDUE_MS)
  updateTab(att)
  updateReactor(att)
  updateDials(now)
  renderRail()
}

/** The two header dials. Change-only, like the reactor. */
let dialKey = ''
function updateDials(now) {
  const w = waitDial(S.queue, now, OVERDUE_MS)
  const h = hookDial(S.hookStatus)
  const key = `${w.p.toFixed(3)}|${w.text}|${w.state}|${w.count}|${h.state}`
  if (key === dialKey) return
  dialKey = key
  const wd = $('#dialWait')
  wd.className = `dial ${w.state}`
  wd.querySelector('.dl-fg').style.strokeDasharray = dialDash(w.p)
  if (wd.querySelector('.dl-tx').textContent !== w.text) { wd.querySelector('.dl-tx').textContent = w.text; flicker(wd.querySelector('.dl-tx')) }
  wd.title = w.count ? `Longest wait ${w.text} · ${w.count} need${w.count === 1 ? 's' : ''} you · the ring fills toward the 5 minute overdue mark for workers; managers wait without going overdue` : 'Longest wait: nothing needs you'
  const hd = $('#dialHook')
  hd.className = `dial ${h.state}`
  hd.querySelector('.dl-fg').style.strokeDasharray = dialDash(h.p)
  hd.title = { live: 'Hook events are arriving', stale: 'Hook events have gone quiet', absent: 'No hook markers on disk', unknown: 'Hook status unknown' }[h.state]
}
document.body.classList.toggle('rail-on', S.railOpen)
let railKey = ''
export function renderRail(force, cap = Infinity) {
  const rail = $('#rail')
  if (!S.railOpen) return
  const nodes = allNodes()
  const gauges = projectGauges(S.queue, nodes)
  const cur = activeProjects()
  const key = JSON.stringify([gauges.map((g) => [g.project, g.counts]), cur])
  if (key === railKey && !force && cap === Infinity) return
  railKey = key
  const R = 15
  rail.replaceChildren()
  const hd = document.createElement('div')
  hd.className = 'rl-hd'
  hd.textContent = 'Projects'
  rail.append(hd)
  if (!gauges.length) rail.append(Object.assign(document.createElement('div'), { className: 'rl-empty', textContent: 'No sessions yet' }))
  const room = Math.min(cap, fitCount(innerHeight - 30 - 70 - RAIL_LEGEND_H, 46)) // no scrollbar: the gauges that fit (pressing ones kept), in name order
  const { shown, more } = railGauges(gauges, room, cur)
  for (const g of shown) {
    const el = document.createElement('div')
    el.className = `rl-g st-${g.state}${cur.includes(g.project) ? ' on' : ''}`
    el.dataset.p = g.project
    el.title = `${g.project}: ${g.counts.blocked} need you, ${g.counts.working} working, ${g.counts.idle} idle, ${g.counts.parked} parked. Click to filter; Shift or ⌘-click adds it to the filter or takes it out`
    const NS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', '0 0 40 40')
    svg.setAttribute('width', '34')
    svg.setAttribute('height', '34')
    const grp = document.createElementNS(NS, 'g')
    grp.setAttribute('transform', 'rotate(-90 20 20)')
    const base = document.createElementNS(NS, 'circle')
    base.setAttribute('cx', '20'); base.setAttribute('cy', '20'); base.setAttribute('r', String(R))
    base.setAttribute('fill', 'none'); base.setAttribute('stroke', 'var(--edge)'); base.setAttribute('stroke-width', '5')
    grp.append(base)
    for (const a of g.arcs) {
      const c = document.createElementNS(NS, 'circle')
      c.setAttribute('class', `rl-a ${a.key}`)
      c.setAttribute('cx', '20'); c.setAttribute('cy', '20'); c.setAttribute('r', String(R))
      c.style.strokeDasharray = a.dash
      c.style.strokeDashoffset = a.offset
      grp.append(c)
    }
    svg.append(grp)
    const txt = document.createElement('div')
    txt.className = 'rl-txt'
    const name = Object.assign(document.createElement('div'), { className: 'rl-n', textContent: g.project })
    const cnt = document.createElement('div')
    cnt.className = 'rl-c mono'
    const parts = []
    const part = (n, cls, word) => n && parts.push(Object.assign(document.createElement('span'), { className: cls, textContent: `${n} ${word}` }))
    part(g.counts.blocked, 'nd', 'need')
    part(g.counts.working, 'rn', 'run')
    part(g.counts.idle, 'il', 'idle')
    part(g.counts.parked, 'pk', 'parked')
    if (!g.counts.blocked && !g.counts.working && !g.counts.idle) parts.unshift(Object.assign(document.createElement('span'), { className: 'pk', textContent: 'no activity' }))
    parts.forEach((p, i) => { if (i) cnt.append(' · '); cnt.append(p) })
    txt.append(name, cnt)
    el.append(svg, txt)
    rail.append(el)
  }
  if (more) rail.append(Object.assign(document.createElement('div'), { className: 'rl-empty', textContent: `+${more} more · g picks a project` }))
  if (gauges.length) {
    const leg = document.createElement('div')
    leg.className = 'rl-leg'
    leg.innerHTML = '<span class="blocked">needs you</span><span class="working">working</span><span class="idle">idle</span><span class="quiet">no activity</span><span class="pk">parked: counted only</span>'
    rail.append(leg)
    // Rows with wrapped counts run taller than the estimate: drop one more gauge until the list clears the legend.
    const last = leg.previousElementSibling
    if (last && room > 1 && last.getBoundingClientRect().bottom > leg.getBoundingClientRect().top - 4) renderRail(true, room - 1)
  }
}
const RAIL_LEGEND_H = 52
export function setRail(open) {
  S.railOpen = open
  save('rail', open ? '1' : '0')
  document.body.classList.toggle('rail-on', open)
  railKey = ''
  renderRail()
  if (S.view === 'queue' && S.lanesOn) render() // the rail's room decides whether the lanes fit
}

/** The header arc reactor: only touches the DOM when what it shows changes. */
let reactorKey = ''
function updateReactor(att) {
  const counts = reactorCounts(S.queue, S.rawTree ? allNodes().filter((n) => n.parked && !n.done).length : null)
  const st = reactorState(counts, att)
  const text = reactorText(counts)
  const key = `${JSON.stringify(counts)}|${st.core}|${st.spin}`
  if (key === reactorKey) return
  reactorKey = key
  const el = $('#reactor')
  el.classList.toggle('amber', st.core === 'amber')
  el.classList.toggle('red', st.core === 'red')
  el.classList.toggle('spin', st.spin)
  el.setAttribute('aria-label', `${counts.blocked} need you, ${counts.working} working, ${counts.idle} idle, ${counts.parked} parked`)
  if ($('#reactorTxt').textContent !== text) { $('#reactorTxt').textContent = text; flicker($('#reactorTxt')) }
  const arcs = reactorArcs(counts)
  for (const a of arcs) {
    const c = el.querySelector(`.rx-arc.${a.key}`)
    c.style.strokeDasharray = a.dash
    c.style.strokeDashoffset = a.offset
  }
}

const FAVICON_COLORS = { idle: '#4d6678', amber: '#ffb347', red: '#ff4d5e' }
let faviconKey = ''
/** Tab title and a canvas favicon ring; the canvas is redrawn only when its picture would change. */
function updateTab(att) {
  const title = tabTitle(att)
  if (document.title !== title) document.title = title
  const fav = faviconState(att)
  if (fav.key === faviconKey) return
  faviconKey = fav.key
  try {
    const c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d')
    g.lineWidth = 8
    g.strokeStyle = FAVICON_COLORS[fav.color]
    g.beginPath()
    g.arc(32, 32, 26, 0, Math.PI * 2)
    g.stroke()
    if (fav.label) {
      g.fillStyle = FAVICON_COLORS[fav.color]
      g.font = `bold ${fav.label.length > 1 ? 26 : 34}px system-ui, sans-serif`
      g.textAlign = 'center'
      g.textBaseline = 'middle'
      g.fillText(fav.label, 32, 35)
    }
    let link = document.querySelector('link[rel="icon"]')
    if (!link) {
      link = document.createElement('link')
      link.rel = 'icon'
      document.head.appendChild(link)
    }
    link.href = c.toDataURL('image/png')
  } catch { /* no canvas: the title still carries the count */ }
}
document.addEventListener('visibilitychange', () => document.body.classList.toggle('tab-hidden', document.hidden))

// Idle telemetry in the header: a clock and a five-minute needs-you sparkline. Change-only DOM writes.
let sparkSamples = []
let lastSampleAt = 0
let sparkKey = ''
export function updateTelemetry(now) {
  const clock = clockText(now)
  const el = $('#clock')
  if (el.textContent !== clock) el.textContent = clock
  if (now - lastSampleAt >= 5000) {
    lastSampleAt = now
    sparkSamples = pushSample(sparkSamples, attention(S.queue, now, OVERDUE_MS).count)
    const pts = sparkPoints(sparkSamples, 64, 18)
    if (pts !== sparkKey) {
      sparkKey = pts
      $('#sparkLine').setAttribute('points', pts)
    }
  }
}

export const live = (ok) => { document.querySelector('#conn .live').classList.toggle('off', !ok) }
/** Why the server's scan is failing, or nothing: what is on screen is then old. */
export function setScanError(message) {
  const el = $('#scanBanner')
  el.hidden = !message
  el.textContent = message ? `Not updating: ${message}` : ''
}
const HOOK_LABEL = { live: 'events live', stale: 'stale', absent: 'absent' }
export function setHook(h) {
  const el = $('#hookst')
  const st = HOOK_LABEL[h?.status] ? h.status : 'unknown'
  el.className = `mono hk ${st}`
  S.hookStatus = h?.status || ''
  dialKey = ''
  updateDials(Date.now())
  el.textContent = `hook: ${HOOK_LABEL[st] || 'unknown'}`
  el.title =
    st === 'absent' ? 'No hook markers on disk: the hook never ran, or every session has ended'
    : st === 'unknown' ? 'Hook status unknown'
    : `Last hook event ${fmt(Date.now() - h.lastAt)} ago`
}
