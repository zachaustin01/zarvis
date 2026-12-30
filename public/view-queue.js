// The Queue view: the interface ring, the list or lanes, and their rows.
import { fmt, hasReadyPr, nd, runtimeTag, showsWhere, crumbs, lifeTag, mgrTag, nameHtml, warn, repTag, ackTag, bgTag, ctxHtml, wakeHtml, gitChips, linksHtml, bgList, repList, ackBtnHtml, handoffBtnHtml, snapRename, resourcesSection, heading, restoreRename } from './cards.js'
import { esc, $, flicker, setHtml } from './dom.js'
import { ifaceRing, IFACE_C, loopDelay, isOverdue, fuseVars, needsYou } from './fx.js'
import { splitLanes, LANES } from './lanes.js'
import { keepScroll } from './paging.js'
import { OVERDUE_MS, S, escalates, ICON, STATE_LABEL, hooks, visibleQueue, activeProjects, projectsWord, useLanes, views, render, sectionOf, SECTION, SECTION_RANK } from './state.js'

/** The interface session inside a big ring: the ring carries its state, the centre its name, the inner arc its context use. Same data-id and .q class, so selection, clicks and Enter work as for any row. */
function ringHtml(r, now) {
  const g = ifaceRing(r, now, OVERDUE_MS)
  const name =
    S.renaming === r.sessionId
      ? `<input id="renIn" value="${esc(r.name)}" maxlength="120">`
      : `<span class="nm">${esc(r.name)}</span>`
  const arc = g.state === 'blocked' ? `<circle class="ifr-arc" cx="100" cy="100" r="88" transform="rotate(-90 100 100)" style="stroke-dasharray:${(g.p * IFACE_C).toFixed(1)} ${IFACE_C.toFixed(1)}"/>` : ''
  const c = r.ctx
  const ctxArc = c ? `<circle class="ifr-ctxarc${c.level ? ` ifr-ctx-${c.level}` : ''}" cx="100" cy="100" r="72" transform="rotate(-90 100 100)" style="stroke-dasharray:${((Math.min(100, c.pct) / 100) * 2 * Math.PI * 72).toFixed(1)} ${(2 * Math.PI * 72).toFixed(1)}"/>` : ''
  const cmd = g.state === 'blocked' && (r.command || r.tool) ? `<div class="ifr-cmd mono">${esc(r.kind === 'question' ? 'asks' : r.tool)} ${esc(r.command)}</div>` : ''
  return (
    `<div class="q ifr ifr-${g.state}${g.od ? ' od' : ''}${r.sessionId === S.sel ? ' sel' : ''}" data-id="${esc(r.sessionId)}" title="${esc(r.project)} · ${esc(g.label)} · Enter opens it">` +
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
    (c ? `<span class="ifr-cx mono${c.level ? ` ifr-cx-${c.level}` : ''}" title="about ${c.pct}% of a ${esc(c.winLabel)} window">${esc(c.label)} · ~${c.pct}%</span>${wakeHtml(r)}` : '') +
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
    `<div class="q${r.parked ? ' pkd' : ''}${r.state === 'unknown' ? ' ns' : ''}${working || r.state === 'waiting_on_child' ? ' wk' : ''}${idle ? ' wk id' : ''}${quiet ? ' quiet' : ''}${od ? ' od' : ''}${r.sessionId === S.sel ? ' sel' : ''}${S.fresh.has(r.sessionId) ? ' arrive' : ''}" data-id="${esc(r.sessionId)}"${nd(r)}${escalates(r) ? ' data-esc="1"' : ''}>` +
    `<div class="r1"><span class="ri" title="${esc(r.role || '')}">${ICON[r.role] || ''}</span><span class="role ${esc(r.role || '')}">${esc(r.role || '')}</span>${runtimeTag(r)}<span class="key${showsWhere(r) && (r.branch || r.worktree) ? '' : ' nb'}">${crumbs(r)}</span>${lifeTag(r)}${mgrTag(r)}${nameHtml(r)}${warn(r)}${repTag(r)}${ackTag(r)}${bgTag(r)}<span class="r1-end">${ctxHtml(r)}${showsWhere(r) ? gitChips(r.git) : ''}<span class="wt num" data-since="${r.since}" title="${esc(`${STATE_LABEL[r.state] || r.state} since ${new Date(r.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`)}">${fmt(now - r.since)}</span></span></div>` +
    `<div class="prompt">${r.state === 'waiting_on_child' ? esc(r.prompt) + ' · Enter jumps to it' : working ? workingText(r) : idle ? (r.reviewSummary ? esc(r.reviewSummary) + (r.tasks?.count ? ` · ${r.tasks.count} background task${r.tasks.count > 1 ? 's' : ''} running` : '') : r.tasks?.count ? `Idle · ${r.tasks.count} background task${r.tasks.count > 1 ? 's' : ''} running` : hasReadyPr(r) ? (r.acknowledged ? 'PR ready to merge' : 'PR ready to merge — waiting for your review') : 'Idle — waiting for your next prompt') : esc(r.prompt)}${r.link ? '' : ' <span class="ap">(terminal session: cannot open from here)</span>'}</div>` +
    cmd +
    linksHtml(r) +
    bgList(r, now) +
    repList(r) +
    ackBtnHtml(r) +
    handoffBtnHtml(r) +
    fuseHtml(r, now) +
    (S.fresh.has(r.sessionId) ? '<i class="sweep"></i>' : '') +
    `<span class="go">ENTER ↵ OPEN</span></div>`
  )
}

/** The wait fuse: a time-driven CSS animation started part-way via a negative delay, so list redraws don't restart it. */
function fuseHtml(r, now) {
  if (!escalates(r)) return '' // managers wait by design: no fuse, no escalation
  const f = fuseVars(r.since, now, OVERDUE_MS)
  return `<i class="fuse" style="--p:${f.p};--d:${f.d}"></i>`
}

// An empty Queue with no hook signal at all usually means the hooks are not installed; say what to do about it.
// `absent` also covers "every session has ended", so the line is conditional.
function noHooksHint() {
  if (S.hookStatus !== 'absent') return ''
  return '<p class="empty-hint">No hook signal yet. If sessions are running, run <code>npm run setup</code> in the Zarvis folder, restart those sessions, then check with <code>npm run doctor</code>.</p>'
}
function drawQueue() {
  hooks.bar()
  const vq = visibleQueue()
  const badge = String(vq.filter(needsYou).length || '') // what the "Needs you" section holds
  if ($('#qb').textContent !== badge) { $('#qb').textContent = badge; flicker($('#qb')) }
  const list = $('#list')
  const side = $('#side')
  const renameSnap = snapRename()
  keepScroll()
  if (!vq.length) {
    const res = resourcesSection()
    setHtml(side, res)
    document.querySelector('.wrap').classList.toggle('has-side', Boolean(res))
    const emptyMsg = !S.queue.length ? 'Nothing waiting on you.' : activeProjects().length ? `Nothing in ${projectsWord()}.` : 'Nothing matches the active filters.'
    setHtml(list, `<div class="empty">${emptyMsg}${S.queue.length ? '' : noHooksHint()}</div>`)
    return
  }
  if (!vq.some((r) => r.sessionId === S.sel)) S.sel = vq[0].sessionId
  const now = Date.now()
  const iface = vq.filter((r) => r.role === 'interface')
  const rest = vq.filter((r) => r.role !== 'interface')
  // The left column: the interface ring, then any held or queued resource locks under it (the ring takes ~240px).
  const res = resourcesSection(iface.length ? 500 : 260)
  document.querySelector('.wrap').classList.toggle('has-side', iface.length > 0 || Boolean(res))
  setHtml(side, (iface.length ? heading('Interface') + iface.map((r) => ringHtml(r, now)).join('') : '') + res)
  if (useLanes()) setHtml(list, sharedWarnHtml(rest) + lanesHtml(rest, vq, now))
  else setHtml(list, sharedWarnHtml(rest) + sectioned(rest, now) || (iface.length ? `<div class="empty">Nothing else waiting on you.${noHooksHint()}</div>` : ''))
  restoreRename(renameSnap)
}
views.queue = { enter: render, draw: drawQueue }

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

/** The assistant core between the lanes; it counts only the rows the current filters show. Hidden except in the theme that draws it (themes.css); the rings' loops are time-driven, so redraws don't restart them. */
function coreHtml(rows, now) {
  const n = rows.filter(needsYou).length
  const ring = (r, cls, ms) => `<circle class="${cls}" cx="100" cy="100" r="${r}" style="animation-delay:${loopDelay(now, ms)}"/>`
  return (
    `<div class="core" aria-hidden="true"><svg viewBox="0 0 200 200">` +
    ring(96, 'co-a', 40000) + ring(84, 'co-b', 26000) + ring(70, 'co-c', 40000) + ring(58, 'co-d', 26000) +
    `<circle class="co-glow" cx="100" cy="100" r="44"/><circle class="co-heart" cx="100" cy="100" r="33"/>` +
    `<text class="co-n" x="100" y="103" text-anchor="middle">${n}</text><text class="co-l" x="100" y="120" text-anchor="middle">${n === 1 ? 'needs' : 'need'} you</text></svg></div>`
  )
}

/**
 * The three-lane queue: Needs you / ready for review, Working, Idle / no signal, side by side. Each lane is paged on
 * its own by paginateLanes; a lane names its sections only when it holds more than one of them.
 */
function lanesHtml(rest, shown, now) {
  const split = splitLanes(rest, sectionOf)
  return (
    '<div class="lanes">' +
    coreHtml(shown, now) +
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
  return S.claims
    .filter((c) => c.live && !c.gone && c.shared.length && [c.holder, ...c.shared].some((s) => visible.has(s.sessionId)))
    .map((c) => {
      const names = [c.holder, ...c.shared].map((s) => s.name || s.sessionId.slice(0, 8))
      return `<div class="shwarn" title="${esc(c.root)}">⇄ <b>${esc(tilde(c.root))}</b> is shared by ${names.length} sessions: ${esc(names.join(', '))}. Whole-tree git there asks first.</div>`
    })
    .join('')
}

/**
 * Section order first (Needs you, Ready for review, ...). Within a section a manager and its workers stay
 * together, in the order the server put the group's first member; otherwise the server's order is kept.
 */
export function groupByManager(q) {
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
