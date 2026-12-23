// Durable actionable notification store: ~/.zarvis/notifications.json.
// Zero dependencies. Atomic writes, bounded at MAX_NOTIFICATIONS (100), validated on read, deduplicated by dedupeKey.
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { SAFE_ID, zarvisHome } from './claims.mjs'
import { reviewDedupeKey } from './review.mjs'
import { withLock, writeAtomic } from './store.mjs'

export const MAX_NOTIFICATIONS = 100
export const DEFAULT_BLOCKED_AFTER_SEC = 15
export const NOTIFICATION_KINDS = ['blocked', 'ready_for_review', 'wake_ready', 'context_warn', 'pr_event', 'resource_ready']
export const PR_ACTIONABLE_STATES = new Set(['ci_failed', 'changes_requested', 'conflicts', 'ready_to_merge', 'merged'])

const MAX_ID = 80
const MAX_NAME = 120
const MAX_TITLE = 160
const MAX_DETAIL = 300
const MAX_URL = 300
const MAX_DEDUPE = 200
const SAFE_NOTIF_ID = /^[A-Za-z0-9_.-]{1,80}$/

export const notificationsFile = (home = zarvisHome()) => path.join(home, 'notifications.json')

/** One line of plain text: control characters become spaces, runs collapse, capped. */
export const oneLine = (v, max) =>
  String(v ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)

/** http(s) URL or ''. Never throws. */
export function cleanUrl(v) {
  const s = String(v ?? '').trim()
  if (!s || s.length > MAX_URL || /[\u0000- \u007f-\u009f]/.test(s)) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.href.length <= MAX_URL ? u.href : ''
  } catch {
    return ''
  }
}

/** Validate and normalize one notification record, or null if invalid. */
export function parseNotification(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' && SAFE_NOTIF_ID.test(raw.id) ? raw.id : ''
  const at = Number(raw.at)
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  const title = oneLine(raw.title, MAX_TITLE)
  const dedupeKey = oneLine(raw.dedupeKey, MAX_DEDUPE)
  if (!id || !Number.isFinite(at) || at <= 0 || !NOTIFICATION_KINDS.includes(kind) || !title || !dedupeKey) return null
  const sessionId = typeof raw.sessionId === 'string' && SAFE_ID.test(raw.sessionId) ? raw.sessionId : ''
  const sessionName = oneLine(raw.sessionName, MAX_NAME)
  const detail = oneLine(raw.detail, MAX_DETAIL)
  const url = cleanUrl(raw.url)
  return {
    id,
    at,
    kind,
    sessionId,
    sessionName,
    title,
    detail,
    ...(url ? { url } : {}),
    ...(raw.question === true ? { question: true } : {}),
    read: Boolean(raw.read),
    dedupeKey,
  }
}

/** Build a new notification record from raw fields, or null if invalid. */
export function buildNotification(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' && SAFE_NOTIF_ID.test(raw.id) ? raw.id.slice(0, MAX_ID) : crypto.randomUUID()
  return parseNotification({
    ...raw,
    id,
    at: Number.isFinite(Number(raw.at)) && Number(raw.at) > 0 ? Number(raw.at) : now,
    read: Boolean(raw.read),
  })
}

export const unreadCount = (list) => (Array.isArray(list) ? list.filter((n) => !n.read).length : 0)

function normalizeList(rawList, max = MAX_NOTIFICATIONS) {
  if (!Array.isArray(rawList)) return []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    const n = parseNotification(item)
    if (!n || seen.has(n.dedupeKey)) continue
    seen.add(n.dedupeKey)
    out.push(n)
  }
  return out.sort((a, b) => b.at - a.at).slice(0, max)
}

/** Read notifications newest-first. Returns [] on missing or corrupt file; never throws. */
export async function readNotifications(home = zarvisHome()) {
  try {
    const text = await fsp.readFile(notificationsFile(home), 'utf8')
    const parsed = JSON.parse(text)
    const raw = Array.isArray(parsed) ? parsed : parsed?.notifications
    return normalizeList(raw)
  } catch {
    return []
  }
}

const writeQueues = new Map()

/** Writes run one at a time, in call order within this process and under the file's lock across processes. */
function enqueueWrite(file, task) {
  const prev = writeQueues.get(file) || Promise.resolve()
  const run = () => withLock(file, task)
  const next = prev.then(run, run)
  writeQueues.set(file, next.catch(() => {}))
  return next
}

const writeList = (file, list) => writeAtomic(file, JSON.stringify(list, null, 2))

// Keys that already had their alert and left the list (cleared, or pushed out by the cap) while their condition may
// still hold: they must not come back as new ones. Kept beside the list, under its lock, newest last.
const MAX_GONE = 500
const goneFile = (home) => path.join(home, 'notifications-dismissed.json')

async function readGone(home) {
  try {
    const keys = JSON.parse(await fsp.readFile(goneFile(home), 'utf8'))
    return new Set(Array.isArray(keys) ? keys.filter((k) => typeof k === 'string') : [])
  } catch {
    return new Set()
  }
}

const writeGone = (home, keys) => writeAtomic(goneFile(home), JSON.stringify([...keys].slice(-MAX_GONE)))

// Ready for review is announced once, on the way in, under a key that lasts until the next user prompt: its absence
// from a tick's candidates does not mean the condition is over. Every other kind is offered again while it holds.
const forgettable = (key) => !key.startsWith('ready_for_review:')

/**
 * Append new actionable notifications, deduplicating by `dedupeKey` (also against cleared ones) and capping at `max`
 * newest. `current` says `items` is everything that holds right now (the server's tick), so a cleared key that is not
 * among them is over and may alert again. Returns { notifications, added, unreadCount }.
 */
export async function appendNotifications(home, items, { max = MAX_NOTIFICATIONS, now = Date.now(), current = false } = {}) {
  const file = notificationsFile(home)
  const fresh = (Array.isArray(items) ? items : []).map((raw) => buildNotification(raw, now)).filter(Boolean)
  // Nothing to add and nothing to forget: no lock, no write.
  if (!fresh.length && !(current && [...(await readGone(home))].some(forgettable))) {
    const notifications = await readNotifications(home)
    return { notifications, added: [], unreadCount: unreadCount(notifications) }
  }
  return enqueueWrite(file, async () => {
    const existing = await readNotifications(home)
    const gone = await readGone(home)
    let goneChanged = false
    if (current) {
      const holding = new Set(fresh.map((n) => n.dedupeKey))
      for (const key of gone) if (forgettable(key) && !holding.has(key)) goneChanged = gone.delete(key)
    }
    const seen = new Set([...existing.map((n) => n.dedupeKey), ...gone])
    const added = []
    for (const n of fresh) {
      if (seen.has(n.dedupeKey)) continue
      seen.add(n.dedupeKey)
      added.push(n)
    }
    let notifications = existing
    let kept = added
    if (added.length) {
      const all = [...added, ...existing].sort((a, b) => b.at - a.at)
      notifications = all.slice(0, max)
      for (const n of all.slice(max)) goneChanged = Boolean(gone.add(n.dedupeKey))
      const listed = new Set(notifications)
      kept = added.filter((n) => listed.has(n))
    }
    if (goneChanged) await writeGone(home, gone)
    if (added.length) await writeList(file, notifications)
    return { notifications, added: kept, unreadCount: unreadCount(notifications) }
  })
}

/**
 * Mark notifications read by `ids` or `{ all: true }`.
 * Returns { notifications, changed, unreadCount }.
 */
export async function markNotificationsRead(home, { ids, all = false } = {}) {
  const file = notificationsFile(home)
  return enqueueWrite(file, async () => {
    const existing = await readNotifications(home)
    const idSet = Array.isArray(ids) ? new Set(ids.map(String)) : null
    let changed = false
    const notifications = existing.map((n) => {
      if (n.read) return n
      if (all || (idSet && idSet.has(n.id))) {
        changed = true
        return { ...n, read: true }
      }
      return n
    })
    if (changed) await writeList(file, notifications)
    return { notifications, changed, unreadCount: unreadCount(notifications) }
  })
}

/**
 * Clear one notification by `id` or all notifications with `{ all: true }`.
 * Returns { notifications, changed, unreadCount }.
 */
export async function clearNotifications(home, { id, all = false } = {}) {
  const file = notificationsFile(home)
  return enqueueWrite(file, async () => {
    const existing = await readNotifications(home)
    let notifications = existing
    if (all) {
      notifications = []
    } else if (id) {
      notifications = existing.filter((n) => n.id !== String(id))
    }
    const changed = notifications.length !== existing.length
    if (changed) {
      const kept = new Set(notifications)
      const gone = await readGone(home)
      for (const n of existing) if (!kept.has(n)) gone.add(n.dedupeKey)
      await writeGone(home, gone) // before the list: a tick between the two writes cannot see the key in neither
      await writeList(file, notifications)
    }
    return { notifications, changed, unreadCount: unreadCount(notifications) }
  })
}

function parseNonNegNumber(v) {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** Blocked grace delay in seconds (default 15s; 0 disables delay). Env overrides state.json. */
export function notifyBlockedAfterSec(state = {}, env = process.env) {
  const fromEnv = parseNonNegNumber(env?.ZARVIS_NOTIFY_BLOCKED_AFTER_SEC)
  if (fromEnv !== null) return fromEnv
  const fromState = parseNonNegNumber(state?.notifyBlockedAfterSec)
  if (fromState !== null) return fromState
  return DEFAULT_BLOCKED_AFTER_SEC
}

/**
 * Derive actionable notification candidates from current rows (and optional previous rows).
 * Pure function: does not touch disk.
 */
export function diffActionableNotifications({ prevRows = null, prevAt = 0, nextRows = [], now = Date.now(), blockedAfterSec = DEFAULT_BLOCKED_AFTER_SEC } = {}) {
  const prevById = new Map((Array.isArray(prevRows) ? prevRows : []).map((r) => [r.sessionId, r]))
  // No previous rows: the server's first scan after a start. Workers already sitting in Ready for review were there
  // before the restart (or before this rule existed), so they are the baseline, not news.
  const firstScan = !Array.isArray(prevRows)
  // A ready row the last scan (taken at `prevAt`) did not list at all is news only if it went idle since then. One
  // that was already idle before is an old row coming back into view (a worker unparked or undone by hand, or one
  // whose idle marker is days old), not a turn that just finished.
  const appeared = (r) => !(Number(prevAt) > 0) || Number(r.since) >= Number(prevAt)
  const out = []
  const graceMs = Math.max(0, Number(blockedAfterSec) || 0) * 1000

  for (const r of Array.isArray(nextRows) ? nextRows : []) {
    if (!r || !r.sessionId) continue
    const sessionName = r.name || r.overlay || r.title || r.sessionId
    const prev = prevById.get(r.sessionId)

    // 1. blocked (excludes managers waiting on children, which have state === 'waiting_on_child')
    if (!r.done && r.state === 'blocked') {
      const elapsedMs = Number.isFinite(r.waitMs) ? r.waitMs : Math.max(0, now - Number(r.since || now))
      if (elapsedMs >= graceMs) {
        const kindLabel = r.kind === 'question' ? 'Needs an answer' : 'Needs permission'
        out.push({
          at: now,
          kind: 'blocked',
          sessionId: r.sessionId,
          sessionName,
          title: `${sessionName}: ${kindLabel}`,
          ...(r.kind === 'question' ? { question: true } : {}),
          detail: r.prompt || r.command || r.tool || 'Waiting for input',
          dedupeKey: `blocked:${r.sessionId}:${r.since || 0}`,
        })
      }
    }

    // 2. ready_for_review: a worker ready for the user's review (`readyForReview`, lib/review.mjs), or one marked done.
    //    One notification per user prompt (reviewDedupeKey): follow-up turns a background task starts keep the key, so a
    //    worker the user has not acted on never notifies twice. Only on the way in (it was not ready on the last tick),
    //    so clearing the Notification Center does not bring the same one back while the worker sits there. Never on
    //    the first scan (`prevRows` null): a restart would otherwise re-announce every worker already waiting.
    if (r.role === 'worker') {
      // Undoing an acknowledge puts the same result back: not news. A newer result has another `resultAt`.
      const unacked = Boolean(prev?.acknowledged) && prev.resultAt === r.resultAt
      if (r.readyForReview && !firstScan && (prev ? !prev.readyForReview && !unacked : appeared(r))) {
        const label = r.report?.status === 'stuck' ? 'Worker stuck' : 'Ready for review'
        out.push({
          at: now,
          kind: 'ready_for_review',
          sessionId: r.sessionId,
          sessionName,
          title: `${sessionName}: ${label}`,
          detail: r.reviewSummary || r.report?.done || 'Worker finished its turn',
          dedupeKey: reviewDedupeKey(r),
        })
      } else if (prev && !prev.done && r.done) {
        out.push({
          at: now,
          kind: 'ready_for_review',
          sessionId: r.sessionId,
          sessionName,
          title: `${sessionName}: Ready for review`,
          detail: r.parked?.handoffNote || 'Worker marked done',
          dedupeKey: `ready_for_review:${r.sessionId}:done:${r.since || 0}`,
        })
      }
    }

    // 3. wake_ready: parked session whose wake condition triggered
    if (!r.done && r.wakeReady) {
      const wakeVal = r.parked?.wake?.value || ''
      out.push({
        at: now,
        kind: 'wake_ready',
        sessionId: r.sessionId,
        sessionName,
        title: `${sessionName}: Wake condition ready`,
        detail: r.parked?.reason || r.parked?.handoffNote || (wakeVal ? `Wake date ${wakeVal} reached` : 'Parked wake condition triggered'),
        dedupeKey: `wake_ready:${r.sessionId}:${r.parked?.wake?.type || 'date'}:${wakeVal}:${r.parked?.parkedAt || ''}`,
      })
    }

    // 4. context_warn: worker crossed ZARVIS_WORKER_WARN_TOKENS
    if (!r.done && r.role === 'worker' && r.ctx?.workerWarn) {
      out.push({
        at: now,
        kind: 'context_warn',
        sessionId: r.sessionId,
        sessionName,
        title: `${sessionName}: Context warning (${r.ctx.label || ''})`,
        detail: `Worker crossed ${r.ctx.warnAt || 'warn'} token threshold`,
        dedupeKey: `context_warn:${r.sessionId}:${r.ctx.warnAt || ''}`,
      })
    }

    // 5. pr_event: actionable linked PR/MR state transitions (from r.pr summaries or link prState/state)
    if (!r.done) {
      const prItems = Array.isArray(r.pr) && r.pr.length ? r.pr : (Array.isArray(r.links) ? r.links : [])
      for (const l of prItems) {
        const prState = l?.status || l?.prState || l?.state || ''
        if (!PR_ACTIONABLE_STATES.has(prState)) continue
        const url = cleanUrl(l.url)
        out.push({
          at: now,
          kind: 'pr_event',
          sessionId: r.sessionId,
          sessionName,
          title: `${sessionName}: PR ${prState.replace(/_/g, ' ')}`,
          detail: l.label || url || prState,
          ...(url ? { url } : {}),
          dedupeKey: `pr_event:${r.sessionId}:${url || l.label || ''}:${prState}`,
        })
      }
    }
  }

  return out
}

const APPLE_SCRIPT = [
  'on run argv',
  'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
  'end run',
]

/**
 * Fire a native macOS notification via osascript using execFile + argv (zero shell interpolation).
 * Never throws.
 */
export function sendOsNotification(notification, { execFileFn = execFile, platform = process.platform } = {}) {
  if (platform !== 'darwin' || !notification) return Promise.resolve(false)
  const detail = oneLine(notification.detail || notification.title, MAX_DETAIL) || 'Actionable alert'
  const title = 'Zarvis'
  const subtitle = oneLine(notification.title, MAX_TITLE) || oneLine(notification.sessionName, MAX_NAME)
  const args = APPLE_SCRIPT.flatMap((line) => ['-e', line]).concat(['--', detail, title, subtitle])
  return new Promise((resolve) => {
    execFileFn('osascript', args, { timeout: 3000 }, (err) => resolve(!err))
  })
}
