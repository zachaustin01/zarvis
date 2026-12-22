// The roster: one markdown file listing every manager and the workers attached to it, so a manager
// (an ordinary Claude session that knows nothing about Zarvis) can read who its workers are.
// Pure: takes the role tree the server builds (and the claim views), returns text. No timestamps, and
// ages only to the minute, so an unchanged roster renders identically and the server can skip the write.
import { shortPath } from './claims.mjs'
import { formatGitSummary } from './git-status.mjs'
import { formatScmRosterTags } from './scm.mjs'

const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

const proj = (x) => (x.project ? `${x.project}${x.projectSource === 'explicit' ? ' (tagged)' : ''}` : '')

function worker(w) {
  const where = [proj(w), w.branch].filter(Boolean).join(' › ')
  const prText = formatScmRosterTags(w.pr)
  // A report labels the entry; a worker ready for review without one says so, with the recap or last text (lib/review.mjs).
  const rep = w.report?.done ? ` [${w.report.status.replace(/_/g, ' ')}: ${one(w.report.done)}]` : w.readyForReview ? ` [ready for review${w.reviewSummary ? `: ${one(w.reviewSummary)}` : ''}]` : ''
  const line = `  - ${one(w.name)} — ${w.state}${rep}${w.tasks?.count ? ` (${w.tasks.count} background task${w.tasks.count > 1 ? 's' : ''} running)` : ''}${prText ? ` — ${prText}` : ''}${where ? ` — ${where}` : ''}${w.task ? ` — scheduled task \`${one(w.task)}\`` : ''}\n    session \`${w.sessionId}\`${w.desktopSessionId ? ` · app \`${w.desktopSessionId}\`` : ''}`
  return line + earlierRuns(w)
}

/** Earlier runs of a scheduled task, folded into its newest run (see roles.foldScheduledRuns). */
function earlierRuns(w) {
  const runs = w.earlierRuns || []
  if (!runs.length) return ''
  const shown = runs.slice(0, 5).map((r) => `\`${r.sessionId}\`${r.runAt ? ` (${day(r.runAt)})` : ''}${r.done ? `: ${one(r.done)}` : ''}`)
  return `\n    earlier runs, idle: ${shown.join('; ')}${runs.length > 5 ? `; and ${runs.length - 5} more` : ''}`
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

function parkedWorker(w) {
  const p = w.parked
  const where = [proj(w), w.branch].filter(Boolean).join(' › ')
  const note = one((p.handoffNote || '').split('\n').find((l) => l.trim()))
  return (
    `  - ${one(w.name)} — parked${w.archived ? ' (archived in the app)' : ''} — ${one(p.reason)} — ${day(p.parkedAt)}${p.wake ? ` — wakes ${p.wake.value}` : ''}${where ? ` — ${where}` : ''}\n` +
    `    session \`${w.sessionId}\`${w.desktopSessionId ? ` · app \`${w.desktopSessionId}\`` : ''}${note ? `\n    note: ${note}` : ''}`
  )
}

const ago = (ms) => {
  const m = Math.max(0, Math.floor(ms / 60000))
  return m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

function checkout(c, now) {
  const where = [c.label, c.branch && c.branch !== c.label ? c.branch : ''].filter(Boolean).join(' › ')
  const state = c.live ? 'live' : c.stale ? 'stale' : 'dead'
  const sharers = c.shared.length ? ` — shared with ${c.shared.map((s) => one(s.name)).join(', ')}` : ''
  const gitText = c.git ? ` — ${formatGitSummary(c.git)}` : ''
  return `  - ${shortPath(c.root)} — ${one(where)} — held by ${one(c.holder.name)} (session \`${c.holder.sessionId}\`)${sharers} — last write ${ago(now - c.holder.lastWrite)} ago — ${state}${gitText}`
}

function resourceLine(r, now) {
  const h = r.holder
  const holder = !h ? 'free' : `held by ${one(h.name)} (session \`${h.sessionId}\`)${h.status === 'granted' ? ' — granted, check pending' : ''} since ${ago(now - h.since)} ago — ${h.live ? 'live' : h.stale ? 'stale' : 'dead'}`
  const queue = r.queue.length ? ` — queue: ${r.queue.map((q) => `${q.position}. ${one(q.name)} (\`${q.sessionId}\`)`).join(', ')}` : ''
  return `  - \`${r.key}\`${r.note ? ` (${one(r.note)})` : ''} — ${holder}${queue}${r.free ? ' — free for the head of the queue' : ''}`
}

const UNTITLED = 'Untitled session'

/**
 * Whether an `interface` entry is a stale untitled zero-activity ghost (for example a CLI test or
 * scratch session that left a tag in ~/.zarvis/roles/ with no desktop record, title or hook signal).
 */
export function isGhostInterface(i) {
  if (!i) return false
  const name = one(i.overlay || i.name || i.title || UNTITLED) || UNTITLED
  const title = one(i.title || i.name || UNTITLED) || UNTITLED
  const untitled = name === UNTITLED && title === UNTITLED
  const noSignal = !i.state || i.state === 'unknown' || i.state === 'no signal'
  const noActivity = !i.desktopSessionId && !(Number(i.lastActivityAt) > 0) && !(Number(i.since) > 0)
  return untitled && noSignal && noActivity
}

/**
 * Suppress duplicate untitled zero-activity `unknown` interface ghosts when at least one active,
 * titled, desktop-backed or newer interface entry exists.
 */
export function visibleInterfaces(interfaces = []) {
  if (!Array.isArray(interfaces) || interfaces.length <= 1) return interfaces || []
  const real = interfaces.filter((i) => !isGhostInterface(i))
  return real.length ? real : interfaces
}

/**
 * @param tree  { interface, managers: [{...node, children}], orphans, unclassified } from the server
 * @param claims  claim views (lib/claims.mjs claimView), shown as a "Checkouts" section
 */
export function renderRoster(tree, claims = [], now = Date.now(), resources = []) {
  const lines = [
    '# Zarvis roster',
    '',
    'Written by Zarvis; read-only for you. Find your own entry by its name or project, then read your workers below.',
    'Parked workers are listed apart from live ones: their state is `parked`, then the reason, the date, the session id and the first line of the handoff note.',
    'A manager that parked itself (its work is finished) has a `parked` line under its session line; a new prompt to it unparks it.',
    'A session marked "N background tasks running" has ended its turn but still has background commands, monitors or subagents running, so it counts as working; it is not stuck. A manager listed as working with no turn of its own running is waiting on workers that are working.',
    'States: needs you (blocked on a permission prompt, or its turn ended on a question waiting for your answer), waiting on worker, working, idle, no signal (no hook has reported).',
    'A worker marked `[ready for review]` finished its turn and waits on the user\'s review (the text after it is its report, wrap-up recap or last message); one briefed `Reporting: manager needed` is never marked.',
    'To name any session by id (title, role, manager, project, branch, running state) run `npm run roster -- get <id>` or `npm run roster -- list --json` from the Zarvis clone; do not read ~/.zarvis by hand.',
    '',
  ]
  for (const i of visibleInterfaces(tree.interface)) lines.push(`## Interface: ${one(i.name)}`, `- session \`${i.sessionId}\`${i.desktopSessionId ? ` · app \`${i.desktopSessionId}\`` : ''}`, '')
  if (!tree.managers.length) lines.push('No managers yet.', '')
  for (const m of tree.managers) {
    lines.push(`## Manager: ${one(m.name)}`, `- session \`${m.sessionId}\`${m.desktopSessionId ? ` · app \`${m.desktopSessionId}\`` : ''}${m.project ? ` · project ${proj(m)}` : ''}${m.branch ? ` › ${m.branch}` : ''} · ${m.state}`)
    if (m.parked) {
      const note = one((m.parked.handoffNote || '').split('\n').find((l) => l.trim()))
      lines.push(`- parked (finished; a new prompt unparks it) — ${one(m.parked.reason)} — ${day(m.parked.parkedAt)}${m.parked.wake ? ` — wakes ${m.parked.wake.value}` : ''}${note ? `\n  note: ${note}` : ''}`)
    }
    const live = m.children.filter((c) => !c.parked)
    // Archived parked workers are not tree children (the app archived them), but they stay listed here.
    const parked = [...m.children.filter((c) => c.parked), ...(tree.archived || []).filter((a) => a.managerId === m.sessionId)]
    lines.push(live.length ? '- workers:' : parked.length ? '- workers: none live' : '- workers: none attached', ...live.map(worker))
    if (parked.length) lines.push('- parked (finished; reopen with the app link or unpark):', ...parked.map(parkedWorker))
    lines.push('')
  }
  lines.push(
    '## Checkouts',
    'Git checkouts (worktree roots) a session is working in. A live holder owns it: do not give another worker the same checkout; use a free one or a worktree. A stale or dead claim is taken over by the next session that writes there.',
  )
  lines.push(...(claims.length ? claims.map((c) => checkout(c, now)) : ['- none claimed']), '')
  if (resources.length) {
    lines.push(
      '## Resources',
      'Named outside resources (deploy slots, shared services, fixtures) held through `npm run resource`. Do not use one you do not hold, even a free one: `request <key>` it and wait your turn in the queue.',
      ...resources.map((r) => resourceLine(r, now)),
      '',
    )
  }
  return lines.join('\n')
}
