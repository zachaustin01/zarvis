// What the Queue, Roles and Parked cards share: their HTML, and opening the session behind one.
import { usd } from './costs.js'
import { esc, safeFile, $, post, toast, copy } from './dom.js'
import { fitCount, safeUrl, safeDecode, needsYou, ctxGauge, wakeView } from './fx.js'
import { ago, projectHue, harnessOf } from './projects.js'
import { S, visibleResources, ownedJobs, clockLabel } from './state.js'

export function fmt(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm ' + String(s % 60).padStart(2, '0') + 's'
  return Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm'
}

// Managers stay in the main checkout and write no code, so their branch/worktree is never shown.
export const showsWhere = (r) => r.role !== 'manager'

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
  for (const x of S.resources) {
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
  const held = S.claims.filter((c) => c.holder.sessionId === r.sessionId)
  const shared = S.claims.filter((c) => c.shared.some((s) => s.sessionId === r.sessionId))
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
export function gitChips(g, { showClean = false } = {}) {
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

export function crumbs(r) {
  return crumbBase(r) + claimTag(r) + resourceTag(r)
}

/** The Roles view's Resources section: each held or queued resource key, its holder and the queue in order. */
export function resourcesSection(reserve = 260) {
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

export const heading = (text) => `<div class="hd sec">${text}</div>`
export const hasReadyPr = (r) => (Array.isArray(r.pr) ? r.pr : []).some((p) => p.status === 'ready_to_merge')

export function warn(r) {
  return r.warnings?.length ? ` <span class="warn" title="${esc(r.warnings.join('; '))}">▲</span>` : ''
}

/** `↳ Manager` on a worker card, naming the manager it reports to. */
export function mgrTag(r) {
  if (r.role !== 'worker' || !r.managerId) return ''
  const name = r.managerName || r.managerId.slice(0, 8)
  return `<span class="mgr" title="reports to ${esc(name)}">↳ ${esc(name)}</span>`
}

/** Hollow dot, reason and wake marker for a parked session; empty for any other. */
export function lifeTag(r) {
  if (!r.parked) return ''
  const wake = r.wakeReady ? '<span class="wr">wake ready</span>' : r.parked.wake?.type === 'pr' ? '<span class="ap">wakes on PR/MR</span>' : r.parked.wake?.type === 'date' ? `<span class="ap">wakes ${esc(r.parked.wake.value)}</span>` : ''
  const by = r.parked.parkedByName ? `<span class="ap">by ${esc(r.parked.parkedByName)}</span>` : ''
  return `<span class="pd" title="parked">○</span><span class="ap">${esc(r.parked.reason)}</span>${by}${wake}`
}

/** Origin runtime chip (Claude Code vs Antigravity). */
export function runtimeTag(r) {
  if (harnessOf(r) === 'antigravity') {
    return `<span class="rt rt-agy" title="Antigravity session"><svg class="rt-ico" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M8 0L9.8 6.2L16 8L9.8 9.8L8 16L6.2 9.8L0 8L6.2 6.2Z"/></svg>AGY</span>`
  }
  return `<span class="rt rt-claude" title="Claude Code session"><svg class="rt-ico" viewBox="0 0 16 16" width="11" height="11"><path fill="currentColor" d="M8 2.5a.75.75 0 0 1 .75.75v3.19l2.25-2.25a.75.75 0 1 1 1.06 1.06L9.81 7.5h3.19a.75.75 0 0 1 0 1.5H9.81l2.25 2.25a.75.75 0 1 1-1.06 1.06L8.75 10.06v3.19a.75.75 0 0 1-1.5 0v-3.19l-2.25 2.25a.75.75 0 0 1-1.06-1.06L6.19 9H3a.75.75 0 0 1 0-1.5h3.19L3.94 5.25a.75.75 0 0 1 1.06-1.06L7.25 6.44V3.25A.75.75 0 0 1 8 2.5z"/></svg>Claude</span>`
}

const bgName = (t) => ((t?.label || t?.kind || 'task').length > 28 ? `${(t.label || t.kind).slice(0, 27)}…` : t?.label || t?.kind || 'task')

export const openBg = new Set() // sessions whose background-task list is expanded (click the chip)
export const openRep = new Set() // sessions whose report details are expanded (click the chip)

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
export function repTag(r) {
  const rep = r.report
  if (!rep?.done) return ''
  const fields = reportFields(rep)
  const open = openRep.has(r.sessionId)
  const label = r.acknowledged && rep.status === 'ready_for_review' ? '✓ acknowledged' : REPORT_LABEL[rep.status] || 'ready for review'
  const arrow = fields.length ? `<b>${open ? '▾' : '▸'}</b>` : ''
  return `<span class="rp rp-${esc(rep.status)}${fields.length ? ' has-det' : ''}${open ? ' open' : ''}" title="${fields.length ? (open ? 'Hide report details' : 'Show report details') : esc(label)}">${esc(label)}${arrow}</span>`
}

/** The mark on an acknowledged card, unless its report chip already says it. */
export function ackTag(r) {
  if (!r.acknowledged || (r.report?.done && r.report.status === 'ready_for_review')) return ''
  return `<span class="rp ak" title="You have seen this result; a new one brings it back to Ready for review">✓ acknowledged</span>`
}

/** The button on a Ready for review card. */
export function ackBtnHtml(r) {
  if (!r.readyForReview) return ''
  return `<button class="ack" type="button" data-id="${esc(r.sessionId)}" title="Acknowledge: I've seen it (y). It sits as Idle until there is a new result">✓ Acknowledge</button>`
}

/** Expanded structured report details under a card (matching bgList). */
export function repList(r) {
  if (!r.report?.done || !openRep.has(r.sessionId)) return ''
  const fields = reportFields(r.report)
  if (!fields.length) return ''
  return `<div class="rpl">${fields.map(([k, v]) => `<div><span class="k">${esc(k)}</span><span class="n">${esc(v)}</span></div>`).join('')}</div>`
}

/** Running background tasks: a pulsing dot, the first task's name and +N more; click expands the list. Empty when none. */
export function bgTag(r) {
  const n = r.tasks?.count || 0
  if (!n) return ''
  const open = openBg.has(r.sessionId)
  return `<span class="bg${open ? ' open' : ''}" title="${esc(bgName(r.tasks.items[0]))} · ${open ? 'hide' : 'show'} the ${n} background task${n > 1 ? 's' : ''}"><i></i>${esc(bgName(r.tasks.items[0]))}${n > 1 ? ` +${n - 1}` : ''}<b>${open ? '▾' : '▸'}</b></span>`
}
export const openLk = new Set() // sessions whose link chips are all shown (click the +N)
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

export function linksHtml(r) {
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
  const c = r.role === 'manager' ? S.mgrCosts.get(r.sessionId) : null
  if (!c || !c.cost) return ''
  const tip = `${c.workers} worker${c.workers === 1 ? '' : 's'} + this manager, last 7 days: manager itself ${usd(c.own)}, workers ${usd(c.workerCost)}. API-equivalent estimate, not a bill. Click: Costs view`
  return `<span class="lk lkc lkk" role="button" tabindex="-1" data-m="${esc(r.sessionId)}" title="${esc(tip)}"><span>${esc(usd(c.cost))} · 7d</span><b aria-hidden="true">$</b></span>`
}

/** The expanded list under a card: kind, name and how long each has run. */
export function bgList(r, now = Date.now()) {
  if (!r.tasks?.count || !openBg.has(r.sessionId)) return ''
  return `<div class="bgl">${r.tasks.items.map((t) => `<div><span class="k">${esc(t.kind)}</span><span class="n">${esc(t.label || '(no description)')}</span>${t.startedAt ? `<span class="t">${fmt(now - t.startedAt)}</span>` : ''}</div>`).join('')}</div>`
}

/** Marks a row that needs you, so the pager can flag a page that holds one. */
export const nd = (r) => (needsYou(r) ? ' data-nd="1"' : '')

/** A scheduled task's run: `↻` on the row, and below it the task's name with its earlier runs folded into this card (newest first); a click opens one. */
export function taskTag(r) {
  return r.task ? `<span class="ap tk-run" title="Run of the scheduled task ${esc(r.task)}">↻</span>` : ''
}
const RUNS_SHOWN = 4
export function earlierRunsHtml(r) {
  if (!r.task) return ''
  const runs = Array.isArray(r.earlierRuns) ? r.earlierRuns : []
  const when = (t) => (t ? new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'run')
  const chips = runs.slice(0, RUNS_SHOWN).map((x) => `<button type="button" class="lk ern" data-run="${esc(x.sessionId)}" title="${esc(x.done || x.name)} (open)"><span>${esc(when(x.runAt))}</span><b aria-hidden="true">↗</b></button>`)
  const more = runs.length > RUNS_SHOWN ? `<span class="ap">+${runs.length - RUNS_SHOWN} more</span>` : ''
  const count = runs.length ? ` · ${runs.length} earlier run${runs.length > 1 ? 's' : ''}` : ''
  return `<div class="lks"><span class="ap">↻ scheduled task ${esc(r.task)}${count}</span>${chips.join('')}${more}</div>`
}

/** A row's name, or the rename box while it is being renamed. */
export const nameHtml = (r) =>
  S.renaming === r.sessionId
    ? `<input id="renIn" value="${esc(r.name)}" maxlength="120">`
    : `<span class="nm">${esc(r.name)}</span>` + (r.overlay ? `<span class="ap">app: ${esc(r.title)}</span>` : '')

/** Optional "Hand off (fresh worker)" action on cards whose wake verdict is a loud "start fresh", high-context worker cards and Parked cards. */
export function handoffBtnHtml(r, forceParked = false) {
  const highCtx = r?.role === 'worker' && (r.ctx?.level === 'warn' || r.ctx?.level === 'hot')
  if (!forceParked && !highCtx && !wakeView(r)?.loud) return ''
  const label = r?.role === 'worker' ? 'Hand off (fresh worker)' : 'Hand off (fresh)'
  return `<button class="ho" type="button" data-id="${esc(r.sessionId)}" title="Hand off to a fresh session (H)">${label}</button>`
}

/** The context gauge: a thin bar, the exact token count and a clearly approximate share of the reference window. Server-side numbers only. */
export function ctxHtml(r) {
  const c = r.ctx
  const g = ctxGauge(c)
  if (!g) return ''
  const w = wakeView(r)
  return (
    `<span class="${esc(g.cls)}" title="${esc(g.title + (w && !w.label ? `\n${w.title}` : ''))}">` +
    `<i class="cx-bar"><i style="width:${Math.min(100, c.pct)}%"></i></i><span class="cx-tx">${esc(c.label)} · ~${c.pct}%</span>${wakeHtml(r)}</span>`
  )
}

/** The wake verdict beside the gauge: whether to wake this session or start fresh, with the reason and estimated cost on hover. */
export function wakeHtml(r) {
  const w = wakeView(r)
  return w?.label ? `<span class="${w.cls}" title="${esc(w.title)}">${esc(w.label)}</span>` : ''
}

/** Live pushes redraw the list; keep what the user has typed into the rename box (and the caret) across it. */
export function snapRename() {
  const i = S.renaming && $('#renIn')
  return i ? { value: i.value, start: i.selectionStart, end: i.selectionEnd } : null
}
export function restoreRename(snap) {
  if (!S.renaming) return
  const i = $('#renIn')
  if (!i) return
  if (snap) {
    i.value = snap.value
    i.setSelectionRange(snap.start, snap.end)
  } else i.select() // first draw: select the old name so typing replaces it
  if (document.activeElement !== i) i.focus()
}

/**
 * Open a session in its app and say so. Antigravity cannot always be navigated to, so its title goes on the clipboard.
 * `opening` and `failed` are the caller's own words for Claude sessions and for a refusal.
 */
export async function openSession(row, { opening, failed }) {
  const { ok, data } = await post('/api/open', { sessionId: row.sessionId, keystrokes: S.agyKeystrokes })
  const rt = (data?.runtime || row.runtime) === 'antigravity' ? 'Antigravity' : 'Claude'
  const dry = data?.dryRun ? ' (dry run)' : ''
  if (!ok) return toast(data?.error || failed)
  if (rt !== 'Antigravity') return toast(`${opening(rt)}${dry}`)
  await copy(data?.name || row.name || row.title || row.sessionId)
  const tip = data?.keystrokesUsed && !data?.keystrokeFailed ? `opened “${row.name || 'session'}”` : 'title copied to clipboard (press ⌘K + ⌘V)'
  toast(`Opening in Antigravity… ${tip}${dry}`, 5000)
}
