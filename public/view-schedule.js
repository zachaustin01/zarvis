// The Schedule view: upcoming runs of scheduled jobs (npm run schedule).
import { paletteSessions, jumpToSession } from './actions.js'
import { stepRange } from './costs.js'
import { load, toast, save, $, esc, safeFile, reduceMotion, openFile } from './dom.js'
import { safeUrl, safeDecode, clampPage } from './fx.js'
import { PAGER_RESERVE, paintPager } from './paging.js'
import { zoomOf, stepZoom, ZOOMS, lanesPerPage, lanePage, trackGeom, minGap, cullTicks, posPct, axisMarks, NOW_PCT, slideClock, slidePct, nextAfter, countdown, isSoon } from './schedule.js'
import { S, render, hooks, views, setView } from './state.js'
import { setCostRange, costRange } from './view-costs.js'

let schSel = '' // the selected lane's job name
let schFollow = false // the next draw moves to the page that holds the selected lane
let zoom = zoomOf(load('schedZoom')).id
let sch = null // { jobs, now0, skew, span }: the last fetch
let schBuilt = null // { sig, now0, span, trackMs, lanes: [{ job, el, cd, far, tks: [{ t, el }], nx }] }
let schPage = 0
let schPaged = { pages: 1, page: 0 }
let schSx = ''
const schNow = () => Date.now() + (sch?.skew || 0)

async function loadSchedule(force) {
  if (S.view !== 'schedule' || (document.hidden && !force)) return
  const want = zoom
  try {
    const d = await (await fetch(`/api/schedule?span=${zoomOf(want).ms}`)).json()
    if (S.view !== 'schedule' || want !== zoom || !Array.isArray(d?.jobs)) return
    setSchedList(d.jobs)
    sch = { jobs: d.jobs, now0: Number(d.now) || Date.now(), skew: (Number(d.now) || Date.now()) - Date.now(), span: Number(d.span) || zoomOf(want).ms }
    renderSchedule(false)
  } catch { /* the next poll tries again */ }
}
/** Keep the shared job list; redraw the cards and the palette only when something they show changed. */
function setSchedList(jobs) {
  const sig = JSON.stringify(jobs.map((j) => [j.name, j.cron, j.desc, j.next, j.note, j.owner]))
  if (sig === schedSig) return
  schedSig = sig
  S.schedList = jobs
  if (S.view !== 'schedule') render()
  hooks.palette()
}
let schedSig = ''
async function loadScheduleList() {
  if (S.view === 'schedule' || document.hidden) return
  try {
    const d = await (await fetch('/api/schedule?light=1&span=10800000')).json()
    if (Array.isArray(d?.jobs)) setSchedList(d.jobs)
  } catch { /* the next poll tries again */ }
}
views.schedule = {
  enter: () => { hooks.bar(); loadSchedule(true) },
  flip: flipSched,
  pager: renderSchedPager,
}
loadScheduleList()
setInterval(() => { loadSchedule(false); loadScheduleList() }, 30000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadSchedule(false) })

export function zoomSched(dir) {
  if (S.view === 'costs') return setCostRange(stepRange(costRange, dir), dir)
  if (S.view !== 'schedule') return toast('The window applies to the Schedule view (s)')
  const to = stepZoom(zoom, dir)
  if (to === zoom) return toast(dir > 0 ? 'Widest window: 7d' : 'Narrowest window: 3h')
  zoom = to
  save('schedZoom', to)
  schPage = 0
  loadSchedule(true)
}
$('#scZoom').addEventListener('click', (e) => {
  const b = e.target.closest('[data-z]')
  if (!b || b.dataset.z === zoom) return
  zoom = zoomOf(b.dataset.z).id
  save('schedZoom', zoom)
  schPage = 0
  loadSchedule(true)
})

const laneVar = () => parseFloat(getComputedStyle($('#sched')).getPropertyValue('--lane-h')) || 72

/** `↳ session name`: a button that jumps to the session; dimmed text with "(session gone)" when it no longer exists. */
function ownerHtml(o) {
  if (!o || !(o.session || o.app)) return ''
  const tip = `session ${o.session || '—'}${o.app ? ` · app ${o.app}` : ''}${o.role ? ` · ${o.role}` : ''}`
  const name = String(o.name || '').slice(0, 60)
  return o.gone ? `<span class="lk sc-own gone" title="${esc(`${tip} · no longer exists`)}"><span>↳ ${esc(name)} (session gone)</span></span>`
    : `<button type="button" class="lk sc-own" data-s="${esc(o.session)}" title="${esc(`${tip}. Click: jump to the session`)}"><span>↳ ${esc(name)}</span></button>`
}

function laneHtml(j, i) {
  const link = safeUrl(j.link) ? `<a class="lk" href="${esc(safeUrl(j.link))}" target="_blank" rel="noopener noreferrer" title="${esc(j.link)}"><span>${esc(new URL(j.link).host)}</span><b aria-hidden="true">↗</b></a>`
    : safeFile(j.link) ? `<button type="button" class="lk lkf" data-u="${esc(safeFile(j.link))}" title="Open ${esc(safeDecode(j.link.slice(7)))} (Shift-click: show in Finder)"><span>${esc(safeDecode(j.link).split('/').pop() || 'file')}</span><b aria-hidden="true">▤</b></button>` : ''
  return `<div class="sc-lane${j.name === schSel ? ' sel' : ''}" data-i="${i}" data-n="${esc(j.name)}" role="group" aria-label="${esc(`${j.name}, ${j.desc}`)}">` +
    `<div class="sc-lab"><div class="sc-nm"><span class="sc-n" title="${esc(j.name)}">${esc(j.name)}</span><span class="sc-src">${esc(j.source)}</span><span class="sc-cd mono"></span></div>` +
    `<div class="sc-ds"><span class="sc-dt" title="${esc(j.cron)}">${esc(j.desc)}${j.desc === j.cron || j.owner ? '' : ` <i class="mono">${esc(j.cron)}</i>`}</span>${ownerHtml(j.owner)}</div>` +
    `<div class="sc-ex">${j.note ? `<span class="sc-note" title="${esc(j.note)}">${esc(j.note)}</span>` : ''}${link}</div></div>` +
    `<div class="sc-view"><div class="sc-trk"></div><div class="sc-far mono" hidden></div></div></div>`
}

/** Draw the page of lanes. A fetch that changes nothing visible leaves the DOM alone (only the 1s tick moves things). */
export function renderSchedule(force) {
  if (S.view !== 'schedule' || !sch) return
  const root = $('#sched')
  const jobs = sch.jobs
  $('#scZoom').innerHTML = ZOOMS.map((z) => `<button type="button" data-z="${z.id}" class="${z.id === zoom ? 'on' : ''}" aria-pressed="${z.id === zoom}">${z.id}</button>`).join('')
  $('#scEmpty').hidden = jobs.length > 0
  $('#scLanes').hidden = !jobs.length
  const lanesEl = $('#scLanes')
  const laneH = laneVar() + 6
  const avail = innerHeight - lanesEl.getBoundingClientRect().top - PAGER_RESERVE
  const per = lanesPerPage(avail, laneH)
  if (schFollow) { const at = jobs.findIndex((j) => j.name === schSel); if (at >= 0) schPage = Math.floor(at / per); schFollow = false }
  const pg = lanePage(jobs.length, per, schPage)
  schPage = pg.page
  schPaged = pg
  const slice = jobs.slice(pg.start, pg.end)
  const span = sch.span
  const stale = schBuilt && sch.now0 - schBuilt.now0 > span * 0.1
  const sig = JSON.stringify([zoom, innerWidth, pg.start, slice.map((j) => [j.name, j.name === schSel, j.owner, j.cron, j.desc, j.note, j.link, j.source, j.dense, j.next, j.runs.length, j.runs[j.runs.length - 1]])])
  if (!force && schBuilt && schBuilt.sig === sig && !stale) { renderSchedPager(); return }
  const { base, trackMs } = trackGeom(sch.now0, span)
  lanesEl.innerHTML = slice.map((j, i) => laneHtml(j, pg.start + i)).join('')
  const view0 = lanesEl.querySelector('.sc-view')
  const gap = minGap(span, view0 ? view0.clientWidth : 800)
  const lanes = [...lanesEl.children].map((el, i) => {
    const job = slice[i]
    const keep = job.dense ? [] : cullTicks(job.runs, gap)
    const trk = el.querySelector('.sc-trk')
    trk.style.width = `${(trackMs / span) * 100}%`
    trk.innerHTML = job.dense ? '<i class="sc-dn"></i>' : keep.map((t) => `<i class="sc-tick" style="left:${posPct(t, base, trackMs).toFixed(3)}%"></i>`).join('')
    const tks = job.dense ? [] : [...trk.children].map((tk, k) => ({ t: keep[k], el: tk, cls: 'sc-tick' }))
    return { job, el, cd: el.querySelector('.sc-cd'), far: el.querySelector('.sc-far'), tks, nx: null, cdText: '', farText: '', soon: false }
  })
  const ax = $('#scAxis')
  ax.style.width = `${(trackMs / span) * 100}%`
  ax.innerHTML = axisMarks(base, trackMs, zoom).map((m) => `<span class="sc-mk${m.major ? ' maj' : ''}" style="left:${posPct(m.t, base, trackMs).toFixed(3)}%">${esc(m.text)}</span>`).join('')
  root.style.setProperty('--now', `${NOW_PCT}%`)
  schBuilt = { sig, now0: sch.now0, span, trackMs, lanes }
  schSx = ''
  tickSchedule(Date.now(), true)
  renderSchedPager()
}

/** Once a second: slide the track, update countdowns and the next/gone/soon marks. Every write is change-only. */
export function tickSchedule(realNow, force) {
  if (S.view !== 'schedule' || !schBuilt || (document.body.classList.contains('tab-hidden') && !force)) return
  const now = schNow() + (realNow - Date.now())
  const { now0, trackMs, span, lanes } = schBuilt
  const clock = slideClock(now, reduceMotion.matches)
  const sx = `${slidePct(clock, now0, trackMs).toFixed(4)}%`
  if (sx !== schSx) { schSx = sx; $('#sched').style.setProperty('--sx', sx) }
  const edge = now + span * (1 - NOW_PCT / 100)
  for (const L of lanes) {
    const nx = nextAfter(now, L.job.runs, L.job.next)
    const text = nx == null ? 'no run due' : countdown(nx - now)
    const soon = nx != null && isSoon(nx - now)
    if (text !== L.cdText) { L.cdText = text; L.cd.textContent = text }
    if (soon !== L.soon) { L.soon = soon; L.el.classList.toggle('soon', soon) }
    const far = nx != null && nx > edge ? `NEXT ${new Date(nx).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }).toUpperCase()} ▸` : ''
    if (far !== L.farText) { L.farText = far; L.far.textContent = far; L.far.hidden = !far }
    if (nx !== L.nx || force) {
      L.nx = nx
      let marked = false // the first tick still ahead is the next run
      for (const k of L.tks) {
        const ahead = k.t > now
        const cls = !ahead ? 'sc-tick gone' : !marked ? 'sc-tick nx' : 'sc-tick'
        if (ahead) marked = true
        if (cls !== k.cls) { k.cls = cls; k.el.className = cls }
      }
    }
  }
}

function renderSchedPager() {
  paintPager('s', schPaged.page, schPaged.pages)
}

function flipSched(dir) {
  const to = clampPage(schPaged.page + dir, schPaged.pages)
  if (to === schPaged.page) return
  schPage = to
  renderSchedule(true)
}

/** Jump to the session that owns a lane, the way the palette does: it switches to the view that shows the session. */
function openOwner(id) {
  if (!paletteSessions().some((x) => x.sessionId === id)) return toast('That session is not listed (done, archived or gone)')
  jumpToSession(id)
}

/** Select a lane by job name (palette result, clock chip); the page follows it. */
export function selectLane(name) {
  schSel = name
  schFollow = true
  if (S.view !== 'schedule') return setView('schedule')
  renderSchedule(true)
}

/** j / k: move the selected lane through every job, across pages; Enter jumps to its owner. */
export function moveLane(d) {
  const jobs = sch?.jobs || []
  if (!jobs.length) return
  const at = jobs.findIndex((j) => j.name === schSel)
  const to = at < 0 ? schPaged.start : Math.min(jobs.length - 1, Math.max(0, at + d)) // nothing selected: the first lane on this page
  selectLane(jobs[to].name)
}
export function openLane() {
  const j = (sch?.jobs || []).find((x) => x.name === schSel)
  if (!j) return toast('Select a lane first (j / k)')
  if (!j.owner) return toast('No session is tied to this schedule')
  if (j.owner.gone) return toast('That session no longer exists')
  openOwner(j.owner.session)
}

$('#scLanes').addEventListener('click', (e) => {
  const o = e.target.closest('.sc-own[data-s]')
  if (o) return openOwner(o.dataset.s)
  const f = e.target.closest('.lkf')
  const lane = e.target.closest('.sc-lane')
  if (!f || !lane) return
  openFile({ schedule: lane.dataset.n, url: f.dataset.u, reveal: e.shiftKey })
})
