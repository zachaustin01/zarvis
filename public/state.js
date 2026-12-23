// The one mutable state object, what can be read from it, and the dispatcher views register with.
import { load, $, painted } from './dom.js'
import { needsYou, canBeOverdue } from './fx.js'
import { parseLanes, lanesActive, splitLanes } from './lanes.js'
import { parseProjects, resolveRole, resolveHarness, chipProjects, resolveProjects, filterRows, filterTreeByProject } from './projects.js'

export const OVERDUE_MS = 5 * 60 * 1000
/** A row whose wait fuses and turns red once overdue: it needs you and is allowed to be overdue. */
export const escalates = (r) => needsYou(r) && canBeOverdue(r)

/**
 * The dispatcher: each view registers how it is entered and drawn, and the shared chrome (project bar, pager,
 * palette) registers its painters, so no view has to import another.
 */
export const views = {} // name -> { enter, draw?, flip?, pager? }
export const hooks = {} // bar, paginate, palette
export const S = {
  queue: [],
  mgrCosts: new Map(), // manager session id -> { cost, own, workerCost, workers } over 7 days, for the cards' cost chip (costChip)
  view: 'queue', // 'queue' | 'tree' | 'parked' | 'schedule' | 'costs'
  tree: { interface: [], managers: [], orphans: [], unclassified: [] },
  rawTree: null, // the server's tree, done sessions included
  nodes: [], // the tree flattened in display order, for j/k
  parkedList: [], // parked sessions, newest first: the Parked view
  sel: null, // sessionId of the selected row
  renaming: null, // sessionId being renamed
  filter: '', // tree search; a non-empty one also shows done sessions
  seen: new Set(),
  first: true,
  fresh: new Set(),
  projects: parseProjects(load('project')), // project filter: the projects shown; [] = all projects (persisted)
  showParked: load('showParked') === '1', // Roles page: parked sessions hidden by default (the Parked view, p, lists them); persisted
  showDone: load('showDone') === '1', // Roles page: done sessions hidden by default; D shows those active in the last week; persisted
  hiddenDoneN: 0, // recent done sessions the Roles page is hiding right now
  hiddenParkedN: 0, // how many the Roles page is hiding right now
  claims: [], // checkout claims from the server, newest write first
  resources: [], // resource locks (npm run resource): holder and live queue per key, newest activity first
  roleFilter: resolveRole(load('role')), // queue role filter: '' | 'manager' | 'worker' (persisted)
  harnessFilter: resolveHarness(load('harness')), // queue harness filter: '' | 'claude' | 'antigravity' (persisted)
  hideSubagents: load('hideSubagents') === '1', // queue sub-agent filter: hide Antigravity swarm/subagent sessions (persisted)
  lanesOn: parseLanes(load('lanes')), // queue layout: three lanes (needs you / working / idle) instead of the single list (persisted; l toggles)
  laneScroll: load('laneScroll') === '1', // feature flag, off by default: each lane scrolls instead of turning pages (persisted)
  agyKeystrokes: load('antigravityKeystrokes') === '1',
  hookStatus: '',
  // Project rail: a ring gauge per project (blocked / working / idle / parked), click to filter. Wide windows only (CSS).
  // When they do not all fit, the projects in the filter always keep their gauge, so each one shows lit.
  railOpen: load('rail') !== '0',
  // ---- Schedule: upcoming runs of scheduled jobs (npm run schedule). The server computes the run times; the track is
  // built once from a base time and slid with one CSS variable set from the clock, so only a transform ever animates. ----
  schedList: [], // every job (light: no runs), refreshed every 30s in any view: the palette and the cards' clock chips
}

export const ICON = { interface: '◆', manager: '▣', worker: '●', unclassified: '?' }
export const STATE_LABEL = { blocked: 'needs you', waiting_on_child: 'waiting on worker', working: 'working', idle: 'idle', unknown: 'no signal' }
// Project filter: one or more projects. A remembered project with no sessions left drops out (none left = All); the
// interface is never filtered out.
export const projectList = () => chipProjects(S.queue, S.rawTree ? flatten(S.rawTree) : [])
export const activeProjects = () => resolveProjects(S.projects, projectList())
/** The filter's one project, or '' when it shows all of them or several. */
export const soleProject = () => { const a = activeProjects(); return a.length === 1 ? a[0] : '' }
export const projectsWord = () => (activeProjects().length > 1 ? 'these projects' : 'this project')
export const visibleQueue = () => filterRows(S.queue, activeProjects(), S.roleFilter, S.hideSubagents, S.harnessFilter)
export const viewTree = () => filterTreeByProject(filterTree(S.rawTree, S.filter), activeProjects())
/**
 * Whether the queue is drawn as three lanes right now: chosen with `l`, and the window has room for them beside the
 * rail and the interface panel. A narrow window falls back to the single list.
 */
export const useLanes = () =>
  lanesActive({
    on: S.lanesOn,
    view: S.view,
    width: innerWidth,
    rail: S.railOpen && innerWidth >= 1100 ? 176 : 0,
    side: visibleQueue().some((r) => r.role === 'interface') ? 320 : 0,
  })
/** The queue in j/k order: interface sessions first, then the list (or lane by lane, left to right). */
const ifaceFirst = () => {
  const q = visibleQueue()
  const rest = q.filter((r) => r.role !== 'interface')
  return [...q.filter((r) => r.role === 'interface'), ...(useLanes() ? splitLanes(rest, sectionOf).flat() : rest)]
}
// The Roles view's checkout cards are selectable like session rows (id `ck:<claim id>`); Enter opens the holder.
function claimProject(root) {
  const s = String(root || '').replace(/[\\/]+$/, '')
  const cl = s.replace(/[\\/]\.claude[\\/]worktrees[\\/].*$/, '')
  const sib = /^(.*[\\/])?([^\\/]+)-worktrees(?:[\\/].*)?$/.exec(cl)
  return (sib ? sib[2] : cl.split(/[\\/]/).pop()) || ''
}
export function visibleClaims() {
  const cur = activeProjects()
  if (!cur.length) return S.claims
  const byId = new Map(allNodes().map((n) => [n.sessionId, n.project]))
  return S.claims.filter((c) => cur.includes(byId.has(c.holder.sessionId) ? byId.get(c.holder.sessionId) : claimProject(c.root)))
}
/** Resource locks for the project filter: kept when the holder or anyone waiting is in a shown project. */
export function visibleResources() {
  const cur = activeProjects()
  if (!cur.length) return S.resources
  const byId = new Map(allNodes().map((n) => [n.sessionId, n.project]))
  // A declared resource nobody holds or waits for belongs to no project: always shown.
  return S.resources.filter((r) => (!r.holder && !r.queue.length) || [r.holder, ...r.queue].some((e) => e && cur.includes(byId.get(e.sessionId))))
}
export const ckItems = () => visibleClaims().map((c) => ({ sessionId: `ck:${c.id}`, ck: c, name: c.holder.name, role: 'checkout' }))
/** The rows j/k and the session keys act on. Schedule and Costs have their own selections, so they hold none. */
export const items = () => (S.view === 'tree' ? [...S.nodes, ...ckItems()] : S.view === 'parked' ? S.parkedList : S.view === 'queue' ? ifaceFirst() : [])
/** The selected session row; undefined on a checkout card, so park / done / rename / classify never act on one. */
export const selRow = () => items().find((x) => x.sessionId === S.sel && !x.ck)
/** A search matches name, title, project, park reason and handoff note, done sessions included; no search keeps all (applyTree hides done ones). */
function filterTree(t, q) {
  q = q.trim().toLowerCase()
  const hit = (n) => (q ? `${n.name} ${n.title} ${n.project} ${n.branch} ${n.parked?.reason || ''} ${n.parked?.handoffNote || ''} ${n.parked?.parkedByName || ''}`.toLowerCase().includes(q) : true)
  const keep = (n) => hit(n) || (n.children || []).some(hit)
  return {
    interface: t.interface.filter(hit),
    managers: t.managers.filter(keep).map((m) => ({ ...m, children: m.children.filter((c) => hit(c) || hit(m)) })),
    orphans: t.orphans.filter(hit),
    unclassified: t.unclassified.filter(hit),
    archived: (t.archived || []).filter(hit), // parked sessions the app archived: only the Parked view lists them
  }
}
export const flatten = (t) => [...t.interface, ...t.managers.flatMap((m) => [m, ...m.children]), ...t.orphans, ...t.unclassified]
/** Every session in the server's tree, done and archived ones included. */
export const allNodes = () => (S.rawTree ? [...flatten(S.rawTree), ...(S.rawTree.archived || [])] : [])
export const SECTION = { working: 'Working', idle: 'Idle', ready_for_review: 'Ready for review', blocked: 'Needs you', parked_blocked: 'Blocked, parked', waiting_on_child: 'Waiting on a worker', unknown: 'No signal' }
// Parked-but-blocked sessions are still shown, but apart from "Needs you" so that section and the badge agree.
// "Ready for review" is decided on the server (lib/review.mjs, `readyForReview`): a finished worker, or another session
// idle with a report or a PR ready to merge. No overdue fuse. An acknowledged one sits as Idle, whatever keeps it busy.
export const sectionOf = (r) => (r.state === 'blocked' && r.parked ? 'parked_blocked' : r.readyForReview ? 'ready_for_review' : r.acknowledged ? 'idle' : r.state)
export const SECTION_RANK = { blocked: 0, parked_blocked: 1, waiting_on_child: 2, ready_for_review: 3, working: 4, idle: 5, unknown: 6 }

export function setView(v) {
  S.renaming = null
  $('#renIn')?.remove() // a hidden view's box would be read as the next rename's
  S.view = v
  hooks.newView() // a different list: start at its first page, then follow the selection
  document.querySelectorAll('.pill[data-view]').forEach((p) => p.classList.toggle('on', p.dataset.view === v))
  $('#flt').hidden = v === 'queue' || v === 'schedule' || v === 'costs'
  document.body.classList.toggle('v-schedule', v === 'schedule')
  document.body.classList.toggle('v-costs', v === 'costs')
  $('#sched').hidden = v !== 'schedule'
  $('#costs').hidden = v !== 'costs'
  $('#pager').dataset.key = '' // the other view's pager state is stale
  painted.delete($('#list')) // a new view starts on its first page, so it is redrawn and measured
  views[v].enter()
}

/** Redraw the current view. Schedule and Costs have no draw: they keep their own clock, and a push never touches them. */
export function render() {
  const { draw } = views[S.view]
  if (draw) draw()
  else hooks.bar()
  hooks.paginate()
}
export const ownedJobs = (id) => (id ? S.schedList.filter((j) => j.owner && j.owner.session === id && !j.owner.gone) : [])
/** "11:07" today, "Wed 09:00" otherwise. */
export function clockLabel(t) {
  const d = new Date(t)
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`
}
