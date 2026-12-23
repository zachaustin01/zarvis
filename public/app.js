'use strict'
import { paginate, clampPage, pageOfIndex, pageFlags, flagElsewhere, wheelFlip, wheelGesture, pageLabel, fitCount, windowAround, ctxGauge, clockText, pushSample, sparkPoints, ifaceRing, loopDelay, IFACE_C, dialDash, waitDial, hookDial, projectGauges, railGauges, reactorCounts, reactorArcs, reactorState, reactorText, TICKER_MAX, TICKER_SLIDE_MS, TICKER_LIST_MAX, fuseVars, glowState, isOverdue, canBeOverdue, attention, tabTitle, faviconState, snapshot, diffEvents, mergeTicker, evTime, evClock, evParts, evImportant, groupByDay, evKindClass, safeUrl, safeDecode } from './fx.js'
import { buildCommands, search as paletteSearch, keepHighlight, stepHighlight } from './palette.js'
import { ZOOMS, DEFAULT_ZOOM, zoomOf, stepZoom, trackGeom, posPct, slidePct, slideClock, cullTicks, minGap, nextAfter, countdown, isSoon, axisMarks, lanesPerPage, lanePage, NOW_PCT } from './schedule.js'
import { RANGES as COST_RANGES, DEFAULT_RANGE, rangeOf, stepRange, usd, tok, mixSegments, dayBars, dayLabel, share, stepIndex, modelLabel, PROVIDERS as COST_PROVIDERS, DEFAULT_PROVIDER, providerOfChoice, pricingAttribution } from './costs.js'
import { nextView, hideParked, hideDone, ROLE_FILTERS, toggleRole, resolveRole, HARNESS_FILTERS, toggleHarness, resolveHarness, harnessOf, chipProjects, resolveProjects, toggleProject, parseProjects, hiddenParked, ago, filterRows, hiddenBlocked, filterTreeByProject, cycleProject, projectHue } from './projects.js'
import { LANES, splitLanes, parseLanes, lanesActive, laneSlices, followLanes, turnLane, laneElsewhere, hopLane, shownRange } from './lanes.js'
const $ = (s) => document.querySelector(s)
const OVERDUE_MS = 5 * 60 * 1000
let queue = []
let mgrCosts = new Map() // manager session id -> { cost, own, workerCost, workers } over 7 days, for the cards' cost chip (costChip)
let view = 'queue' // 'queue' | 'tree' | 'parked' | 'schedule' | 'costs'
let tree = { interface: [], managers: [], orphans: [], unclassified: [] }
let rawTree = null // the server's tree, done sessions included
let nodes = [] // the tree flattened in display order, for j/k
let parkedList = [] // parked sessions, newest first: the Parked view
let palette = null // the command palette while open: { q, key, idx, sig, back }
let pick = null // the attach picker: { mgr, rows, checked, idx } for a manager, or { target, rows, idx } to choose a manager for one session
let awaitingNew = false // after `n`: the next key picks the new session's role
let awaitingNewRuntime = false // after `n` + role: the next key picks the runtime (a antigravity · c/space claude)
let pendingNewRole = ''
let awaitingHandoff = null // after `H` / `R` / Cue: { mode, sessionId, name, cueName } awaiting runtime (a / c)
let awaitingRole = false // after `c`: the next key picks the role
let awaitingFilter = false // after `f`: the next key picks a queue filter (c claude · a antigravity · m/w role · s sub-agents · x clear)
let sel = null // sessionId of the selected row
let renaming = null // sessionId being renamed
let parking = null // the park modal: { sessionId, name } while open
let undo = null // reverses the last park / unpark / done / acknowledge: { label, run }
let filter = '' // tree search; a non-empty one also shows done sessions
let seen = new Set()
let first = true
let fresh = new Set()
let projects = [] // project filter: the projects shown; [] = all projects (persisted)
let showParked = false // Roles page: parked sessions hidden by default (the Parked view, p, lists them); persisted
let showDone = false // Roles page: done sessions hidden by default; D shows those active in the last week; persisted
let hiddenDoneN = 0 // recent done sessions the Roles page is hiding right now
let hiddenParkedN = 0 // how many the Roles page is hiding right now
let claims = [] // checkout claims from the server, newest write first
let resources = [] // resource locks (npm run resource): holder and live queue per key, newest activity first
let roleFilter = '' // queue role filter: '' | 'manager' | 'worker' (persisted)
let harnessFilter = '' // queue harness filter: '' | 'claude' | 'antigravity' (persisted)
let hideSubagents = false // queue sub-agent filter: hide Antigravity swarm/subagent sessions (persisted)
let lanesOn = false // queue layout: three lanes (needs you / working / idle) instead of the single list (persisted; l toggles)
try { projects = parseProjects(localStorage.getItem('zarvis.project')) } catch { /* storage blocked */ }
try { showParked = localStorage.getItem('zarvis.showParked') === '1' } catch { /* storage blocked */ }
try { showDone = localStorage.getItem('zarvis.showDone') === '1' } catch { /* storage blocked */ }
try { roleFilter = resolveRole(localStorage.getItem('zarvis.role')) } catch { /* storage blocked */ }
try { harnessFilter = resolveHarness(localStorage.getItem('zarvis.harness')) } catch { /* storage blocked */ }
try { hideSubagents = localStorage.getItem('zarvis.hideSubagents') === '1' } catch { /* storage blocked */ }
try { lanesOn = parseLanes(localStorage.getItem('zarvis.lanes')) } catch { /* storage blocked */ }
let laneScroll = false // feature flag, off by default: each lane scrolls instead of turning pages (persisted)
try { laneScroll = localStorage.getItem('zarvis.laneScroll') === '1' } catch { /* storage blocked */ }
let agyKeystrokes = false
try { agyKeystrokes = localStorage.getItem('zarvis.antigravityKeystrokes') === '1' } catch { /* storage blocked */ }

const ICON = { interface: '◆', manager: '▣', worker: '●', unclassified: '?' }
const STATE_LABEL = { blocked: 'needs you', waiting_on_child: 'waiting on worker', working: 'working', idle: 'idle', unknown: 'no signal' }
// Project filter: one or more projects. A remembered project with no sessions left drops out (none left = All); the
// interface is never filtered out.
const projectList = () => chipProjects(queue, rawTree ? flatten(rawTree) : [])
const activeProjects = () => resolveProjects(projects, projectList())
/** The filter's one project, or '' when it shows all of them or several. */
const soleProject = () => { const a = activeProjects(); return a.length === 1 ? a[0] : '' }
const projectsWord = () => (activeProjects().length > 1 ? 'these projects' : 'this project')
const visibleQueue = () => filterRows(queue, activeProjects(), roleFilter, hideSubagents, harnessFilter)
const viewTree = () => filterTreeByProject(filterTree(rawTree, filter), activeProjects())
/**
 * Whether the queue is drawn as three lanes right now: chosen with `l`, and the window has room for them beside the
 * rail and the interface panel. A narrow window falls back to the single list.
 */
const useLanes = () =>
  lanesActive({
    on: lanesOn,
    view,
    width: innerWidth,
    rail: railOpen && innerWidth >= 1100 ? 176 : 0,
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
function visibleClaims() {
  const cur = activeProjects()
  if (!cur.length) return claims
  const byId = new Map((rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])] : []).map((n) => [n.sessionId, n.project]))
  return claims.filter((c) => cur.includes(byId.has(c.holder.sessionId) ? byId.get(c.holder.sessionId) : claimProject(c.root)))
}
/** Resource locks for the project filter: kept when the holder or anyone waiting is in a shown project. */
function visibleResources() {
  const cur = activeProjects()
  if (!cur.length) return resources
  const byId = new Map((rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])] : []).map((n) => [n.sessionId, n.project]))
  // A declared resource nobody holds or waits for belongs to no project: always shown.
  return resources.filter((r) => (!r.holder && !r.queue.length) || [r.holder, ...r.queue].some((e) => e && cur.includes(byId.get(e.sessionId))))
}
const ckItems = () => visibleClaims().map((c) => ({ sessionId: `ck:${c.id}`, ck: c, name: c.holder.name, role: 'checkout' }))
/** The rows j/k and the session keys act on. Schedule and Costs have their own selections, so they hold none. */
const items = () => (view === 'tree' ? [...nodes, ...ckItems()] : view === 'parked' ? parkedList : view === 'queue' ? ifaceFirst() : [])
/** The selected session row; undefined on a checkout card, so park / done / rename / classify never act on one. */
const selRow = () => items().find((x) => x.sessionId === sel && !x.ck)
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
const flatten = (t) => [...t.interface, ...t.managers.flatMap((m) => [m, ...m.children]), ...t.orphans, ...t.unclassified]

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's'
  return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'
}

// Managers stay in the main checkout and write no code, so their branch/worktree is never shown.
const showsWhere = (r) => r.role !== 'manager'

/**
 * The shortest trailing path of each root that tells it apart from the others, e.g.
 * `sewer-nfl-4`, `wt-dataversions/sewer-nfl-4`, `sewer-nfl-4-dataversions`.
 */
function distinctTails(roots) {
  const parts = roots.map((r) => String(r).split('/').filter(Boolean))
  return parts.map((p, i) => {
    for (let n = 1; n <= p.length; n++) {
      const tail = p.slice(-n).join('/')
      if (parts.every((q, j) => j === i || q.slice(-n).join('/') !== tail)) return tail
    }
    return p.join('/')
  })
}

/**
 * `⛓ LABEL` on the session that holds a checkout; `⛓ LABEL ⇄` on one sharing it. Dim when the claim is stale.
 * When one session has several claims with the same label (one branch checked out in several folders),
 * each chip also names its folder, so they don't read as duplicates.
 */
/** `🔒 key` on the session holding a resource, `⏳ key #2` on one waiting for it. */
function resourceTag(r) {
  const out = []
  for (const x of resources) {
    if (x.holder?.sessionId === r.sessionId) {
      const st = x.holder.status === 'granted' ? ' · granted, check pending' : ''
      out.push(`<span class="rsl${x.holder.live ? '' : ' off'}" title="${esc(`holds resource ${x.key}${st}${x.queue.length ? ` · ${x.queue.length} waiting` : ''}`)}">🔒 ${esc(x.key)}${x.queue.length ? ' +' + x.queue.length : ''}</span>`)
    }
    const q = x.queue.find((e) => e.sessionId === r.sessionId)
    if (q) out.push(`<span class="rsl wq" title="${esc(`waiting for resource ${x.key} · position ${q.position}${x.holder ? ` behind ${x.holder.name}` : ''}`)}">⏳ ${esc(x.key)} #${q.position}</span>`)
  }
  return out.join('')
}

function claimTag(r) {
  const held = claims.filter((c) => c.holder.sessionId === r.sessionId)
  const shared = claims.filter((c) => c.shared.some((s) => s.sessionId === r.sessionId))
  const all = [...held.map((c) => [c, false]), ...shared.map((c) => [c, true])]
  const byLabel = new Map()
  for (const [c] of all) byLabel.set(c.label, [...(byLabel.get(c.label) || []), c.root])
  const tails = new Map()
  for (const roots of byLabel.values()) {
    if (roots.length < 2) continue
    distinctTails(roots).forEach((t, i) => tails.set(roots[i], t))
  }
  return all
    .map(([c, sh]) => {
      const where = tails.has(c.root) ? `<span class="clm-where">${esc(tails.get(c.root))} · </span>` : ''
      const title = sh ? `shares ${c.root} with ${c.holder.name}` : `holds ${c.root}${c.shared.length ? ` · shared with ${c.shared.map((s) => s.name).join(', ')}` : ''}${c.gone ? ' · folder no longer exists' : c.live ? '' : ' · stale'}`
      return `<span class="clm${sh ? ' sh' : ''}${c.live ? '' : ' off'}${c.gone ? ' gone' : ''}" title="${esc(title)}">⛓ ${where}${esc(c.label)}${sh ? ' ⇄' : c.shared.length ? ' +' + c.shared.length : ''}</span>`
    })
    .join('')
}

/** Compact git workspace status chips (conflict/rebasing, N dirty, ↑N / no upstream, clean). */
function gitChips(g, { showClean = false } = {}) {
  if (!g) return ''
  const chips = []
  if (g.op === 'rebase') chips.push('<span class="gs gs-op" title="Rebase in progress">rebasing</span>')
  else if (g.op === 'merge') chips.push('<span class="gs gs-op" title="Merge in progress">merging</span>')
  else if (g.op === 'cherry-pick') chips.push('<span class="gs gs-op" title="Cherry-pick in progress">cherry-picking</span>')
  if (g.conflicted > 0) {
    chips.push(`<span class="gs gs-cf" title="${esc(`${g.conflicted} conflicted file${g.conflicted === 1 ? '' : 's'}`)}">${g.conflicted > 1 ? `${g.conflicted} ` : ''}conflict</span>`)
  }
  const dirtyCount = (g.staged || 0) + (g.unstaged || 0) + (g.untracked || 0)
  if (dirtyCount > 0) {
    const parts = [
      g.staged ? `${g.staged} staged` : '',
      g.unstaged ? `${g.unstaged} unstaged` : '',
      g.untracked ? `${g.untracked} untracked` : '',
    ].filter(Boolean)
    chips.push(`<span class="gs gs-dt" title="${esc(parts.join(', '))}">${dirtyCount} dirty</span>`)
  }
  if (g.ahead > 0) {
    chips.push(`<span class="gs gs-up" title="${esc(`${g.ahead} commit${g.ahead === 1 ? '' : 's'} ahead of ${g.upstream || 'upstream'}${g.behind ? `, ${g.behind} behind` : ''}`)}">↑${g.ahead}</span>`)
  } else if (!g.upstream && g.branch && !g.branch.startsWith('detached@')) {
    chips.push('<span class="gs gs-nu" title="No upstream tracking branch configured">no upstream</span>')
  }
  if (!chips.length && showClean) chips.push('<span class="gs gs-cl" title="Working tree clean">clean</span>')
  return chips.join('')
}

/** The Roles view's Checkouts section: every claimed checkout, who holds it, who shares it, windowed around selection. */
function claimsSection() {
  const list = visibleClaims()
  if (!list.length) return ''
  const home = (p) => p.replace(/^\/(Users|home)\/[^/]+/, '~')
  const selIdx = Math.max(0, list.findIndex((c) => `ck:${c.id}` === sel))
  const cap = fitCount(Math.max(160, innerHeight - 210), 58)
  const [c0, c1] = windowAround(selIdx, list.length, cap)
  const slice = list.slice(c0, c1)
  const title = list.length > slice.length ? `Checkouts · ${c0 + 1}–${c1}/${list.length}` : 'Checkouts'
  return (
    heading(title) +
    slice
      .map((c) => {
        const isSel = `ck:${c.id}` === sel
        const pathInfo = `${home(c.root)}${c.branch && c.branch !== c.label ? ` · ${c.branch}` : ''}`
        return (
          `<div class="q tr ck${c.live ? '' : ' off'}${c.holder.link ? '' : ' nolink'}${isSel ? ' sel' : ''}" data-id="ck:${esc(c.id)}" title="${esc(pathInfo)}">` +
          `<div class="r1"><span class="clm${c.live ? '' : ' off'}" title="${esc(c.label)}">⛓ ${esc(c.label)}</span>` +
          `${c.shared.length ? `<span class="ap">+${c.shared.length}</span>` : ''}` +
          `${gitChips(c.git, { showClean: true })}` +
          `<span class="wt">${c.gone ? 'folder gone' : c.live ? 'live' : c.stale ? 'stale' : 'dead'} · ${esc(ago(c.holder.lastWrite))}</span></div>` +
          `<div class="ck-nm nm" title="${esc(c.holder.name)}">${esc(c.holder.name)}</div>` +
          (isSel ? `<div class="prompt mono">${esc(pathInfo)}</div><span class="go">ENTER ↵ SESSION</span>` : '') +
          `</div>`
        )
      })
      .join('')
  )
}

function crumbs(r) {
  return crumbBase(r) + claimTag(r) + resourceTag(r)
}

/** The Roles view's Resources section: each held or queued resource key, its holder and the queue in order. */
function resourcesSection(reserve = 260) {
  const list = visibleResources()
  if (!list.length) return ''
  const cap = fitCount(Math.max(120, innerHeight - reserve), 64)
  const slice = list.slice(0, cap)
  return (
    heading(list.length > slice.length ? `Resources · ${slice.length}/${list.length}` : 'Resources') +
    slice
      .map((x) => {
        const h = x.holder
        const idle = !h && !x.queue.length // declared in resources.json, nobody holds or waits for it
        const state = !h ? 'free' : x.free ? 'holder gone' : h.status === 'granted' ? 'granted' : 'held'
        const who = h ? h.name : idle ? 'unowned' : 'nobody'
        const q = x.queue.map((e) => `${e.position}. ${e.name}`).join(' · ')
        const chk = x.lastCheck && !x.lastCheck.ok ? `last ${x.lastCheck.action} check failed: ${x.lastCheck.message}` : ''
        return (
          `<div class="rs${idle ? ' idle' : h && h.live ? '' : ' off'}" title="${esc([`resource ${x.key}`, x.note, h ? `holder: ${h.name}${h.status === 'granted' ? ' (granted, check pending)' : ''}` : idle ? `free: npm run resource -- request ${x.key} --by <session>` : '', q ? `queue: ${q}` : '', chk].filter(Boolean).join('\n'))}">` +
          `<div class="r1"><span class="rsl${idle ? ' fr' : h && h.live ? '' : ' off'}">${idle ? '🔓' : '🔒'} ${esc(x.key)}</span>` +
          `${x.queue.length ? `<span class="ap">${x.queue.length} waiting</span>` : ''}` +
          `<span class="wt">${esc(state)}${h ? ` · ${esc(ago(h.since))}` : ''}</span></div>` +
          `<div class="ck-nm nm">${esc(who)}</div>` +
          (x.note ? `<div class="rs-q">${esc(x.note)}</div>` : '') +
          (q ? `<div class="rs-q mono">⏳ ${esc(q)}</div>` : '') +
          (chk ? `<div class="rs-q mono rs-bad">${esc(chk)}</div>` : '') +
          `</div>`
        )
      })
      .join('')
  )
}

function crumbBase(r) {
  const parts = [r.project ? `<span class="pj" style="color:hsl(${projectHue(r.project)} 65% 68%)">${esc(r.project)}</span>` : '']
  if (!showsWhere(r)) return parts.join('') || 'manager'
  if (r.initiative) parts.push(esc(r.initiative))
  const where = r.branch || r.worktree
  parts.push(esc(where || 'no branch'))
  return parts.join(' › ')
}

const heading = (text) => `<div class="hd sec">${text}</div>`
const SECTION = { working: 'Working', idle: 'Idle', ready_for_review: 'Ready for review', blocked: 'Needs you', parked_blocked: 'Blocked, parked', waiting_on_child: 'Waiting on a worker', unknown: 'No signal' }
const hasReadyPr = (r) => (Array.isArray(r.pr) ? r.pr : []).some((p) => p.status === 'ready_to_merge')
// Parked-but-blocked sessions are still shown, but apart from "Needs you" so that section and the badge agree.
// "Ready for review" is decided on the server (lib/review.mjs, `readyForReview`): a finished worker, or another session
// idle with a report or a PR ready to merge. No overdue fuse. An acknowledged one sits as Idle, whatever keeps it busy.
const sectionOf = (r) => (r.state === 'blocked' && r.parked ? 'parked_blocked' : r.readyForReview ? 'ready_for_review' : r.acknowledged ? 'idle' : r.state)
const SECTION_RANK = { blocked: 0, parked_blocked: 1, waiting_on_child: 2, ready_for_review: 3, working: 4, idle: 5, unknown: 6 }

function warn(r) {
  return r.warnings?.length ? ` <span class="warn" title="${esc(r.warnings.join('; '))}">▲</span>` : ''
}

/** `↳ Manager` on a worker card, naming the manager it reports to. */
function mgrTag(r) {
  if (r.role !== 'worker' || !r.managerId) return ''
  const name = r.managerName || r.managerId.slice(0, 8)
  return `<span class="mgr" title="reports to ${esc(name)}">↳ ${esc(name)}</span>`
}

/** Hollow dot, reason and wake marker for a parked session; empty for any other. */
function lifeTag(r) {
  if (!r.parked) return ''
  const wake = r.wakeReady ? '<span class="wr">wake ready</span>' : r.parked.wake?.type === 'pr' ? '<span class="ap">wakes on PR/MR</span>' : r.parked.wake?.type === 'date' ? `<span class="ap">wakes ${esc(r.parked.wake.value)}</span>` : ''
  const by = r.parked.parkedByName ? `<span class="ap">by ${esc(r.parked.parkedByName)}</span>` : ''
  return `<span class="pd" title="parked">○</span><span class="ap">${esc(r.parked.reason)}</span>${by}${wake}`
}

/** Origin runtime chip (Claude Code vs Antigravity). */
function runtimeTag(r) {
  const isAgy = r.runtime === 'antigravity' || (!r.desktopSessionId && Boolean(r.transcriptPath?.includes('antigravity') || r.transcript?.includes('antigravity')))
  if (isAgy) {
    return `<span class="rt rt-agy" title="Antigravity session"><svg class="rt-ico" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M8 0L9.8 6.2L16 8L9.8 9.8L8 16L6.2 9.8L0 8L6.2 6.2Z"/></svg>AGY</span>`
  }
  return `<span class="rt rt-claude" title="Claude Code session"><svg class="rt-ico" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M8 2.5a.75.75 0 0 1 .75.75v3.19l2.25-2.25a.75.75 0 1 1 1.06 1.06L9.81 7.5h3.19a.75.75 0 0 1 0 1.5H9.81l2.25 2.25a.75.75 0 1 1-1.06 1.06L8.75 10.06v3.19a.75.75 0 0 1-1.5 0v-3.19l-2.25 2.25a.75.75 0 0 1-1.06-1.06L6.19 9H3a.75.75 0 0 1 0-1.5h3.19L3.94 5.25a.75.75 0 0 1 1.06-1.06L7.25 6.44V3.25A.75.75 0 0 1 8 2.5z"/></svg>Claude</span>`
}

const bgName = (t) => ((t?.label || t?.kind || 'task').length > 28 ? `${(t.label || t.kind).slice(0, 27)}…` : t?.label || t?.kind || 'task')

const openBg = new Set() // sessions whose background-task list is expanded (click the chip)
const openRep = new Set() // sessions whose report details are expanded (click the chip)

const REPORT_LABEL = { ready_for_review: 'ready for review', checkpoint: 'checkpoint', stuck: 'stuck' }

function reportFields(rep) {
  if (!rep) return []
  const out = []
  if (rep.verified) out.push(['Verified', rep.verified])
  if (rep.unverified) out.push(['Only checked in code', rep.unverified])
  if (Array.isArray(rep.commits) && rep.commits.length) out.push(['Commits', rep.commits.join(' · ')])
  if (rep.openItems) out.push(['Open items', rep.openItems])
  return out
}

/** Structured report status chip; click expands Verified / Only checked in code / Commits / Open items. */
function repTag(r) {
  const rep = r.report
  if (!rep?.done) return ''
  const fields = reportFields(rep)
  const open = openRep.has(r.sessionId)
  const label = r.acknowledged && rep.status === 'ready_for_review' ? '✓ acknowledged' : REPORT_LABEL[rep.status] || 'ready for review'
  const arrow = fields.length ? `<b>${open ? '▾' : '▸'}</b>` : ''
  return `<span class="rp rp-${esc(rep.status)}${fields.length ? ' has-det' : ''}${open ? ' open' : ''}" title="${fields.length ? (open ? 'Hide report details' : 'Show report details') : esc(label)}">${esc(label)}${arrow}</span>`
}

/** The mark on an acknowledged card, unless its report chip already says it. */
function ackTag(r) {
  if (!r.acknowledged || (r.report?.done && r.report.status === 'ready_for_review')) return ''
  return `<span class="rp ak" title="You have seen this result; a new one brings it back to Ready for review">✓ acknowledged</span>`
}

/** The button on a Ready for review card. */
function ackBtnHtml(r) {
  if (!r.readyForReview) return ''
  return `<button class="ack" type="button" data-id="${esc(r.sessionId)}" title="Acknowledge: I've seen it (y). It sits as Idle until there is a new result">✓ Acknowledge</button>`
}

/** Expanded structured report details under a card (matching bgList). */
function repList(r) {
  if (!r.report?.done || !openRep.has(r.sessionId)) return ''
  const fields = reportFields(r.report)
  if (!fields.length) return ''
  return `<div class="rpl">${fields.map(([k, v]) => `<div><span class="k">${esc(k)}</span><span class="n">${esc(v)}</span></div>`).join('')}</div>`
}

/** Running background tasks: a pulsing dot, the first task's name and +N more; click expands the list. Empty when none. */
function bgTag(r) {
  const n = r.tasks?.count || 0
  if (!n) return ''
  const open = openBg.has(r.sessionId)
  return `<span class="bg${open ? ' open' : ''}" title="${esc(bgName(r.tasks.items[0]))} · ${open ? 'hide' : 'show'} the ${n} background task${n > 1 ? 's' : ''}"><i></i>${esc(bgName(r.tasks.items[0]))}${n > 1 ? ` +${n - 1}` : ''}<b>${open ? '▾' : '▸'}</b></span>`
}

const safeFile = (u) => (/^file:\/\/\/[^\s?#]+$/.test(String(u ?? '')) && String(u).length <= 300 ? String(u) : '') // a file link is never an href: a click asks the server to open it
const openLk = new Set() // sessions whose link chips are all shown (click the +N)
const LINKS_SHOWN = 3

/**
 * Links the session posted (`npm run link`): HUD chips, three then +N. The URL is re-checked here (safeUrl) and only ever
 * reaches an escaped href; clicks on a chip are ignored by the row's own handler, so they never select or open the session.
 */
const PR_BADGE = {
  merged: { cls: 'pr-done', text: () => 'merged', tip: () => 'Merged' },
  closed: { cls: 'pr-muted', text: () => 'closed', tip: () => 'Closed' },
  ci_failed: {
    cls: 'pr-fail',
    text: (p) => (p.failingChecks?.length ? `CI fail (${p.failingChecks.length})` : 'CI fail'),
    tip: (p) => (p.failingChecks?.length ? `Failing checks: ${p.failingChecks.join(', ')}` : 'CI failed'),
  },
  conflicts: { cls: 'pr-warn', text: () => 'conflict', tip: () => 'Merge conflicts' },
  changes_requested: { cls: 'pr-warn', text: () => 'changes', tip: () => 'Changes requested' },
  unresolved: {
    cls: 'pr-warn',
    text: (p) => `${p.unresolvedThreads} thread${p.unresolvedThreads > 1 ? 's' : ''}`,
    tip: (p) => `${p.unresolvedThreads} unresolved discussion thread${p.unresolvedThreads > 1 ? 's' : ''}`,
  },
  draft: { cls: 'pr-muted', text: () => 'draft', tip: () => 'Draft' },
  ci_pending: { cls: 'pr-info', text: () => 'CI pending', tip: () => 'CI checks running' },
  ready_to_merge: { cls: 'pr-ok', text: () => 'ready', tip: () => 'Ready to merge' },
  open: { cls: 'pr-info', text: () => 'open', tip: () => 'Open' },
}

function prPillHtml(p) {
  if (!p) return ''
  const b = PR_BADGE[p.status] || PR_BADGE.open
  return `<span class="pr-st ${b.cls}" title="${esc(b.tip(p))}">${esc(b.text(p))}</span>`
}

function linksHtml(r) {
  const ls = (Array.isArray(r.links) ? r.links : []).map((l) => ({ url: safeUrl(l?.url) || safeFile(l?.url), label: String(l?.label ?? '').slice(0, 60) })).filter((l) => l.url)
  const prByUrl = new Map((Array.isArray(r.pr) ? r.pr : []).map((p) => [p.url, p]))
  const clock = clockChip(r.sessionId) + costChip(r)
  if (!ls.length) return clock ? `<div class="lks">${clock}</div>` : ''
  const all = openLk.has(r.sessionId)
  const chips = (all ? ls : ls.slice(0, LINKS_SHOWN)).map((l) => {
    if (l.url.startsWith('file:')) {
      return `<button type="button" class="lk lkf" data-u="${esc(l.url)}" title="Open ${esc(safeDecode(l.url.slice(7)))} (Shift-click: show in Finder)"><span>${esc(l.label || l.url)}</span><b aria-hidden="true">▤</b></button>`
    }
    const pr = prByUrl.get(l.url.replace(/\/(?:files|commits|checks|diffs)(?:\/.*)?$/, '')) || prByUrl.get(l.url)
    return `<span class="lk-wrap"><a class="lk" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" title="${esc(l.url)}"><span>${esc(l.label || l.url)}</span><b aria-hidden="true">↗</b></a>${prPillHtml(pr)}</span>`
  })
  const more = ls.length > LINKS_SHOWN ? `<span class="lkm" role="button" title="${all ? 'Show fewer links' : 'Show all links'}">${all ? '−' : `+${ls.length - LINKS_SHOWN}`}</span>` : ''
  return `<div class="lks">${chips.join('')}${more}${clock}</div>`
}

/** `⏱ next 11:07` on the card of a session that owns schedules (npm run schedule --by): the soonest run, a click opens the Schedule view on it. */
function clockChip(id) {
  const mine = ownedJobs(id).filter((j) => j.next)
  if (!mine.length) return ''
  const j = mine.reduce((a, b) => (b.next < a.next ? b : a))
  return `<span class="lk lkc" role="button" tabindex="-1" data-n="${esc(j.name)}" title="${esc(`${mine.length > 1 ? `${mine.length} schedules; soonest: ` : ''}${j.name} (${j.desc}). Click: show on the Schedule view`)}"><span>next ${esc(clockLabel(j.next))}</span><b aria-hidden="true">⏱</b></span>`
}

/**
 * `$12 · 7d` on a manager's card: what the manager and every worker attached to it (parked ones included) cost over the
 * last 7 days, an API-equivalent estimate. A click opens the Costs view on that manager. The numbers come from the same
 * /api/costs the Costs view uses, fetched every 30s in any view (the server caches the scan, so this is cheap).
 */
function costChip(r) {
  const c = r.role === 'manager' ? mgrCosts.get(r.sessionId) : null
  if (!c || !c.cost) return ''
  const tip = `${c.workers} worker${c.workers === 1 ? '' : 's'} + this manager, last 7 days: manager itself ${usd(c.own)}, workers ${usd(c.workerCost)}. API-equivalent estimate, not a bill. Click: Costs view`
  return `<span class="lk lkc lkk" role="button" tabindex="-1" data-m="${esc(r.sessionId)}" title="${esc(tip)}"><span>${esc(usd(c.cost))} · 7d</span><b aria-hidden="true">$</b></span>`
}

/** The expanded list under a card: kind, name and how long each has run. */
function bgList(r, now = Date.now()) {
  if (!r.tasks?.count || !openBg.has(r.sessionId)) return ''
  return `<div class="bgl">${r.tasks.items.map((t) => `<div><span class="k">${esc(t.kind)}</span><span class="n">${esc(t.label || '(no description)')}</span>${t.startedAt ? `<span class="t">${fmt(now - t.startedAt)}</span>` : ''}</div>`).join('')}</div>`
}

/** Tree status text: the real state first, so a parked-but-blocked session still says it needs you. */
function treeStatus(r) {
  if (r.done) return 'done · d to undo'
  const base = r.state === 'blocked' && r.kind === 'question' ? 'needs your answer' : STATE_LABEL[r.state] || r.state
  const seen = r.state === 'unknown' && r.lastActivityAt ? ` · ${ago(r.lastActivityAt)}` : '' // no signal: still say when it last did anything
  const real = (r.workingVia === 'workers' ? `${base} · ${r.prompt}` : r.tasks?.count ? `${base} · ${r.tasks.count} background` : base) + seen
  if (!r.parked) return real
  return r.state === 'unknown' ? 'parked · u to unpark' : `${real} · parked · u to unpark`
}

/** Marks a row that needs you, so the pager can flag a page that holds one. */
const nd = (r) => (r.state === 'blocked' && !r.parked ? ' data-nd="1"' : '')

/** A scheduled task's run: `↻` on the row, and below it the task's name with its earlier runs folded into this card (newest first); a click opens one. */
function taskTag(r) {
  return r.task ? `<span class="ap tk-run" title="Run of the scheduled task ${esc(r.task)}">↻</span>` : ''
}
const RUNS_SHOWN = 4
function earlierRunsHtml(r) {
  if (!r.task) return ''
  const runs = Array.isArray(r.earlierRuns) ? r.earlierRuns : []
  const when = (t) => (t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'run')
  const chips = runs.slice(0, RUNS_SHOWN).map((x) => `<button type="button" class="lk ern" data-run="${esc(x.sessionId)}" title="${esc(x.done || x.name)} (open)"><span>${esc(when(x.runAt))}</span><b aria-hidden="true">↗</b></button>`)
  const more = runs.length > RUNS_SHOWN ? `<span class="ap">+${runs.length - RUNS_SHOWN} more</span>` : ''
  const count = runs.length ? ` · ${runs.length} earlier run${runs.length > 1 ? 's' : ''}` : ''
  return `<div class="lks"><span class="ap">↻ scheduled task ${esc(r.task)}${count}</span>${chips.join('')}${more}</div>`
}

/** A row's name, or the rename box while it is being renamed. */
const nameHtml = (r) =>
  renaming === r.sessionId
    ? `<input id="renIn" value="${esc(r.name)}" maxlength="120">`
    : `<span class="nm">${esc(r.name)}</span>` + (r.overlay ? `<span class="ap">app: ${esc(r.title)}</span>` : '')

function treeRow(r, depth) {
  const hint = r.suggested ? ` <span class="ap">suggested ${esc(r.suggested)} · c to confirm</span>` : ''
  const roll = r.blockedChildren?.length ? ` <span class="ap">${r.blockedChildren.length} blocked</span>` : ''
  return (
    `<div class="q tr s-${r.state}${r.parked ? ' pkd' : ''}${r.done ? ' dn' : ''}${r.sessionId === sel ? ' sel' : ''}"${nd(r)} style="margin-left:${depth * 22}px" data-id="${esc(r.sessionId)}">` +
    `<div class="r1"><span class="ri" title="${esc(r.role)}">${ICON[r.role]}</span>${lifeTag(r)}${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${nameHtml(r)}${taskTag(r)}${warn(r)}${hint}${roll}${repTag(r)}${ackTag(r)}${bgTag(r)}${ctxHtml(r)}${showsWhere(r) ? gitChips(r.git) : ''}` +
    `<span class="wt">${esc(treeStatus(r))}</span></div>${linksHtml(r)}${earlierRunsHtml(r)}${bgList(r)}<span class="go">ENTER ↵ OPEN</span>${r.report?.done ? `<div class="rps">${esc(r.report.done)}</div>` : ''}${repList(r)}${handoffBtnHtml(r)}</div>`
  )
}

function renderTree() {
  renderTreeInner()
  paginateList()
}
function renderTreeInner() {
  renderBar()
  const ck = claimsSection() + resourcesSection()
  $('#side').innerHTML = ck
  document.querySelector('.wrap').classList.toggle('has-side', Boolean(ck))
  const t = tree
  const part = (title, rows) => (rows.length ? heading(title) + rows.map((r) => treeRow(r, 0)).join('') : '')
  const mgr = t.managers.map((m) => treeRow(m, 0) + m.children.map((c) => treeRow(c, 1)).join('')).join('')
  const renameSnap = snapRename()
  $('#list').innerHTML =
    part('Interface', t.interface) + (mgr ? heading('Project managers') + mgr : '') + part('Workers without a manager', t.orphans) + part('Unclassified', t.unclassified) ||
    `<div class="empty">${hiddenParkedN ? `Everything here is parked (${hiddenParkedN} hidden) · v shows them, p lists them` : 'No sessions.'}</div>`
  const all = items()
  if (!all.some((r) => r.sessionId === sel) && all.length) sel = (nodes[0] || all[0]).sessionId
  restoreRename(renameSnap)
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ` · ${ago(ms)}`

/** The Parked view: every parked session with its reason, who parked it, when, and its handoff note. */
function renderParked() {
  renderParkedInner()
  paginateList()
}
function renderParkedInner() {
  renderBar()
  $('#side').innerHTML = ''
  document.querySelector('.wrap').classList.remove('has-side')
  const renameSnap = snapRename()
  $('#list').innerHTML =
    parkedList
      .map((r) => {
        const p = r.parked
        const wake = r.wakeReady ? ' · <span class="wr">wake ready</span>' : p.wake ? (p.wake.type === 'pr' ? ' · wakes on PR/MR' : ` · wakes ${esc(p.wake.value)}`) : ''
        const by = p.parkedBy ? `by ${esc(p.parkedByName || p.parkedBy)}` : 'by hand'
        return (
          `<div class="q tr pkv${r.archived ? ' arch' : ''}${r.sessionId === sel ? ' sel' : ''}" data-id="${esc(r.sessionId)}">` +
          `<div class="r1"><span class="ri" title="${esc(r.role)}">${ICON[r.role]}</span><span class="pd">○</span>${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${nameHtml(r)}` +
          `<span class="wt">${r.archived ? '<span class="ap">archived</span> ' : ''}parked ${esc(when(p.parkedAt))}</span></div>` +
          `<div class="prompt">${esc(p.reason)} · ${by}${wake}</div>` +
          (p.handoffNote ? `<div class="note">${esc(p.handoffNote)}</div>` : '') +
          handoffBtnHtml(r, true) +
          `<span class="go">ENTER ↵ OPEN · u UNPARK</span></div>`
        )
      })
      .join('') || `<div class="empty">${activeProjects().length ? `Nothing parked in ${projectsWord()}.` : 'Nothing parked.'}</div>`
  if (!parkedList.some((r) => r.sessionId === sel) && parkedList.length) sel = parkedList[0].sessionId
  restoreRename(renameSnap)
}

/** Re-filter the server's tree for the current search and draw whichever tree-backed view is open. */
function applyTree() {
  const full = viewTree()
  // Done sessions stay hidden unless searched, or on Roles with D on (the last week's only).
  const searching = Boolean(filter.trim())
  const dn = searching ? { tree: full, hidden: 0 } : hideDone(full, { show: view === 'tree' && showDone })
  hiddenDoneN = dn.hidden
  // Parked sessions stay visible while searching, and the Parked view always needs them.
  const hide = view === 'tree' && !showParked && !searching
  const shown = hide ? hideParked(dn.tree) : { tree: dn.tree, hidden: 0 }
  tree = shown.tree
  hiddenParkedN = shown.hidden
  nodes = flatten(tree)
  parkedList = [...flatten(full), ...(full.archived || [])].filter((n) => n.parked && !n.done).sort((a, b) => b.parked.parkedAt - a.parked.parkedAt)
  if (view === 'parked') renderParked()
  else if (view === 'tree') renderTree()
}

function setView(v) {
  renaming = null
  $('#renIn')?.remove() // a hidden view's box would be read as the next rename's
  view = v
  page = 0 // a different list: start at its first page, then follow the selection
  anchorId = ''
  document.querySelectorAll('.pill[data-view]').forEach((p) => p.classList.toggle('on', p.dataset.view === v))
  $('#flt').hidden = v === 'queue' || v === 'schedule' || v === 'costs'
  document.body.classList.toggle('v-schedule', v === 'schedule')
  document.body.classList.toggle('v-costs', v === 'costs')
  $('#sched').hidden = v !== 'schedule'
  $('#costs').hidden = v !== 'costs'
  if (v === 'schedule') { renderBar(); return loadSchedule(true) }
  if (v === 'costs') { renderBar(); csPage = 0; renderCosts(true); return loadCosts(true) } // draw the loading (or last) state now, not after the fetch
  $('#pager').dataset.key = '' // the other view's pager state is stale
  if (v !== 'queue') loadTree()
  else render()
}

let reconciled = false
/** Once the queue and the tree have both loaded, forget remembered projects that have no chip, so they never wake up later. */
function reconcileProject() {
  if (reconciled || first || !rawTree) return
  reconciled = true
  const live = activeProjects()
  if (live.length !== projects.length) setProjects(live)
}

// The tree is fetched in every view: the chip set needs it (parked sessions), so it cannot depend on the view last opened.
async function loadTree() {
  if (renaming) return
  try {
    rawTree = await (await fetch('/api/tree')).json()
    reconcileProject()
    updateAmbient() // the reactor's parked count comes from the tree
    if (view === 'queue' || view === 'schedule' || view === 'costs') renderBar()
    else applyTree()
    renderPalette()
  } catch {
    /* next poll */
  }
}
setInterval(loadTree, 2000)

/** Optional "Hand off (fresh worker)" action on high-context worker cards and Parked cards. */
function handoffBtnHtml(r, forceParked = false) {
  const highCtx = r?.role === 'worker' && (r.ctx?.level === 'warn' || r.ctx?.level === 'hot')
  if (!forceParked && !highCtx) return ''
  const label = r?.role === 'worker' ? 'Hand off (fresh worker)' : 'Hand off (fresh)'
  return `<button class="ho" type="button" data-id="${esc(r.sessionId)}" title="Hand off to a fresh session (H)">${label}</button>`
}

/** The context gauge: a thin bar, the exact token count and a clearly approximate share of the reference window. Server-side numbers only. */
function ctxHtml(r) {
  const c = r.ctx
  const g = ctxGauge(c)
  if (!g) return ''
  return (
    `<span class="${esc(g.cls)}" title="${esc(g.title)}">` +
    `<i class="cx-bar"><i style="width:${Math.min(100, c.pct)}%"></i></i><span class="cx-tx">${esc(c.label)} · ~${c.pct}%</span></span>`
  )
}

/** The interface session inside a big ring: the ring carries its state, the centre its name, the inner arc its context use. Same data-id and .q class, so selection, clicks and Enter work as for any row. */
function ringHtml(r, now) {
  const g = ifaceRing(r, now, OVERDUE_MS)
  const name =
    renaming === r.sessionId
      ? `<input id="renIn" value="${esc(r.name)}" maxlength="120">`
      : `<span class="nm">${esc(r.name)}</span>`
  const arc = g.state === 'blocked' ? `<circle class="ifr-arc" cx="100" cy="100" r="88" transform="rotate(-90 100 100)" style="stroke-dasharray:${(g.p * IFACE_C).toFixed(1)} ${IFACE_C.toFixed(1)}"/>` : ''
  const c = r.ctx
  const ctxArc = c ? `<circle class="ifr-ctxarc${c.level ? ` ifr-ctx-${c.level}` : ''}" cx="100" cy="100" r="72" transform="rotate(-90 100 100)" style="stroke-dasharray:${((Math.min(100, c.pct) / 100) * 2 * Math.PI * 72).toFixed(1)} ${(2 * Math.PI * 72).toFixed(1)}"/>` : ''
  const cmd = g.state === 'blocked' && (r.command || r.tool) ? `<div class="ifr-cmd mono">${esc(r.kind === 'question' ? 'asks' : r.tool)} ${esc(r.command)}</div>` : ''
  return (
    `<div class="q ifr ifr-${g.state}${g.od ? ' od' : ''}${r.sessionId === sel ? ' sel' : ''}" data-id="${esc(r.sessionId)}" title="${esc(r.project)} · ${esc(g.label)} · Enter opens it">` +
    `<div class="ifr-disc"><svg viewBox="0 0 200 200" aria-hidden="true">` +
    `<defs><radialGradient id="ifrGlow"><stop offset="0" stop-color="currentColor" stop-opacity=".30"/><stop offset=".7" stop-color="currentColor" stop-opacity=".08"/><stop offset="1" stop-color="currentColor" stop-opacity="0"/></radialGradient></defs>` +
    `<circle class="ifr-glow" cx="100" cy="100" r="86"/>` +
    `<circle class="ifr-major" cx="100" cy="100" r="98"/>` +
    `<circle class="ifr-ticks" cx="100" cy="100" r="95" style="animation-delay:${loopDelay(now, g.state === 'working' ? 12000 : 30000)}"/>` +
    `<circle class="ifr-hair" cx="100" cy="100" r="91"/>` +
    `<circle class="ifr-base" cx="100" cy="100" r="88"/>${arc}` +
    `<circle class="ifr-inner" cx="100" cy="100" r="79"/>` +
    `<circle class="ifr-ctxtrack" cx="100" cy="100" r="72" transform="rotate(-90 100 100)"/>${ctxArc}</svg>` +
    `<div class="ifr-mid"><span class="ifr-role">${esc(r.project)}</span>${name}<span class="ifr-st">${esc(g.label)}</span>` +
    `<span class="ifr-wt num${g.state === 'off' ? '' : ' wt'}"${g.state === 'off' ? '' : ` data-since="${r.since}"`}>${g.state === 'off' ? '' : fmt(now - r.since)}</span>` +
    (c ? `<span class="ifr-cx mono${c.level ? ` ifr-cx-${c.level}` : ''}" title="about ${c.pct}% of a ${esc(c.winLabel)} window">${esc(c.label)} · ~${c.pct}%</span>` : '') +
    `</div></div>` +
    cmd +
    `<span class="go">ENTER ↵ OPEN</span></div>`
  )
}

/** The working line: plain, or what keeps a finished turn running (its background tasks, or its manager's workers). */
function workingText(r) {
  if (r.workingVia === 'workers') return `Working · ${esc(r.prompt)}`
  if (r.workingVia === 'tasks') return `${r.report?.done ? esc(r.report.done) + ' · ' : 'Working · '}${r.tasks.count} background task${r.tasks.count > 1 ? 's' : ''} running`
  return 'Working…'
}

function rowHtml(r, now) {
  const working = r.state === 'working'
  const idle = r.state === 'idle'
  const od = isOverdue(r, now, OVERDUE_MS)
  // The section heading already says Working / Idle: drop that line unless it says more (report, background tasks, no app link).
  const quiet = r.link && !r.parked && !r.report?.done && !r.reviewSummary && !hasReadyPr(r) && ((working && !r.workingVia) || (idle && !r.tasks?.count))
  const cmd = r.command || r.tool ? `<div class="cmd mono"><span class="tool">${esc(r.kind === 'question' ? 'asks' : r.tool)}</span>${esc(r.command)}</div>` : ''
  return (
    `<div class="q${r.parked ? ' pkd' : ''}${r.state === 'unknown' ? ' ns' : ''}${working || r.state === 'waiting_on_child' ? ' wk' : ''}${idle ? ' wk id' : ''}${quiet ? ' quiet' : ''}${od ? ' od' : ''}${r.sessionId === sel ? ' sel' : ''}${fresh.has(r.sessionId) ? ' arrive' : ''}" data-id="${esc(r.sessionId)}"${nd(r)}${canBeOverdue(r) ? '' : ' data-nood="1"'}>` +
    `<div class="r1"><span class="ri" title="${esc(r.role || '')}">${ICON[r.role] || ''}</span><span class="role ${esc(r.role || '')}">${esc(r.role || '')}</span>${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${lifeTag(r)}${mgrTag(r)}${nameHtml(r)}${warn(r)}${repTag(r)}${ackTag(r)}${bgTag(r)}${ctxHtml(r)}${showsWhere(r) ? gitChips(r.git) : ''}<span class="wt num" data-since="${r.since}" title="${esc(`${STATE_LABEL[r.state] || r.state} since ${new Date(r.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`)}">${fmt(now - r.since)}</span></div>` +
    `<div class="prompt">${r.state === 'waiting_on_child' ? esc(r.prompt) + ' · Enter jumps to it' : working ? workingText(r) : idle ? (r.reviewSummary ? esc(r.reviewSummary) + (r.tasks?.count ? ` · ${r.tasks.count} background task${r.tasks.count > 1 ? 's' : ''} running` : '') : r.tasks?.count ? `Idle · ${r.tasks.count} background task${r.tasks.count > 1 ? 's' : ''} running` : hasReadyPr(r) ? (r.acknowledged ? 'PR ready to merge' : 'PR ready to merge — waiting for your review') : 'Idle — waiting for your next prompt') : esc(r.prompt)}${r.link ? '' : ' <span class="ap">(terminal session: cannot open from here)</span>'}</div>` +
    cmd +
    linksHtml(r) +
    bgList(r, now) +
    repList(r) +
    ackBtnHtml(r) +
    handoffBtnHtml(r) +
    fuseHtml(r, now) +
    (fresh.has(r.sessionId) ? '<i class="sweep"></i>' : '') +
    `<span class="go">ENTER ↵ OPEN</span></div>`
  )
}

/** The wait fuse: a time-driven CSS animation started part-way via a negative delay, so list redraws don't restart it. */
function fuseHtml(r, now) {
  if (r.state !== 'blocked' || r.parked || !canBeOverdue(r)) return '' // managers wait by design: no fuse, no escalation
  const f = fuseVars(r.since, now, OVERDUE_MS)
  return `<i class="fuse" style="--p:${f.p};--d:${f.d}"></i>`
}

// Event ticker: a footer strip showing the newest event as plain text, and a short list of recent ones (newest first, by day)
// that opens from the EVENTS label. Fed by diffed state transitions and by events pushed through `npm run event`. Lives outside #list.
let tickerSnap = null
let tickerOpen = true // the strip itself (the e key); the label and its list stay available when it is collapsed
try { tickerOpen = localStorage.getItem('zarvis.ticker') !== '0' } catch { /* storage blocked */ }
let tickerItems = [] // newest first
let tickerUnread = 0 // events that arrived since the list was last opened
let listOpen = false
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)')
function paintTickerState() {
  document.body.classList.toggle('tk-off', !tickerOpen)
  $('#tkLbl').setAttribute('aria-expanded', String(listOpen))
}
function setTicker(open) {
  tickerOpen = open
  try { localStorage.setItem('zarvis.ticker', open ? '1' : '0') } catch { /* storage blocked */ }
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
function setList(open) {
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
function pushEvents(rows) {
  const events = diffEvents(tickerSnap, rows)
  tickerSnap = snapshot(rows)
  const at = Date.now()
  mergeInto(events.map((ev) => ({ ...ev, text: ev.name && ev.text.startsWith(`${ev.name} `) ? ev.text.slice(ev.name.length + 1) : ev.text, at, key: `t${at}|${ev.id}|${ev.text}`, sessionId: ev.id })))
}
/** Events pushed by sessions and scripts (server payload). The first batch seeds the strip without animating or counting as unread. */
let pushedSeeded = false
function pushPushed(list) {
  if (!Array.isArray(list)) return
  mergeInto(list.filter((e) => e && typeof e.text === 'string').map((e) => ({ ...e, pushed: true })), !pushedSeeded)
  pushedSeeded = true
}
$('#tkLbl').addEventListener('click', () => setList(!listOpen))
document.addEventListener('click', (e) => { if (listOpen && !e.target.closest('#tk, #tkPanel')) setList(false) })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && listOpen) setList(false) })
paintTickerState()
paintStrip(null)

// ---- Durable Notification Center (Shift+N / Bell) + opt-in Browser Notifications ----
const NOTIF_KINDS = ['blocked', 'ready_for_review', 'wake_ready', 'context_warn', 'pr_event', 'resource_ready']
const NOTIF_KIND_LABELS = { blocked: 'Blocked', ready_for_review: 'Review', wake_ready: 'Wake', context_warn: 'Context', pr_event: 'PR', resource_ready: 'Resource' }
let notifOpen = false
let notifItems = []
let notifUnread = 0
let notifNewestId = ''
let notifPage = 0
const notifFresh = new Set() // unread when first shown: stays highlighted until the drawer closes
let notifSeeded = false
let desktopAlerts = false
let notifMute = {}
const browserNotifiedIds = new Set()
try { desktopAlerts = localStorage.getItem('zarvis.desktopAlerts') === '1' } catch { /* storage blocked */ }
try { notifMute = JSON.parse(localStorage.getItem('zarvis.notifMute') || '{}') || {} } catch { notifMute = {} }

function saveNotifPrefs() {
  try { localStorage.setItem('zarvis.desktopAlerts', desktopAlerts ? '1' : '0') } catch { /* storage blocked */ }
  try { localStorage.setItem('zarvis.notifMute', JSON.stringify(notifMute)) } catch { /* storage blocked */ }
}

function paintNotifBadge() {
  const b = $('#notifBadge')
  const btn = $('#notifBtn')
  if (!b || !btn) return
  b.textContent = notifUnread > 0 ? String(notifUnread) : ''
  btn.classList.toggle('has-un', notifUnread > 0)
  btn.setAttribute('aria-expanded', String(notifOpen))
}

function openNotifItem(n) {
  if (!n) return
  const href = n.kind === 'pr_event' ? safeUrl(n.url) : ''
  if (href) {
    window.open(href, '_blank', 'noopener,noreferrer')
    setNotifDrawer(false)
    return
  }
  if (n.sessionId) {
    setNotifDrawer(false)
    jumpToSession(n.sessionId)
  }
}

function renderNotifDrawer() {
  const list = $('#notifList')
  const total = $('#notifTotal')
  const toggle = $('#notifDesktopToggle')
  const mutes = $('#notifMutes')
  if (!list) return
  if (total) total.textContent = notifItems.length ? `${notifItems.length} total` : 'empty'
  if (toggle) toggle.checked = desktopAlerts && ('Notification' in window) && Notification.permission === 'granted'
  if (mutes) {
    mutes.replaceChildren(...NOTIF_KINDS.map((k) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `nd-mute${notifMute[k] ? ' off' : ''}`
      btn.textContent = NOTIF_KIND_LABELS[k]
      btn.title = `${notifMute[k] ? 'Unmute' : 'Mute'} ${NOTIF_KIND_LABELS[k]} desktop alerts`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        notifMute[k] = !notifMute[k]
        saveNotifPrefs()
        renderNotifDrawer()
      })
      return btn
    }))
  }
  $('#notifPager').hidden = true
  if (!notifItems.length) {
    list.replaceChildren(Object.assign(document.createElement('div'), { className: 'nd-empty', textContent: 'No actionable alerts' }))
    return
  }
  const rows = notifItems.map((n) => {
    const row = document.createElement('div')
    row.className = `nd-item${n.read && !notifFresh.has(n.id) ? '' : ' unread'}`
    const main = document.createElement('div')
    main.className = 'nd-main'
    const r1 = document.createElement('div')
    r1.className = 'nd-row1'
    const kd = document.createElement('span')
    kd.className = `nd-kd k-${n.kind}`
    kd.textContent = NOTIF_KIND_LABELS[n.kind] || n.kind
    const tm = document.createElement('span')
    tm.className = 'nd-tm mono'
    tm.textContent = evTime(n.at)
    r1.append(kd, tm)
    const ttl = document.createElement('div')
    ttl.className = 'nd-ttl'
    ttl.textContent = n.title
    const dt = document.createElement('div')
    dt.className = 'nd-dt'
    dt.textContent = n.detail || n.sessionName || '\u00a0' // never empty: the pager needs rows of one height
    main.append(r1, ttl, dt)
    const clr = document.createElement('button')
    clr.type = 'button'
    clr.className = 'nd-clr'
    clr.textContent = '×'
    clr.title = 'Clear notification'
    clr.setAttribute('aria-label', 'Clear notification')
    clr.addEventListener('click', async (e) => {
      e.stopPropagation()
      const { ok, data } = await post('/api/notifications/clear', { id: n.id })
      if (ok) {
        notifItems = Array.isArray(data.notifications) ? data.notifications : []
        notifUnread = Number(data.unreadCount || 0)
        paintNotifBadge()
        renderNotifDrawer()
      }
    })
    row.append(main, clr)
    row.addEventListener('click', () => openNotifItem(n))
    return row
  })
  showNotifPage(list, rows)
}

// Nothing scrolls: the drawer shows as many alerts as fit and pages through the rest. Only a shown alert counts as read.
function showNotifPage(list, rows) {
  const pager = $('#notifPager')
  list.replaceChildren(...rows)
  let per = rows.length
  if (list.scrollHeight > list.clientHeight + 1) {
    pager.hidden = false // it takes height, so measure with it in place
    const pad = parseFloat(getComputedStyle(list).paddingTop) + parseFloat(getComputedStyle(list).paddingBottom)
    per = Math.max(1, Math.floor((list.clientHeight - pad) / rows[0].offsetHeight))
  }
  const pages = Math.ceil(rows.length / per)
  notifPage = clampPage(notifPage, pages)
  const from = notifPage * per
  const to = Math.min(rows.length, from + per)
  list.replaceChildren(...rows.slice(from, to))
  pager.hidden = pages < 2
  $('#notifRange').textContent = `${from + 1}–${to} of ${rows.length}`
  $('#notifNewer').disabled = notifPage === 0
  $('#notifOlder').disabled = notifPage === pages - 1
  markShownNotificationsRead(notifItems.slice(from, to))
}

async function markShownNotificationsRead(shown) {
  if (!notifOpen || document.hidden) return
  const ids = shown.filter((n) => !n.read).map((n) => n.id)
  if (!ids.length) return
  for (const id of ids) notifFresh.add(id)
  const { ok, data } = await post('/api/notifications/read', { ids })
  if (ok) {
    notifItems = Array.isArray(data.notifications) ? data.notifications : notifItems
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
  }
}

async function fetchNotifications() {
  try {
    const res = await fetch('/api/notifications')
    if (!res.ok) return null
    const data = await res.json()
    notifItems = Array.isArray(data.notifications) ? data.notifications : []
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
    if (notifOpen) renderNotifDrawer()
    return notifItems
  } catch {
    return null
  }
}

async function setNotifDrawer(open) {
  notifOpen = open
  const drawer = $('#notifDrawer')
  if (!drawer) return
  if (open) {
    drawer.hidden = false
    if (reduceMotion.matches) drawer.classList.add('on')
    else requestAnimationFrame(() => drawer.classList.add('on'))
    paintNotifBadge()
    notifPage = 0
    renderNotifDrawer()
    await fetchNotifications()
  } else {
    drawer.classList.remove('on')
    drawer.hidden = true
    notifFresh.clear()
    paintNotifBadge()
  }
}

function fireBrowserNotifications(items) {
  if (!desktopAlerts || !('Notification' in window) || Notification.permission !== 'granted') return
  for (const n of items || []) {
    if (n.read || notifMute[n.kind] || browserNotifiedIds.has(n.id)) continue
    browserNotifiedIds.add(n.id)
    try {
      const bn = new Notification(n.title, {
        body: n.detail || n.sessionName || '',
        tag: n.dedupeKey,
      })
      bn.onclick = () => {
        window.focus()
        openNotifItem(n)
      }
    } catch { /* ignore notification errors */ }
  }
}

function handleSseNotifications(d) {
  const changed = notifUnread !== Number(d.unreadNotifications || 0)
  notifUnread = Number(d.unreadNotifications || 0)
  paintNotifBadge()
  const incomingNewest = d.newestNotificationId || ''
  if (notifSeeded && incomingNewest && incomingNewest !== notifNewestId) {
    fetchNotifications().then((items) => {
      if (items) fireBrowserNotifications(items)
    })
  } else if (changed && notifOpen) fetchNotifications() // resolved alerts, or another tab marked some read
  notifNewestId = incomingNewest
  notifSeeded = true
}

$('#notifBtn')?.addEventListener('click', (e) => { e.stopPropagation(); setNotifDrawer(!notifOpen) })
// A mouse click leaves the button focused, and a focused button takes Enter (see the key handler) long after the
// pointer has moved on. Drop that focus; a keyboard press (detail 0) keeps it. Capture: some buttons stop propagation.
// (:focus-visible cannot tell them apart: it starts matching as soon as any key is pressed.)
document.addEventListener('click', (e) => { if (e.detail) e.target.closest?.('#notifDrawer button, #notifBtn')?.blur() }, true)
$('#notifNewer')?.addEventListener('click', () => { notifPage--; renderNotifDrawer() })
$('#notifOlder')?.addEventListener('click', () => { notifPage++; renderNotifDrawer() })
// What arrived while the tab was hidden has not been seen yet.
document.addEventListener('visibilitychange', () => { if (notifOpen && !document.hidden) renderNotifDrawer() })
$('#notifClose')?.addEventListener('click', () => setNotifDrawer(false))
$('#notifClearAll')?.addEventListener('click', async () => {
  const { ok, data } = await post('/api/notifications/clear', { all: true })
  if (ok) {
    notifItems = Array.isArray(data.notifications) ? data.notifications : []
    notifUnread = Number(data.unreadCount || 0)
    paintNotifBadge()
    renderNotifDrawer()
  }
})
$('#notifDesktopToggle')?.addEventListener('change', async (e) => {
  const want = e.target.checked
  if (!want) {
    desktopAlerts = false
    saveNotifPrefs()
    return
  }
  if (!('Notification' in window)) {
    e.target.checked = false
    toast('Browser notifications are not supported here')
    return
  }
  let perm = Notification.permission
  if (perm === 'default') perm = await Notification.requestPermission()
  if (perm === 'granted') {
    desktopAlerts = true
    saveNotifPrefs()
    toast('Desktop alerts enabled')
  } else {
    desktopAlerts = false
    e.target.checked = false
    saveNotifPrefs()
    toast('Browser notifications are blocked in site settings')
  }
})
document.addEventListener('click', (e) => {
  if (notifOpen && !e.target.closest('#notifDrawer, #notifBtn')) setNotifDrawer(false)
})
paintNotifBadge()

/** Ambient edge glow on <body>: amber while anything needs you, red once any worker wait is overdue (managers stay amber). Not filtered: it is the attention signal. */
function updateAmbient(now = Date.now()) {
  const g = glowState(queue, now, OVERDUE_MS)
  document.body.classList.toggle('has-blocked', g !== '')
  document.body.classList.toggle('has-od', g === 'overdue')
  const att = attention(queue, now, OVERDUE_MS)
  updateTab(att)
  updateReactor(att)
  updateDials(now)
  renderRail()
}

/** The two header dials. Change-only, like the reactor. */
let dialKey = ''
let hookStatus = ''
function updateDials(now) {
  const w = waitDial(queue, now, OVERDUE_MS)
  const h = hookDial(hookStatus)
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

// Project rail: a ring gauge per project (blocked / working / idle / parked), click to filter. Wide windows only (CSS).
// When they do not all fit, the projects in the filter always keep their gauge, so each one shows lit.
let railOpen = true
try { railOpen = localStorage.getItem('zarvis.rail') !== '0' } catch { /* storage blocked */ }
document.body.classList.toggle('rail-on', railOpen)
let railKey = ''
function renderRail(force, cap = Infinity) {
  const rail = $('#rail')
  if (!railOpen) return
  const nodes = rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])] : []
  const gauges = projectGauges(queue, nodes)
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
$('#rail').addEventListener('click', (e) => {
  const g = e.target.closest('.rl-g')
  if (!g) return
  if (multiClick(e)) return setProjects(toggleProject(activeProjects(), g.dataset.p))
  setProject(soleProject() === g.dataset.p ? '' : g.dataset.p)
})
function setRail(open) {
  railOpen = open
  try { localStorage.setItem('zarvis.rail', open ? '1' : '0') } catch { /* storage blocked */ }
  document.body.classList.toggle('rail-on', open)
  railKey = ''
  renderRail()
  if (view === 'queue' && lanesOn) render() // the rail's room decides whether the lanes fit
}

/** The header arc reactor: only touches the DOM when what it shows changes. */
let reactorKey = ''
function updateReactor(att) {
  const counts = reactorCounts(queue, rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])].filter((n) => n.parked && !n.done).length : null)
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

/** Live pushes redraw the list; keep what the user has typed into the rename box (and the caret) across it. */
function snapRename() {
  const i = renaming && $('#renIn')
  return i ? { value: i.value, start: i.selectionStart, end: i.selectionEnd } : null
}
function restoreRename(snap) {
  if (!renaming) return
  const i = $('#renIn')
  if (!i) return
  if (snap) {
    i.value = snap.value
    i.setSelectionRange(snap.start, snap.end)
  } else i.select() // first draw: select the old name so typing replaces it
  if (document.activeElement !== i) i.focus()
}

function setRoleFilter(r) {
  roleFilter = r
  try { localStorage.setItem('zarvis.role', r) } catch { /* storage blocked */ }
  render()
}

function setHarnessFilter(h) {
  harnessFilter = h
  try { localStorage.setItem('zarvis.harness', h) } catch { /* storage blocked */ }
  render()
}

function setHideSubagents(on) {
  hideSubagents = on
  try { localStorage.setItem('zarvis.hideSubagents', on ? '1' : '0') } catch { /* storage blocked */ }
  render()
}

function setShowDone(on) {
  showDone = on
  try { localStorage.setItem('zarvis.showDone', on ? '1' : '0') } catch { /* storage blocked */ }
  if (rawTree) applyTree()
  else render()
}

function setShowParked(on) {
  showParked = on
  try { localStorage.setItem('zarvis.showParked', on ? '1' : '0') } catch { /* storage blocked */ }
  if (rawTree) applyTree()
  else render()
}

/** Set the project filter to these projects ([] = all). */
function setProjects(list) {
  projects = [...list]
  try { localStorage.setItem('zarvis.project', JSON.stringify(projects)) } catch { /* storage blocked */ }
  renderRail()
  if (view !== 'queue' && rawTree) applyTree()
  render()
}
/** Filter on one project ('' = all). */
const setProject = (p) => setProjects(p ? [p] : [])
/** A Shift, Cmd or Ctrl click adds a project to the filter, or takes it out, instead of showing only that one. */
const multiClick = (e) => e.shiftKey || e.metaKey || e.ctrlKey

/** The project filter bar: All plus one chip per project (needs-you and working counts), shown with 2+ projects. */
function renderBar() {
  document.body.classList.toggle('lanes-on', view === 'queue' && useLanes()) // widens the page for the lanes; every view draws the bar first
  const bar = $('#projbar')
  const list = projectList()
  const cur = activeProjects()
  if (view === 'schedule' || view === 'costs' || (list.length < 2 && !(view === 'queue' && queue.length) && view !== 'tree')) { bar.hidden = true; bar.innerHTML = ''; return }
  bar.hidden = false
  const counts = (e) => `${e.blocked ? `<b class="nd">${e.blocked}</b>` : ''}${e.working ? `<b class="rn">${e.working}</b>` : ''}`
  const all = list.reduce((a, e) => ({ blocked: a.blocked + e.blocked, working: a.working + e.working }), { blocked: 0, working: 0 })
  // Each view's own count of what the filter hides: blocked in the queue, parked in the Parked view, none in Roles.
  const hiddenN = view === 'queue' ? hiddenBlocked(queue, cur, roleFilter, hideSubagents, harnessFilter) : view === 'parked' ? hiddenParked(rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])] : [], cur) : 0
  const hiddenWhat = view === 'parked' ? 'parked' : 'blocked'
  const hiddenWhere = view === 'queue' && (roleFilter || hideSubagents || harnessFilter) ? 'outside the filters' : 'in other projects'
  const hiddenSubagentsN = view === 'queue' && hideSubagents ? queue.filter((r) => r.role !== 'interface' && r.spawnedFrom && (!cur.length || cur.includes(r.project)) && (!roleFilter || r.role === roleFilter) && (!harnessFilter || harnessOf(r) === harnessFilter)).length : 0
  bar.innerHTML =
    `<span class="chip${cur.length ? '' : ' on'}" data-p="">All ${counts(all)}</span>` +
    list.map((e) => `<span class="chip${cur.includes(e.project) ? ' on' : ''}" data-p="${esc(e.project)}" style="--ph:${projectHue(e.project)}" title="Click: only ${esc(e.project)} · Shift or ⌘-click: add it to the filter or take it out">${esc(e.project)} ${counts(e)}</span>`).join('') +
    (hiddenN ? `<span class="chip hid" data-p="" title="Show all projects">${hiddenN} ${hiddenWhat} ${hiddenWhere}</span>` : '') +
    (view === 'queue' ? ROLE_FILTERS.map((r) => `<span class="chip rl${roleFilter === r ? ' on' : ''}" data-r="${r}">${r}s <kbd>${r[0]}</kbd></span>`).join('') : '') +
    (view === 'queue' ? HARNESS_FILTERS.map((h) => `<span class="chip hr${harnessFilter === h ? ' on' : ''}" data-h="${h}" title="h cycles harness">${h}</span>`).join('') : '') +
    (view === 'queue' ? `<span class="chip sa${hideSubagents ? ' on' : ''}" data-sa="1" title="v toggles">hide sub-agents${hiddenSubagentsN ? ` (${hiddenSubagentsN})` : ''} <kbd>v</kbd></span>` : '') +
    (view === 'queue' ? `<span class="chip ln${lanesOn ? ' on' : ''}" data-ln="1" title="l switches between three lanes and the single list${lanesOn && !useLanes() ? ' · the window is too narrow for lanes, so the list shows' : ''}">lanes${lanesOn && !useLanes() ? ' (too narrow)' : ''} <kbd>l</kbd></span>` : '') +
    (view === 'queue' && useLanes() ? `<span class="chip ls${laneScroll ? ' on' : ''}" data-ls="1" title="Each lane scrolls instead of turning pages">scroll</span>` : '') +
    (view === 'tree' ? `<span class="chip pv${showParked ? ' on' : ''}" data-v="parked" title="v toggles">parked ${showParked ? 'shown' : filter.trim() ? 'shown (searching)' : `hidden${hiddenParkedN ? ` (${hiddenParkedN})` : ''}`} <kbd>v</kbd></span>` : '') +
    (view === 'tree' ? `<span class="chip dv${showDone ? ' on' : ''}" data-dv="1" title="D toggles · shows sessions marked done and active in the last 7 days; / searches older ones">done ${showDone ? (filter.trim() ? 'shown (searching)' : 'shown · last 7d') : filter.trim() ? 'shown (searching)' : `hidden${hiddenDoneN ? ` (${hiddenDoneN})` : ''}`} <kbd>D</kbd></span>` : '') +
    '<span class="ap g">g pick project · ⇧-click adds · G all</span>'
}
$('#projbar').addEventListener('click', (e) => {
  const c = e.target.closest('.chip')
  if (c && c.dataset.v) setShowParked(!showParked)
  else if (c && c.dataset.dv) setShowDone(!showDone)
  else if (c && c.dataset.ln) toggleLanesKey()
  else if (c && c.dataset.ls) toggleLaneScroll()
  else if (c && c.dataset.sa) setHideSubagents(!hideSubagents)
  else if (c && c.dataset.h) setHarnessFilter(toggleHarness(harnessFilter, c.dataset.h))
  else if (c && c.dataset.r) setRoleFilter(toggleRole(roleFilter, c.dataset.r))
  else if (c) {
    if (c.classList.contains('hid')) { if (roleFilter) setRoleFilter(''); if (harnessFilter) setHarnessFilter(''); if (hideSubagents) setHideSubagents(false) }
    if (c.dataset.p && multiClick(e)) setProjects(toggleProject(activeProjects(), c.dataset.p))
    else setProject(c.dataset.p)
  }
})

// An empty Queue with no hook signal at all usually means the hooks are not installed; say what to do about it.
// `absent` also covers "every session has ended", so the line is conditional.
function noHooksHint() {
  if (hookStatus !== 'absent') return ''
  return '<p class="empty-hint">No hook signal yet. If sessions are running, run <code>npm run setup</code> in the Zarvis folder, restart those sessions, then check with <code>npm run doctor</code>.</p>'
}

function render() {
  renderInner()
  paginateList()
}
function renderInner() {
  renderBar()
  if (view === 'schedule') return // the timeline has its own container and clock; a push never touches it
  if (view === 'costs') return // so does the Costs view
  if (view === 'tree') return renderTreeInner()
  if (view === 'parked') return renderParkedInner()
  const vq = visibleQueue()
  const badge = String(vq.filter((r) => r.state === 'blocked' && !r.parked).length || '') // what the "Needs you" section holds
  if ($('#qb').textContent !== badge) { $('#qb').textContent = badge; flicker($('#qb')) }
  const list = $('#list')
  const side = $('#side')
  const renameSnap = snapRename()
  keptScroll = snapScroll()
  if (!vq.length) {
    side.innerHTML = resourcesSection()
    document.querySelector('.wrap').classList.toggle('has-side', Boolean(side.innerHTML))
    const emptyMsg = !queue.length ? 'Nothing waiting on you.' : activeProjects().length ? `Nothing in ${projectsWord()}.` : 'Nothing matches the active filters.'
    list.innerHTML = `<div class="empty">${emptyMsg}${queue.length ? '' : noHooksHint()}</div>`
    return
  }
  if (!vq.some((r) => r.sessionId === sel)) sel = vq[0].sessionId
  const now = Date.now()
  const iface = vq.filter((r) => r.role === 'interface')
  const rest = vq.filter((r) => r.role !== 'interface')
  // The left column: the interface ring, then any held or queued resource locks under it (the ring takes ~240px).
  const res = resourcesSection(iface.length ? 500 : 260)
  document.querySelector('.wrap').classList.toggle('has-side', iface.length > 0 || Boolean(res))
  side.innerHTML = (iface.length ? heading('Interface') + iface.map((r) => ringHtml(r, now)).join('') : '') + res
  if (useLanes()) list.innerHTML = sharedWarnHtml(rest) + lanesHtml(rest, now)
  else list.innerHTML = sharedWarnHtml(rest) + sectioned(rest, now) || (iface.length ? `<div class="empty">Nothing else waiting on you.${noHooksHint()}</div>` : '')
  restoreRename(renameSnap)
}

/** Queue rows under a section heading each time the section changes; `heads: false` leaves the headings out. */
function sectioned(rows, now, heads = true) {
  let last = ''
  return rows
    .map((r) => {
      const head = heads && sectionOf(r) !== last ? heading(SECTION[sectionOf(r)]) : ''
      last = sectionOf(r)
      return head + rowHtml(r, now)
    })
    .join('')
}

/**
 * The three-lane queue: Needs you / ready for review, Working, Idle / no signal, side by side. Each lane is paged on
 * its own by paginateLanes; a lane names its sections only when it holds more than one of them.
 */
function lanesHtml(rest, now) {
  const split = splitLanes(rest, sectionOf)
  return (
    '<div class="lanes">' +
    LANES.map((l, i) => {
      const rows = split[i]
      const several = new Set(rows.map(sectionOf)).size > 1
      return (
        `<section class="lane lane-${l.id}" data-lane="${i}" aria-label="${esc(l.title)}">` +
        `<div class="hd lane-hd"><span>${esc(l.title)}</span><b class="lane-n num">${rows.length}</b>` +
        `<span class="lane-nav" hidden><span role="button" data-turn="-1" aria-label="Previous page of ${esc(l.title)}">‹</span><span class="lane-pg mono"></span><span role="button" data-turn="1" aria-label="Next page of ${esc(l.title)}">›</span></span></div>` +
        `<div class="lane-body">${rows.length ? sectioned(rows, now, several) : '<div class="empty lane-empty">Nothing here.</div>'}</div></section>`
      )
    }).join('') +
    '</div>'
  )
}

/**
 * One line per checkout that several visible sessions are writing in, above the queue, instead of only the
 * small `⇄` chip on each card. Live claims on folders that still exist only.
 */
function sharedWarnHtml(rows) {
  const visible = new Set(rows.map((r) => r.sessionId))
  const tilde = (p) => p.replace(/^\/(Users|home)\/[^/]+/, '~')
  return claims
    .filter((c) => c.live && !c.gone && c.shared.length && [c.holder, ...c.shared].some((s) => visible.has(s.sessionId)))
    .map((c) => {
      const names = [c.holder, ...c.shared].map((s) => s.name || s.sessionId.slice(0, 8))
      return `<div class="shwarn" title="${esc(c.root)}">⇄ <b>${esc(tilde(c.root))}</b> is shared by ${names.length} sessions: ${esc(names.join(', '))}. Whole-tree git there asks first.</div>`
    })
    .join('')
}

// ---- Pagination: nothing scrolls. The list is laid out in full, measured, cut into pages that fit the window, and all but the current page is hidden. ----
const PAGER_RESERVE = 70 // the ticker (30) plus the pager line (28) plus a gap
let page = 0
let pageInfo = { pages: [[0, 0]], heads: [], ids: [], kids: [] }
let lastFlipAt = 0
let anchorId = '' // the first row on the current page: kept on screen when the selection is not in the list

let laneInfo = null // the lanes' own paging while the queue shows lanes: { pages, heads, ids, kids } per lane; null in the single list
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

function paginateList() {
  if (view === 'schedule' || view === 'costs') return
  laneInfo = null
  if (view === 'queue' && $('#list > .lanes')) return laneScroll ? scrollLanes() : paginateLanes()
  const list = $('#list')
  const kids = [...list.children]
  const { heights, extras } = measure(kids)
  const heads = kids.map((k) => k.classList.contains('hd'))
  const ids = kids.map((k) => k.dataset?.id || '')
  const avail = innerHeight - list.getBoundingClientRect().top - PAGER_RESERVE
  const pages = paginate(heights, heads, avail, extras)
  pageInfo = { pages, heads, ids, kids }
  // The selection (or the row being renamed) is never left off screen; without one here, the page holds its place.
  const follow = renaming || sel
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
  laneAt = followLanes(pages, ids, laneAt, renaming || sel, laneAnchors)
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
  const follow = renaming || sel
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
    b.addEventListener('scroll', () => renderPager(), { passive: true })
  })
  followed = follow
  keptScroll = []
  laneInfo = { scroll: true, ids, kids, bodies }
  renderPager()
}

/** The [start, end) of rows each lane has on screen, paged or scrolling. */
function shownSlices() {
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
  const lane = turnLane(laneInfo.bodies.map((b) => (overflows(b) ? [0, 0] : [0])), laneInfo.ids, sel)
  if (lane < 0) return
  const b = laneInfo.bodies[lane]
  const before = b.scrollTop
  b.scrollTop += dir * b.clientHeight * 0.85
  if (b.scrollTop === before) return
  if (laneInfo.ids[lane].includes(sel)) {
    const box = b.getBoundingClientRect()
    const first = laneInfo.kids[lane].find((k) => k.classList.contains('q') && fullyIn(k.getBoundingClientRect(), box))
    if (first) sel = first.dataset.id
  }
  render()
}

/** `queue-scroll` (or the scroll chip): switch the lanes between scrolling and pages; remembered. */
function toggleLaneScroll() {
  if (view !== 'queue') return toast('Lanes apply to the queue (1 / q)')
  laneScroll = !laneScroll
  try { localStorage.setItem('zarvis.laneScroll', laneScroll ? '1' : '0') } catch { /* storage blocked */ }
  laneAt = [0, 0, 0]
  laneAnchors = []
  followed = ''
  render()
  toast(`${laneScroll ? 'Lanes scroll' : 'Lanes turn pages'}${useLanes() ? '' : ' · shows when the lanes do (l)'}`)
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
  if (ids.includes(sel)) sel = laneAnchors[lane][0]
  render()
}

/** Each lane's rows' own urgency ('' | 'amber' | 'red'), re-read like pageUrgency. */
const laneUrgency = () => laneInfo.kids.map((ks) => ks.map((k) => (k.classList.contains('od') ? 'red' : k.dataset?.nd ? 'amber' : '')))

/** Per-page urgency from the rows' own state (overdue is toggled by the 1s tick, so this is re-read, not stored). */
function pageUrgency() {
  const { pages, kids } = pageInfo
  return pageFlags(pages, kids.map((k) => (k.classList.contains('od') ? 'red' : k.dataset?.nd ? 'amber' : '')))
}

function renderPager() {
  if (view === 'schedule') return renderSchedPager()
  if (view === 'costs') return renderCostPager()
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
  const urgent = n > 1 ? flagElsewhere(pageUrgency(), page) : ''
  const key = `${page}/${n}/${urgent}`
  if (el.dataset.key === key) return
  el.dataset.key = key
  el.hidden = n <= 1
  el.className = `pager${urgent ? ` pg-${urgent}` : ''}`
  $('#pgTxt').textContent = pageLabel(page, n)
  $('#pgAlert').textContent = urgent ? (urgent === 'red' ? 'overdue elsewhere' : 'needs you elsewhere') : ''
  $('#pgPrev').classList.toggle('dim', page === 0)
  $('#pgNext').classList.toggle('dim', page === n - 1)
}

/** Move to the next (1) or previous (-1) page and select its first row, so the selection stays on screen. In lanes, turn one lane. */
function flipPage(dir) {
  if (view === 'schedule') return flipSched(dir)
  if (view === 'costs') return flipCosts(dir)
  if (laneInfo?.scroll) return scrollTurn(dir)
  if (laneInfo) return flipLane(turnLane(laneInfo.pages, laneInfo.ids, sel), dir)
  const to = nextPage(pageInfo.pages, pageInfo.ids, page, dir)
  if (to < 0) return
  page = to
  sel = anchorId = pageInfo.ids.slice(...pageInfo.pages[to]).find(Boolean)
  render()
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

/**
 * Section order first (Needs you, Ready for review, ...). Within a section a manager and its workers stay
 * together, in the order the server put the group's first member; otherwise the server's order is kept.
 */
function groupByManager(q) {
  const groupOf = (r) => r.managerId || (r.role === 'manager' ? r.sessionId : `solo:${r.sessionId}`)
  const firstAt = new Map()
  q.forEach((r, i) => {
    const k = `${sectionOf(r)}|${groupOf(r)}`
    if (!firstAt.has(k)) firstAt.set(k, i)
  })
  const at = new Map(q.map((r, i) => [r, i]))
  const key = (r) => [SECTION_RANK[sectionOf(r)] ?? 9, firstAt.get(`${sectionOf(r)}|${groupOf(r)}`), r.role === 'manager' ? 0 : 1, at.get(r)]
  return [...q].sort((a, b) => {
    const ka = key(a), kb = key(b)
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] - kb[i]
    return 0
  })
}

function setQueue(q) {
  queue = groupByManager(q)
  // New arrivals draw the eye once; the very first load is not an arrival.
  fresh = new Set(first ? [] : q.filter((r) => !seen.has(r.sessionId)).map((r) => r.sessionId))
  seen = new Set(q.map((r) => r.sessionId))
  first = false
  pushEvents(queue)
  updateAmbient()
  reconcileProject()
  if (renaming && view === 'queue' && !q.some((r) => r.sessionId === renaming)) renaming = null
  render()
  renderPalette()
}

function toast(msg, ms = 2600) {
  const t = $('#toast')
  t.textContent = msg
  t.classList.add('on')
  clearTimeout(toast.t)
  toast.t = setTimeout(() => t.classList.remove('on'), ms)
}

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { ok: res.ok, data: await res.json().catch(() => ({})) }
}

async function openSel() {
  const r = items().find((x) => x.sessionId === sel)
  if (!r) return
  // A checkout card jumps to the holding session in the tree first; Enter again opens it in the desktop app.
  if (r.ck) {
    jumpToSession(r.ck.holder.sessionId)
    return
  }
  // A manager with a blocked worker: the leaf-only rule says go to the worker that is blocked.
  const target = r.blockedChildren?.[0]?.sessionId || r.sessionId
  const { ok, data } = await post('/api/open', { sessionId: target, keystrokes: agyKeystrokes })
  const rt = (data?.runtime || r.runtime) === 'antigravity' ? 'Antigravity' : 'Claude'
  if (ok && rt === 'Antigravity') {
    const textToCopy = data?.name || r.name || r.title || target
    if (textToCopy && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(textToCopy) } catch {}
    }
    const tip = data?.keystrokesUsed && !data?.keystrokeFailed
      ? `opened “${r.name}”`
      : `title copied to clipboard (press ⌘K + ⌘V)`
    toast(`Opening in Antigravity… ${tip}${data?.dryRun ? ' (dry run)' : ''}`, 5000)
    return
  }
  toast(ok ? `Opening “${r.name}” in ${rt}…${data?.dryRun ? ' (dry run)' : ''}` : data?.error || 'Open failed')
}

async function newSession(role, runtime = 'claude') {
  const r = selRow()
  // A worker started with a manager selected is attached to it; the server builds the tag.
  const parent = role === 'worker' && r?.role === 'manager' ? r.sessionId : ''
  const { ok, data } = await post('/api/new', { sessionId: r?.sessionId, role, parent, runtime, keystrokes: agyKeystrokes })
  if (data?.prompt && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(data.prompt) } catch {}
  }
  const where = data?.folder ? ` in ${data.folder.split(/[\\/]/).pop()}` : ''
  const rtLabel = runtime === 'antigravity' ? 'Antigravity' : 'Claude Code'
  let msg = `Opening a new ${rtLabel} session${where}…${data?.dryRun ? ' (dry run)' : ''}`
  if (runtime === 'antigravity') {
    if (data?.keystrokesUsed && !data?.keystrokeFailed) {
      msg = `Opening a new Antigravity session${where}…${data?.dryRun ? ' (dry run)' : ''}`
    } else {
      msg = `Antigravity activated (prompt copied). Press ⌘N then ⌘V to start!`
    }
  } else if (data?.marker) {
    msg = `Opening a new ${rtLabel} session${where} with ${data.marker} in the prompt box (not sent)…${data?.dryRun ? ' (dry run)' : ''}`
  }
  toast(ok ? msg : data?.error || 'New session failed', data?.keystrokeFailed ? 8000 : data?.marker ? 7000 : 3500)
}

const hasReviewTarget = (r) => Boolean(r && r.role === 'worker' && (r.branch || (r.links || []).some((l) => l?.url && (/\/(?:pull|merge_requests)\/\d+/i.test(l.url) || /^(?:PR|MR)\b/i.test(l.label || '')))))

async function launchHandoff(mode, sessionId, runtime = 'claude', cueName = '') {
  const { ok, data } = await post('/api/handoff', { mode, sessionId, runtime, cueName, keystrokes: agyKeystrokes })
  if (data?.prompt && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(data.prompt) } catch {}
  }
  const where = data?.folder ? ` in ${data.folder.split(/[\\/]/).pop()}` : ''
  const rtLabel = runtime === 'antigravity' ? 'Antigravity' : 'Claude Code'
  const actionLabel = mode === 'review' ? 'review' : mode === 'cue' ? `cue “${cueName}”` : 'handoff'
  let msg = `Opening ${actionLabel} in ${rtLabel}${where} (prefilled, not sent)…${data?.dryRun ? ' (dry run)' : ''}`
  if (runtime === 'antigravity' && (!data?.keystrokesUsed || data?.keystrokeFailed)) {
    msg = `Antigravity activated (prompt copied). Press ⌘N then ⌘V to paste ${actionLabel}!`
  }
  toast(ok ? msg : data?.error || `${actionLabel} failed`, data?.keystrokeFailed ? 8000 : 5000)
}

function startHandoff(mode = 'handoff', sessionId = '') {
  const r = sessionId ? items().find((x) => x.sessionId === sessionId) || selRow() : selRow()
  if (!r) return toast('Select a session first')
  if (mode === 'review' && !hasReviewTarget(r)) return toast('Select a worker with a branch or linked PR/MR to review')
  awaitingHandoff = { mode, sessionId: r.sessionId, name: r.name, cueName: '' }
  const label = mode === 'review' ? 'Review' : 'Hand off'
  toast(`${label} “${r.name}”: a antigravity · c claude (or Space/Enter) · Esc cancels`, 60000)
}

async function lifecycle(path, body, label, back) {
  const { ok, data } = await post(path, body)
  if (!ok) return toast(data.error || 'Failed')
  undo = back ? { label, run: back } : null
  toast(back ? `${label} · z to undo` : label)
  loadTree()
}

function unparkSel() {
  const r = selRow()
  if (!r) return
  if (!r.parked) return toast('Not parked (Shift+P parks it)')
  const prev = r.parked
  lifecycle('/api/unpark', { sessionId: r.sessionId }, `Unparked “${r.name}”`, () => post('/api/park', { sessionId: r.sessionId, ...prev, wake: prev.wake }))
}

function parkSel() {
  const r = selRow()
  if (!r) return
  if (r.parked) {
    const prev = r.parked
    return lifecycle('/api/unpark', { sessionId: r.sessionId }, `Unparked “${r.name}”`, () => post('/api/park', { sessionId: r.sessionId, ...prev }))
  }
  parking = { sessionId: r.sessionId, name: r.name }
  $('#parkHd').textContent = `Park “${r.name}”`
  for (const id of ['#parkReason', '#parkDate', '#parkNote']) $(id).value = ''
  $('#parkPr').checked = false
  $('#parkDate').disabled = false
  $('#ovPark').classList.add('on')
  $('#parkReason').focus()
}

function closePark() {
  parking = null
  $('#ovPark').classList.remove('on')
  document.activeElement?.blur()
}

async function commitPark() {
  const reason = $('#parkReason').value.trim()
  if (!reason) return toast('A park needs a one-line reason')
  const { sessionId, name } = parking
  const wakePr = $('#parkPr').checked
  const date = $('#parkDate').value.trim()
  if (!wakePr && date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('Wake date must be YYYY-MM-DD, or blank')
  const wake = wakePr ? { type: 'pr' } : date ? { type: 'date', value: date } : null
  const body = { sessionId, reason, wake, handoffNote: $('#parkNote').value }
  closePark()
  await lifecycle('/api/park', body, `Parked “${name}”`, () => post('/api/unpark', { sessionId }))
}

function doneSel() {
  const r = selRow()
  if (!r) return
  const done = !r.done
  lifecycle('/api/done', { sessionId: r.sessionId, done }, done ? `Marked “${r.name}” done` : `Brought back “${r.name}”`, () => post('/api/done', { sessionId: r.sessionId, done: !done }))
}

/** "I've seen it": a Ready for review card sits as Idle until it has a new result. The selection moves to the next card to review. */
async function ackSel() {
  const r = selRow()
  if (!r) return toast('Nothing to acknowledge')
  if (r.acknowledged) return toast('Already acknowledged')
  if (!r.readyForReview) return toast('Only a Ready for review card can be acknowledged')
  const { sessionId, resultAt, name } = r
  const ready = items().filter((x) => x.readyForReview)
  const at = ready.findIndex((x) => x.sessionId === sessionId)
  const next = at < 0 ? null : ready[at + 1] || ready[at - 1]
  if (next) sel = next.sessionId
  await lifecycle('/api/ack', { sessionId, resultAt }, `Acknowledged “${name}”`, async () => {
    await post('/api/ack', { sessionId, ack: false })
    sel = sessionId
    render()
  })
}

async function undoLast() {
  if (!undo) return toast('Nothing to undo')
  const { label, run } = undo
  undo = null
  await run()
  toast(`Undid: ${label}`)
  loadTree()
}

for (const id of ['#parkReason', '#parkDate', '#parkNote']) {
  $(id).addEventListener('keydown', (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') closePark()
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || id !== '#parkNote')) { e.preventDefault(); commitPark() }
  })
}
$('#parkPr').addEventListener('change', (e) => {
  $('#parkDate').disabled = e.target.checked
  if (e.target.checked) $('#parkDate').value = ''
})
$('#parkGo').addEventListener('click', () => parking && commitPark())

$('#flt').addEventListener('input', (e) => { filter = e.target.value; if (rawTree) applyTree() })
$('#flt').addEventListener('keydown', (e) => {
  e.stopPropagation()
  if (e.key === 'Escape') { e.target.value = ''; e.target.dispatchEvent(new Event('input')); e.target.blur() }
  else if (e.key === 'Enter') e.target.blur()
})

async function commitRename() {
  const id = renaming
  const val = $('#renIn')?.value
  renaming = null
  if (val === undefined) return // no box on screen: an empty name would erase the custom one
  const r = items().find((x) => x.sessionId === id)
  // Typing the app's own title back is the same as clearing the overlay.
  await post('/api/rename', { sessionId: id, name: r && val.trim() === r.title ? '' : val })
}

async function classifySel(role) {
  if (view === 'costs') return classifyCostSel(role)
  const r = selRow()
  if (!r) return
  const { ok, data } = await post('/api/classify', { sessionId: r.sessionId, role })
  toast(ok ? (role ? `“${r.name}” is now ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}` : `“${r.name}” unclassified`) : data.error || 'Classify failed')
  if (ok && r) {
    r.role = role || 'unclassified'
    render()
  }
  loadTree()
}

async function classifyGroup() {
  const todo = tree.unclassified.filter((r) => !r.suggested)
  for (const r of todo) await post('/api/classify', { sessionId: r.sessionId, role: 'worker' })
  toast(todo.length ? `Classified ${todo.length} as workers` : 'Nothing to classify')
  loadTree()
}

/** Sessions that could become workers of `mgr`: unclassified ones, and workers of other managers. */
function pickCandidates(mgr) {
  const mine = new Set(mgr.children.map((c) => c.sessionId))
  return [...tree.unclassified, ...tree.orphans, ...tree.managers.filter((m) => m.sessionId !== mgr.sessionId).flatMap((m) => m.children)].filter((r) => !mine.has(r.sessionId))
}

function pickRows() {
  const f = $('#pickIn').value.trim().toLowerCase()
  return pick.rows.filter((r) => !f || `${r.name} ${r.title} ${r.project}`.toLowerCase().includes(f))
}

function renderPick() {
  const rows = pickRows()
  pick.idx = Math.min(pick.idx, Math.max(0, rows.length - 1))
  $('#pickHd').textContent = pick.target ? `Assign “${pick.target.name}” to a manager` : `Attach to “${pick.mgr.name}” (${pick.checked.size} ticked)`
  $('#pickHint').textContent = pick.target ? '↑↓ move · Enter assign · Esc cancel' : '↑↓ move · Enter tick · ⌘/Ctrl+Enter attach · Esc cancel'
  $('#pickGo').style.display = pick.target ? 'none' : 'inline-block'
  const [k0, k1] = windowAround(pick.idx, rows.length, fitCount(Math.min(innerHeight * 0.46, 380), 30)) // no scrollbar: a window that holds the highlight
  $('#pickList').innerHTML =
    rows.map((r, i) => i < k0 || i >= k1 ? '' : `<div class="pk${i === pick.idx ? ' cur' : ''}" data-i="${i}"><span class="bx">${pick.target ? '→' : pick.checked.has(r.sessionId) ? '[x]' : '[ ]'}</span><span>${esc(r.name)}</span><span class="ap">${esc(r.project)}${!pick.target && r.role === 'worker' ? ' · worker elsewhere' : ''}</span></div>`).join('') + (k1 - k0 < rows.length ? `<div class="empty" style="font-size:12px;padding:6px 4px">${k0 + 1}–${k1} of ${rows.length} · ↑↓ for more</div>` : '') ||
    '<div class="empty" style="font-size:13px;padding:12px 4px">No matches.</div>'
}

function openPick() {
  const mgr = selRow()
  if (view === 'tree' && mgr && mgr.role !== 'manager' && mgr.role !== 'interface') {
    // A worker (or unclassified session) is selected: choose its manager, skipping the one it already has.
    const rows = tree.managers.filter((m) => m.sessionId !== mgr.sessionId && !m.children.some((c) => c.sessionId === mgr.sessionId))
    if (!rows.length) return toast('No other managers to assign to · classify one with c m')
    pick = { target: mgr, rows, idx: 0 }
    $('#pickIn').value = ''
    $('#ovPick').classList.add('on')
    renderPick()
    return $('#pickIn').focus()
  }
  if (view !== 'tree' || mgr?.role !== 'manager') return toast('Select a manager or a worker in the role tree first (t)')
  pick = { mgr, rows: pickCandidates(mgr), checked: new Set(), idx: 0 }
  $('#pickIn').value = ''
  $('#ovPick').classList.add('on')
  renderPick()
  $('#pickIn').focus()
}

function closePick() {
  pick = null
  $('#ovPick').classList.remove('on')
  $('#pickIn').blur()
}

async function assignTo(mgr) {
  const { target } = pick
  closePick()
  const { ok, data } = await post('/api/classify', { sessionId: target.sessionId, role: 'worker', parent: mgr.sessionId })
  toast(ok ? `“${target.name}” is now a worker of “${mgr.name}”` : data.error || 'Assign failed')
  loadTree()
}

async function commitPick() {
  if (pick.target) return
  const { mgr, checked } = pick
  closePick()
  if (!checked.size) return toast('Nothing ticked')
  for (const id of checked) await post('/api/classify', { sessionId: id, role: 'worker', parent: mgr.sessionId })
  toast(`Attached ${checked.size} to “${mgr.name}”`)
  loadTree()
}

$('#pickIn').addEventListener('input', () => { pick.idx = 0; renderPick() })
$('#pickIn').addEventListener('keydown', (e) => {
  e.stopPropagation()
  const rows = pickRows()
  if (e.key === 'Escape') closePick()
  else if (e.key === 'ArrowDown') { e.preventDefault(); pick.idx = Math.min(rows.length - 1, pick.idx + 1); renderPick() }
  else if (e.key === 'ArrowUp') { e.preventDefault(); pick.idx = Math.max(0, pick.idx - 1); renderPick() }
  else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commitPick() }
  else if (e.key === 'Enter') {
    e.preventDefault()
    const r = rows[pick.idx]
    if (r && pick.target) return assignTo(r)
    if (r) pick.checked.has(r.sessionId) ? pick.checked.delete(r.sessionId) : pick.checked.add(r.sessionId)
    renderPick()
  }
})
$('#pickList').addEventListener('click', (e) => {
  const row = e.target.closest('.pk')
  const r = row && pickRows()[Number(row.dataset.i)]
  if (!r) return
  if (pick.target) return assignTo(r)
  pick.checked.has(r.sessionId) ? pick.checked.delete(r.sessionId) : pick.checked.add(r.sessionId)
  pick.idx = Number(row.dataset.i)
  renderPick()
})
$('#pickGo').addEventListener('click', () => pick && commitPick())

function toggleDoneShown() {
  if (view !== 'tree') return toast('D shows or hides done sessions on the Roles page (t)')
  setShowDone(!showDone)
  toast(showDone ? 'Roles: done sessions from the last 7 days shown · d brings one back' : 'Roles: done sessions hidden · / searches them')
}

function toggleParkedShown() {
  if (view !== 'tree') return toast('v shows or hides parked sessions on the Roles page (t)')
  setShowParked(!showParked)
  toast(showParked ? 'Roles: parked sessions shown' : 'Roles: parked sessions hidden · p lists them')
}

/** `m` / `w` (or their palette entries): the queue role filter; the same key clears it. */
function toggleRoleKey(k) {
  if (view !== 'queue') return toast('The role filter applies to the queue (h)')
  const next = toggleRole(roleFilter, k === 'm' ? 'manager' : 'worker')
  setRoleFilter(next)
  toast(next ? `Showing ${next}s only · ${k} again clears` : 'Role filter off')
}

/** `h` (or its palette entry): cycle the queue harness filter (All -> Claude -> Antigravity -> All). */
function cycleHarnessKey() {
  if (view !== 'queue') return toast('The harness filter applies to the queue (1 / q)')
  const order = ['', ...HARNESS_FILTERS]
  const next = order[(order.indexOf(harnessFilter) + 1) % order.length]
  setHarnessFilter(next)
  toast(next ? `Showing ${next === 'antigravity' ? 'Antigravity' : 'Claude Code'} only · h cycles` : 'Harness filter off')
}

function toggleHarnessChoice(h) {
  if (view !== 'queue') return toast('The harness filter applies to the queue (1 / q)')
  const next = toggleHarness(harnessFilter, h)
  setHarnessFilter(next)
  toast(next ? `Showing ${next === 'antigravity' ? 'Antigravity' : 'Claude Code'} only` : 'Harness filter off')
}

/** `v` in Queue (or `f s` / `toggle-subagents`): show or hide sub-agents (Antigravity swarm/subagent sessions). */
function toggleSubagentsHidden() {
  if (view !== 'queue') return toast('The sub-agents filter applies to the queue (1 / q)')
  setHideSubagents(!hideSubagents)
  toast(hideSubagents ? 'Queue: sub-agents hidden · v again shows them' : 'Queue: sub-agents shown')
}

/** `l` (or the lanes chip / `queue-lanes`): the queue as three lanes or as the single list; remembered. */
function setLanes(on) {
  lanesOn = on
  try { localStorage.setItem('zarvis.lanes', on ? '1' : '0') } catch { /* storage blocked */ }
  laneAt = [0, 0, 0] // the new layout opens at the top, then follows the selection
  laneAnchors = []
  render()
}
function toggleLanesKey() {
  if (view !== 'queue') return toast('Lanes apply to the queue (1 / q)')
  setLanes(!lanesOn)
  toast(!lanesOn ? 'Queue: single list · l for lanes' : useLanes() ? 'Queue: three lanes · l for the single list' : 'Queue: lanes on, but the window is too narrow · widen it, or l for the list')
}

/** `0` / `f x`: clear all active queue filters. */
function clearQueueFilters() {
  if (view !== 'queue') return toast('Queue filters apply to the queue (1 / q)')
  if (!projects.length && !roleFilter && !harnessFilter && !hideSubagents) return toast('No active queue filters')
  if (projects.length) setProject('')
  if (roleFilter) setRoleFilter('')
  if (harnessFilter) setHarnessFilter('')
  if (hideSubagents) setHideSubagents(false)
  toast('Queue filters cleared')
}

const startFilter = () => {
  if (view !== 'queue') return toast('Queue filters apply to the queue (1 / q)')
  awaitingFilter = true
  toast('Filter: c claude · a antigravity · m managers · w workers · s sub-agents · x clear', 60000)
}

const stepProject = (d) => setProject(cycleProject(projectList().map((p) => p.project), activeProjects(), d))
// g: the project picker (the palette in # mode, All first). G: All, or straight back to the projects you left.
let lastProjects = []
const pickProject = () => openPalette('#')
function toggleAllProjects() {
  const cur = activeProjects()
  if (cur.length) { lastProjects = cur; return setProject('') }
  const back = resolveProjects(lastProjects, projectList())
  if (back.length) return setProjects(back)
  toast('Showing all projects · g picks one')
}
const startRename = () => (selRow() ? ((renaming = sel), render()) : toast('Select a session to rename'))
const startClassify = () => {
  const r = view === 'costs' ? csDrill && csItems()[csSel] : selRow()
  if (!r) return toast(view === 'costs' ? 'Open a row first (Enter), then select a session to classify' : 'Select a session to classify')
  awaitingRole = true
  const hint = r.suggested ? `c confirm (${r.suggested}) · ` : ''
  toast(`Classify: ${hint}i interface · m manager · w worker · x clear`)
}
const startNew = () => {
  awaitingNew = true
  awaitingNewRuntime = false
  pendingNewRole = ''
  toast('New session as: i interface · m manager · w worker · p plain · Esc cancels', 60000)
}

/** `i`: select the interface session; with several, each press goes to the next one. */
function jumpToInterface() {
  const all = items().filter((r) => r.role === 'interface')
  if (!all.length) return toast('No interface session')
  const i = all.findIndex((r) => r.sessionId === sel)
  sel = all[(i + 1) % all.length].sessionId
  render()
}

let lastSideSel = null
let lastListSel = null
function hopColumn(dir) {
  if (view !== 'queue' && view !== 'tree') return
  // In lanes, ← / → step lane to lane; ← from the first lane goes on to the interface panel below.
  if (view === 'queue' && laneInfo && laneInfo.ids.some((l) => l.includes(sel))) {
    const to = hopLane(laneInfo.ids, shownSlices(), sel, dir)
    if (!to) return
    if (to.id) { sel = to.id; return render() }
  }
  const sideItems = view === 'tree' ? ckItems() : visibleQueue().filter((r) => r.role === 'interface')
  const listItems = view === 'tree' ? nodes : visibleQueue().filter((r) => r.role !== 'interface')
  if (dir < 0 && sideItems.length) {
    if (!sideItems.some((x) => x.sessionId === sel)) lastListSel = sel
    sel = (sideItems.find((x) => x.sessionId === lastSideSel) || sideItems[0]).sessionId
    render()
  } else if (dir > 0 && listItems.length) {
    if (!listItems.some((x) => x.sessionId === sel)) lastSideSel = sel
    sel = (listItems.find((x) => x.sessionId === lastListSel) || listItems[0]).sessionId
    render()
  }
}

function move(d) {
  const list = items()
  const i = list.findIndex((r) => r.sessionId === sel)
  const n = Math.min(list.length - 1, Math.max(0, i + d))
  if (list[n]) sel = list[n].sessionId
  render()
}

// ---- Command palette (Cmd/Ctrl-K): sessions and every key action, fuzzy-searched ----
const nextViewCmd = (d) => setView(nextView(view, d))
/** One handler per command id: each calls the same function its key does. */
const RUN = {
  'view-queue': () => setView('queue'),
  'view-tree': () => setView('tree'),
  'view-parked': () => setView('parked'),
  'view-schedule': () => setView('schedule'),
  'view-costs': () => setView('costs'),
  'costs-by-manager': () => setCostGroup('manager'),
  'costs-by-project': () => setCostGroup('project'),
  'costs-today': () => setCostRange('today'),
  'costs-7d': () => setCostRange('7d'),
  'costs-30d': () => setCostRange('30d'),
  'costs-all': () => setCostRange('all'),
  'costs-provider-all': () => setCostProvider('all'),
  'costs-provider-anthropic': () => setCostProvider('anthropic'),
  'costs-provider-gcp': () => setCostProvider('gcp'),
  'schedule-wider': () => zoomSched(1),
  'schedule-narrower': () => zoomSched(-1),
  'view-next': () => nextViewCmd(1),
  'view-prev': () => nextViewCmd(-1),
  search: () => (view !== 'queue' ? $('#flt').focus() : toast('Search applies to the Roles and Parked views (t, p)')),
  'project-pick': () => pickProject(),
  'project-toggle': () => toggleAllProjects(),
  'project-next': () => stepProject(1),
  'project-prev': () => stepProject(-1),
  'project-all': () => setProject(''),
  'role-manager': () => toggleRoleKey('m'),
  'role-worker': () => toggleRoleKey('w'),
  'harness-claude': () => toggleHarnessChoice('claude'),
  'harness-antigravity': () => toggleHarnessChoice('antigravity'),
  'harness-cycle': cycleHarnessKey,
  'toggle-subagents': toggleSubagentsHidden,
  'queue-lanes': toggleLanesKey,
  'queue-scroll': toggleLaneScroll,
  'clear-filters': clearQueueFilters,
  'toggle-parked': toggleParkedShown,
  'toggle-done': toggleDoneShown,
  open: openSel,
  interface: jumpToInterface,
  rename: () => (items().length ? startRename() : toast('Nothing to rename')),
  park: () => (items().length ? parkSel() : toast('Nothing to park')),
  unpark: unparkSel,
  done: () => (items().length ? doneSel() : toast('Nothing to mark done')),
  ack: () => (items().length ? ackSel() : toast('Nothing to acknowledge')),
  undo: undoLast,
  attach: openPick,
  'handoff-claude': () => { const r = selRow(); return r ? launchHandoff('handoff', r.sessionId, 'claude') : toast('Select a session first') },
  'handoff-agy': () => { const r = selRow(); return r ? launchHandoff('handoff', r.sessionId, 'antigravity') : toast('Select a session first') },
  'review-claude': () => { const r = selRow(); return hasReviewTarget(r) ? launchHandoff('review', r.sessionId, 'claude') : toast('Select a worker with a branch or linked PR/MR to review') },
  'review-agy': () => { const r = selRow(); return hasReviewTarget(r) ? launchHandoff('review', r.sessionId, 'antigravity') : toast('Select a worker with a branch or linked PR/MR to review') },
  'new-interface': () => newSession('interface', 'claude'),
  'new-interface-agy': () => newSession('interface', 'antigravity'),
  'new-manager': () => newSession('manager', 'claude'),
  'new-manager-agy': () => newSession('manager', 'antigravity'),
  'new-worker': () => newSession('worker', 'claude'),
  'new-worker-agy': () => newSession('worker', 'antigravity'),
  'new-plain': () => newSession('', 'claude'),
  'new-plain-agy': () => newSession('', 'antigravity'),
  'classify-interface': () => classifySel('interface'),
  'classify-manager': () => classifySel('manager'),
  'classify-worker': () => classifySel('worker'),
  'classify-clear': () => classifySel(''),
  'classify-group': () => (view === 'tree' ? classifyGroup() : toast('Classify all applies on the Roles page (t)')),
  rail: () => setRail(!railOpen),
  ticker: () => setTicker(!tickerOpen),
  events: () => setList(!listOpen),
  notifications: () => setNotifDrawer(!notifOpen),
  'toggle-keystrokes': toggleAgyKeystrokes,
  help: toggleHelp,
  update: openUpdate,
}

function toggleAgyKeystrokes() {
  agyKeystrokes = !agyKeystrokes
  try { localStorage.setItem('zarvis.antigravityKeystrokes', agyKeystrokes ? '1' : '0') } catch { /* storage blocked */ }
  toast(
    agyKeystrokes
      ? 'Antigravity auto-search keystrokes enabled (opt-in macOS automation)'
      : 'Antigravity auto-search keystrokes disabled (title will be copied to clipboard)'
  )
}

/** Every live session once: queue rows first, then tree-only ones (done sessions stay out; / finds those). */
function paletteSessions() {
  const seenIds = new Set()
  const out = []
  for (const r of [...queue, ...(rawTree ? [...flatten(rawTree), ...(rawTree.archived || [])] : [])]) {
    if (r.done || seenIds.has(r.sessionId)) continue
    seenIds.add(r.sessionId)
    out.push(r)
  }
  return out
}

// Prompt and last reply per session id, fetched when the palette opens so a query can match what a session was asked.
let promptText = {}
let cuesList = []
async function loadPrompts() {
  try {
    promptText = await (await fetch('/api/prompts')).json()
    if (palette) renderPalette(true)
  } catch {
    /* the palette still searches names, branches and notes */
  }
}
async function loadCues() {
  try {
    const d = await (await fetch('/api/cues')).json()
    cuesList = Array.isArray(d?.cues) ? d.cues : []
    if (palette) renderPalette(true)
  } catch {
    /* cues are optional */
  }
}
const withPrompts = (rows) => rows.map((r) => (promptText[r.sessionId] ? { ...r, prompt: promptText[r.sessionId].prompt, reply: promptText[r.sessionId].reply } : r))

const activePaletteCues = () => {
  const ps = (selRow()?.project ? [selRow().project] : activeProjects()).map((p) => p.toLowerCase())
  return cuesList.filter((c) => !c.project || !ps.length || ps.includes(c.project.toLowerCase()))
}
const paletteEntries = () => paletteSearch(palette.q, withPrompts(paletteSessions()), buildCommands(projectList().map((p) => p.project), activePaletteCues()), { stateLabel: (r) => STATE_LABEL[r.state] || r.state, schedules: schedList })

function markName(label, idx) {
  if (!idx.length) return esc(label)
  const on = new Set(idx)
  return [...label].map((ch, i) => (on.has(i) ? `<mark>${esc(ch)}</mark>` : esc(ch))).join('')
}

/** When the name did not match but the prompt or last reply did, a short quote of it so the hit explains itself. */
function promptWhy(raw, r, nameIdx) {
  if (nameIdx.length) return ''
  const t = raw.replace(/^[@>]/, '').trim().split(/\s+/).find((w) => w.length >= 3 && ((r.prompt || '').toLowerCase().includes(w.toLowerCase()) || (r.reply || '').toLowerCase().includes(w.toLowerCase())))
  if (!t) return ''
  const src = (r.prompt || '').toLowerCase().includes(t.toLowerCase()) ? r.prompt : r.reply
  const at = Math.max(0, src.toLowerCase().indexOf(t.toLowerCase()) - 30)
  return `“${at ? '…' : ''}${src.slice(at, at + 90)}…”`
}

function renderPalette(force) {
  if (!palette) return
  const entries = paletteEntries()
  const h = keepHighlight(entries, palette.key, palette.idx)
  palette.key = h.key
  palette.idx = h.idx
  palette.entries = entries
  const sig = JSON.stringify([entries.map((e) => [e.key, e.label, e.type === 'session' ? [e.ref.state, e.ref.project, e.ref.branch || e.ref.worktree, e.ref.role, !!e.ref.parked, e.ref.parked?.reason, (e.ref.links || []).map((l) => l.url).join(' ')] : e.type === 'schedule' ? [e.ref.desc, e.ref.next, e.ref.owner?.name, e.ref.owner?.gone] : e.ref.key]), h.idx])
  if (!force && sig === palette.sig) return // a live push that changes nothing visible leaves the list alone
  palette.sig = sig
  const list = $('#palList')
  // No scrollbar: show the rows that fit, a window that always contains the highlight.
  const [w0, w1] = windowAround(h.idx, entries.length, fitCount(Math.min(innerHeight * 0.52, 420), 36))
  list.innerHTML =
    entries
      .map((e, i) => {
        if (i < w0 || i >= w1) return ''
        const cur = i === h.idx ? ' cur' : ''
        if (e.type === 'command' && palette.q.startsWith('#')) {
          const p = e.ref.id === 'project-all' ? null : projectList().find((x) => x.project === e.ref.id.slice(8))
          const counts = p ? [p.blocked ? `<b class="nd">${p.blocked} need</b>` : '', p.working ? `<b class="rn">${p.working} run</b>` : ''].filter(Boolean).join(' · ') : ''
          const here = (e.ref.id === 'project-all' ? !activeProjects().length : activeProjects().includes(e.ref.id.slice(8))) ? `<span class="pk2">${activeProjects().length > 1 ? 'selected' : 'current'}</span>` : ''
          return `<div class="pl prj${cur}" role="option" id="pl${i}" data-i="${i}" aria-selected="${!!cur}"><span class="pt">${e.ref.id === 'project-all' ? '◎ all' : '▣ project'}</span><span class="pn">${markName(e.label, e.idx)}</span><span class="ps">${counts}</span>${here}</div>`
        }
        if (e.type === 'command') return `<div class="pl cmd${cur}" role="option" id="pl${i}" data-i="${i}" aria-selected="${!!cur}"><span class="pt">${esc(e.ref.group)}</span><span class="pn">${markName(e.label, e.idx)}</span>${e.ref.key ? `<span class="pk2">${e.ref.key.split(' ').map((k) => `<kbd>${esc(k)}</kbd>`).join(' ')}</span>` : ''}</div>`
        if (e.type === 'schedule') return `<div class="pl sch${cur}" role="option" id="pl${i}" data-i="${i}" aria-selected="${!!cur}"><span class="pt">⏱ schedule</span><span class="pn">${markName(e.label, e.idx)}</span><span class="pm">${esc([e.ref.desc, e.ref.owner ? `↳ ${e.ref.owner.name}${e.ref.owner.gone ? ' (session gone)' : ''}` : ''].filter(Boolean).join(' › '))}</span><span class="ps">${e.ref.next ? esc(`next ${clockLabel(e.ref.next)}`) : 'never'}</span></div>`
        const r = e.ref
        const where = showsWhere(r) ? r.branch || r.worktree || '' : ''
        const why = promptWhy(palette.q, r, e.idx)
        return `<div class="pl ses s-${esc(r.state)}${cur}" role="option" id="pl${i}" data-i="${i}" aria-selected="${!!cur}"><span class="pt">${ICON[r.role] || '?'} ${esc(r.role)}</span><span class="pn">${markName(e.label, e.idx)}</span><span class="pm">${esc([r.project, where, r.parked?.reason, r.links?.length ? `↗ ${r.links[0].label}${r.links.length > 1 ? ` +${r.links.length - 1}` : ''}` : '', why].filter(Boolean).join(' › '))}</span><span class="ps">${esc(r.parked ? 'parked' : STATE_LABEL[r.state] || r.state)}</span></div>`
      })
      .join('') + (w1 - w0 < entries.length ? `<div class="pe">${w0 + 1}–${w1} of ${entries.length} · ↑↓ for more</div>` : '') || '<div class="pe">No matches.</div>'
  $('#palIn').setAttribute('aria-activedescendant', `pl${h.idx}`)
}

function openPalette(prefix = '') {
  if (palette || renaming || pick || parking) return
  $('#ovHelp').classList.remove('on')
  palette = { q: prefix, key: '', idx: 0, sig: '', entries: [], back: document.activeElement }
  $('#palIn').value = prefix
  if (prefix === '#') { // the project picker starts on the current project (the first, with several)
    const cur = activeProjects()[0]
    palette.key = cur ? `c:project:${cur}` : 'c:project-all'
  }
  $('#ovPal').classList.add('on')
  renderPalette(true)
  $('#palIn').focus()
  loadPrompts()
  loadCues()
}

function closePalette(restore = true) {
  if (!palette) return
  const back = palette.back
  palette = null
  $('#ovPal').classList.remove('on')
  $('#palIn').blur()
  if (restore && back && back !== document.body && document.contains(back)) back.focus()
}

/** Select a session the way clicking its row does; widen the view first when a filter or the view itself hides it. */
function jumpToSession(id) {
  if (view === 'schedule' || view === 'costs') setView('queue') // neither lists sessions
  const visible = () => items().some((x) => x.sessionId === id)
  if (!visible()) {
    const row = paletteSessions().find((x) => x.sessionId === id)
    if (view === 'queue') {
      if (roleFilter) setRoleFilter('')
      if (!visible() && harnessFilter) setHarnessFilter('')
      if (!visible() && hideSubagents) setHideSubagents(false)
      if (!visible() && projects.length) setProject('')
      if (!visible() && !queue.some((x) => x.sessionId === id)) setView(row?.parked ? 'parked' : 'tree')
    } else {
      if (filter) { filter = ''; $('#flt').value = ''; if (rawTree) applyTree() }
      if (projects.length) setProject('')
      if (!visible()) setView(row?.parked ? 'parked' : queue.some((x) => x.sessionId === id) ? 'queue' : 'tree')
    }
  }
  sel = id
  render()
}

/** Shift+Enter or a Shift / Cmd / Ctrl click on a project in the palette adds it to the filter or takes it out, and keeps the palette open to pick more. */
function togglePaletteProject(i) {
  const e = palette?.entries[i]
  if (e?.type !== 'command' || !e.ref.id.startsWith('project:')) return false
  const name = e.ref.id.slice(8)
  setProjects(toggleProject(activeProjects(), name))
  toast(activeProjects().length ? `Projects: ${activeProjects().join(', ')}` : 'Showing all projects')
  renderPalette(true)
  return true
}

function runPalette(i) {
  const e = palette?.entries[i]
  if (!e) return
  closePalette()
  if (e.type === 'session') return jumpToSession(e.ref.sessionId)
  if (e.type === 'schedule') return selectLane(e.ref.name)
  const id = e.ref.id
  if (id.startsWith('project:')) return setProject(id.slice(8))
  if (id.startsWith('cue:')) {
    const cueName = id.slice(4)
    const r = selRow()
    awaitingHandoff = { mode: 'cue', sessionId: r?.sessionId || '', name: r?.name || 'new session', cueName }
    toast(`Cue “${cueName}”: a antigravity · c claude (or Space/Enter) · Esc cancels`, 60000)
    return
  }
  RUN[id]?.()
}

window.addEventListener('keydown', (e) => {
  if (!(e.key === 'k' || e.key === 'K') || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (renaming || pick || parking) return // never from inside the rename box, nor over another dialog
  e.preventDefault()
  e.stopPropagation()
  palette ? closePalette() : openPalette()
}, true)

$('#palIn').addEventListener('input', (e) => { palette.q = e.target.value; palette.key = ''; palette.idx = 0; renderPalette() })
$('#palIn').addEventListener('keydown', (e) => {
  e.stopPropagation()
  if (!palette) return
  const move = (d) => { e.preventDefault(); palette.idx = stepHighlight(palette.entries, palette.idx, d); palette.key = palette.entries[palette.idx]?.key || ''; renderPalette() }
  if (e.key === 'Escape') { e.preventDefault(); closePalette() }
  else if (e.key === 'ArrowDown' || (e.ctrlKey && (e.key === 'n' || e.key === 'N'))) move(1)
  else if (e.key === 'ArrowUp' || (e.ctrlKey && (e.key === 'p' || e.key === 'P'))) move(-1)
  else if (e.key === 'Enter') { e.preventDefault(); if (!(e.shiftKey && togglePaletteProject(palette.idx))) runPalette(palette.idx) }
  else if (e.key === 'Tab') e.preventDefault() // focus stays in the input
})
$('#palIn').addEventListener('blur', () => { if (palette) setTimeout(() => palette && $('#palIn').focus(), 0) }) // trap focus
$('#palList').addEventListener('mousedown', (e) => e.preventDefault()) // a click must not blur the input
$('#palList').addEventListener('click', (e) => { const r = e.target.closest('.pl'); if (r && !(multiClick(e) && togglePaletteProject(Number(r.dataset.i)))) runPalette(Number(r.dataset.i)) })
$('#palList').addEventListener('mousemove', (e) => {
  const r = e.target.closest('.pl')
  if (!r || !palette || Number(r.dataset.i) === palette.idx) return
  palette.idx = Number(r.dataset.i)
  palette.key = palette.entries[palette.idx]?.key || ''
  renderPalette()
})
$('#ovPal').addEventListener('mousedown', (e) => { if (e.target.id === 'ovPal') { e.preventDefault(); closePalette() } })
$('#palHint').addEventListener('click', () => (palette ? closePalette() : openPalette()))

// Tab is handled on window in the capture phase, like the other keyboard-first pages: nothing below (a pending
// n/c second key, a dialog's own handlers) can swallow it, so the browser never gets to move focus to its own UI.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return
  // Only a field being typed in (or an open dialog / the key sheet) keeps Tab for itself.
  if (e.target.closest?.('input,textarea,select,[contenteditable]') || pick || parking || $('#ovHelp').classList.contains('on')) return
  e.preventDefault()
  awaitingNew = false
  awaitingNewRuntime = false
  awaitingRole = false
  setView(nextView(view, e.shiftKey ? -1 : 1))
}, true)

document.addEventListener('keydown', (e) => {
  if (pick || parking || palette) return
  // Enter and Space press the focused Notification Center button; they must not open the selected session instead.
  if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#notifDrawer button, #notifBtn')) return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (renaming && view === 'costs') {
    if (e.key === 'Enter') { e.preventDefault(); commitCostRename() }
    else if (e.key === 'Escape') { e.preventDefault(); renaming = null; renderCosts(true) }
    return
  }
  if (renaming) {
    if (e.key === 'Enter') { e.preventDefault(); commitRename() }
    else if (e.key === 'Escape') { renaming = null; render() }
    return
  }
  if (awaitingNew) {
    awaitingNew = false
    if (e.key === 'Escape') {
      $('#toast').classList.remove('on')
      return
    }
    const role = { i: 'interface', m: 'manager', w: 'worker', p: '', Enter: '' }[e.key]
    if (role !== undefined) {
      e.preventDefault()
      pendingNewRole = role
      awaitingNewRuntime = true
      const roleName = role ? role : 'plain session'
      toast(`New ${roleName}: a antigravity · c claude (or Space/Enter) · Esc cancels`, 60000)
      return
    }
    $('#toast').classList.remove('on')
    return
  }
  if (awaitingNewRuntime) {
    awaitingNewRuntime = false
    $('#toast').classList.remove('on')
    if (e.key === 'Escape') return
    const runtime = { a: 'antigravity', A: 'antigravity', c: 'claude', C: 'claude', ' ': 'claude', Spacebar: 'claude', Enter: 'claude' }[e.key]
    if (runtime !== undefined) {
      e.preventDefault()
      newSession(pendingNewRole, runtime)
      return
    }
    return
  }
  if (awaitingHandoff) {
    const h = awaitingHandoff
    awaitingHandoff = null
    $('#toast').classList.remove('on')
    if (e.key === 'Escape') return
    const runtime = { a: 'antigravity', A: 'antigravity', c: 'claude', C: 'claude', ' ': 'claude', Spacebar: 'claude', Enter: 'claude' }[e.key]
    if (runtime !== undefined) {
      e.preventDefault()
      launchHandoff(h.mode, h.sessionId, runtime, h.cueName)
      return
    }
    return
  }
  if (awaitingRole) {
    awaitingRole = false
    $('#toast').classList.remove('on')
    const r = selRow()
    const roleMap = { i: 'interface', m: 'manager', w: 'worker', x: '', ...(r?.suggested ? { c: r.suggested, Enter: r.suggested, y: r.suggested } : {}) }
    const role = roleMap[e.key]
    if (role !== undefined) { e.preventDefault(); classifySel(role) }
    return
  }
  if (awaitingFilter) {
    awaitingFilter = false
    $('#toast').classList.remove('on')
    if (e.key === 'Escape') return
    if (e.key === 'c') { e.preventDefault(); return toggleHarnessChoice('claude') }
    if (e.key === 'a') { e.preventDefault(); return toggleHarnessChoice('antigravity') }
    if (e.key === 'm' || e.key === 'w') { e.preventDefault(); return toggleRoleKey(e.key) }
    if (e.key === 's' || e.key === 'v') { e.preventDefault(); return toggleSubagentsHidden() }
    if (e.key === 'x' || e.key === '0') { e.preventDefault(); return clearQueueFilters() }
    return
  }
  const help = $('#ovHelp')
  if (e.key === 'Escape' && notifOpen) { e.preventDefault(); return setNotifDrawer(false) }
  if (view === 'costs' && !help.classList.contains('on') && ['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Backspace'].includes(e.key)) {
    e.preventDefault()
    return e.key === 'Enter' ? enterCost() : e.key === 'Escape' || e.key === 'Backspace' ? leaveCost() : moveCost(e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)
  }
  if (e.key === 'Escape') return help.classList.remove('on')
  if (e.key === '?') return toggleHelp()
  if (e.key === 'PageDown' || e.key === ']') { e.preventDefault(); return help.classList.contains('on') ? helpFlip(1) : flipPage(1) }
  if (e.key === 'PageUp' || e.key === '[') { e.preventDefault(); return help.classList.contains('on') ? helpFlip(-1) : flipPage(-1) }
  if (view === 'schedule' && ['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) {
    e.preventDefault()
    return e.key === 'Enter' ? openLane() : moveLane(e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)
  }
  if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); move(1) }
  else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); move(-1) }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); hopColumn(-1) }
  else if (e.key === 'ArrowRight') { e.preventDefault(); hopColumn(1) }
  else if (e.key === 'Enter') { e.preventDefault(); openSel() }
  else if (e.key === 'a') { e.preventDefault(); openPick() }
  else if (e.key === 'P' && items().length) { e.preventDefault(); parkSel() }
  else if (e.key === 'd' && items().length) { e.preventDefault(); doneSel() }
  else if (e.key === 'u') { e.preventDefault(); unparkSel() }
  else if (e.key === 'y' && (view === 'queue' || view === 'tree' || view === 'parked')) { e.preventDefault(); ackSel() }
  else if (e.key === 'z') { e.preventDefault(); undoLast() }
  else if (e.key === 'p') setView('parked')
  else if (e.key === 's') setView('schedule')
  else if (e.key === '$') setView('costs')
  else if (e.key === 'v' && view === 'costs') { e.preventDefault(); setCostGroup(costGroup === 'manager' ? 'project' : 'manager') }
  else if (e.key === 'v' && view === 'queue') { e.preventDefault(); toggleSubagentsHidden() }
  else if (e.key === '-') zoomSched(1)
  else if (e.key === '=' || e.key === '+') zoomSched(-1)
  else if (e.key === '/' && view !== 'queue') { e.preventDefault(); $('#flt').focus() }
  else if (e.key === 'b') { e.preventDefault(); setRail(!railOpen) }
  else if (e.key === 'l') { e.preventDefault(); toggleLanesKey() }
  else if (e.key === 'e') { e.preventDefault(); setTicker(!tickerOpen) }
  else if (e.key === 'E') { e.preventDefault(); setList(!listOpen) }
  else if (e.key === 'N') { e.preventDefault(); setNotifDrawer(!notifOpen) }
  else if (e.key === 'v') { e.preventDefault(); toggleParkedShown() }
  else if (e.key === 'D') { e.preventDefault(); toggleDoneShown() }
  else if (e.key === 'm' || e.key === 'w') { e.preventDefault(); toggleRoleKey(e.key) }
  else if (e.key === 'h') { e.preventDefault(); cycleHarnessKey() }
  else if (e.key === 'f') { e.preventDefault(); startFilter() }
  else if (e.key === '0') { e.preventDefault(); clearQueueFilters() }
  else if (e.key === 'g') { e.preventDefault(); pickProject() }
  else if (e.key === 'G') { e.preventDefault(); toggleAllProjects() }
  else if (e.key === 'i') { e.preventDefault(); jumpToInterface() }
  else if (e.key === '1') setView('queue')
  else if (e.key === '2') setView('tree')
  else if (e.key === '3') setView('parked')
  else if (e.key === '4') setView('schedule')
  else if (e.key === '5') setView('costs')
  else if (e.key === 't') setView('tree')
  else if (e.key === 'q') setView('queue')
  else if (e.key === 'c') { e.preventDefault(); startClassify() }
  else if (e.key === 'C' && view === 'tree') { e.preventDefault(); classifyGroup() }
  else if (e.key === 'r' && view === 'costs') { e.preventDefault(); startCostRename() }
  else if (e.key === 'r' && items().length) { e.preventDefault(); startRename() }
  else if (e.key === 'H' && (view === 'queue' || view === 'tree' || view === 'parked')) { e.preventDefault(); startHandoff('handoff') }
  else if (e.key === 'R' && (view === 'queue' || view === 'tree' || view === 'parked')) { e.preventDefault(); startHandoff('review') }
  else if (e.key === 'n') { e.preventDefault(); startNew() }
})

document.querySelectorAll('.pill[data-view]').forEach((p) => p.addEventListener('click', () => setView(p.dataset.view)))
for (const el of [$('#list'), $('#side')]) {
  el.addEventListener('click', (e) => {
    const q = e.target.closest('.q')
    if (!q || e.target.tagName === 'INPUT') return
    const ho = e.target.closest('.ho')
    if (ho) {
      e.stopPropagation()
      sel = ho.dataset.id
      startHandoff('handoff', ho.dataset.id)
      return
    }
    const ack = e.target.closest('.ack')
    if (ack) {
      e.stopPropagation()
      sel = ack.dataset.id
      return void ackSel()
    }
    const kk = e.target.closest('.lkk')
    if (kk) return openManagerCost(kk.dataset.m)
    const ck = e.target.closest('.lkc')
    if (ck) { schSel = ck.dataset.n; schFollow = true; setView('schedule'); return }
    const er = e.target.closest('.ern')
    if (er) {
      post('/api/open', { sessionId: er.dataset.run }).then(({ ok, data }) => toast(ok ? 'Opening the earlier run…' : data.error || 'Could not open that run'))
      return
    }
    if (e.target.closest('.lk')) {
      // A web link chip opens its own tab; a file chip asks the server to open the file. Neither is a click on the row.
      const f = e.target.closest('.lkf')
      if (f) post('/api/open-link', { sessionId: q.dataset.id, url: f.dataset.u, reveal: e.shiftKey }).then(({ ok, data }) => toast(ok ? (data.mode === 'reveal' ? 'Showing the file…' : 'Opening the file…') + (data.dryRun ? ' (dry run)' : '') : data.error || 'Could not open the file'))
      return
    }
    sel = q.dataset.id
    followed = sel // a click never moves the lane under the pointer
    if (e.target.closest('.lkm')) openLk.has(sel) ? openLk.delete(sel) : openLk.add(sel)
    if (e.target.closest('.rp.has-det')) openRep.has(sel) ? openRep.delete(sel) : openRep.add(sel)
    if (e.target.closest('.bg')) openBg.has(sel) ? openBg.delete(sel) : openBg.add(sel)
    render()
  })
  el.addEventListener('dblclick', (e) => { if (e.target.closest('.ho, .ack')) return; if (e.target.closest('.q') && !e.target.closest('.lk, .lkm')) openSel() })
}
// ---- Update app: a banner when the app on disk changed, and a dialog that checks and hard-refreshes ----
let loadedVersion = ''
let latestVersion = ''
let bannerDismissed = ''
function noteVersion(v) {
  if (!v) return
  latestVersion = v
  if (!loadedVersion) loadedVersion = v // the version this page was loaded with
  const stale = v !== loadedVersion
  $('#updBanner').hidden = !stale || bannerDismissed === v
  if ($('#ovUpd').classList.contains('on')) paintUpdate()
}

/** Drop any cached copy (service workers, Cache Storage) and reload with a fresh URL. The files are already served no-store. */
if (/^\?v=\d+$/.test(location.search)) history.replaceState(null, '', location.pathname) // tidy the cache-busting query after a hard refresh

async function hardRefresh() {
  $('#updMsg').textContent = 'Refreshing…'
  try {
    for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister()
    for (const k of (await caches?.keys?.()) || []) await caches.delete(k)
  } catch { /* nothing cached, or not allowed: the reload below still fetches fresh */ }
  location.replace(`${location.pathname}?v=${Date.now()}`)
}

function paintUpdate() {
  const stale = latestVersion && latestVersion !== loadedVersion
  $('#updMsg').textContent = !latestVersion ? 'Could not check: the server did not answer.' : stale ? 'A new version is ready. Hard refresh to load it.' : "You're on the latest version."
  $('#updMeta').textContent = latestVersion ? `loaded ${loadedVersion || '—'} · on disk ${latestVersion}` : ''
}

async function openUpdate() {
  $('#ovHelp').classList.remove('on')
  $('#ovUpd').classList.add('on')
  $('#updMsg').textContent = 'Checking for a new version…'
  try {
    const r = await (await fetch('/api/version', { cache: 'no-store' })).json()
    noteVersion(r.version)
  } catch { /* paintUpdate says so */ }
  paintUpdate()
}
const closeUpdate = () => $('#ovUpd').classList.remove('on')
$('#updNow').addEventListener('click', hardRefresh)
$('#updClose').addEventListener('click', closeUpdate)
$('#ovUpd').addEventListener('click', (e) => { if (e.target.id === 'ovUpd') closeUpdate() })
// While the dialog is open it owns the keyboard (capture phase, so nothing underneath fires).
window.addEventListener('keydown', (e) => {
  if (!$('#ovUpd').classList.contains('on')) return
  if (e.key === 'Escape') closeUpdate()
  else if (e.key === 'Enter') hardRefresh()
  e.preventDefault()
  e.stopPropagation()
}, true)
$('#updGo').addEventListener('click', hardRefresh)
$('#updX').addEventListener('click', () => { bannerDismissed = latestVersion; $('#updBanner').hidden = true })

function toggleHelp() {
  $('#ovHelp').classList.toggle('on')
  fitHelp()
}

// The key sheet fits the window too: if its sections do not all fit, they become pages of their own.
let helpPage = 0
let helpPages = [[0, 1]]
function fitHelp() {
  const ov = $('#ovHelp')
  const box = ov.querySelector('.box')
  const sheet = box.querySelector('.sheet')
  const secs = [...sheet.children]
  sheet.classList.remove('paged')
  secs.forEach((x) => { x.hidden = false })
  const pg = $('#sheetPg')
  pg.hidden = true
  if (!ov.classList.contains('on')) return
  if (box.scrollHeight <= box.clientHeight + 1) { helpPages = [[0, secs.length]]; helpPage = 0; return }
  sheet.classList.add('paged') // one column, one page of sections at a time
  const hd = box.querySelector('.sheet-hd').offsetHeight
  const avail = box.clientHeight - hd - 70
  const heights = secs.map((x) => x.getBoundingClientRect().height + 16)
  helpPages = paginate(heights, secs.map(() => false), avail)
  helpPage = clampPage(helpPage, helpPages.length)
  showHelpPage()
}
function showHelpPage() {
  const secs = [...$('#ovHelp .sheet').children]
  const [a, b] = helpPages[helpPage]
  secs.forEach((x, i) => { x.hidden = i < a || i >= b })
  const pg = $('#sheetPg')
  pg.hidden = helpPages.length <= 1
  pg.textContent = `${pageLabel(helpPage, helpPages.length)} · ] [ or PageUp PageDown`
}
function helpFlip(dir) {
  const to = clampPage(helpPage + dir, helpPages.length)
  if (to === helpPage || helpPages.length <= 1) return
  helpPage = to
  showHelpPage()
}
$('#helpBtn').addEventListener('click', toggleHelp)
$('#ovHelp').addEventListener('click', (e) => { if (e.target.id === 'ovHelp') e.currentTarget.classList.remove('on') })

// Wait timers tick locally; the server only pushes when the queue changes.
setInterval(() => {
  const now = Date.now()
  document.querySelectorAll('.wt[data-since]').forEach((el) => {
    const since = Number(el.dataset.since)
    el.textContent = fmt(now - since)
    el.closest('.q').classList.toggle('od', !el.closest('.q').classList.contains('wk') && !el.closest('.q').dataset.nood && now - since > OVERDUE_MS)
  })
  updateAmbient(now)
  updateTelemetry(now)
  renderPager() // an overdue row on another page turns the pager red
  tickSchedule(now)
}, 1000)

// Idle telemetry in the header: a clock and a five-minute needs-you sparkline. Change-only DOM writes.
let sparkSamples = []
let lastSampleAt = 0
let sparkKey = ''
function updateTelemetry(now) {
  const clock = clockText(now)
  const el = $('#clock')
  if (el.textContent !== clock) el.textContent = clock
  if (now - lastSampleAt >= 5000) {
    lastSampleAt = now
    sparkSamples = pushSample(sparkSamples, attention(queue, now, OVERDUE_MS).count)
    const pts = sparkPoints(sparkSamples, 64, 18)
    if (pts !== sparkKey) {
      sparkKey = pts
      $('#sparkLine').setAttribute('points', pts)
    }
  }
}

// Boot-up: the header stagger and the scan line run once; then the class comes off so nothing replays.
setTimeout(() => document.body.classList.remove('booting'), 1600)

/** Re-trigger a one-shot flicker on a readout whose value just changed. */
function flicker(el) {
  el.classList.remove('flick')
  void el.getBoundingClientRect() // restart the animation
  el.classList.add('flick')
}

const live = (ok) => { document.querySelector('#conn .live').classList.toggle('off', !ok) }
const es = new EventSource('/api/events')
const HOOK_LABEL = { live: 'events live', stale: 'stale', absent: 'absent' }
function setHook(h) {
  const el = $('#hookst')
  const st = HOOK_LABEL[h?.status] ? h.status : 'unknown'
  el.className = `mono hk ${st}`
  hookStatus = h?.status || ''
  dialKey = ''
  updateDials(Date.now())
  el.textContent = `hook: ${HOOK_LABEL[st] || 'unknown'}`
  el.title =
    st === 'absent' ? 'No hook markers on disk: the hook never ran, or every session has ended'
    : st === 'unknown' ? 'Hook status unknown'
    : `Last hook event ${fmt(Date.now() - h.lastAt)} ago`
}
es.onmessage = (m) => {
  const d = JSON.parse(m.data)
  live(true)
  noteVersion(d.version)
  setHook(d.hook)
  claims = Array.isArray(d.claims) ? d.claims : []
  resources = Array.isArray(d.resources) ? d.resources : []
  pushPushed(d.events)
  handleSseNotifications(d)
  setQueue(d.queue)
}
es.onerror = () => live(false)
render()
loadTree()

// ---- Schedule: upcoming runs of scheduled jobs (npm run schedule). The server computes the run times; the track is
// built once from a base time and slid with one CSS variable set from the clock, so only a transform ever animates. ----
let schedList = [] // every job (light: no runs), refreshed every 30s in any view: the palette and the cards' clock chips
let schSel = '' // the selected lane's job name
let schFollow = false // the next draw moves to the page that holds the selected lane
const ownedJobs = (id) => (id ? schedList.filter((j) => j.owner && j.owner.session === id && !j.owner.gone) : [])
/** "11:07" today, "Wed 09:00" otherwise. */
function clockLabel(t) {
  const d = new Date(t)
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`
}
let zoom = DEFAULT_ZOOM
try { zoom = zoomOf(localStorage.getItem('zarvis.schedZoom')).id } catch { /* storage blocked */ }
let sch = null // { jobs, now0, skew, span }: the last fetch
let schBuilt = null // { sig, now0, span, trackMs, lanes: [{ job, el, cd, far, tks: [{ t, el }], nx }] }
let schPage = 0
let schPaged = { pages: 1, page: 0 }
let schSx = ''
const schNow = () => Date.now() + (sch?.skew || 0)

async function loadSchedule(force) {
  if (view !== 'schedule' || (document.hidden && !force)) return
  const want = zoom
  try {
    const d = await (await fetch(`/api/schedule?span=${zoomOf(want).ms}`)).json()
    if (view !== 'schedule' || want !== zoom || !Array.isArray(d?.jobs)) return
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
  schedList = jobs
  if (view !== 'schedule') render()
  renderPalette()
}
let schedSig = ''
async function loadScheduleList() {
  if (view === 'schedule' || document.hidden) return
  try {
    const d = await (await fetch('/api/schedule?light=1&span=10800000')).json()
    if (Array.isArray(d?.jobs)) setSchedList(d.jobs)
  } catch { /* the next poll tries again */ }
}
loadScheduleList()
setInterval(() => { loadSchedule(false); loadScheduleList() }, 30000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadSchedule(false) })

function zoomSched(dir) {
  if (view === 'costs') return setCostRange(stepRange(costRange, dir), dir)
  if (view !== 'schedule') return toast('The window applies to the Schedule view (s)')
  const to = stepZoom(zoom, dir)
  if (to === zoom) return toast(dir > 0 ? 'Widest window: 7d' : 'Narrowest window: 3h')
  zoom = to
  try { localStorage.setItem('zarvis.schedZoom', to) } catch { /* storage blocked */ }
  schPage = 0
  loadSchedule(true)
}
$('#scZoom').addEventListener('click', (e) => {
  const b = e.target.closest('[data-z]')
  if (!b || b.dataset.z === zoom) return
  zoom = zoomOf(b.dataset.z).id
  try { localStorage.setItem('zarvis.schedZoom', zoom) } catch { /* storage blocked */ }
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
function renderSchedule(force) {
  if (view !== 'schedule' || !sch) return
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
function tickSchedule(realNow, force) {
  if (view !== 'schedule' || !schBuilt || (document.body.classList.contains('tab-hidden') && !force)) return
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
  const el = $('#pager')
  const { page, pages } = schPaged
  const key = `s${page}/${pages}`
  if (el.dataset.key === key) return
  el.dataset.key = key
  el.hidden = pages <= 1
  el.className = 'pager'
  $('#pgTxt').textContent = pageLabel(page, pages)
  $('#pgAlert').textContent = ''
  $('#pgPrev').classList.toggle('dim', page === 0)
  $('#pgNext').classList.toggle('dim', page === pages - 1)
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
function selectLane(name) {
  schSel = name
  schFollow = true
  if (view !== 'schedule') return setView('schedule')
  renderSchedule(true)
}

/** j / k: move the selected lane through every job, across pages; Enter jumps to its owner. */
function moveLane(d) {
  const jobs = sch?.jobs || []
  if (!jobs.length) return
  const at = jobs.findIndex((j) => j.name === schSel)
  const to = at < 0 ? schPaged.start : Math.min(jobs.length - 1, Math.max(0, at + d)) // nothing selected: the first lane on this page
  selectLane(jobs[to].name)
}
function openLane() {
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
  post('/api/open-link', { schedule: lane.dataset.n, url: f.dataset.u, reveal: e.shiftKey }).then(({ ok, data }) => toast(ok ? (data.mode === 'reveal' ? 'Showing the file…' : 'Opening the file…') + (data.dryRun ? ' (dry run)' : '') : data.error || 'Could not open the file'))
})

// ---- Costs: tokens and API-equivalent cost per project (npm run costs shows the same numbers). The server sums the
// transcripts on demand (never in the live push); the view refetches every 15s, every 1.5s while the first scan of a big
// history is still running. Every dollar is an estimate at API list prices, not a bill. ----
let costRange = DEFAULT_RANGE
try { costRange = rangeOf(localStorage.getItem('zarvis.costRange')).id } catch { /* storage blocked */ }
let costProvider = DEFAULT_PROVIDER
try { costProvider = providerOfChoice(localStorage.getItem('zarvis.costProvider')).id } catch { /* storage blocked */ }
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
    mgrCosts = m
    if (view !== 'costs') render()
  } catch { /* next poll */ }
}
loadMgrCosts()
setInterval(loadMgrCosts, 30000)
/** A manager card's cost chip: the Costs view, by manager, on that manager's sessions (last 7 days). */
function openManagerCost(id) {
  costGroup = 'manager'
  costRange = '7d'
  try { localStorage.setItem('zarvis.costGroup', 'manager'); localStorage.setItem('zarvis.costRange', '7d') } catch { /* storage blocked */ }
  csDrill = id
  csSel = 0
  csPage = 0
  csSig = ''
  setView('costs')
}
let costs = null // the last /api/costs answer
let costGroup = 'manager' // 'project' | 'manager': what the rows are (a manager row = the manager plus every worker attached to it, parked ones included)
try { costGroup = localStorage.getItem('zarvis.costGroup') === 'project' ? 'project' : 'manager' } catch { /* storage blocked */ }
let csDrill = '' // the project whose sessions are listed ('' = the project list)
let csSel = 0 // selected row index in the current list
let csPage = 0
let csPaged = { pages: 1, page: 0, starts: [0] }
let csFollow = false // the next draw moves to the page that holds the selected row
let csSig = ''
let csTimer = 0
let csHtml = { sum: '', list: '', foot: '' }

async function loadCosts(force) {
  if (view !== 'costs' || (document.hidden && !force)) return
  clearTimeout(csTimer)
  const wantRange = costRange
  const wantProvider = costProvider
  const root = $('#costs')
  if (force) root.classList.add('cs-loading') // a user-asked load (view, range, provider): dim what is shown until it lands
  try {
    const d = await (await fetch(`/api/costs?range=${wantRange}&provider=${wantProvider}`)).json()
    if (view !== 'costs' || wantRange !== costRange || wantProvider !== costProvider || !Array.isArray(d?.projects)) return
    costs = d
    root.classList.remove('cs-loading')
    renderCosts(false)
  } catch { root.classList.remove('cs-loading') /* next poll */ }
  csTimer = setTimeout(() => loadCosts(false), costs?.scanning ? 1500 : 15000)
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadCosts(false) })

function setCostRange(r, dir = 0) {
  if (r === costRange && view === 'costs') return toast(dir > 0 ? 'Longest range: all time' : dir < 0 ? 'Shortest range: today' : `Already showing ${rangeOf(r).label}`)
  costRange = r
  try { localStorage.setItem('zarvis.costRange', r) } catch { /* storage blocked */ }
  csSel = 0
  csPage = 0
  csSig = ''
  if (view !== 'costs') return setView('costs')
  loadCosts(true)
}
$('#csRange').addEventListener('click', (e) => {
  const b = e.target.closest('[data-r]')
  if (b && b.dataset.r !== costRange) setCostRange(b.dataset.r)
})

function setCostProvider(p) {
  if (p === costProvider && view === 'costs') return
  costProvider = p
  try { localStorage.setItem('zarvis.costProvider', p) } catch { /* storage blocked */ }
  csSel = 0
  csPage = 0
  csSig = ''
  if (view !== 'costs') return setView('costs')
  loadCosts(true)
}
$('#csProvider').addEventListener('click', (e) => {
  const b = e.target.closest('[data-p]')
  if (b && b.dataset.p !== costProvider) setCostProvider(b.dataset.p)
})

const csGroups = () => (costGroup === 'manager' ? costs?.managers.filter((g) => g.kind !== 'unmanaged') : costs?.projects) || []
/** Workers attached to no manager, shown as a chip under the summary (the interface and unclassified sessions are rows). */
const csBuckets = () => (costGroup === 'manager' ? costs?.managers.filter((g) => g.kind === 'unmanaged') : []) || []
const csItems = () => {
  if (!costs) return []
  if (!csDrill) return csGroups()
  return [...csGroups(), ...csBuckets()].find((p) => p.key === csDrill)?.top || []
}
function setCostGroup(g) {
  if (g === costGroup) return view === 'costs' ? undefined : setView('costs')
  costGroup = g
  try { localStorage.setItem('zarvis.costGroup', g) } catch { /* storage blocked */ }
  csDrill = ''
  csSel = 0
  csPage = 0
  csSig = ''
  if (view !== 'costs') return setView('costs')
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
    `<div class="cs-top">${s.sessionId === renaming ? `<input id="renIn" class="cs-rn" value="${esc(s.name)}" maxlength="120" aria-label="Rename session" placeholder="Name (empty restores the app title)">` : `<span class="cs-nm">${esc(s.name || s.sessionId)}</span>`}<span class="cs-tag">${esc(s.role === 'unclassified' ? 'session' : s.role === 'manager' && costGroup === 'manager' ? 'manager itself' : s.role)}</span>${rtTag}${s.parked ? '<span class="cs-tag">parked</span>' : ''}${costGroup === 'manager' ? `<span class="cs-tag">${esc(s.project)}</span>` : ''}${s.source === 'explicit' ? '<span class="cs-tag">tagged</span>' : s.source === 'manager' ? '<span class="cs-tag">manager\'s tag</span>' : ''}<span class="cs-usd">${esc(usd(s.cost))}</span></div>` +
    `<div class="cs-bar2"><i style="width:${share(s.cost, max).toFixed(1)}%"></i></div>` +
    `<div class="cs-meta"><span><b>${tok(s.totalTokens)}</b> tokens</span><span>${typeLine(s.tokens)}</span><span>${s.messages} message${s.messages === 1 ? '' : 's'}</span>${s.unpricedTokens ? `<span style="color:var(--am)">${tok(s.unpricedTokens)} unpriced</span>` : ''}</div>` +
    `<div class="cs-act">${classify ? classifyHtml(s) : ''}<span class="lk" role="button" tabindex="-1" data-rename title="Rename this session (r). Empty restores its app title">rename <kbd>r</kbd></span></div>` +
    '</div>'
  )
}

function renderCosts(force) {
  if (view !== 'costs') return
  if (renaming && !force && document.activeElement?.id === 'renIn') return // a live redraw must not eat a half-typed name
  const root = $('#costs')
  root.setAttribute('aria-busy', costs ? 'false' : 'true')
  $('#csGroup').innerHTML = ['project', 'manager'].map((g) => `<button type="button" data-g="${g}" class="${g === costGroup ? 'on' : ''}" aria-pressed="${g === costGroup}">${g}</button>`).join('')
  $('#csProvider').innerHTML = COST_PROVIDERS.map((p) => `<button type="button" data-p="${p.id}" class="${p.id === costProvider ? 'on' : ''}" aria-pressed="${p.id === costProvider}">${p.label}</button>`).join('')
  $('#csRange').innerHTML = COST_RANGES.map((r) => `<button type="button" data-r="${r.id}" class="${r.id === costRange ? 'on' : ''}" aria-pressed="${r.id === costRange}">${r.label}</button>`).join('')
  if (!costs) { setHtml('sum', $('#csSum'), '<span class="cs-kv cs-wait">Reading transcripts…</span>'); $('#csEmpty').hidden = true; return }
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
  setHtml('sum', $('#csSum'), head + (chips ? `<span class="cs-chips">${chips}</span>` : '') + warn + approx + scan)
  const max = proj ? Math.max(0, ...items.map((s) => s.cost)) : Math.max(0, ...csGroups().map((p) => p.cost))
  const dayMax = Math.max(0, ...csGroups().flatMap((p) => p.days.map((d) => d.cost)))
  setHtml('list', $('#csList'), items.map((x, i) => (proj ? sessionRowHtml(x, i, max, proj.kind === 'unclassified' || proj.kind === 'unmanaged') : groupRowHtml(x, i, max, dayMax))).join(''))
  $('#csEmpty').hidden = items.length > 0
  const pr = costs.pricing
  const attr = pricingAttribution(pr, costProvider)
  setHtml('foot', $('#csFoot'), `Cost = tokens x per-model API list price: ${esc(attr)}${pr.overridden?.length ? `; overridden in ~/.zarvis/pricing.json: ${esc(pr.overridden.join(', '))}` : ''}. It is not what a subscription bills. Subagent tokens count for their session; repeated transcript lines count once.`)
  paginateCosts()
}

/** Write an element's HTML only when it changed. */
function setHtml(slot, el, html) {
  if (csHtml[slot] === html) return
  csHtml[slot] = html
  el.innerHTML = html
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
  const el = $('#pager')
  const { page, pages } = csPaged
  const key = `c${page}/${pages}`
  if (el.dataset.key === key) return
  el.dataset.key = key
  el.hidden = pages <= 1
  el.className = 'pager'
  $('#pgTxt').textContent = pageLabel(page, pages)
  $('#pgAlert').textContent = ''
  $('#pgPrev').classList.toggle('dim', page === 0)
  $('#pgNext').classList.toggle('dim', page === pages - 1)
}

function flipCosts(dir) {
  const to = clampPage(csPaged.page + dir, csPaged.pages)
  if (to === csPaged.page) return
  csPage = to
  csSel = csPaged.starts[to] ?? csSel // the first row of the new page, so the selection stays on screen
  csSig = ''
  renderCosts(true)
}

function moveCost(d) {
  csSel = stepIndex(csSel, csItems().length, d)
  csFollow = true
  renderCosts(true)
}
function enterCost() {
  const x = csItems()[csSel]
  if (!x) return
  if (!csDrill) {
    csDrill = x.key
    csSel = 0
    csPage = 0
    return renderCosts(true)
  }
  post('/api/open', { sessionId: x.sessionId, keystrokes: agyKeystrokes }).then(async ({ ok, data }) => {
    if (!ok) return toast(data?.error || 'That session is not listed (done, archived or gone)')
    const rt = (data?.runtime || x.runtime) === 'antigravity' ? 'Antigravity' : 'Claude'
    if (rt === 'Antigravity') {
      const textToCopy = data?.name || x.name || x.title || x.sessionId
      if (textToCopy && navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(textToCopy) } catch {}
      }
      const tip = data?.keystrokesUsed && !data?.keystrokeFailed
        ? `opened “${x.name || 'session'}”`
        : `title copied to clipboard (press ⌘K + ⌘V)`
      return toast(`Opening in Antigravity… ${tip}${data?.dryRun ? ' (dry run)' : ''}`, 5000)
    }
    toast(`Opening in ${rt}…${data?.dryRun ? ' (dry run)' : ''}`)
  })
}
function leaveCost() {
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
function classifyCostSel(role) {
  const x = csDrill ? csItems()[csSel] : null
  if (!x) return toast('Open a row first (Enter), then select a session to classify')
  classifyCost(x.sessionId, role)
}
/** `r` on a session in a drill-down: the name becomes a box; Enter saves, Esc cancels, empty restores the app's own title. */
function startCostRename() {
  const x = csDrill ? csItems()[csSel] : null
  if (!x) return toast('Open a row first (Enter), then select a session to rename')
  renaming = x.sessionId
  csSig = ''
  renderCosts(true)
  const box = $('#renIn')
  box?.focus()
  box?.select()
}
async function commitCostRename() {
  const id = renaming
  const x = csItems().find((s) => s.sessionId === id)
  const val = $('#renIn')?.value
  renaming = null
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
