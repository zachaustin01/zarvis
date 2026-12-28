// Scheduled jobs Zarvis shows on the Schedule view: ~/.zarvis/schedules.json, written by `npm run schedule`
// (lib/schedule-cli.mjs). Zarvis only displays them; it never runs or edits anyone's jobs. A job is
// { name, cron, note, link, source, owner, addedAt }; `owner` is the session that registered it, { session, app } (the CLI
// session id and the desktop app's local_ id, either may be ''), or null for a job nobody owns (a system cron job). Everything is validated on write AND on read, so a hand-edited or
// corrupt file just yields the jobs that are valid (or none).
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { cleanCron, nextRuns } from './cron.mjs'
import { settingOn } from './files.mjs'
import { cleanUrl, fileUrlOf } from './links.mjs'
import { SAFE_ID } from './markers.mjs'
import { DESKTOP_ID } from './sessions.mjs'
import { withLock, writeAtomic, readJsonStrict } from './store.mjs'
import { oneLine } from './text.mjs'

export const MAX_JOBS = 40
export const MAX_NAME = 60
export const MAX_NOTE = 200
export const SOURCES = ['manual', 'claude', 'antigravity']

/** Auto schedules are on unless ZARVIS_AUTO_SCHEDULES=0 or state.json has autoSchedules:false. */
export const autoSchedulesEnabled = (home, env = process.env) => settingOn(home, 'autoSchedules', env.ZARVIS_AUTO_SCHEDULES)

const line = (raw, max) => oneLine(raw, max).trim() // trimmed again: the cap may have cut after a space

export const schedulesFile = (home) => path.join(home, 'schedules.json')

const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })

/** A validated { session, app } owner, or null. */
export function parseOwner(raw) {
  if (!raw || typeof raw !== 'object') return null
  const session = typeof raw.session === 'string' && SAFE_ID.test(raw.session) ? raw.session : ''
  const app = typeof raw.app === 'string' && DESKTOP_ID.test(raw.app) ? raw.app : ''
  return session || app ? { session, app } : null
}

/** One validated job, or null. Name and cron are required; note, link and source are optional. */
export function parseJob(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || raw.name.length > MAX_NAME || /[\r\n]/.test(raw.name)) return null
  const name = line(raw.name, MAX_NAME)
  const cron = cleanCron(raw.cron)
  if (!name || !cron) return null
  const link = raw.link ? cleanUrl(raw.link) : ''
  const source = SOURCES.includes(raw.source) ? raw.source : 'manual'
  const addedAt = Number.isFinite(raw.addedAt) && raw.addedAt > 0 ? Math.floor(raw.addedAt) : 0
  const externalId = typeof raw.externalId === 'string' ? line(raw.externalId, 120) : ''
  const expiresAt = Number.isFinite(raw.expiresAt) && raw.expiresAt > 0 ? Math.floor(raw.expiresAt) : 0
  const maxIterations = Number.isFinite(raw.maxIterations) && raw.maxIterations >= 1 ? Math.floor(raw.maxIterations) : 0
  const oneShot = raw.oneShot === true
  const isDaemon = raw.isDaemon === true
  return {
    name,
    cron,
    note: line(raw.note, MAX_NOTE),
    link,
    source,
    owner: parseOwner(raw.owner),
    addedAt,
    ...(externalId ? { externalId } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(maxIterations ? { maxIterations } : {}),
    ...(oneShot ? { oneShot: true } : {}),
    ...(isDaemon ? { isDaemon: true } : {}),
  }
}

function jobsOf(o) {
  const seen = new Map()
  for (const j of (Array.isArray(o?.jobs) ? o.jobs : []).map(parseJob).filter(Boolean)) seen.set(j.name.toLowerCase(), j)
  return [...seen.values()].slice(0, MAX_JOBS)
}

/** Stored jobs, oldest first, names unique (the last wins), at most MAX_JOBS. Never throws. */
export async function readJobs(home) {
  try {
    return jobsOf(JSON.parse(await fsp.readFile(schedulesFile(home), 'utf8')))
  } catch {
    return []
  }
}

/** Run `fn(jobs, write)` under the file's lock. Throws rather than overwrite a corrupt file. */
function update(home, fn) {
  const file = schedulesFile(home)
  const write = (jobs) => writeAtomic(file, JSON.stringify({ jobs }, null, 2))
  return withLock(file, async () => fn(jobsOf(await readJsonStrict(file)), write))
}

/** For removals: with no file there is nothing to remove, so take no lock and create nothing. */
const updateExisting = (home, none, fn) => (fs.existsSync(schedulesFile(home)) ? update(home, fn) : none)

function checked({ name, cron, note = '', link = '', owner = null }, cwd) {
  if (typeof name !== 'string' || !line(name, 1000)) throw refuse('a job needs a name')
  if (line(name, 1000).length > MAX_NAME || /[\r\n]/.test(name)) throw refuse(`name must be one line of at most ${MAX_NAME} characters`)
  if (!cleanCron(cron)) throw refuse(`not a valid 5-field cron: "${cron}"`)
  if (line(note, 100000).length > MAX_NOTE) throw refuse(`note must be at most ${MAX_NOTE} characters`)
  let url = ''
  if (link) {
    url = cleanUrl(fileUrlOf(link, cwd) || link)
    if (!url) throw refuse('not a safe link: use a single http(s):// URL or an absolute file path (max 300 characters, no spaces, no user:password@)')
  }
  if (owner && !parseOwner(owner)) throw refuse('not a valid owner session')
  return { name, cron, note, link: url, owner }
}

/**
 * Add a job, or replace the one with the same name (case-insensitive; the whole job is replaced, so pass `owner` again
 * to keep it tied to a session). Throws an Error with `.refusal` for bad input or a full store. `link` may be an
 * http(s) URL or a file path (resolved against `cwd`); `owner` is { session, app } from the CLI's --by.
 */
export async function addJob(home, input, { now = Date.now(), cwd = process.cwd() } = {}) {
  const job = parseJob({ ...checked(input, cwd), source: 'manual', addedAt: now })
  return update(home, async (prev, write) => {
    const same = prev.findIndex((j) => j.name.toLowerCase() === job.name.toLowerCase())
    if (same < 0 && prev.length >= MAX_JOBS) throw refuse(`already ${MAX_JOBS} schedules: remove one first`)
    if (same >= 0) prev.splice(same, 1)
    await write([...prev, job])
    return job
  })
}

/** Change fields of an existing job in place (cron, note, link, owner; `owner: null` clears it). Returns the new job or null. */
export async function setJob(home, name, patch, { cwd = process.cwd() } = {}) {
  return updateExisting(home, null, async (prev, write) => {
    const at = prev.findIndex((j) => j.name.toLowerCase() === String(name ?? '').trim().toLowerCase())
    if (at < 0) return null
    const old = prev[at]
    const merged = checked({ name: old.name, cron: patch.cron ?? old.cron, note: patch.note ?? old.note, link: patch.link === undefined ? old.link : patch.link, owner: patch.owner === undefined ? old.owner : patch.owner }, cwd)
    prev[at] = parseJob({ ...merged, source: old.source, addedAt: old.addedAt })
    await write(prev)
    return prev[at]
  })
}

/** Remove by name (case-insensitive). Returns the removed job or null. */
export async function removeJob(home, name) {
  return updateExisting(home, null, async (prev, write) => {
    const at = prev.findIndex((j) => j.name.toLowerCase() === String(name ?? '').trim().toLowerCase())
    if (at < 0) return null
    const [gone] = prev.splice(at, 1)
    await write(prev)
    return gone
  })
}

/** `name`, or its n-th numbered form ("name (2)") cut to fit MAX_NAME. */
function numbered(name, n) {
  if (n < 2) return name
  const tail = ` (${n})`
  return name.slice(0, MAX_NAME - tail.length).trimEnd() + tail
}

/** Whether `stored` is `name` or a numbered form of it (case-insensitive). */
function isNumberedName(stored, name) {
  const n = Number(/ \((\d+)\)$/.exec(stored)?.[1] || 1)
  return [name, numbered(name, n)].some((v) => v.toLowerCase() === stored.toLowerCase())
}

/**
 * Best-effort upsert for hook-registered schedules (`source` 'claude' or 'antigravity').
 * Never overwrites `source: 'manual'` jobs or throws on an invalid job or a full store (a corrupt file does throw:
 * it is left alone, and the hooks swallow the error).
 * A job replaces the one with the same `externalId`, and the one with the same name unless both have an id: two
 * different ids are two jobs, so the new one's name is numbered.
 */
export async function upsertAutoJob(home, input, { now = Date.now() } = {}) {
  const source = input?.source === 'antigravity' ? 'antigravity' : 'claude'
  const job = parseJob({ ...input, source, addedAt: now })
  if (!job) return null
  return update(home, async (stored, write) => {
    const prev = stored.filter((j) => j.source === 'manual' || !j.expiresAt || j.expiresAt > now)
    const byExt = job.externalId ? prev.findIndex((j) => j.source !== 'manual' && j.externalId === job.externalId) : -1
    const byName = prev.find((j) => j.name.toLowerCase() === job.name.toLowerCase())
    if (byExt < 0 && byName?.source === 'manual') return null
    const gone = new Set(byExt >= 0 ? [prev[byExt]] : [])
    if (byName && byName.source !== 'manual' && (!job.externalId || !byName.externalId)) gone.add(byName)
    if (!gone.size && prev.length >= MAX_JOBS) return null
    const kept = prev.filter((j) => !gone.has(j))
    // Names must stay unique: jobsOf() keeps only the last job of each name.
    const taken = new Set(kept.map((j) => j.name.toLowerCase()))
    let n = 1
    while (taken.has(numbered(job.name, n).toLowerCase())) n++
    const saved = { ...job, name: numbered(job.name, n) }
    await write([...kept, saved])
    return saved
  })
}

/**
 * Remove an auto-registered job by `externalId` (one id, or several the job may be stored under), or fall back to
 * `(source, ownerSession, name, cron, note)`, where `name` also matches its numbered forms. When ids are given, the
 * fallback only takes a job stored without one: a job with another id is another job. Never removes `manual` jobs.
 */
export async function removeAutoJob(home, { externalId, source, ownerSession, name, cron, note } = {}) {
  const ids = [externalId].flat().filter(Boolean)
  if (!ids.length && !ownerSession) return null
  return updateExisting(home, null, async (prev, write) => {
    const auto = (j) => j.source !== 'manual' && (!source || j.source === source)
    let at = prev.findIndex((j) => auto(j) && ids.includes(j.externalId))
    if (at < 0 && ownerSession) {
      const wantName = line(name, MAX_NAME)
      const wantNote = line(note, MAX_NOTE)
      at = prev.findIndex(
        (j) =>
          auto(j) &&
          (!ids.length || !j.externalId) &&
          j.owner?.session === ownerSession &&
          (!wantName || isNumberedName(j.name, wantName)) &&
          (!cron || j.cron === cron) &&
          (!wantNote || j.note === wantNote),
      )
    }
    if (at < 0) return null
    const [gone] = prev.splice(at, 1)
    await write(prev)
    return gone
  })
}

/** Remove all auto-registered (`source !== 'manual'`) jobs matching `predicate(job)`. */
export async function pruneAutoJobs(home, predicate) {
  return updateExisting(home, [], async (prev, write) => {
    const removed = []
    const next = []
    for (const j of prev) {
      if (j.source !== 'manual' && predicate(j)) removed.push(j)
      else next.push(j)
    }
    if (removed.length) await write(next)
    return removed
  })
}

/** Remove all auto-registered (`source !== 'manual'`) jobs owned by `sessionId`. */
export async function cleanupSessionSchedules(home, sessionId, { keepDaemon = false } = {}) {
  if (!sessionId) return 0
  return updateExisting(home, 0, async (prev, write) => {
    const next = prev.filter((j) => j.source === 'manual' || j.owner?.session !== sessionId || (keepDaemon && j.isDaemon))
    if (next.length === prev.length) return 0
    await write(next)
    return prev.length - next.length
  })
}

/**
 * Compute upcoming runs and expiry status for a job, respecting `expiresAt`, `oneShot`, and `maxIterations`
 * so completed timers and bounded crons expire instead of wrapping to next year.
 */
export function jobScheduleRuns(job, { now = Date.now(), end = now, light = false, maxRuns = 300, horizon = 400 * 24 * 3600000 } = {}) {
  if (job.expiresAt > 0 && now >= job.expiresAt) return { expired: true, runs: [], next: null }
  // A one-shot fires at `expiresAt`. Its cron only holds the minute, in the time zone of the hook that wrote it, and a
  // server started before the machine changed zones would read it hours off.
  if (job.oneShot && job.expiresAt > 0) return { expired: false, runs: light || job.expiresAt > end ? [] : [job.expiresAt], next: job.expiresAt }
  if (job.maxIterations > 0 && job.addedAt > 0) {
    const until = job.expiresAt > 0 ? job.expiresAt : undefined
    const allowed = nextRuns(job.cron, job.addedAt, job.maxIterations, until)
    const remaining = allowed.filter((t) => t > now)
    if (remaining.length === 0) return { expired: true, runs: [], next: null }
    const runs = light ? [] : remaining.filter((t) => t <= end).slice(0, maxRuns + 1)
    return { expired: false, runs, next: remaining[0] ?? null }
  }
  const searchEnd = job.expiresAt > 0 ? Math.min(end, job.expiresAt) : end
  const horizonEnd = job.expiresAt > 0 ? Math.min(now + horizon, job.expiresAt) : now + horizon
  const runs = light ? [] : nextRuns(job.cron, now, maxRuns + 1, searchEnd)
  const next = runs[0] ?? nextRuns(job.cron, now, 1, horizonEnd)[0] ?? null
  return { expired: false, runs, next }
}
