// Which "blocked" alerts are over: the session unblocked (or ended), so the alert has nothing left to ask for.
// Pure: the server marks the returned ids read, which drops them from the badge and keeps them in the list.

/**
 * Ids of unread `blocked` notifications that no row in `rows` is still blocked on. The dedupeKey carries the time the
 * block began, so a session that was answered and then blocked again resolves the old alert and keeps the new one.
 * `before` is when `rows` was scanned: a newer alert (another scan's) is not judged by older rows.
 */
export function resolvedBlockedIds(notifications, rows, { before = Infinity } = {}) {
  const open = new Set(rows.filter((r) => !r.done && r.state === 'blocked').map((r) => `blocked:${r.sessionId}:${r.since || 0}`))
  return notifications.filter((n) => n.kind === 'blocked' && !n.read && n.at < before && !open.has(n.dedupeKey)).map((n) => n.id)
}
