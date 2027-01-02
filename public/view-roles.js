// The Roles and Parked views, and the tree they are drawn from.
import { updateAmbient } from './ambient.js'
import { heading, gitChips, nd, lifeTag, runtimeTag, showsWhere, crumbs, nameHtml, taskTag, warn, repTag, ackTag, bgTag, ctxHtml, linksHtml, earlierRunsHtml, bgList, repList, handoffBtnHtml, resourcesSection, snapRename, restoreRename } from './cards.js'
import { esc, setHtml, $ } from './dom.js'
import { setProjects } from './filters.js'
import { fitCount, windowAround } from './fx.js'
import { paginateList } from './paging.js'
import { ago, hideDone, hideParked } from './projects.js'
import { visibleClaims, S, STATE_LABEL, ICON, hooks, items, activeProjects, projectsWord, viewTree, flatten, views } from './state.js'

/** The Roles view's Checkouts section: every claimed checkout, who holds it, who shares it, windowed around selection. */
function claimsSection() {
  const list = visibleClaims()
  if (!list.length) return ''
  const home = (p) => p.replace(/^\/(Users|home)\/[^/]+/, '~')
  const selIdx = Math.max(0, list.findIndex((c) => `ck:${c.id}` === S.sel))
  const cap = fitCount(Math.max(160, innerHeight - 210), 58)
  const [c0, c1] = windowAround(selIdx, list.length, cap)
  const slice = list.slice(c0, c1)
  const title = list.length > slice.length ? `Checkouts · ${c0 + 1}–${c1}/${list.length}` : 'Checkouts'
  return (
    heading(title) +
    slice
      .map((c) => {
        const isSel = `ck:${c.id}` === S.sel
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

/** Tree status text: the real state first, so a parked-but-blocked session still says it needs you. */
function treeStatus(r) {
  if (r.done) return 'done · d to undo'
  const base = r.state === 'blocked' && r.kind === 'question' ? 'needs your answer' : STATE_LABEL[r.state] || r.state
  const seen = r.state === 'unknown' && r.lastActivityAt ? ` · ${ago(r.lastActivityAt)}` : '' // no signal: still say when it last did anything
  const real = (r.workingVia === 'workers' ? `${base} · ${r.prompt}` : r.tasks?.count ? `${base} · ${r.tasks.count} background` : base) + seen
  if (!r.parked) return real
  return r.state === 'unknown' ? 'parked · u to unpark' : `${real} · parked · u to unpark`
}

function treeRow(r, depth) {
  const hint = r.suggested ? ` <span class="ap">suggested ${esc(r.suggested)} · c to confirm</span>` : ''
  const roll = r.blockedChildren?.length ? ` <span class="ap">${r.blockedChildren.length} blocked</span>` : ''
  return (
    `<div class="q tr s-${r.state}${r.parked ? ' pkd' : ''}${r.done ? ' dn' : ''}${r.sessionId === S.sel ? ' sel' : ''}"${nd(r)} style="margin-left:${depth * 22}px" data-id="${esc(r.sessionId)}">` +
    `<div class="r1"><span class="ri" title="${esc(r.role)}">${ICON[r.role]}</span>${lifeTag(r)}${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${nameHtml(r)}${taskTag(r)}${warn(r)}${hint}${roll}${repTag(r)}${ackTag(r)}${bgTag(r)}${ctxHtml(r)}${showsWhere(r) ? gitChips(r.git) : ''}` +
    `<span class="wt">${esc(treeStatus(r))}</span></div>${linksHtml(r)}${earlierRunsHtml(r)}${bgList(r)}<span class="go">ENTER ↵ OPEN${r.blockedChildren?.length ? ' · SHIFT+ENTER ↵ BLOCKED WORKER' : ''}</span>${r.report?.done ? `<div class="rps">${esc(r.report.done)}</div>` : ''}${repList(r)}${handoffBtnHtml(r)}</div>`
  )
}

function renderTree() {
  if (renderTreeInner()) paginateList() // the 2s poll mostly changes nothing
}
/** Draws the Roles view; true when anything on screen changed. */
function renderTreeInner() {
  const barChanged = hooks.bar()
  const ck = claimsSection() + resourcesSection()
  const sideChanged = setHtml($('#side'), ck)
  document.querySelector('.wrap').classList.toggle('has-side', Boolean(ck))
  const t = S.tree
  const part = (title, rows) => (rows.length ? heading(title) + rows.map((r) => treeRow(r, 0)).join('') : '')
  const mgr = t.managers.map((m) => treeRow(m, 0) + m.children.map((c) => treeRow(c, 1)).join('')).join('')
  const renameSnap = snapRename()
  const listChanged = setHtml(
    $('#list'),
    part('Interface', t.interface) + (mgr ? heading('Project managers') + mgr : '') + part('Workers without a manager', t.orphans) + part('Unclassified', t.unclassified) ||
      `<div class="empty">${S.hiddenParkedN ? `Everything here is parked (${S.hiddenParkedN} hidden) · v shows them, p lists them` : 'No sessions.'}</div>`,
  )
  const all = items()
  if (!all.some((r) => r.sessionId === S.sel) && all.length) S.sel = (S.nodes[0] || all[0]).sessionId
  restoreRename(renameSnap)
  return barChanged || sideChanged || listChanged
}

const when = (ms) => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + ` · ${ago(ms)}`

/** The Parked view: every parked session with its reason, who parked it, when, and its handoff note. */
function renderParked() {
  if (renderParkedInner()) paginateList()
}
function renderParkedInner() {
  const barChanged = hooks.bar()
  const sideChanged = setHtml($('#side'), '')
  document.querySelector('.wrap').classList.remove('has-side')
  const renameSnap = snapRename()
  const listChanged = setHtml(
    $('#list'),
    S.parkedList
      .map((r) => {
        const p = r.parked
        const wake = r.wakeReady ? ' · <span class="wr">wake ready</span>' : p.wake ? (p.wake.type === 'pr' ? ' · wakes on PR/MR' : ` · wakes ${esc(p.wake.value)}`) : ''
        const by = p.parkedBy ? `by ${esc(p.parkedByName || p.parkedBy)}` : 'by hand'
        return (
          `<div class="q tr pkv${r.archived ? ' arch' : ''}${r.sessionId === S.sel ? ' sel' : ''}" data-id="${esc(r.sessionId)}">` +
          `<div class="r1"><span class="ri" title="${esc(r.role)}">${ICON[r.role]}</span><span class="pd">○</span>${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${nameHtml(r)}` +
          `<span class="wt">${r.archived ? '<span class="ap">archived</span> ' : ''}parked ${esc(when(p.parkedAt))}</span></div>` +
          `<div class="prompt">${esc(p.reason)} · ${by}${wake}</div>` +
          (p.handoffNote ? `<div class="note">${esc(p.handoffNote)}</div>` : '') +
          handoffBtnHtml(r, true) +
          `<span class="go">ENTER ↵ OPEN · u UNPARK</span></div>`
        )
      })
      .join('') || `<div class="empty">${activeProjects().length ? `Nothing parked in ${projectsWord()}.` : 'Nothing parked.'}</div>`,
  )
  if (!S.parkedList.some((r) => r.sessionId === S.sel) && S.parkedList.length) S.sel = S.parkedList[0].sessionId
  restoreRename(renameSnap)
  return barChanged || sideChanged || listChanged
}

/** Re-filter the server's tree for the current search and draw whichever tree-backed view is open. */
export function applyTree() {
  const full = viewTree()
  // Done sessions stay hidden unless searched, or on Roles with D on (the last week's only).
  const searching = Boolean(S.filter.trim())
  const dn = searching ? { tree: full, hidden: 0 } : hideDone(full, { show: S.view === 'tree' && S.showDone })
  S.hiddenDoneN = dn.hidden
  // Parked sessions stay visible while searching, and the Parked view always needs them.
  const hide = S.view === 'tree' && !S.showParked && !searching
  const shown = hide ? hideParked(dn.tree) : { tree: dn.tree, hidden: 0 }
  S.tree = shown.tree
  S.hiddenParkedN = shown.hidden
  S.nodes = flatten(S.tree)
  S.parkedList = [...flatten(full), ...(full.archived || [])].filter((n) => n.parked && !n.done).sort((a, b) => b.parked.parkedAt - a.parked.parkedAt)
  if (S.view === 'parked') renderParked()
  else if (S.view === 'tree') renderTree()
}
hooks.applyTree = applyTree

let reconciled = false
/** Once the queue and the tree have both loaded, forget remembered projects that have no chip, so they never wake up later. */
export function reconcileProject() {
  if (reconciled || S.first || !S.rawTree) return
  reconciled = true
  const live = activeProjects()
  if (live.length !== S.projects.length) setProjects(live)
}

// The tree is fetched in every view: the chip set needs it (parked sessions), so it cannot depend on the view last opened.
export async function loadTree() {
  if (S.renaming) return
  try {
    const res = await fetch('/api/tree')
    if (!res.ok) return // the stream says why (the scan banner); keep the last tree
    S.rawTree = await res.json()
    reconcileProject()
    updateAmbient() // the reactor's parked count comes from the tree
    if (S.view === 'queue' || S.view === 'schedule' || S.view === 'costs') hooks.bar()
    else applyTree()
    hooks.palette()
  } catch {
    /* next poll */
  }
}
views.tree = { enter: loadTree, draw: renderTreeInner }
views.parked = { enter: loadTree, draw: renderParkedInner }
setInterval(() => { if (!document.hidden) loadTree() }, 2000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) loadTree() })
