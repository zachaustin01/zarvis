// Ready for review: which finished sessions wait on the user's review, and what their card says.
// Pure: no disk, no clock. The server computes it once per row (`readyForReview`, `reviewSummary`) and the
// queue, roster.md, the roster CLI and notifications all read those fields instead of deciding again.
//
// Workers go by lifecycle, not by what the model wrote: an idle, unparked, not-done worker is ready for review,
// unless the user is not the one it waits on:
//   - background tasks still running and no report (its turn ended, its task did not)
//   - waiting on a child session (one of its own sessions is working or blocked)
//   - briefed `Reporting: manager needed` (its manager takes the result, not the user)
//   - an earlier run of a scheduled task that has a newer run (roles.foldScheduledRuns folds it into that one)
// Managers, the interface and unclassified sessions keep the old rule: idle with a report or a PR ready to merge.
// A blocked session (a permission prompt, or a turn that ended on a question) is never ready: it needs you.
//
// The user can acknowledge a ready session ("I've seen it"): it is then `acknowledged` instead of ready, and sits as
// Idle until it has a new result. The stored entry ({ result, at, prs }, state.json `acked`) names one result, so
// anything newer, or anything that cannot be told apart from newer, is ready again.

/** How long a finished worker stays in Ready for review with no new hook signal: 7 days (other idle rows: 12 h). */
export const REVIEW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Whether an idle row older than the usual 12 h stays listed: only an unparked, not-done worker (`node` from
 * roles.classify, `state` the lifecycle state). Blocked and working markers, managers, the interface, unclassified
 * sessions, and parked or done workers keep today's limits.
 */
export function keepsAgedIdle(node, state = {}) {
  return node?.role === 'worker' && !state.parked?.[node.sessionId] && !state.done?.[node.sessionId]
}

export const hasReadyPr = (r) => (Array.isArray(r?.pr) ? r.pr : []).some((p) => p?.status === 'ready_to_merge')

const ACTIVE = new Set(['working', 'blocked', 'waiting_on_child'])

/**
 * Whether `r` is ready for the user's review. `ctx.waitingOnChild`: one of its child sessions is still active.
 * `r.reporting === 'manager'`: briefed `Reporting: manager needed` (recorded by the hook from the first prompt).
 */
export function readyForReview(r, { waitingOnChild = false, superseded = false } = {}) {
  if (!r || r.parked || r.done) return false
  const report = Boolean(r.report?.done)
  // A turn that ended with background work still running shows as working (workingVia 'tasks').
  const finished = r.state === 'idle' || r.workingVia === 'tasks'
  if (!finished) return false
  if (r.role !== 'worker') return report || hasReadyPr(r)
  if (r.workingVia === 'tasks' && !report) return false
  if (waitingOnChild || superseded || r.reporting === 'manager') return false
  return true
}

const readyPrUrls = (r) => (Array.isArray(r?.pr) ? r.pr : []).filter((p) => p?.status === 'ready_to_merge').map((p) => String(p.url || ''))

/**
 * Which result a row holds: when its turn ended (`resultAt`, stamped by every Stop; not `since`, which background
 * tasks move, nor `promptAt`, which a task-notification turn keeps), or its report's time when that is later.
 */
export function resultOf(r) {
  return Math.max(Number(r?.resultAt) || 0, Number(r?.report?.at) || 0)
}

/** Whether the stored acknowledgement still covers what `r` holds now. */
export function isAcknowledged(r, ack) {
  if (!ack) return false
  // Anyone but a worker may be ready because of a PR: one that became ready to merge since is news.
  if (r.role !== 'worker' && readyPrUrls(r).some((u) => !(Array.isArray(ack.prs) && ack.prs.includes(u)))) return false
  // Nothing has finished for this marker (a resumed session): only a report posted since is news.
  if (r.noResult) return !(Number(r.report?.at) > Number(ack.at))
  return resultOf(r) === Number(ack.result)
}

/** The entry to store when the user acknowledges `row` (an annotated row). */
export function ackEntry(row, now = Date.now()) {
  return { result: resultOf(row), at: now, prs: readyPrUrls(row) }
}

/** One line for the card: the report's `done`, else the wrap_up recap, else the last assistant text. */
export function reviewSummary(r) {
  return String(r?.report?.done || r?.recap || r?.lastText || '').trim()
}

/**
 * Annotate rows with `readyForReview` and `reviewSummary`. `roles` is the role registry: its `reporting` field
 * (`'manager'` for a `Reporting: manager needed` brief) lands on the row as `reporting`. A row is waiting on a
 * child when another, unparked, not-done row names it as its manager and is working, blocked or waiting itself.
 */
export function annotateReview(rows, { roles = {}, acked = {} } = {}) {
  const list = Array.isArray(rows) ? rows : []
  const busyParents = new Set()
  for (const c of list) if (c?.managerId && !c.parked && !c.done && ACTIVE.has(c.state)) busyParents.add(c.managerId)
  // Scheduled task runs (`task`, `runAt` on the row or in the role registry): only the newest run of a task is
  // reviewed; the tree folds the earlier idle ones into it, so the queue and notifications skip them too.
  const runOf = (r) => ({ task: r.task || roles[r.sessionId]?.task || '', runAt: Number(r.runAt || roles[r.sessionId]?.runAt) || 0 })
  const newest = new Map()
  for (const r of list) {
    const { task, runAt } = runOf(r ?? {})
    if (task && !(newest.get(task) >= runAt)) newest.set(task, runAt)
  }
  return list.map((r) => {
    const reporting = r.reporting || roles[r.sessionId]?.reporting || ''
    const row = reporting ? { ...r, reporting } : { ...r }
    const { task, runAt } = runOf(r)
    const ready = readyForReview(row, { waitingOnChild: busyParents.has(r.sessionId), superseded: Boolean(task) && newest.get(task) > runAt })
    row.acknowledged = ready && isAcknowledged(row, acked[r.sessionId])
    row.readyForReview = ready && !row.acknowledged
    // The result the client says it saw when it acknowledges (POST /api/ack).
    if (ready) row.resultAt = resultOf(row)
    // Only a session ready for review shows the recap or last text; any other keeps just its report line.
    row.reviewSummary = ready ? reviewSummary(row) : String(row.report?.done || '')
    return row
  })
}

/**
 * Notification dedupe for a ready worker: one per user prompt. `promptAt` is when the user last sent the session a
 * prompt (the hook keeps it across follow-up turns a background task notification starts), so a worker cycling
 * through tool-triggered turns without the user acting on it keeps one key and notifies once. A new prompt from
 * the user (or unparking, which needs one) gives a new key. Sessions with no `promptAt` (older hooks) fall back to
 * when they went idle. A `stuck` report is worth its own notification.
 */
export function reviewDedupeKey(r) {
  const epoch = Number(r?.promptAt) > 0 ? `p${Number(r.promptAt)}` : String(r?.since || 0)
  return `ready_for_review:${r?.sessionId}:${epoch}${r?.report?.status === 'stuck' ? ':stuck' : ''}`
}
