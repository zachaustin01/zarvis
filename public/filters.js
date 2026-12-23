// The project, role, harness and visibility filters, with their bar and toggles.
import { renderRail } from './ambient.js'
import { $, save, setHtml, esc, toast } from './dom.js'
import { toggleLaneScroll, resetLanes } from './paging.js'
import { toggleProject, hiddenBlocked, hiddenParked, harnessOf, projectHue, ROLE_FILTERS, HARNESS_FILTERS, toggleHarness, toggleRole, cycleProject, resolveProjects } from './projects.js'
import { activeProjects, soleProject, S, render, hooks, useLanes, projectList, allNodes } from './state.js'

$('#rail').addEventListener('click', (e) => {
  const g = e.target.closest('.rl-g')
  if (!g) return
  if (multiClick(e)) return setProjects(toggleProject(activeProjects(), g.dataset.p))
  setProject(soleProject() === g.dataset.p ? '' : g.dataset.p)
})

export function setRoleFilter(r) {
  S.roleFilter = r
  save('role', r)
  render()
}

export function setHarnessFilter(h) {
  S.harnessFilter = h
  save('harness', h)
  render()
}

export function setHideSubagents(on) {
  S.hideSubagents = on
  save('hideSubagents', on ? '1' : '0')
  render()
}

function setShowDone(on) {
  S.showDone = on
  save('showDone', on ? '1' : '0')
  if (S.rawTree) hooks.applyTree()
  else render()
}

function setShowParked(on) {
  S.showParked = on
  save('showParked', on ? '1' : '0')
  if (S.rawTree) hooks.applyTree()
  else render()
}

/** Set the project filter to these projects ([] = all). */
export function setProjects(list) {
  S.projects = [...list]
  save('project', JSON.stringify(S.projects))
  renderRail()
  if (S.view !== 'queue' && S.rawTree) hooks.applyTree()
  render()
}
/** Filter on one project ('' = all). */
export const setProject = (p) => setProjects(p ? [p] : [])
/** A Shift, Cmd or Ctrl click adds a project to the filter, or takes it out, instead of showing only that one. */
export const multiClick = (e) => e.shiftKey || e.metaKey || e.ctrlKey

/** The project filter bar: All plus one chip per project (needs-you and working counts), shown with 2+ projects. */
function renderBar() {
  document.body.classList.toggle('lanes-on', S.view === 'queue' && useLanes()) // widens the page for the lanes; every view draws the bar first
  const bar = $('#projbar')
  const list = projectList()
  const cur = activeProjects()
  if (S.view === 'schedule' || S.view === 'costs' || (list.length < 2 && !(S.view === 'queue' && S.queue.length) && S.view !== 'tree')) { bar.hidden = true; return setHtml(bar, '') }
  bar.hidden = false
  const counts = (e) => `${e.blocked ? `<b class="nd">${e.blocked}</b>` : ''}${e.working ? `<b class="rn">${e.working}</b>` : ''}`
  const all = list.reduce((a, e) => ({ blocked: a.blocked + e.blocked, working: a.working + e.working }), { blocked: 0, working: 0 })
  // Each view's own count of what the filter hides: blocked in the queue, parked in the Parked view, none in Roles.
  const hiddenN = S.view === 'queue' ? hiddenBlocked(S.queue, cur, S.roleFilter, S.hideSubagents, S.harnessFilter) : S.view === 'parked' ? hiddenParked(allNodes(), cur) : 0
  const hiddenWhat = S.view === 'parked' ? 'parked' : 'blocked'
  const hiddenWhere = S.view === 'queue' && (S.roleFilter || S.hideSubagents || S.harnessFilter) ? 'outside the filters' : 'in other projects'
  const hiddenSubagentsN = S.view === 'queue' && S.hideSubagents ? S.queue.filter((r) => r.role !== 'interface' && r.spawnedFrom && (!cur.length || cur.includes(r.project)) && (!S.roleFilter || r.role === S.roleFilter) && (!S.harnessFilter || harnessOf(r) === S.harnessFilter)).length : 0
  return setHtml(
    bar,
    `<span class="chip${cur.length ? '' : ' on'}" data-p="">All ${counts(all)}</span>` +
    list.map((e) => `<span class="chip${cur.includes(e.project) ? ' on' : ''}" data-p="${esc(e.project)}" style="--ph:${projectHue(e.project)}" title="Click: only ${esc(e.project)} · Shift or ⌘-click: add it to the filter or take it out">${esc(e.project)} ${counts(e)}</span>`).join('') +
    (hiddenN ? `<span class="chip hid" data-p="" title="Show all projects">${hiddenN} ${hiddenWhat} ${hiddenWhere}</span>` : '') +
    (S.view === 'queue' ? ROLE_FILTERS.map((r) => `<span class="chip rl${S.roleFilter === r ? ' on' : ''}" data-r="${r}">${r}s <kbd>${r[0]}</kbd></span>`).join('') : '') +
    (S.view === 'queue' ? HARNESS_FILTERS.map((h) => `<span class="chip hr${S.harnessFilter === h ? ' on' : ''}" data-h="${h}" title="h cycles harness">${h}</span>`).join('') : '') +
    (S.view === 'queue' ? `<span class="chip sa${S.hideSubagents ? ' on' : ''}" data-sa="1" title="v toggles">hide sub-agents${hiddenSubagentsN ? ` (${hiddenSubagentsN})` : ''} <kbd>v</kbd></span>` : '') +
    (S.view === 'queue' ? `<span class="chip ln${S.lanesOn ? ' on' : ''}" data-ln="1" title="l switches between three lanes and the single list${S.lanesOn && !useLanes() ? ' · the window is too narrow for lanes, so the list shows' : ''}">lanes${S.lanesOn && !useLanes() ? ' (too narrow)' : ''} <kbd>l</kbd></span>` : '') +
    (S.view === 'queue' && useLanes() ? `<span class="chip ls${S.laneScroll ? ' on' : ''}" data-ls="1" title="Each lane scrolls instead of turning pages">scroll</span>` : '') +
    (S.view === 'tree' ? `<span class="chip pv${S.showParked ? ' on' : ''}" data-v="parked" title="v toggles">parked ${S.showParked ? 'shown' : S.filter.trim() ? 'shown (searching)' : `hidden${S.hiddenParkedN ? ` (${S.hiddenParkedN})` : ''}`} <kbd>v</kbd></span>` : '') +
    (S.view === 'tree' ? `<span class="chip dv${S.showDone ? ' on' : ''}" data-dv="1" title="D toggles · shows sessions marked done and active in the last 7 days; / searches older ones">done ${S.showDone ? (S.filter.trim() ? 'shown (searching)' : 'shown · last 7d') : S.filter.trim() ? 'shown (searching)' : `hidden${S.hiddenDoneN ? ` (${S.hiddenDoneN})` : ''}`} <kbd>D</kbd></span>` : '') +
    '<span class="ap g">g pick project · ⇧-click adds · G all</span>',
  )
}
hooks.bar = renderBar
$('#projbar').addEventListener('click', (e) => {
  const c = e.target.closest('.chip')
  if (c && c.dataset.v) setShowParked(!S.showParked)
  else if (c && c.dataset.dv) setShowDone(!S.showDone)
  else if (c && c.dataset.ln) toggleLanesKey()
  else if (c && c.dataset.ls) toggleLaneScroll()
  else if (c && c.dataset.sa) setHideSubagents(!S.hideSubagents)
  else if (c && c.dataset.h) setHarnessFilter(toggleHarness(S.harnessFilter, c.dataset.h))
  else if (c && c.dataset.r) setRoleFilter(toggleRole(S.roleFilter, c.dataset.r))
  else if (c) {
    if (c.classList.contains('hid')) { if (S.roleFilter) setRoleFilter(''); if (S.harnessFilter) setHarnessFilter(''); if (S.hideSubagents) setHideSubagents(false) }
    if (c.dataset.p && multiClick(e)) setProjects(toggleProject(activeProjects(), c.dataset.p))
    else setProject(c.dataset.p)
  }
})

export function toggleDoneShown() {
  if (S.view !== 'tree') return toast('D shows or hides done sessions on the Roles page (t)')
  setShowDone(!S.showDone)
  toast(S.showDone ? 'Roles: done sessions from the last 7 days shown · d brings one back' : 'Roles: done sessions hidden · / searches them')
}

export function toggleParkedShown() {
  if (S.view !== 'tree') return toast('v shows or hides parked sessions on the Roles page (t)')
  setShowParked(!S.showParked)
  toast(S.showParked ? 'Roles: parked sessions shown' : 'Roles: parked sessions hidden · p lists them')
}

/** `m` / `w` (or their palette entries): the queue role filter; the same key clears it. */
export function toggleRoleKey(k) {
  if (S.view !== 'queue') return toast('The role filter applies to the queue (h)')
  const next = toggleRole(S.roleFilter, k === 'm' ? 'manager' : 'worker')
  setRoleFilter(next)
  toast(next ? `Showing ${next}s only · ${k} again clears` : 'Role filter off')
}

/** `h` (or its palette entry): cycle the queue harness filter (All -> Claude -> Antigravity -> All). */
export function cycleHarnessKey() {
  if (S.view !== 'queue') return toast('The harness filter applies to the queue (1 / q)')
  const order = ['', ...HARNESS_FILTERS]
  const next = order[(order.indexOf(S.harnessFilter) + 1) % order.length]
  setHarnessFilter(next)
  toast(next ? `Showing ${next === 'antigravity' ? 'Antigravity' : 'Claude Code'} only · h cycles` : 'Harness filter off')
}

export function toggleHarnessChoice(h) {
  if (S.view !== 'queue') return toast('The harness filter applies to the queue (1 / q)')
  const next = toggleHarness(S.harnessFilter, h)
  setHarnessFilter(next)
  toast(next ? `Showing ${next === 'antigravity' ? 'Antigravity' : 'Claude Code'} only` : 'Harness filter off')
}

/** `v` in Queue (or `f s` / `toggle-subagents`): show or hide sub-agents (Antigravity swarm/subagent sessions). */
export function toggleSubagentsHidden() {
  if (S.view !== 'queue') return toast('The sub-agents filter applies to the queue (1 / q)')
  setHideSubagents(!S.hideSubagents)
  toast(S.hideSubagents ? 'Queue: sub-agents hidden · v again shows them' : 'Queue: sub-agents shown')
}

/** `l` (or the lanes chip / `queue-lanes`): the queue as three lanes or as the single list; remembered. */
function setLanes(on) {
  S.lanesOn = on
  save('lanes', on ? '1' : '0')
  resetLanes()
  render()
}
export function toggleLanesKey() {
  if (S.view !== 'queue') return toast('Lanes apply to the queue (1 / q)')
  setLanes(!S.lanesOn)
  toast(!S.lanesOn ? 'Queue: single list · l for lanes' : useLanes() ? 'Queue: three lanes · l for the single list' : 'Queue: lanes on, but the window is too narrow · widen it, or l for the list')
}

/** `0` / `f x`: clear all active queue filters. */
export function clearQueueFilters() {
  if (S.view !== 'queue') return toast('Queue filters apply to the queue (1 / q)')
  if (!S.projects.length && !S.roleFilter && !S.harnessFilter && !S.hideSubagents) return toast('No active queue filters')
  if (S.projects.length) setProject('')
  if (S.roleFilter) setRoleFilter('')
  if (S.harnessFilter) setHarnessFilter('')
  if (S.hideSubagents) setHideSubagents(false)
  toast('Queue filters cleared')
}

export const stepProject = (d) => setProject(cycleProject(projectList().map((p) => p.project), activeProjects(), d))
// g: the project picker (the palette in # mode, All first). G: All, or straight back to the projects you left.
let lastProjects = []
export function toggleAllProjects() {
  const cur = activeProjects()
  if (cur.length) { lastProjects = cur; return setProject('') }
  const back = resolveProjects(lastProjects, projectList())
  if (back.length) return setProjects(back)
  toast('Showing all projects · g picks one')
}
