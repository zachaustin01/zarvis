// Every global key.
import { classifySel, newSession, pick, parking, commitRename, move, hopColumn, openSel, openPick, parkSel, doneSel, unparkSel, ackSel, undoLast, jumpToInterface, classifyGroup, startRename, startHandoff } from './actions.js'
import { setRail } from './ambient.js'
import { toast, arm, armRuntime, $, chord, hideToast } from './dom.js'
import { toggleHarnessChoice, toggleRoleKey, toggleSubagentsHidden, clearQueueFilters, toggleLanesKey, toggleParkedShown, toggleDoneShown, cycleHarnessKey, toggleAllProjects } from './filters.js'
import { notifOpen, setNotifDrawer } from './notifications.js'
import { flipPage } from './paging.js'
import { palette, closePalette, openPalette, pickProject } from './palette-ui.js'
import { nextView } from './projects.js'
import { S, selRow, setView, render, items } from './state.js'
import { cycleTheme } from './theme.js'
import { setTicker, tickerOpen, setList, listOpen } from './ticker.js'
import { toggleHelp, helpFlip, closeUpdate, hardRefresh } from './update-help.js'
import { csDrill, csItems, csSel, commitCostRename, renderCosts, enterCost, leaveCost, moveCost, setCostGroup, costGroup, startCostRename } from './view-costs.js'
import { openLane, moveLane, zoomSched } from './view-schedule.js'

const FILTER_KEY = {
  c: () => toggleHarnessChoice('claude'),
  a: () => toggleHarnessChoice('antigravity'),
  m: () => toggleRoleKey('m'),
  w: () => toggleRoleKey('w'),
  s: () => toggleSubagentsHidden(),
  v: () => toggleSubagentsHidden(),
  x: () => clearQueueFilters(),
  0: () => clearQueueFilters(),
}
const startFilter = () => {
  if (S.view !== 'queue') return toast('Queue filters apply to the queue (1 / q)')
  arm('Filter: c claude · a antigravity · m managers · w workers · s sub-agents · x clear', (e) => {
    const run = FILTER_KEY[e.key]
    if (!run) return
    e.preventDefault()
    run()
  })
}
const classifyTarget = () => (S.view === 'costs' ? csDrill && csItems()[csSel] : selRow())
const startClassify = () => {
  const r = classifyTarget()
  if (!r) return toast(S.view === 'costs' ? 'Open a row first (Enter), then select a session to classify' : 'Select a session to classify')
  const hint = r.suggested ? `c confirm (${r.suggested}) · ` : ''
  arm(`Classify: ${hint}i interface · m manager · w worker · x clear`, (e) => {
    const role = { i: 'interface', m: 'manager', w: 'worker', x: '', ...(r.suggested ? { c: r.suggested, Enter: r.suggested, y: r.suggested } : {}) }[e.key]
    if (role === undefined) return
    e.preventDefault()
    // A push can move the selection while the hint is up; its second key must not land on that other session.
    if (classifyTarget()?.sessionId !== r.sessionId) return toast('The selection moved: press c again')
    classifySel(role)
  })
}
const NEW_ROLE_KEY = { i: 'interface', m: 'manager', w: 'worker', p: '', Enter: '' }
const startNew = () =>
  arm('New session as: i interface · m manager · w worker · p plain · Esc cancels', (e) => {
    const role = NEW_ROLE_KEY[e.key]
    if (role === undefined) return
    e.preventDefault()
    armRuntime(`New ${role || 'plain session'}`, (runtime) => newSession(role, runtime))
  })

window.addEventListener('keydown', (e) => {
  if (!(e.key === 'k' || e.key === 'K') || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
  if (S.renaming || pick || parking) return // never from inside the rename box, nor over another dialog
  e.preventDefault()
  e.stopPropagation()
  palette ? closePalette() : openPalette()
}, true)

// Tab is handled on window in the capture phase, like the other keyboard-first pages: nothing below (a pending
// n/c second key, a dialog's own handlers) can swallow it, so the browser never gets to move focus to its own UI.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return
  // Only a field being typed in (or an open dialog / the key sheet) keeps Tab for itself.
  if (e.target.closest?.('input,textarea,select,[contenteditable]') || pick || parking || $('#ovHelp').classList.contains('on')) return
  e.preventDefault()
  if (chord) hideToast()
  setView(nextView(S.view, e.shiftKey ? -1 : 1))
}, true)

document.addEventListener('keydown', (e) => {
  if (pick || parking || palette) return
  // Enter and Space press the focused Notification Center button; they must not open the selected session instead.
  if ((e.key === 'Enter' || e.key === ' ') && e.target.closest?.('#notifDrawer button, #notifBtn')) return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (S.renaming && S.view === 'costs') {
    if (e.key === 'Enter') { e.preventDefault(); commitCostRename() }
    else if (e.key === 'Escape') { e.preventDefault(); S.renaming = null; renderCosts(true) }
    return
  }
  if (S.renaming) {
    if (e.key === 'Enter') { e.preventDefault(); commitRename() }
    else if (e.key === 'Escape') { S.renaming = null; render() }
    return
  }
  if (chord) {
    const run = chord
    hideToast()
    if (e.key !== 'Escape') run(e)
    return
  }
  const help = $('#ovHelp')
  if (e.key === 'Escape' && notifOpen) { e.preventDefault(); return setNotifDrawer(false) }
  if (S.view === 'costs' && !help.classList.contains('on') && ['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Backspace'].includes(e.key)) {
    e.preventDefault()
    return e.key === 'Enter' ? enterCost() : e.key === 'Escape' || e.key === 'Backspace' ? leaveCost() : moveCost(e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)
  }
  if (e.key === 'Escape') return help.classList.remove('on')
  if (e.key === '?') return toggleHelp()
  if (e.key === 'PageDown' || e.key === ']') { e.preventDefault(); return help.classList.contains('on') ? helpFlip(1) : flipPage(1) }
  if (e.key === 'PageUp' || e.key === '[') { e.preventDefault(); return help.classList.contains('on') ? helpFlip(-1) : flipPage(-1) }
  if (S.view === 'schedule' && ['j', 'k', 'ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) {
    e.preventDefault()
    return e.key === 'Enter' ? openLane() : moveLane(e.key === 'j' || e.key === 'ArrowDown' ? 1 : -1)
  }
  if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); move(1) }
  else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); move(-1) }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); hopColumn(-1) }
  else if (e.key === 'ArrowRight') { e.preventDefault(); hopColumn(1) }
  else if (e.key === 'Enter') { e.preventDefault(); openSel({ toWorker: e.shiftKey }) }
  else if (e.key === 'a') { e.preventDefault(); openPick() }
  else if (e.key === 'P' && items().length) { e.preventDefault(); parkSel() }
  else if (e.key === 'd' && items().length) { e.preventDefault(); doneSel() }
  else if (e.key === 'u') { e.preventDefault(); unparkSel() }
  else if (e.key === 'y' && (S.view === 'queue' || S.view === 'tree' || S.view === 'parked')) { e.preventDefault(); ackSel() }
  else if (e.key === 'z') { e.preventDefault(); undoLast() }
  else if (e.key === 'p') setView('parked')
  else if (e.key === 's') setView('schedule')
  else if (e.key === '$') setView('costs')
  else if (e.key === 'v' && S.view === 'costs') { e.preventDefault(); setCostGroup(costGroup === 'manager' ? 'project' : 'manager') }
  else if (e.key === 'v' && S.view === 'queue') { e.preventDefault(); toggleSubagentsHidden() }
  else if (e.key === '-') zoomSched(1)
  else if (e.key === '=' || e.key === '+') zoomSched(-1)
  else if (e.key === '/' && S.view !== 'queue') { e.preventDefault(); $('#flt').focus() }
  else if (e.key === 'b') { e.preventDefault(); setRail(!S.railOpen) }
  else if (e.key === 'T') { e.preventDefault(); cycleTheme() }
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
  else if (e.key === 'C' && S.view === 'tree') { e.preventDefault(); classifyGroup() }
  else if (e.key === 'r' && S.view === 'costs') { e.preventDefault(); startCostRename() }
  else if (e.key === 'r' && items().length) { e.preventDefault(); startRename() }
  else if (e.key === 'H' && (S.view === 'queue' || S.view === 'tree' || S.view === 'parked')) { e.preventDefault(); startHandoff('handoff') }
  else if (e.key === 'R' && (S.view === 'queue' || S.view === 'tree' || S.view === 'parked')) { e.preventDefault(); startHandoff('review') }
  else if (e.key === 'n') { e.preventDefault(); startNew() }
})
// While the dialog is open it owns the keyboard (capture phase, so nothing underneath fires).
window.addEventListener('keydown', (e) => {
  if (!$('#ovUpd').classList.contains('on')) return
  if (e.key === 'Escape') closeUpdate()
  else if (e.key === 'Enter') hardRefresh()
  e.preventDefault()
  e.stopPropagation()
}, true)
