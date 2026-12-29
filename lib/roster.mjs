// The roster views. Every view is built from one flat list of sessions ({ sessionId, name, role,
// managerId, state, parked, project, … }), which comes from the server's role tree (fromTree) or from
// the CLI's lookup (fromLookup), so ~/.zarvis/roster.md and `npm run roster -- index|mine` agree.
//   renderRoster / renderIndex   the index: one line per active manager with worker counts by state
//                                (what ~/.zarvis/roster.md holds, for the interface)
//   managerView / renderManagerView   one manager's own entry, live workers, parked count, checkouts,
//                                locks and the other active managers of its project (`roster -- mine`)
// History never lands in the index: parked detail, handoff notes and quiet managers stay reachable through
// `roster -- get <id>` and `list --query … --all`. Pure: no timestamps, and ages only to the minute, so an
// unchanged roster renders identically and the server can skip the write.
import { shortPath } from './claims.mjs'
import { formatGitSummary } from './git-status.mjs'
import { formatScmRosterTags } from './scm.mjs'
import { foldScheduledRuns } from './roles.mjs'
import { oneLine } from './text.mjs'
import { wakeText } from './wake.mjs'

const proj = (x) => (x.project ? `${x.project}${x.projectSource === 'explicit' ? ' (tagged)' : ''}` : '')

const SUMMARY_MAX = 160 // a worker's report or ready-for-review line; `get <id>` has it whole

function worker(w, now) {
  const where = [proj(w), w.branch].filter(Boolean).join(' › ')
  const prText = formatScmRosterTags(w.pr)
  // A report labels the entry; a worker ready for review without one says so, with the recap or last text (lib/review.mjs).
  const status = w.acknowledged && w.report?.status === 'ready_for_review' ? 'acknowledged' : w.report?.status?.replace(/_/g, ' ')
  const mark = w.acknowledged ? 'acknowledged' : w.readyForReview ? 'ready for review' : ''
  const rep = w.report?.done ? ` [${status}: ${clip(w.report.done, SUMMARY_MAX)}]` : mark ? ` [${mark}${w.reviewSummary ? `: ${clip(w.reviewSummary, SUMMARY_MAX)}` : ''}]` : ''
  const line = `  - ${oneLine(w.name)} — ${w.state}${rep}${w.tasks?.count ? ` (${w.tasks.count} background task${w.tasks.count > 1 ? 's' : ''} running)` : ''}${prText ? ` — ${prText}` : ''}${where ? ` — ${where}` : ''}${w.task ? ` — scheduled task \`${oneLine(w.task)}\`` : ''}\n    session \`${w.sessionId}\`${w.desktopSessionId ? ` · app \`${w.desktopSessionId}\`` : ''}${w.wake ? `\n    ${wakeText(w.wake, now)}` : ''}`
  return line + earlierRuns(w)
}

/** Earlier runs of a scheduled task, folded into its newest run (see roles.foldScheduledRuns). */
function earlierRuns(w) {
  const runs = w.earlierRuns || []
  if (!runs.length) return ''
  const shown = runs.slice(0, 5).map((r) => `\`${r.sessionId}\`${r.runAt ? ` (${day(r.runAt)})` : ''}${r.done ? `: ${oneLine(r.done)}` : ''}`)
  return `\n    earlier runs, idle: ${shown.join('; ')}${runs.length > 5 ? `; and ${runs.length - 5} more` : ''}`
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

const ago = (ms) => {
  const m = Math.max(0, Math.floor(ms / 60000))
  return m < 1 ? '<1m' : m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`
}

function checkout(c, now) {
  const where = [c.label, c.branch && c.branch !== c.label ? c.branch : ''].filter(Boolean).join(' › ')
  const state = c.live ? 'live' : c.stale ? 'stale' : 'dead'
  const sharers = c.shared.length ? ` — shared with ${c.shared.map((s) => oneLine(s.name)).join(', ')}` : ''
  const gitText = c.git ? ` — ${formatGitSummary(c.git)}` : ''
  return `  - ${shortPath(c.root)} — ${oneLine(where)} — held by ${oneLine(c.holder.name)} (session \`${c.holder.sessionId}\`)${sharers} — last write ${ago(now - c.holder.lastWrite)} ago — ${state}${gitText}`
}

function resourceLine(r, now) {
  const h = r.holder
  const holder = !h ? 'free' : `held by ${oneLine(h.name)} (session \`${h.sessionId}\`)${h.status === 'granted' ? ' — granted, check pending' : ''} since ${ago(now - h.since)} ago — ${h.live ? 'live' : h.stale ? 'stale' : 'dead'}`
  const queue = r.queue.length ? ` — queue: ${r.queue.map((q) => `${q.position}. ${oneLine(q.name)} (\`${q.sessionId}\`)`).join(', ')}` : ''
  return `  - \`${r.key}\`${r.note ? ` (${oneLine(r.note)})` : ''} — ${holder}${queue}${r.free ? ' — free for the head of the queue' : ''}`
}

const UNTITLED = 'Untitled session'

/**
 * Whether an `interface` entry is a stale untitled zero-activity ghost (for example a CLI test or
 * scratch session that left a tag in ~/.zarvis/roles/ with no desktop record, title or hook signal).
 */
export function isGhostInterface(i) {
  if (!i) return false
  const name = oneLine(i.overlay || i.name || i.title || UNTITLED) || UNTITLED
  const title = oneLine(i.title || i.name || UNTITLED) || UNTITLED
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


// --- the flat session list every view is built from ---

/**
 * The server's role tree (see server.mjs currentTree) as the flat list the views take. Workers get their
 * manager's id; archived parked workers (tree.archived) stay attached to theirs. Done sessions are left out;
 * a worker still open under a done manager is not (it shows as having no manager).
 */
export function fromTree(tree) {
  const out = []
  for (const i of tree.interface || []) out.push({ ...i, role: 'interface', managerId: '' })
  for (const m of tree.managers || []) {
    const { children = [], ...rest } = m
    out.push({ ...rest, role: 'manager', managerId: '' })
    for (const c of children) out.push({ ...c, role: 'worker', managerId: m.sessionId })
  }
  for (const o of tree.orphans || []) out.push({ ...o, role: 'worker' })
  for (const u of tree.unclassified || []) out.push({ ...u, role: 'unclassified' })
  for (const a of tree.archived || []) if (a.managerId && a.role !== 'manager') out.push({ ...a, role: 'worker', archived: true })
  return out.filter((s) => !s.done)
}

/**
 * The CLI's lookup entries (lib/lookup.mjs buildLookup, with `all`) as the same flat list: the park record
 * comes from state.json and a scheduled run's task from the role registry. Left out, as in the tree: done
 * sessions, and archived ones other than parked workers.
 */
export function fromLookup(entries, { state = {}, roles = {} } = {}) {
  return entries
    .filter((e) => !e.done && (e.running !== 'archived' || (e.role === 'worker' && state.parked?.[e.sessionId])))
    .map((e) => ({
      ...e,
      parked: state.parked?.[e.sessionId] || null,
      tasks: { count: Number(e.tasks?.count ?? e.tasks) || 0 },
      task: roles[e.sessionId]?.task || '',
      runAt: Number(roles[e.sessionId]?.runAt) || 0,
      archived: e.running === 'archived',
    }))
}

// --- states and worker counts ---

const STATE_TEXT = { blocked: 'blocked', waiting_on_child: 'waiting on worker', working: 'working', idle: 'idle', unknown: 'no signal' }
const stateText = (s) => (s.state === 'blocked' ? 'blocked' : s.parked ? 'parked' : STATE_TEXT[s.state] || 'no signal')
const taskCount = (s) => (typeof s.tasks === 'number' ? s.tasks : s.tasks?.count || 0)

/**
 * The buckets a manager's workers are counted in, in display order. To add a state (for example "ready for
 * review"), add it here and in bucketOf: the index's counts, the JSON and the pin rules all follow.
 */
export const WORKER_BUCKETS = [
  { key: 'blocked', text: 'blocked' },
  { key: 'ready', text: 'ready for review' },
  { key: 'working', text: 'working' },
  { key: 'idle', text: 'idle' },
  { key: 'unknown', text: 'no signal' },
  { key: 'parked', text: 'parked' },
]

/** A turn or background work still going: what `working` pins on, also for a session counted as ready. */
const isRunning = (s) => !s.parked && (s.state === 'working' || s.state === 'waiting_on_child' || taskCount(s) > 0)

/**
 * Which bucket a session counts in. Blocked wins over parked: a parked session stuck on a prompt still needs the user.
 * Ready for review is lib/review.mjs's decision (`readyForReview`), and wins over working and idle, as in the queue.
 */
export function bucketOf(s) {
  if (s.state === 'blocked') return 'blocked'
  if (s.parked) return 'parked'
  if (s.readyForReview) return 'ready'
  if (isRunning(s)) return 'working' // background tasks count as working
  if (s.state === 'idle') return 'idle'
  return 'unknown'
}

/** { [bucket]: n } over a manager's workers; buckets with none are left out. */
export function workerCounts(workers) {
  const out = {}
  for (const w of workers) {
    const b = bucketOf(w)
    out[b] = (out[b] || 0) + 1
  }
  return out
}

const countsText = (c) => WORKER_BUCKETS.filter((b) => c[b.key]).map((b) => `${c[b.key]} ${b.text}`).join(' · ') || 'no workers'

const STATE_RANK = { blocked: 0, waiting_on_child: 1, working: 2, idle: 3 }
const byState = (a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0) || String(a.name).localeCompare(String(b.name))

/** Each manager with its workers (state order; earlier runs of a scheduled task folded into the newest). */
export function managerGroups(sessions) {
  const byId = new Map()
  for (const s of sessions) if (s.role === 'manager' && !byId.has(s.sessionId)) byId.set(s.sessionId, { manager: s, workers: [] })
  for (const s of sessions) if (s.role === 'worker' && byId.has(s.managerId)) byId.get(s.managerId).workers.push(s)
  for (const g of byId.values()) {
    const live = foldScheduledRuns(g.workers.filter((w) => !w.parked).map((w) => ({ ...w })))
    g.workers = [...live, ...g.workers.filter((w) => w.parked)].sort(byState)
  }
  return [...byId.values()]
}

// --- what keeps a manager in the index ---

/** Session ids that hold a live checkout claim, or hold or wait for a resource lock. */
export function holdersOf(claims = [], resources = []) {
  const ids = new Set()
  for (const c of claims) if (c.live && c.holder?.sessionId) ids.add(c.holder.sessionId)
  for (const r of resources) {
    if (r.holder?.live) ids.add(r.holder.sessionId)
    for (const q of r.queue || []) ids.add(q.sessionId)
  }
  return ids
}

/**
 * Why a manager may never age out of the index, over it and its workers: something is blocked, something
 * is working, something holds a checkout or a lock, or a parked one has a wake set. [] when nothing does.
 */
export function pinsOf(group, held = new Set()) {
  const all = [group.manager, ...group.workers]
  const pins = []
  if (all.some((s) => s.state === 'blocked')) pins.push('blocked')
  if (all.some(isRunning)) pins.push('working')
  if (all.some((s) => held.has(s.sessionId))) pins.push('holds a checkout or lock')
  if (all.some((s) => s.parked?.wake)) pins.push('wake set')
  return pins
}

/** The newest activity of a manager or any of its workers (a park counts: the manager did it). */
const activityOf = (group) => Math.max(0, ...[group.manager, ...group.workers].map((s) => Math.max(Number(s.lastActivityAt) || 0, Number(s.since) || 0, Number(s.parked?.parkedAt) || 0)))

export const INDEX_QUIET_MS = 7 * 24 * 3600 * 1000 // a manager this quiet leaves the index (never a pinned one)
export const INDEX_MAX_MANAGERS = 40 // managers listed; past this, "N more". Pinned ones count towards it but are always listed.
export const INDEX_MAX_LIST = 10 // checkouts, resources and working sessions without a manager listed in the index
export const QUIET_WORKERS_SHOWN = 15 // "no signal" workers listed in a manager's own view; the others are always listed
export const OTHER_MANAGERS_SHOWN = 5 // other active managers of the same project, in a manager's own view

// Blocked first, then managers with a worker waiting on the user's review (so the cap drops those last), then newest.
// Ready for review does not pin: it lasts 7 days at most (lib/review.mjs), inside the quiet window anyway.
const rankRows = (a, b) => Number(!a.pins.includes('blocked')) - Number(!b.pins.includes('blocked')) || Number(!a.counts.ready) - Number(!b.counts.ready) || b.activity - a.activity || String(a.manager.name).localeCompare(String(b.manager.name))

/**
 * The index's rows: every pinned manager (blocked first), then the managers active in the last `quietMs`,
 * newest first, until `max` rows are filled. `more` counts active ones past the cap, `aged` the quiet ones left out.
 * `loose` is every blocked or working session that no listed manager accounts for.
 */
export function buildIndex(sessions, { claims = [], resources = [], now = Date.now(), quietMs = INDEX_QUIET_MS, max = INDEX_MAX_MANAGERS, groups = managerGroups(sessions) } = {}) {
  const held = holdersOf(claims, resources)
  const rows = groups.map((g) => ({ ...g, counts: workerCounts(g.workers), pins: pinsOf(g, held), activity: activityOf(g) }))
  const pinned = rows.filter((r) => r.pins.length).sort(rankRows)
  const recent = rows.filter((r) => !r.pins.length && now - r.activity < quietMs).sort(rankRows)
  const room = Math.max(0, max - pinned.length)
  const managerIds = new Set(groups.map((g) => g.manager.sessionId))
  const loose = sessions.filter((s) => (s.role === 'unclassified' || (s.role === 'worker' && !managerIds.has(s.managerId))) && (s.state === 'blocked' || isRunning(s))).sort(byState)
  return {
    interfaces: visibleInterfaces(sessions.filter((s) => s.role === 'interface')),
    managers: [...pinned, ...recent.slice(0, room)],
    more: Math.max(0, recent.length - room),
    aged: rows.length - pinned.length - recent.length,
    loose,
  }
}

const clip = (s, n) => {
  const t = oneLine(s)
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
const ids = (s) => `session \`${s.sessionId}\`${s.desktopSessionId ? ` · app \`${s.desktopSessionId}\`` : ''}`

/** One manager in the index: name, state, worker counts, where; then its ids; then any blocked worker by name. */
function indexRow(r, now, quietMs = INDEX_QUIET_MS) {
  const m = r.manager
  const where = [proj(m), m.branch].filter(Boolean).join(' › ')
  const kept = r.pins.length && now - r.activity >= quietMs ? ` · kept: ${r.pins.join(', ')}` : ''
  const blocked = r.workers.filter((w) => w.state === 'blocked')
  const blockedText = blocked.length
    ? `\n  blocked: ${blocked.map((w) => `${clip(w.name, 40)} (\`${w.sessionId}\`)`).join(', ')}`
    : ''
  return `- ${clip(m.name, 60)} — ${stateText(m)} — ${countsText(r.counts)}${where ? ` — ${clip(where, 70)}` : ''}\n  ${ids(m)}${kept}${blockedText}`
}

/** A blocked or working session with no manager, in the index. */
function looseRow(s) {
  const where = [proj(s), s.branch].filter(Boolean).join(' › ')
  return `- ${clip(s.name, 60)} — ${s.state === 'blocked' ? 'blocked' : 'working'}${where ? ` — ${clip(where, 70)}` : ''}\n  ${ids(s)}`
}

const capped = (items, n, line, more) => [...items.slice(0, n).map(line), ...(items.length > n ? [more(items.length - n)] : [])]

/**
 * The index (~/.zarvis/roster.md and `npm run roster -- index`): the interface, one entry per active manager
 * (see buildIndex), then checkouts and resources, each list capped. No parked detail, no handoff notes.
 */
export function renderIndex(sessions, { claims = [], resources = [], now = Date.now(), quietMs = INDEX_QUIET_MS, max = INDEX_MAX_MANAGERS } = {}) {
  const idx = buildIndex(sessions, { claims, resources, now, quietMs, max })
  const days = Math.round(quietMs / 86400000)
  const lines = [
    '# Zarvis roster',
    '',
    'Written by Zarvis; read-only for you. An index: one entry per active manager with its workers counted by state. Run commands from the Zarvis clone.',
    `- A manager: run \`npm run roster -- mine --by <your session id>\` for your own workers, checkouts and locks. Do not look for them here.`,
    `- Parked sessions, handoff notes and managers quiet for ${days} days are not listed here; nothing is deleted. Find any session with \`npm run roster -- get <id>\`, \`list --query "words" --all\` or \`list --manager <id> --all\`.`,
    `- A manager stays listed, however quiet, while it or a worker is blocked or working, holds a checkout or a lock, or has a wake set ("kept:" says which).`,
    '- States: blocked (a permission prompt, or a turn that ended on a question), waiting on worker, working (background tasks count), ready for review (a finished worker waiting on the user\'s review), idle, no signal (no hook has reported), parked (finished).',
    '',
  ]
  for (const i of idx.interfaces) lines.push(`## Interface: ${oneLine(i.name)}`, `- ${ids(i)} · ${stateText(i)}`, '')
  lines.push('## Managers')
  if (!idx.managers.length) lines.push(idx.aged ? 'No active managers.' : 'No managers yet.')
  for (const r of idx.managers) lines.push(indexRow(r, now, quietMs))
  if (idx.more) lines.push(`- ${idx.more} more active (\`npm run roster -- list --role manager\`)`)
  if (idx.aged) lines.push(`- ${idx.aged} quiet for ${days}+ days, not listed (\`npm run roster -- list --role manager --all\`)`)
  if (idx.loose.length) {
    const blocked = idx.loose.filter((s) => s.state === 'blocked')
    const working = idx.loose.filter((s) => s.state !== 'blocked')
    lines.push('', '## Without a manager', 'Blocked or working sessions that belong to no manager.', ...blocked.map(looseRow), ...capped(working, INDEX_MAX_LIST, looseRow, (n) => `- ${n} more working (\`npm run roster -- list --running live\`)`))
  }
  const byLive = [...claims].sort((a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)))
  lines.push(
    '',
    '## Checkouts',
    'Git checkouts (worktree roots) a session is working in. A live holder owns it: do not give another worker the same checkout; use a free one or a worktree. A stale or dead claim is taken over by the next session that writes there.',
    ...(claims.length ? capped(byLive, INDEX_MAX_LIST, (c) => checkout(c, now), (n) => `  - ${n} more (\`npm run claims -- list\`)`) : ['- none claimed']),
    '',
  )
  if (resources.length) {
    lines.push(
      '## Resources',
      'Named outside resources (deploy slots, shared services, fixtures) held through `npm run resource`. Do not use one you do not hold, even a free one: `request <key>` it and wait your turn in the queue.',
      ...capped(resources, INDEX_MAX_LIST, (r) => resourceLine(r, now), (n) => `  - ${n} more (\`npm run resource -- list\`)`),
      '',
    )
  }
  return lines.join('\n')
}

/** ~/.zarvis/roster.md from the server's role tree: the index. */
export function renderRoster(tree, claims = [], now = Date.now(), resources = []) {
  return renderIndex(fromTree(tree), { claims, resources, now })
}

// --- one manager's own view: `npm run roster -- mine --by <id>` ---

/**
 * Everything one manager needs, and nothing of other projects' history: its own entry, its live workers,
 * its parked ones (counted, with any wake), the checkouts and locks it or its workers hold or wait for, the
 * other live checkouts of its project, other active locks, and up to OTHER_MANAGERS_SHOWN other active
 * managers of the same project (to spot overlapping work). Null when `managerId` is not a manager.
 */
export function managerView(sessions, managerId, { claims = [], resources = [], now = Date.now(), quietMs = INDEX_QUIET_MS } = {}) {
  const groups = managerGroups(sessions)
  const g = groups.find((x) => x.manager.sessionId === managerId)
  if (!g) return null
  const m = g.manager
  const own = new Set([m.sessionId, ...g.workers.map((w) => w.sessionId)])
  const live = g.workers.filter((w) => !['parked', 'unknown'].includes(bucketOf(w)))
  const quiet = g.workers.filter((w) => bucketOf(w) === 'unknown')
  const parked = g.workers.filter((w) => bucketOf(w) === 'parked')
  const mine = (c) => own.has(c.holder?.sessionId) || (c.shared || []).some((s) => own.has(s.sessionId))
  const projectOf = new Map(sessions.map((s) => [s.sessionId, s.project]))
  const myClaims = claims.filter(mine)
  const projectClaims = m.project ? claims.filter((c) => !mine(c) && c.live && projectOf.get(c.holder?.sessionId) === m.project) : []
  const myRes = resources.filter((r) => own.has(r.holder?.sessionId) || (r.queue || []).some((q) => own.has(q.sessionId)))
  const otherRes = resources.filter((r) => !myRes.includes(r) && (r.holder?.live || (r.queue || []).length))
  const peers = m.project
    ? buildIndex(sessions, { claims, resources, now, quietMs, max: Infinity, groups }).managers.filter((r) => r.manager.sessionId !== m.sessionId && r.manager.project === m.project && (r.pins.length || !r.manager.parked))
    : []
  return {
    manager: m,
    workers: [...live, ...quiet.slice(0, QUIET_WORKERS_SHOWN)],
    moreWorkers: Math.max(0, quiet.length - QUIET_WORKERS_SHOWN),
    counts: workerCounts(g.workers),
    parked: { count: parked.length, wakes: parked.filter((w) => w.parked?.wake) },
    claims: myClaims,
    projectClaims,
    resources: myRes,
    otherResources: otherRes,
    otherManagers: peers.slice(0, OTHER_MANAGERS_SHOWN),
    moreManagers: Math.max(0, peers.length - OTHER_MANAGERS_SHOWN),
  }
}

/** A manager view (see managerView) as text. Worker lines are the same as the old full roster's. */
export function renderManagerView(v, now = Date.now()) {
  const m = v.manager
  const where = [proj(m), m.branch].filter(Boolean).join(' › ')
  const lines = [
    `# Zarvis: manager view for ${oneLine(m.name)}`,
    '',
    `Read-only, from \`roster -- mine\`. Parked workers are only counted: list them with \`npm run roster -- list --manager ${m.sessionId} --all\`, read one with \`get <id>\` (the park note too). Workers: ${countsText(v.counts)}.`,
    'A worker marked `[ready for review]` finished its turn and waits on the user\'s review (the text after it is its report, wrap-up recap or last message); one briefed `Reporting: manager needed` is never marked. `[acknowledged]` means the user has seen that result.',
    'The line under each worker says whether to wake it, from its context size and cache age (dollars are API-equivalent estimates). wake: fine. quick: fine for a quick follow-up, start fresh for a new task. fresh: start fresh, unless its context is hard to rebuild. busy: mid-turn, only if it can\'t wait. unknown: not measured. Whether its context is relevant is your call.',
    '',
    '## You',
    `- ${oneLine(m.name)} — ${stateText(m)}${where ? ` — ${where}` : ''}`,
    `  ${ids(m)}`,
  ]
  if (m.parked) {
    const note = oneLine((m.parked.handoffNote || '').split('\n').find((l) => l.trim()))
    lines.push(`- parked (finished; a new prompt unparks it) — ${oneLine(m.parked.reason)} — ${day(m.parked.parkedAt)}${m.parked.wake ? ` — wakes ${m.parked.wake.value}` : ''}${note ? `\n  note: ${note}` : ''}`)
  }
  lines.push('', '## Workers', ...(v.workers.length ? v.workers.map((w) => worker(w, now)) : ['- none live']))
  if (v.moreWorkers) lines.push(`- ${v.moreWorkers} more with no signal, not listed (\`npm run roster -- list --manager ${m.sessionId}\`)`)
  if (v.parked.count) {
    lines.push(`- parked: ${v.parked.count}`)
    lines.push(...capped(v.parked.wakes, 5, (w) => `  - ${oneLine(w.name)} — wakes ${w.parked.wake.value || w.parked.wake.type} — session \`${w.sessionId}\``, (n) => `  - and ${n} more with a wake set`))
  }
  lines.push('', '## Checkouts', 'Held or shared by you or your workers. A live holder owns it: do not give another worker the same checkout; use a free one or a worktree.')
  lines.push(...(v.claims.length ? v.claims.map((c) => checkout(c, now)) : ['- none']))
  if (v.projectClaims.length) lines.push(`Held by other sessions of ${m.project}:`, ...capped(v.projectClaims, 10, (c) => checkout(c, now), (n) => `  - ${n} more (\`npm run claims -- list\`)`))
  lines.push('', '## Resources', 'Held or queued for by you or your workers. Do not use one you do not hold, even a free one: `request <key>` it and wait your turn.')
  lines.push(...(v.resources.length ? v.resources.map((r) => resourceLine(r, now)) : ['- none']))
  if (v.otherResources.length) lines.push('Held or queued for by others:', ...capped(v.otherResources, 5, (r) => resourceLine(r, now), (n) => `  - ${n} more (\`npm run resource -- list\`)`))
  if (m.project) {
    lines.push('', `## Other active managers in ${m.project}`)
    lines.push(...(v.otherManagers.length ? v.otherManagers.map((r) => indexRow(r, now)) : ['- none']))
    if (v.moreManagers) lines.push(`- ${v.moreManagers} more (\`npm run roster -- list --role manager --query "${m.project}"\`)`)
  }
  lines.push('')
  return lines.join('\n')
}

/** The fields of a session the JSON views carry (no prompts, replies or git detail). */
function slim(s) {
  return {
    sessionId: s.sessionId,
    desktopSessionId: s.desktopSessionId || '',
    name: s.name,
    role: s.role,
    state: s.state,
    bucket: bucketOf(s),
    project: s.project || '',
    branch: s.branch || '',
    tasks: taskCount(s),
    ...(s.parked ? { parked: { reason: s.parked.reason || '', parkedAt: s.parked.parkedAt || 0, wake: s.parked.wake || null } } : {}),
    ...(s.report ? { report: s.report } : {}),
    ...(s.readyForReview ? { readyForReview: true, reviewSummary: s.reviewSummary || '' } : {}),
    ...(s.pr?.length ? { pr: s.pr } : {}),
    ...(s.links?.length ? { links: s.links } : {}),
    ...(s.wake ? { wake: s.wake } : {}),
    ...(s.task ? { task: s.task } : {}),
    ...(s.earlierRuns?.length ? { earlierRuns: s.earlierRuns.length } : {}),
    lastActivityAt: s.lastActivityAt || 0,
  }
}

const indexRowJson = (r) => ({ ...slim(r.manager), workers: r.counts, pins: r.pins, blocked: r.workers.filter((w) => w.state === 'blocked').map((w) => ({ sessionId: w.sessionId, name: w.name })), activityAt: r.activity })

/** A manager view as JSON. */
export function managerViewJson(v) {
  return {
    manager: slim(v.manager),
    workers: v.workers.map(slim),
    moreWorkers: v.moreWorkers,
    counts: v.counts,
    parked: { count: v.parked.count, wakes: v.parked.wakes.map(slim) },
    claims: v.claims,
    projectClaims: v.projectClaims,
    resources: v.resources,
    otherResources: v.otherResources,
    otherManagers: v.otherManagers.map(indexRowJson),
    moreManagers: v.moreManagers,
  }
}

/** The index as JSON (checkouts and resources have their own CLIs). */
export function indexJson(sessions, opts = {}) {
  const idx = buildIndex(sessions, opts)
  return { interfaces: idx.interfaces.map(slim), managers: idx.managers.map(indexRowJson), more: idx.more, aged: idx.aged, loose: idx.loose.map(slim) }
}

/** One manager's view as text, straight from the server's role tree ('' when it is not a manager there). */
export function renderMine(tree, managerId, { claims = [], resources = [], now = Date.now() } = {}) {
  const v = managerView(fromTree(tree), managerId, { claims, resources, now })
  return v ? renderManagerView(v, now) : ''
}
