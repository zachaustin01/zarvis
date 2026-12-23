// The Costs view: tokens and API-equivalent cost per project.
import { openSession } from './cards.js'
import { rangeOf, providerOfChoice, dayBars, dayLabel, usd, tok, mixSegments, share, PROVIDERS as COST_PROVIDERS, RANGES as COST_RANGES, stepIndex, pricingAttribution } from './costs.js'
import { load, save, $, toast, esc, setHtml, post } from './dom.js'
import { paginate, pageOfIndex, clampPage } from './fx.js'
import { PAGER_RESERVE, paintPager } from './paging.js'
import { projectHue } from './projects.js'
import { S, render, views, hooks, setView } from './state.js'
import { loadTree } from './view-roles.js'

// ---- Costs: tokens and API-equivalent cost per project (npm run costs shows the same numbers). The server sums the
// transcripts on demand (never in the live push); the view refetches every 15s, every 1.5s while the first scan of a big
// history is still running. Every dollar is an estimate at API list prices, not a bill. ----
export let costRange = rangeOf(load('costRange')).id
let costProvider = providerOfChoice(load('costProvider')).id
let mgrCostSig = ''
async function loadMgrCosts() {
  if (document.hidden) return
  try {
    const d = await (await fetch('/api/costs?range=7d')).json()
    if (!Array.isArray(d?.managers)) return
    const m = new Map(d.managers.filter((g) => g.kind === 'manager').map((g) => [g.managerId, { cost: g.cost, own: g.roles.manager.cost, workerCost: g.roles.worker.cost, workers: g.roles.worker.sessions }]))
    const sig = JSON.stringify([...m])
    if (sig === mgrCostSig) return
    mgrCostSig = sig
    S.mgrCosts = m
    if (S.view !== 'costs') render()
  } catch { /* next poll */ }
}
views.costs = {
  // draw the loading (or last) state now, not after the fetch
  enter: () => { hooks.bar(); csPage = 0; renderCosts(true); loadCosts(true) },
  flip: flipCosts,
  pager: renderCostPager,
}
loadMgrCosts()
setInterval(loadMgrCosts, 30000)
/** A manager card's cost chip: the Costs view, by manager, on that manager's sessions (last 7 days). */
export function openManagerCost(id) {
  costGroup = 'manager'
  costRange = '7d'
  save('costGroup', 'manager')
  save('costRange', '7d')
  csDrill = id
  csSel = 0
  csPage = 0
  csSig = ''
  setView('costs')
}
let costs = null // the last /api/costs answer
export let costGroup = load('costGroup') === 'project' ? 'project' : 'manager' // 'project' | 'manager': what the rows are (a manager row = the manager plus every worker attached to it, parked ones included)
export let csDrill = '' // the project whose sessions are listed ('' = the project list)
export let csSel = 0 // selected row index in the current list
let csPage = 0
let csPaged = { pages: 1, page: 0, starts: [0] }
let csFollow = false // the next draw moves to the page that holds the selected row
let csSig = ''
let csTimer = 0

async function loadCosts(force) {
  if (S.view !== 'costs' || (document.hidden && !force)) return
  clearTimeout(csTimer)
  const wantRange = costRange
  const wantProvider = costProvider
  const root = $('#costs')
  if (force) root.classList.add('cs-loading') // a user-asked load (view, range, provider): dim what is shown until it lands
  let d = null
  try {
    d = await (await fetch(`/api/costs?range=${wantRange}&provider=${wantProvider}`)).json()
  } catch { /* next poll */ }
  if (S.view !== 'costs' || wantRange !== costRange || wantProvider !== costProvider) return // a newer load polls now
  root.classList.remove('cs-loading')
  if (Array.isArray(d?.projects)) {
    costs = d
    renderCosts(false)
  }
  clearTimeout(csTimer)
  csTimer = setTimeout(() => loadCosts(false), costs?.scanning ? 1500 : 15000)
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCosts(false) })

export function setCostRange(r, dir = 0) {
  if (r === costRange && S.view === 'costs') return toast(dir > 0 ? 'Longest range: all time' : dir < 0 ? 'Shortest range: today' : `Already showing ${rangeOf(r).label}`)
  costRange = r
  save('costRange', r)
  csSel = 0
  csPage = 0
  csSig = ''
  if (S.view !== 'costs') return setView('costs')
  loadCosts(true)
}
$('#csRange').addEventListener('click', (e) => {
  const b = e.target.closest('[data-r]')
  if (b && b.dataset.r !== costRange) setCostRange(b.dataset.r)
})

export function setCostProvider(p) {
  if (p === costProvider && S.view === 'costs') return
  costProvider = p
  save('costProvider', p)
  csSel = 0
  csPage = 0
  csSig = ''
  if (S.view !== 'costs') return setView('costs')
  loadCosts(true)
}
$('#csProvider').addEventListener('click', (e) => {
  const b = e.target.closest('[data-p]')
  if (b && b.dataset.p !== costProvider) setCostProvider(b.dataset.p)
})

const csGroups = () => (costGroup === 'manager' ? costs?.managers.filter((g) => g.kind !== 'unmanaged') : costs?.projects) || []
/** Workers attached to no manager, shown as a chip under the summary (the interface and unclassified sessions are rows). */
const csBuckets = () => (costGroup === 'manager' ? costs?.managers.filter((g) => g.kind === 'unmanaged') : []) || []
export const csItems = () => {
  if (!costs) return []
  if (!csDrill) return csGroups()
  return [...csGroups(), ...csBuckets()].find((p) => p.key === csDrill)?.top || []
}
export function setCostGroup(g) {
  if (g === costGroup) return S.view === 'costs' ? undefined : setView('costs')
  costGroup = g
  save('costGroup', g)
  csDrill = ''
  csSel = 0
  csPage = 0
  csSig = ''
  if (S.view !== 'costs') return setView('costs')
  renderCosts(true)
}
$('#csGroup').addEventListener('click', (e) => {
  const b = e.target.closest('[data-g]')
  if (b) setCostGroup(b.dataset.g)
})

function sparkSvg(days, max) {
  const bars = dayBars(days, max)
  const n = bars.length || 1
  return `<svg viewBox="0 0 ${n * 4} 20" preserveAspectRatio="none" aria-hidden="true">${bars.map((h, i) => `<rect class="${h ? '' : 'z'}" x="${i * 4}" y="${(20 - Math.max(h * 20, h ? 1.5 : 1)).toFixed(1)}" width="3" height="${Math.max(h * 20, h ? 1.5 : 1).toFixed(1)}"><title>${esc(dayLabel(days[i].day))}: ${esc(usd(days[i].cost))}</title></rect>`).join('')}</svg>`
}
const typeLine = (t) => `in <b>${tok(t.input)}</b> · out <b>${tok(t.output)}</b> · cache read <b>${tok(t.cacheRead)}</b> · cache write <b>${tok(t.cacheWrite5m + t.cacheWrite1h)}</b>`

function groupRowHtml(p, i, max, dayMax) {
  const mgr = costGroup === 'manager'
  const segs = mixSegments(p.models)
  const un = p.unpricedTokens ? `<span class="cs-un" style="color:var(--am)">${tok(p.unpricedTokens)} unpriced tokens (not in $)</span>` : ''
  return (
    `<div class="cs-row${i === csSel ? ' sel' : ''}" data-i="${i}" title="${esc(p.name)}: Enter lists its sessions by cost">` +
    `<div class="cs-top"><span class="cs-nm"${mgr ? '' : ` style="color:hsl(${projectHue(p.project)} 65% 68%)"`}>${esc(p.name)}</span>${mgr ? `<span class="cs-tag">${p.kind === 'manager' ? 'manager + workers' : 'no manager'}</span>` : ''}${!mgr && p.explicit ? '<span class="cs-tag" title="A session in this project was tagged with npm run project">tagged</span>' : ''}<span class="cs-usd">${esc(usd(p.cost))}</span></div>` +
    `<div class="cs-bar2"><i style="width:${share(p.cost, max).toFixed(1)}%"></i></div>` +
    `<div class="cs-meta"><span><b>${tok(p.totalTokens)}</b> tokens</span><span>${typeLine(p.tokens)}</span></div>` +
    `<div class="cs-meta"><span><b>${p.sessions}</b> session${p.sessions === 1 ? '' : 's'}</span><span>${mgr && p.kind !== 'manager' ? '' : `${mgr ? 'manager itself' : 'managers'} <b>${esc(usd(p.roles.manager.cost))}</b> · ${mgr ? `${p.roles.worker.sessions} worker${p.roles.worker.sessions === 1 ? '' : 's'}` : 'workers'} <b>${esc(usd(p.roles.worker.cost))}</b>${p.roles.other.cost ? ` · other <b>${esc(usd(p.roles.other.cost))}</b>` : ''}`}</span>${mgr ? `<span>${esc(p.projects.join(', '))}</span>` : ''}${un}</div>` +
    `<div class="cs-mix">${segs.map((g) => `<i class="f-${g.family}" style="flex:${g.pct.toFixed(2)}" title="${esc(g.label)}${g.priced ? '' : ' (unpriced)'}: ${g.pct.toFixed(0)}%"></i>`).join('')}</div>` +
    `<div class="cs-leg">${segs.slice(0, 5).map((g) => `<span><s class="f-${g.family}"></s>${esc(g.label)} ${g.pct.toFixed(0)}%${g.priced ? '' : ' unpriced'}</span>`).join('')}</div>` +
    `<div class="cs-spark">${sparkSvg(p.days, dayMax)}</div>` +
    '</div>'
  )
}

/** Classify buttons on a session that has no manager above it: a role, or "worker of" one of the manager rows. */
function classifyHtml(s) {
  const mgrs = costs.managers.filter((g) => g.kind === 'manager')
  const attach = mgrs.length ? `<select class="cs-pick" aria-label="Make a worker of a manager" title="Attach as a worker of…"><option value="">worker of…</option>${mgrs.map((g) => `<option value="${esc(g.managerId)}">${esc(g.name)}</option>`).join('')}</select>` : ''
  const cur = s.role === 'worker' ? '' : '<span class="lk" role="button" tabindex="-1" data-role="worker" title="A worker with no manager yet (c w)">worker</span>'
  return `<span class="cs-al">classify <kbd>c</kbd></span><span class="lk" role="button" tabindex="-1" data-role="interface" title="The interface session (c i)">interface</span><span class="lk" role="button" tabindex="-1" data-role="manager" title="A project manager (c m)">manager</span>${cur}${attach}`
}

function sessionRowHtml(s, i, max, classify = false) {
  const rtLabel = s.runtime === 'antigravity' ? 'Antigravity' : 'Claude'
  const rtTag = s.runtime === 'antigravity' || s.provider === 'gcp' ? '<span class="cs-tag" style="color:var(--cy)">antigravity</span>' : ''
  return (
    `<div class="cs-row ss${i === csSel ? ' sel' : ''}" data-i="${i}" data-id="${esc(s.sessionId)}" title="Enter opens this session in ${rtLabel}">` +
    `<div class="cs-top">${s.sessionId === S.renaming ? `<input id="renIn" class="cs-rn" value="${esc(s.name)}" maxlength="120" aria-label="Rename session" placeholder="Name (empty restores the app title)">` : `<span class="cs-nm">${esc(s.name || s.sessionId)}</span>`}<span class="cs-tag">${esc(s.role === 'unclassified' ? 'session' : s.role === 'manager' && costGroup === 'manager' ? 'manager itself' : s.role)}</span>${rtTag}${s.parked ? '<span class="cs-tag">parked</span>' : ''}${costGroup === 'manager' ? `<span class="cs-tag">${esc(s.project)}</span>` : ''}${s.source === 'explicit' ? '<span class="cs-tag">tagged</span>' : s.source === 'manager' ? '<span class="cs-tag">manager\'s tag</span>' : ''}<span class="cs-usd">${esc(usd(s.cost))}</span></div>` +
    `<div class="cs-bar2"><i style="width:${share(s.cost, max).toFixed(1)}%"></i></div>` +
    `<div class="cs-meta"><span><b>${tok(s.totalTokens)}</b> tokens</span><span>${typeLine(s.tokens)}</span><span>${s.messages} message${s.messages === 1 ? '' : 's'}</span>${s.unpricedTokens ? `<span style="color:var(--am)">${tok(s.unpricedTokens)} unpriced</span>` : ''}</div>` +
    `<div class="cs-act">${classify ? classifyHtml(s) : ''}<span class="lk" role="button" tabindex="-1" data-rename title="Rename this session (r). Empty restores its app title">rename <kbd>r</kbd></span></div>` +
    '</div>'
  )
}

export function renderCosts(force) {
  if (S.view !== 'costs') return
  if (S.renaming && !force && document.activeElement?.id === 'renIn') return // a live redraw must not eat a half-typed name
  const root = $('#costs')
  root.setAttribute('aria-busy', costs ? 'false' : 'true')
  $('#csGroup').innerHTML = ['project', 'manager'].map((g) => `<button type="button" data-g="${g}" class="${g === costGroup ? 'on' : ''}" aria-pressed="${g === costGroup}">${g}</button>`).join('')
  $('#csProvider').innerHTML = COST_PROVIDERS.map((p) => `<button type="button" data-p="${p.id}" class="${p.id === costProvider ? 'on' : ''}" aria-pressed="${p.id === costProvider}">${p.label}</button>`).join('')
  $('#csRange').innerHTML = COST_RANGES.map((r) => `<button type="button" data-r="${r.id}" class="${r.id === costRange ? 'on' : ''}" aria-pressed="${r.id === costRange}">${r.label}</button>`).join('')
  if (!costs) { setHtml($('#csSum'), '<span class="cs-kv cs-wait">Reading transcripts…</span>'); $('#csEmpty').hidden = true; return }
  if (csDrill && !csGroups().some((p) => p.key === csDrill) && !csBuckets().some((p) => p.key === csDrill)) csDrill = ''
  const items = csItems()
  csSel = stepIndex(csSel, items.length, 0)
  const sig = JSON.stringify([costRange, costGroup, costProvider, csDrill, csSel, innerWidth, innerHeight, costs, csPage], (k, v) => (k === 'now' ? undefined : v))
  if (!force && sig === csSig) return renderCostPager()
  csSig = sig
  const t = costs.totals
  const proj = csDrill ? [...csGroups(), ...csBuckets()].find((p) => p.key === csDrill) : null
  const provSplit = t.providers && costProvider === 'all' && (t.providers.anthropic || t.providers.gcp)
    ? ` · Anthropic <b>${esc(usd(t.providers.anthropic))}</b> · GCP <b>${esc(usd(t.providers.gcp))}</b>`
    : ''
  const provLabel = costProvider !== 'all' ? ` · ${costProvider === 'gcp' ? 'GCP' : 'Anthropic'}` : ''
  const head = proj
    ? `<span class="cs-big">${esc(usd(proj.cost))}<small>${esc(proj.name)}${proj.kind === 'manager' ? ` · total of the manager + ${proj.roles.worker.sessions} worker${proj.roles.worker.sessions === 1 ? '' : 's'}` : ''} · ${rangeOf(costRange).label}${provLabel} · sessions by cost · Esc back</small></span><span class="cs-kv"><b>${tok(proj.totalTokens)}</b> tokens</span><span class="cs-kv">${typeLine(proj.tokens)}</span>`
    : `<span class="cs-big">${esc(usd(t.cost))}<small>API-equivalent estimate · ${rangeOf(costRange).label}${provLabel} · by ${costGroup}</small></span><span class="cs-kv"><b>${tok(t.totalTokens)}</b> tokens</span><span class="cs-kv">${typeLine(t.tokens)}</span><span class="cs-kv">managers <b>${esc(usd(t.roles.manager))}</b> · workers <b>${esc(usd(t.roles.worker))}</b>${t.roles.other ? ` · other <b>${esc(usd(t.roles.other))}</b>` : ''}${provSplit}</span><span class="cs-kv"><b>${t.sessions}</b> sessions</span>`
  const unTok = proj ? proj.unpricedTokens : t.unpricedTokens
  const unModels = proj ? proj.models.filter((m) => !m.priced).map((m) => m.model) : costs.unpriced.map((u) => u.model)
  const warn = unTok ? `<span class="cs-warn">${tok(unTok)} tokens on ${esc(unModels.join(', '))} have no price: counted as tokens, left out of the dollars.</span>` : ''
  const approx = costs.approx?.length ? `<span class="cs-note">Priced by model family (approximate): ${esc(costs.approx.map((a) => `${a.model} as ${a.as}`).join(', '))}</span>` : ''
  const chips = !proj && costGroup === 'manager' ? csBuckets().filter((g) => g.cost || g.totalTokens).map((g) => `<span class="lk lkc cs-bk" role="button" tabindex="-1" data-k="${esc(g.key)}" title="${esc(`${g.sessions} session${g.sessions === 1 ? '' : 's'} not under any manager (${'workers with no manager'}). Click: list them`)}"><span>${esc(g.name.toLowerCase())} ${esc(usd(g.cost))} · ${g.sessions}</span></span>`).join('') : ''
  const scan = costs.scanning ? `<span class="cs-warn cs-scan">Still reading transcripts (${costs.scanning.done}/${costs.scanning.total}): numbers are partial and fill in.</span>` : ''
  setHtml($('#csSum'), head + (chips ? `<span class="cs-chips">${chips}</span>` : '') + warn + approx + scan)
  const max = proj ? Math.max(0, ...items.map((s) => s.cost)) : Math.max(0, ...csGroups().map((p) => p.cost))
  const dayMax = Math.max(0, ...csGroups().flatMap((p) => p.days.map((d) => d.cost)))
  setHtml($('#csList'), items.map((x, i) => (proj ? sessionRowHtml(x, i, max, proj.kind === 'unclassified' || proj.kind === 'unmanaged') : groupRowHtml(x, i, max, dayMax))).join(''))
  $('#csEmpty').hidden = items.length > 0
  const pr = costs.pricing
  const attr = pricingAttribution(pr, costProvider)
  setHtml($('#csFoot'), `Cost = tokens x per-model API list price: ${esc(attr)}${pr.overridden?.length ? `; overridden in ~/.zarvis/pricing.json: ${esc(pr.overridden.join(', '))}` : ''}. It is not what a subscription bills. Subagent tokens count for their session; repeated transcript lines count once.`)
  paginateCosts()
}

function paginateCosts() {
  const list = $('#csList')
  const kids = [...list.children]
  for (const k of kids) k.hidden = false
  if (!kids.length) { csPaged = { pages: 1, page: 0, starts: [0] }; return renderCostPager() }
  const rects = kids.map((k) => k.getBoundingClientRect())
  const avail = innerHeight - list.getBoundingClientRect().top - PAGER_RESERVE - 20
  const heights = rects.map((r, i) => (i < kids.length - 1 ? rects[i + 1].top : r.bottom + 6) - r.top)
  const pages = paginate(heights, kids.map(() => false), avail)
  if (csFollow) { csPage = pageOfIndex(pages, csSel); csFollow = false }
  csPage = clampPage(csPage, pages.length)
  const [s0, e0] = pages[csPage]
  kids.forEach((k, i) => { k.hidden = i < s0 || i >= e0 })
  csPaged = { pages: pages.length, page: csPage, starts: pages.map((p) => p[0]) }
  renderCostPager()
}

function renderCostPager() {
  paintPager('c', csPaged.page, csPaged.pages)
}

function flipCosts(dir) {
  const to = clampPage(csPaged.page + dir, csPaged.pages)
  if (to === csPaged.page) return
  csPage = to
  csSel = csPaged.starts[to] ?? csSel // the first row of the new page, so the selection stays on screen
  csSig = ''
  renderCosts(true)
}

export function moveCost(d) {
  csSel = stepIndex(csSel, csItems().length, d)
  csFollow = true
  renderCosts(true)
}
export function enterCost() {
  const x = csItems()[csSel]
  if (!x) return
  if (!csDrill) {
    csDrill = x.key
    csSel = 0
    csPage = 0
    return renderCosts(true)
  }
  openSession(x, { opening: (rt) => `Opening in ${rt}…`, failed: 'That session is not listed (done, archived or gone)' })
}
export function leaveCost() {
  if (!csDrill) return setView('queue')
  const i = csGroups().findIndex((p) => p.key === csDrill)
  csDrill = ''
  csSel = Math.max(0, i)
  csPage = 0
  csFollow = true
  renderCosts(true)
}
$('#csSum').addEventListener('click', (e) => {
  const b = e.target.closest('.cs-bk')
  if (!b) return
  csDrill = b.dataset.k
  csSel = 0
  csPage = 0
  renderCosts(true)
})
/** Classify a session from the Costs view: it moves to its new row (or the unmanaged chip) on the refetch. */
async function classifyCost(id, role, parent = '') {
  const x = csItems().find((s) => s.sessionId === id)
  const { ok, data } = await post('/api/classify', { sessionId: id, role, ...(parent ? { parent } : {}) })
  toast(ok ? `“${x?.name || 'Session'}” is now ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}${parent ? ` of ${csGroups().find((g) => g.managerId === parent)?.name || 'that manager'}` : ''}` : data.error || 'Classify failed')
  loadTree()
  loadCosts(true)
  loadMgrCosts()
}
export function classifyCostSel(role) {
  const x = csDrill ? csItems()[csSel] : null
  if (!x) return toast('Open a row first (Enter), then select a session to classify')
  classifyCost(x.sessionId, role)
}
/** `r` on a session in a drill-down: the name becomes a box; Enter saves, Esc cancels, empty restores the app's own title. */
export function startCostRename() {
  const x = csDrill ? csItems()[csSel] : null
  if (!x) return toast('Open a row first (Enter), then select a session to rename')
  S.renaming = x.sessionId
  csSig = ''
  renderCosts(true)
  const box = $('#renIn')
  box?.focus()
  box?.select()
}
export async function commitCostRename() {
  const id = S.renaming
  const x = csItems().find((s) => s.sessionId === id)
  const val = $('#renIn')?.value
  S.renaming = null
  if (val === undefined) return renderCosts(true)
  const { ok, data } = await post('/api/rename', { sessionId: id, name: val })
  toast(ok ? (val.trim() ? `Renamed to “${val.trim()}”` : 'Name restored to the app title') : data.error || `Could not rename “${x?.name || 'session'}”`)
  loadTree()
  loadCosts(true)
}
$('#csList').addEventListener('change', (e) => {
  const sel2 = e.target.closest('.cs-pick')
  const row = e.target.closest('.cs-row')
  if (sel2 && row && sel2.value) classifyCost(row.dataset.id, 'worker', sel2.value)
})
$('#csList').addEventListener('click', (e) => {
  if (e.target.closest('.cs-rn')) return
  const rn = e.target.closest('[data-rename]')
  if (rn) { csSel = Number(rn.closest('.cs-row').dataset.i) || 0; return startCostRename() }
  const b = e.target.closest('[data-role]')
  if (b) return classifyCost(b.closest('.cs-row').dataset.id, b.dataset.role)
  if (e.target.closest('.cs-act')) return // the picker is not a click on the row
  const row = e.target.closest('.cs-row')
  if (!row) return
  csSel = Number(row.dataset.i) || 0
  enterCost()
})
