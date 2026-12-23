// Which "blocked" alerts are over: the session was answered (or moved on), so the alert has nothing left to ask for.
// Pure: the server marks the returned ids read, which drops them from the badge and keeps them in the list. A read
// alert never comes back as unread (same dedupeKey), so every doubtful case keeps it.

// Records written before `question` was stored say it only in their title (lib/notifications.mjs).
const isQuestion = (n) => n.question === true || n.title?.endsWith(': Needs an answer')

/**
 * Ids of unread `blocked` notifications that look over in this scan. `markers` are the blocked markers on disk and
 * `rows` the queue's rows. The dedupeKey carries the marker's `at`, so a session answered and then blocked again
 * resolves the old alert and keeps the new one.
 *
 * - A marker still there keeps its alert, however old: the queue drops rows after a while, the prompt is still pending.
 *   The exception is a session the user marked done.
 * - A question outlives its process (SessionEnd removes the marker of an unanswered one), so it is over only when the
 *   session is listed and running again, not merely because it vanished or ended.
 *
 * `before` is when the scan started: a newer alert (another scan's) is not judged by older data.
 */
export function resolvedBlockedIds(notifications, { rows, markers, before = Infinity }) {
  const pending = new Set(markers.map((m) => `blocked:${m.sessionId}:${m.at}`))
  const bySession = new Map(rows.map((r) => [r.sessionId, r]))
  const over = (n) => {
    const row = bySession.get(n.sessionId)
    if (row?.done) return true
    if (pending.has(n.dedupeKey)) return false
    return !isQuestion(n) || Boolean(row && !row.ended && row.state !== 'unknown')
  }
  return notifications.filter((n) => n.kind === 'blocked' && !n.read && n.at < before && over(n)).map((n) => n.id)
}

/**
 * One failed marker read looks exactly like an unblock, and marking read is permanent: an id is confirmed only when a
 * later scan, started after the first miss was seen, misses it too. `missed` is the previous call's `next`.
 */
export function confirmMisses(missed, ids, { startedAt, now }) {
  const next = new Map(ids.map((id) => [id, missed.get(id) ?? now]))
  return { confirmed: ids.filter((id) => missed.has(id) && startedAt >= missed.get(id)), next }
}
