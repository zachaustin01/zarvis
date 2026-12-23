// The DOM helpers everything draws with: elements, escaping, change-only writes, the toast and its two-key chords, and requests.

import { paginate, clampPage, pageOfIndex, pageFlags, flagElsewhere, wheelFlip, wheelGesture, pageLabel, fitCount, windowAround, ctxGauge, clockText, pushSample, sparkPoints, ifaceRing, loopDelay, IFACE_C, dialDash, waitDial, hookDial, projectGauges, railGauges, reactorCounts, reactorArcs, reactorState, reactorText, TICKER_MAX, TICKER_SLIDE_MS, TICKER_LIST_MAX, fuseVars, glowState, isOverdue, canBeOverdue, needsYou, attention, tabTitle, faviconState, snapshot, diffEvents, mergeTicker, evTime, evClock, evParts, evImportant, groupByDay, evKindClass, safeUrl, safeDecode } from './fx.js'
import { buildCommands, search as paletteSearch, keepHighlight, stepHighlight } from './palette.js'
import { ZOOMS, DEFAULT_ZOOM, zoomOf, stepZoom, trackGeom, posPct, slidePct, slideClock, cullTicks, minGap, nextAfter, countdown, isSoon, axisMarks, lanesPerPage, lanePage, NOW_PCT } from './schedule.js'
import { RANGES as COST_RANGES, DEFAULT_RANGE, rangeOf, stepRange, usd, tok, mixSegments, dayBars, dayLabel, share, stepIndex, PROVIDERS as COST_PROVIDERS, DEFAULT_PROVIDER, providerOfChoice, pricingAttribution } from './costs.js'
import { nextView, hideParked, hideDone, ROLE_FILTERS, toggleRole, resolveRole, HARNESS_FILTERS, toggleHarness, resolveHarness, harnessOf, chipProjects, resolveProjects, toggleProject, parseProjects, hiddenParked, ago, filterRows, hiddenBlocked, filterTreeByProject, cycleProject, projectHue } from './projects.js'
import { LANES, splitLanes, parseLanes, lanesActive, laneSlices, followLanes, turnLane, laneElsewhere, hopLane, shownRange } from './lanes.js'
export const $ = (s) => document.querySelector(s)
/** A remembered preference, or null when unset or storage is blocked. */
export function load(key) {
  try {
    return localStorage.getItem(`zarvis.${key}`)
  } catch {
    return null
  }
}
export function save(key, value) {
  try {
    localStorage.setItem(`zarvis.${key}`, value)
  } catch { /* storage blocked: the choice lasts this page only */ }
}
export let chord = null // after n, c, f, H, R or a cue: what the next key does, armed only while its hint shows (arm)

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export const painted = new WeakMap()
/** Write an element's HTML only when it differs from what was last written; true when it did. */
export function setHtml(el, html) {
  if (painted.get(el) === html) return false
  painted.set(el, html)
  el.innerHTML = html
  return true
}

export const safeFile = (u) => (/^file:\/\/\/[^\s?#]+$/.test(String(u ?? '')) && String(u).length <= 300 ? String(u) : '') // a file link is never an href: a click asks the server to open it
export const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)')

export const hideToast = () => {
  chord = null
  $('#toast').classList.remove('on')
}
export function toast(msg, ms = 2600) {
  chord = null // this message replaces any chord's hint
  const t = $('#toast')
  t.textContent = msg
  t.classList.add('on')
  clearTimeout(toast.t)
  toast.t = setTimeout(hideToast, ms)
}

/** What the toast says once a session's role is set; an empty `role` cleared it. */
export const classified = (name, role, manager = '') => (role ? `“${name}” is now ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}${manager ? ` of ${manager}` : ''}` : `“${name}” unclassified`)

/** Show a two-key chord's hint and arm its second key until the hint goes. */
export function arm(hint, run) {
  toast(hint, 60000)
  chord = run
}
const RUNTIME_KEY = { a: 'antigravity', A: 'antigravity', c: 'claude', C: 'claude', ' ': 'claude', Spacebar: 'claude', Enter: 'claude' }
/** The key after `n` + role, `H`, `R` or a cue: the runtime to launch in. */
export function armRuntime(what, launch) {
  arm(`${what}: a antigravity · c claude (or Space/Enter) · Esc cancels`, (e) => {
    const runtime = RUNTIME_KEY[e.key]
    if (!runtime) return
    e.preventDefault()
    launch(runtime)
  })
}

/** Put text on the clipboard where the browser allows it. */
export async function copy(text) {
  if (!text || !navigator.clipboard?.writeText) return
  try {
    await navigator.clipboard.writeText(text)
  } catch { /* not allowed: the message still says what to do */ }
}

/** Ask the server to open (or, with `reveal`, show) a file a session or schedule linked. */
export async function openFile(body) {
  const { ok, data } = await post('/api/open-link', body)
  toast(ok ? (data.mode === 'reveal' ? 'Showing the file…' : 'Opening the file…') + (data.dryRun ? ' (dry run)' : '') : data.error || 'Could not open the file')
}

export async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { ok: res.ok, data: await res.json().catch(() => ({})) }
}

/** Re-trigger a one-shot flicker on a readout whose value just changed. */
export function flicker(el) {
  el.classList.remove('flick')
  void el.getBoundingClientRect() // restart the animation
  el.classList.add('flick')
}
