// The command palette (Cmd/Ctrl-K).
import { openSel, jumpToInterface, startRename, parkSel, unparkSel, doneSel, ackSel, undoLast, openPick, launchHandoff, hasReviewTarget, newSession, classifySel, classifyGroup, toggleAgyKeystrokes, paletteSessions, pick, parking, jumpToSession } from './actions.js'
import { setRail } from './ambient.js'
import { showsWhere } from './cards.js'
import { $, toast, esc, armRuntime } from './dom.js'
import { toggleAllProjects, stepProject, setProject, toggleRoleKey, toggleHarnessChoice, cycleHarnessKey, toggleSubagentsHidden, toggleLanesKey, clearQueueFilters, toggleParkedShown, toggleDoneShown, setProjects, multiClick } from './filters.js'
import { windowAround, fitCount } from './fx.js'
import { setNotifDrawer, notifOpen } from './notifications.js'
import { toggleLaneScroll } from './paging.js'
import { search as paletteSearch, buildCommands, keepHighlight, stepHighlight } from './palette.js'
import { nextView, toggleProject } from './projects.js'
import { setView, S, items, selRow, activeProjects, projectList, STATE_LABEL, clockLabel, ICON, hooks } from './state.js'
import { setTicker, tickerOpen, setList, listOpen } from './ticker.js'
import { toggleHelp, openUpdate } from './update-help.js'
import { setCostGroup, setCostRange, setCostProvider } from './view-costs.js'
import { zoomSched, selectLane } from './view-schedule.js'

export let palette = null // the command palette while open: { q, key, idx, sig, back }
export const pickProject = () => openPalette('#')
import { cycleTheme, setTheme } from './theme.js'

// ---- Command palette (Cmd/Ctrl-K): sessions and every key action, fuzzy-searched ----
const nextViewCmd = (d) => setView(nextView(S.view, d))
/** One handler per command id: each calls the same function its key does. */
export const RUN = {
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
  search: () => (S.view !== 'queue' ? $('#flt').focus() : toast('Search applies to the Roles and Parked views (t, p)')),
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
  'theme-next': cycleTheme,
  'theme-hud': () => setTheme('hud'),
  'theme-synthwave': () => setTheme('synthwave'),
  'theme-blueprint': () => setTheme('blueprint'),
  'theme-core': () => setTheme('core'),
  'queue-scroll': toggleLaneScroll,
  'clear-filters': clearQueueFilters,
  'toggle-parked': toggleParkedShown,
  'toggle-done': toggleDoneShown,
  open: () => openSel(),
  'open-worker': () => openSel({ toWorker: true }),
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
  'classify-group': () => (S.view === 'tree' ? classifyGroup() : toast('Classify all applies on the Roles page (t)')),
  rail: () => setRail(!S.railOpen),
  ticker: () => setTicker(!tickerOpen),
  events: () => setList(!listOpen),
  notifications: () => setNotifDrawer(!notifOpen),
  'toggle-keystrokes': toggleAgyKeystrokes,
  help: toggleHelp,
  update: openUpdate,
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
const paletteEntries = () => paletteSearch(palette.q, withPrompts(paletteSessions()), buildCommands(projectList().map((p) => p.project), activePaletteCues()), { stateLabel: (r) => STATE_LABEL[r.state] || r.state, schedules: S.schedList })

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

export function renderPalette(force) {
  if (!palette) return
  const entries = paletteEntries()
  const h = keepHighlight(entries, palette.key, palette.idx)
  palette.key = h.key
  palette.idx = h.idx
  palette.entries = entries
  const sig = JSON.stringify([palette.q, entries.map((e) => [e.key, e.label, e.type === 'session' ? [e.ref.state, e.ref.project, e.ref.branch || e.ref.worktree, e.ref.role, !!e.ref.parked, e.ref.parked?.reason, (e.ref.links || []).map((l) => l.url).join(' ')] : e.type === 'schedule' ? [e.ref.desc, e.ref.next, e.ref.owner?.name, e.ref.owner?.gone] : e.ref.key]), h.idx])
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

export function openPalette(prefix = '') {
  if (palette || S.renaming || pick || parking) return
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

export function closePalette(restore = true) {
  if (!palette) return
  const back = palette.back
  palette = null
  $('#ovPal').classList.remove('on')
  $('#palIn').blur()
  if (restore && back && back !== document.body && document.contains(back)) back.focus()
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
    return armRuntime(`Cue “${cueName}”`, (runtime) => launchHandoff('cue', r?.sessionId || '', runtime, cueName))
  }
  RUN[id]?.()
}

hooks.palette = renderPalette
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
