// What can be done to the selected session, and moving the selection.
import { openSession } from './cards.js'
import { post, copy, toast, armRuntime, $, esc, save } from './dom.js'
import { setRoleFilter, setHarnessFilter, setHideSubagents, setProject } from './filters.js'
import { windowAround, fitCount } from './fx.js'
import { hopLane } from './lanes.js'
import { laneInfo, shownSlices } from './paging.js'
import { items, S, selRow, render, ckItems, visibleQueue, allNodes, setView } from './state.js'
import { classifyCostSel } from './view-costs.js'
import { loadTree, applyTree } from './view-roles.js'

export let pick = null // the attach picker: { mgr, rows, checked, idx } for a manager, or { target, rows, idx } to choose a manager for one session
export let parking = null // the park modal: { sessionId, name } while open
let undo = null // reverses the last park / unpark / done / acknowledge: { label, run }

export async function openSel() {
  const r = items().find((x) => x.sessionId === S.sel)
  if (!r) return
  // A checkout card jumps to the holding session in the tree first; Enter again opens it in the desktop app.
  if (r.ck) {
    jumpToSession(r.ck.holder.sessionId)
    return
  }
  // A manager with a blocked worker: the leaf-only rule says go to the worker that is blocked.
  const target = r.blockedChildren?.[0] || r
  await openSession({ ...target, runtime: r.runtime }, { opening: (rt) => `Opening “${target.name}” in ${rt}…`, failed: 'Open failed' })
}

export async function newSession(role, runtime = 'claude') {
  const r = selRow()
  // A worker started with a manager selected is attached to it; the server builds the tag.
  const parent = role === 'worker' && r?.role === 'manager' ? r.sessionId : ''
  const { ok, data } = await post('/api/new', { sessionId: r?.sessionId, role, parent, runtime, keystrokes: S.agyKeystrokes })
  await copy(data?.prompt)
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

export const hasReviewTarget = (r) => Boolean(r && r.role === 'worker' && (r.branch || (r.links || []).some((l) => l?.url && (/\/(?:pull|merge_requests)\/\d+/i.test(l.url) || /^(?:PR|MR)\b/i.test(l.label || '')))))

export async function launchHandoff(mode, sessionId, runtime = 'claude', cueName = '') {
  const { ok, data } = await post('/api/handoff', { mode, sessionId, runtime, cueName, keystrokes: S.agyKeystrokes })
  await copy(data?.prompt)
  const where = data?.folder ? ` in ${data.folder.split(/[\\/]/).pop()}` : ''
  const rtLabel = runtime === 'antigravity' ? 'Antigravity' : 'Claude Code'
  const actionLabel = mode === 'review' ? 'review' : mode === 'cue' ? `cue “${cueName}”` : 'handoff'
  let msg = `Opening ${actionLabel} in ${rtLabel}${where} (prefilled, not sent)…${data?.dryRun ? ' (dry run)' : ''}`
  if (runtime === 'antigravity' && (!data?.keystrokesUsed || data?.keystrokeFailed)) {
    msg = `Antigravity activated (prompt copied). Press ⌘N then ⌘V to paste ${actionLabel}!`
  }
  toast(ok ? msg : data?.error || `${actionLabel} failed`, data?.keystrokeFailed ? 8000 : 5000)
}

export function startHandoff(mode = 'handoff', sessionId = '') {
  const r = sessionId ? items().find((x) => x.sessionId === sessionId) || selRow() : selRow()
  if (!r) return toast('Select a session first')
  if (mode === 'review' && !hasReviewTarget(r)) return toast('Select a worker with a branch or linked PR/MR to review')
  armRuntime(`${mode === 'review' ? 'Review' : 'Hand off'} “${r.name}”`, (runtime) => launchHandoff(mode, r.sessionId, runtime))
}

async function lifecycle(path, body, label, back) {
  const { ok, data } = await post(path, body)
  if (!ok) return toast(data.error || 'Failed')
  undo = back ? { label, run: back } : null
  toast(back ? `${label} · z to undo` : label)
  loadTree()
}

export function unparkSel() {
  const r = selRow()
  if (!r) return
  if (!r.parked) return toast('Not parked (Shift+P parks it)')
  const prev = r.parked
  lifecycle('/api/unpark', { sessionId: r.sessionId }, `Unparked “${r.name}”`, () => post('/api/park', { sessionId: r.sessionId, ...prev, wake: prev.wake }))
}

export function parkSel() {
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

export function doneSel() {
  const r = selRow()
  if (!r) return
  const done = !r.done
  lifecycle('/api/done', { sessionId: r.sessionId, done }, done ? `Marked “${r.name}” done` : `Brought back “${r.name}”`, () => post('/api/done', { sessionId: r.sessionId, done: !done }))
}

/** "I've seen it": a Ready for review card sits as Idle until it has a new result. The selection moves to the next card to review. */
export async function ackSel() {
  const r = selRow()
  if (!r) return toast('Nothing to acknowledge')
  if (r.acknowledged) return toast('Already acknowledged')
  if (!r.readyForReview) return toast('Only a Ready for review card can be acknowledged')
  const { sessionId, resultAt, name } = r
  const ready = items().filter((x) => x.readyForReview)
  const at = ready.findIndex((x) => x.sessionId === sessionId)
  const next = at < 0 ? null : ready[at + 1] || ready[at - 1]
  if (next) S.sel = next.sessionId
  await lifecycle('/api/ack', { sessionId, resultAt }, `Acknowledged “${name}”`, async () => {
    const res = await post('/api/ack', { sessionId, ack: false })
    if (res.ok) {
      S.sel = sessionId
      render()
    }
    return res
  })
}

export async function undoLast() {
  if (!undo) return toast('Nothing to undo')
  const { label, run } = undo
  undo = null
  const { ok, data } = await run()
  toast(ok ? `Undid: ${label}` : data.error || `Could not undo: ${label}`)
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

$('#flt').addEventListener('input', (e) => { S.filter = e.target.value; if (S.rawTree) applyTree() })
$('#flt').addEventListener('keydown', (e) => {
  e.stopPropagation()
  if (e.key === 'Escape') { e.target.value = ''; e.target.dispatchEvent(new Event('input')); e.target.blur() }
  else if (e.key === 'Enter') e.target.blur()
})

export async function commitRename() {
  const id = S.renaming
  const val = $('#renIn')?.value
  S.renaming = null
  if (val === undefined) return // no box on screen: an empty name would erase the custom one
  const r = items().find((x) => x.sessionId === id)
  // Typing the app's own title back is the same as clearing the overlay.
  await post('/api/rename', { sessionId: id, name: r && val.trim() === r.title ? '' : val })
}

export async function classifySel(role) {
  if (S.view === 'costs') return classifyCostSel(role)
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

export async function classifyGroup() {
  const todo = S.tree.unclassified.filter((r) => !r.suggested)
  for (const r of todo) await post('/api/classify', { sessionId: r.sessionId, role: 'worker' })
  toast(todo.length ? `Classified ${todo.length} as workers` : 'Nothing to classify')
  loadTree()
}

/** Sessions that could become workers of `mgr`: unclassified ones, and workers of other managers. */
function pickCandidates(mgr) {
  const mine = new Set(mgr.children.map((c) => c.sessionId))
  return [...S.tree.unclassified, ...S.tree.orphans, ...S.tree.managers.filter((m) => m.sessionId !== mgr.sessionId).flatMap((m) => m.children)].filter((r) => !mine.has(r.sessionId))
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

export function openPick() {
  const mgr = selRow()
  if (S.view === 'tree' && mgr && mgr.role !== 'manager' && mgr.role !== 'interface') {
    // A worker (or unclassified session) is selected: choose its manager, skipping the one it already has.
    const rows = S.tree.managers.filter((m) => m.sessionId !== mgr.sessionId && !m.children.some((c) => c.sessionId === mgr.sessionId))
    if (!rows.length) return toast('No other managers to assign to · classify one with c m')
    pick = { target: mgr, rows, idx: 0 }
    $('#pickIn').value = ''
    $('#ovPick').classList.add('on')
    renderPick()
    return $('#pickIn').focus()
  }
  if (S.view !== 'tree' || mgr?.role !== 'manager') return toast('Select a manager or a worker in the role tree first (t)')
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
export const startRename = () => (selRow() ? ((S.renaming = S.sel), render()) : toast('Select a session to rename'))

/** `i`: select the interface session; with several, each press goes to the next one. */
export function jumpToInterface() {
  const all = items().filter((r) => r.role === 'interface')
  if (!all.length) return toast('No interface session')
  const i = all.findIndex((r) => r.sessionId === S.sel)
  S.sel = all[(i + 1) % all.length].sessionId
  render()
}

let lastSideSel = null
let lastListSel = null
export function hopColumn(dir) {
  if (S.view !== 'queue' && S.view !== 'tree') return
  // In lanes, ← / → step lane to lane; ← from the first lane goes on to the interface panel below.
  if (S.view === 'queue' && laneInfo && laneInfo.ids.some((l) => l.includes(S.sel))) {
    const to = hopLane(laneInfo.ids, shownSlices(), S.sel, dir)
    if (!to) return
    if (to.id) { S.sel = to.id; return render() }
  }
  const sideItems = S.view === 'tree' ? ckItems() : visibleQueue().filter((r) => r.role === 'interface')
  const listItems = S.view === 'tree' ? S.nodes : visibleQueue().filter((r) => r.role !== 'interface')
  if (dir < 0 && sideItems.length) {
    if (!sideItems.some((x) => x.sessionId === S.sel)) lastListSel = S.sel
    S.sel = (sideItems.find((x) => x.sessionId === lastSideSel) || sideItems[0]).sessionId
    render()
  } else if (dir > 0 && listItems.length) {
    if (!listItems.some((x) => x.sessionId === S.sel)) lastSideSel = S.sel
    S.sel = (listItems.find((x) => x.sessionId === lastListSel) || listItems[0]).sessionId
    render()
  }
}

export function move(d) {
  const list = items()
  const i = list.findIndex((r) => r.sessionId === S.sel)
  const n = Math.min(list.length - 1, Math.max(0, i + d))
  if (list[n]) S.sel = list[n].sessionId
  render()
}

export function toggleAgyKeystrokes() {
  S.agyKeystrokes = !S.agyKeystrokes
  save('antigravityKeystrokes', S.agyKeystrokes ? '1' : '0')
  toast(
    S.agyKeystrokes
      ? 'Antigravity auto-search keystrokes enabled (opt-in macOS automation)'
      : 'Antigravity auto-search keystrokes disabled (title will be copied to clipboard)'
  )
}

/** Every live session once: queue rows first, then tree-only ones (done sessions stay out; / finds those). */
export function paletteSessions() {
  const seenIds = new Set()
  const out = []
  for (const r of [...S.queue, ...allNodes()]) {
    if (r.done || seenIds.has(r.sessionId)) continue
    seenIds.add(r.sessionId)
    out.push(r)
  }
  return out
}

/** Select a session the way clicking its row does; widen the view first when a filter or the view itself hides it. */
export function jumpToSession(id) {
  if (S.view === 'schedule' || S.view === 'costs') setView('queue') // neither lists sessions
  const visible = () => items().some((x) => x.sessionId === id)
  if (!visible()) {
    const row = paletteSessions().find((x) => x.sessionId === id)
    if (S.view === 'queue') {
      if (S.roleFilter) setRoleFilter('')
      if (!visible() && S.harnessFilter) setHarnessFilter('')
      if (!visible() && S.hideSubagents) setHideSubagents(false)
      if (!visible() && S.projects.length) setProject('')
      if (!visible() && !S.queue.some((x) => x.sessionId === id)) setView(row?.parked ? 'parked' : 'tree')
    } else {
      if (S.filter) { S.filter = ''; $('#flt').value = ''; if (S.rawTree) applyTree() }
      if (S.projects.length) setProject('')
      if (!visible()) setView(row?.parked ? 'parked' : S.queue.some((x) => x.sessionId === id) ? 'queue' : 'tree')
    }
  }
  S.sel = id
  render()
}
