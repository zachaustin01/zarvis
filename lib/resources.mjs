// Resource locks: a named outside resource (a deploy slot, a shared service, a fixture) that one session
// holds at a time, with a queue behind it. Additive to checkout claims (lib/claims.mjs), which they do
// not touch. State lives in ~/.zarvis/resources/<id>.json (ZARVIS_HOME aware), id = first 16 hex of
// sha1(key). Written only by the resource CLI; the server and the roster only read.
//
// Every read-modify-write runs under a per-resource lock file (`<id>.lock`, exclusive create), so two
// requests at once cannot both win and a queue append is never lost. Nothing slow runs under the lock:
// the verification check runs outside it, while the resource is already reserved for the session
// (holder status `granted`), and its result is committed under the lock again only if the session
// still holds the same reservation (the re-read-before-write of claims' takeover).
//
// A holder or waiter whose process is gone, or that wrote nothing for STALE_MS, is skipped exactly as
// holderLive skips an abandoned checkout claim.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import { SAFE_ID, STALE_MS, zarvisHome, holderLive, realDeps } from './claims.mjs'

export const MAX_QUEUE = 50
const MAX_RESOURCES = 200
const LOCK_WAIT_MS = 5000
const LOCK_STALE_MS = 10_000 // held only for synchronous fs work: older than this, its process died mid-write

export const resourcesDir = (home = zarvisHome()) => path.join(home, 'resources')
export const resourcesConfigFile = (home = zarvisHome()) => path.join(home, 'resources.json')
export const resourceId = (key) => crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)
export const resourceFile = (home, key) => path.join(resourcesDir(home), `${resourceId(key)}.json`)

const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })
const str = (v, max = 300) => (typeof v === 'string' ? v.replace(/[\r\n]+/g, ' ').slice(0, max) : '')
const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0)

// --- keys ---

export const KEY_RE = /^[a-z0-9][a-z0-9._:/@-]{0,99}$/

/** A resource key as stored: trimmed, lower-cased, letters/digits and `. _ : / @ -` only, at most 100 long. Throws a refusal otherwise. */
export function cleanResourceKey(key) {
  const k = String(key ?? '').trim().toLowerCase()
  if (!KEY_RE.test(k)) throw refuse('resource key must be 1-100 characters of letters, digits and . _ : / @ - (for example staging:api)')
  return k
}

// --- the resource file ---

function parseEntry(e, holder = false) {
  if (!e || typeof e !== 'object' || !SAFE_ID.test(e.sessionId || '')) return null
  const since = num(e.since)
  const out = { sessionId: e.sessionId, pid: Math.trunc(num(e.pid)), pidStart: str(e.pidStart, 100), name: str(e.name, 120), since, lastWrite: num(e.lastWrite) || since }
  if (holder) out.status = e.status === 'granted' ? 'granted' : 'held'
  return out
}

/** Validate one parsed resource. Returns a clean object (sizes capped) or null. */
export function parseResource(raw) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return null
  const key = typeof raw.key === 'string' && KEY_RE.test(raw.key) ? raw.key : ''
  if (!key) return null
  const holder = raw.holder == null ? null : parseEntry(raw.holder, true)
  if (raw.holder != null && !holder) return null
  const seen = new Set(holder ? [holder.sessionId] : [])
  const queue = []
  for (const e of (Array.isArray(raw.queue) ? raw.queue : []).slice(0, MAX_QUEUE)) {
    const p = parseEntry(e)
    if (p && !seen.has(p.sessionId)) {
      seen.add(p.sessionId)
      queue.push(p)
    }
  }
  const lc = raw.lastCheck
  const lastCheck =
    lc && typeof lc === 'object' && ['claim', 'release'].includes(lc.action)
      ? { action: lc.action, ok: Boolean(lc.ok), sessionId: SAFE_ID.test(lc.sessionId || '') ? lc.sessionId : '', message: str(lc.message, 300), at: num(lc.at) }
      : null
  return { v: 1, key, holder, queue, ...(lastCheck ? { lastCheck } : {}) }
}

/** One resource: null when absent or not valid. */
export function readResource(home, key) {
  try {
    return parseResource(JSON.parse(fs.readFileSync(resourceFile(home, key), 'utf8')))
  } catch {
    return null
  }
}

/** Every valid resource with its id; junk and files whose name doesn't match their key are skipped. */
export function readResources(home = zarvisHome()) {
  let names = []
  try {
    names = fs.readdirSync(resourcesDir(home))
  } catch {
    return []
  }
  const out = []
  for (const n of names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).slice(0, MAX_RESOURCES)) {
    try {
      const res = parseResource(JSON.parse(fs.readFileSync(path.join(resourcesDir(home), n), 'utf8')))
      if (res && resourceId(res.key) === n.slice(0, -5)) out.push({ id: n.slice(0, -5), res })
    } catch {
      /* mid-write or junk */
    }
  }
  return out
}

function writeResource(file, res) {
  if (!res.holder && !res.queue.length) {
    fs.rmSync(file, { force: true })
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(res))
  fs.renameSync(tmp, file)
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Run `fn(current)` under the resource's lock file and write what it returns (a resource, or null to
 * leave the file as it is). `fn` must be synchronous. Returns whatever `fn` put in `out`.
 */
export function withResource(home, key, fn) {
  const file = resourceFile(home, key)
  const lock = `${file}.lock`
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      fs.writeFileSync(lock, `${process.pid} ${Date.now()}`, { flag: 'wx' })
      break
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true })
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > deadline) throw refuse(`${key} is busy (another update is in progress); try again`)
      sleepSync(5 + Math.random() * 20)
    }
  }
  try {
    const cur = fs.existsSync(file) ? parseResource(JSON.parse(fs.readFileSync(file, 'utf8'))) : null
    const out = {}
    const next = fn(cur ? structuredClone(cur) : { v: 1, key, holder: null, queue: [] }, out)
    if (next) writeResource(file, next)
    return out
  } finally {
    fs.rmSync(lock, { force: true })
  }
}

// --- liveness, promotion ---

/** Is this holder or waiter still there? Same rule as a checkout holder (pid gone, reused pid, or 8h without a write). */
export const entryLive = (e, now, deps = realDeps) => holderLive({ holder: e }, now, deps)

/**
 * Drop dead waiters and a dead holder; if nobody holds it, give it to the first live waiter. Mutates
 * and returns `res`, plus the entry promoted (or null). `needsCheck` decides whether the new holder
 * still has to pass the claim check (status `granted`) or holds it outright (`held`).
 */
export function promote(res, now, deps, needsCheck) {
  res.queue = res.queue.filter((e) => entryLive(e, now, deps))
  if (res.holder && !entryLive(res.holder, now, deps)) res.holder = null
  let promoted = null
  if (!res.holder && res.queue.length) {
    const next = res.queue.shift()
    promoted = { ...next, since: now, lastWrite: now, status: needsCheck ? 'granted' : 'held' }
    res.holder = promoted
  }
  return { res, promoted }
}

// --- verification checks: ~/.zarvis/resources.json, never a repo's config ---

const MAX_TIMEOUT_SEC = 600
export const DEFAULT_TIMEOUT_SEC = 30

/** `*` matches any run of characters (`:` included); everything else is literal. */
export function keyMatches(pattern, key) {
  const re = new RegExp(`^${String(pattern).toLowerCase().split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
  return re.test(key)
}

/**
 * The checks file, validated. Shape:
 *   { "checks": [ { "match": "staging:*", "command": ["/abs/check.sh", "--flag"], "on": ["claim", "release"], "timeoutSec": 30 } ] }
 * `command` is an argv array whose first word is an absolute (or ~/) path: it is run without a shell.
 * A missing file means no checks; an invalid one throws a refusal, so a typo never silently disables a check.
 */
export function readChecks(home = zarvisHome(), homedir = process.env.HOME || '') {
  const file = resourcesConfigFile(home)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return []
    throw refuse(`cannot read ${file}: ${e.message}`)
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    throw refuse(`${file} is not valid JSON`)
  }
  // `checks` may be left out (a file that only declares resources), but when present it must be a list.
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw.checks === undefined ? [] : Array.isArray(raw.checks) ? raw.checks : null) : null
  if (!list) throw refuse(`${file} must hold { "checks": [ ... ] }`)
  return list.map((c, i) => {
    const where = `${file} checks[${i}]`
    if (!c || typeof c !== 'object') throw refuse(`${where} must be an object`)
    if (typeof c.match !== 'string' || !c.match.trim()) throw refuse(`${where}.match must be a key pattern such as "staging:*"`)
    const cmd = c.command
    if (!Array.isArray(cmd) || !cmd.length || !cmd.every((w) => typeof w === 'string' && w.length && !/\0/.test(w))) throw refuse(`${where}.command must be an argv array of strings`)
    let exe = cmd[0]
    if (exe.startsWith('~/')) exe = path.join(homedir, exe.slice(2))
    if (!path.isAbsolute(exe)) throw refuse(`${where}.command[0] must be an absolute path (or start with ~/)`)
    const on = c.on === undefined ? ['claim', 'release'] : c.on
    if (!Array.isArray(on) || !on.every((a) => a === 'claim' || a === 'release')) throw refuse(`${where}.on must list "claim" and/or "release"`)
    const t = c.timeoutSec === undefined ? DEFAULT_TIMEOUT_SEC : Number(c.timeoutSec)
    if (!Number.isFinite(t) || t <= 0 || t > MAX_TIMEOUT_SEC) throw refuse(`${where}.timeoutSec must be between 1 and ${MAX_TIMEOUT_SEC}`)
    return { match: c.match.trim(), command: [exe, ...cmd.slice(1)], on, timeoutSec: t }
  })
}

/** The first check whose pattern matches the key (whatever its `on`), or null. */
export const checkFor = (checks, key) => checks.find((c) => keyMatches(c.match, key)) || null
/** Does `action` on `key` run a check? */
export const checkApplies = (checks, key, action) => Boolean(checkFor(checks, key)?.on.includes(action))

const tail = (s) => String(s || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' · ').slice(0, 300)

/**
 * Run the check for `action` on `key`: `command... <action> <key>` with ZARVIS_RESOURCE_KEY,
 * ZARVIS_RESOURCE_ACTION and ZARVIS_RESOURCE_SESSION set, no shell, in the user's home directory.
 * Resolves { ran, ok, message }; never rejects. Exit 0 passes; anything else (non-zero, killed by the
 * timeout, cannot start) fails.
 */
export function runCheck(check, { key, action, sessionId, env = process.env, cwd = env.HOME || process.cwd() }) {
  if (!check || !check.on.includes(action)) return Promise.resolve({ ran: false, ok: true, message: '' })
  const [exe, ...args] = check.command
  return new Promise((resolve) => {
    execFile(
      exe,
      [...args, action, key],
      {
        cwd,
        timeout: check.timeoutSec * 1000,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
        env: { ...env, ZARVIS_RESOURCE_KEY: key, ZARVIS_RESOURCE_ACTION: action, ZARVIS_RESOURCE_SESSION: sessionId || '' },
      },
      (err, stdout, stderr) => {
        if (!err) return resolve({ ran: true, ok: true, message: tail(stdout) })
        const why = err.killed || err.signal === 'SIGKILL' ? `timed out after ${check.timeoutSec}s` : err.code === 'ENOENT' ? `cannot run ${exe}` : typeof err.code === 'number' ? `exited ${err.code}` : err.message
        resolve({ ran: true, ok: false, message: [why, tail(stderr) || tail(stdout)].filter(Boolean).join(': ') })
      },
    )
  })
}

// --- operations (used by the CLI) ---

const position = (res, sid) => res.queue.findIndex((e) => e.sessionId === sid) + 1

function newEntry(sid, ctx) {
  const me = ctx.self()
  return { sessionId: sid, pid: me.pid, pidStart: me.pidStart, name: ctx.name(sid), since: ctx.now, lastWrite: ctx.now }
}

/**
 * The decision step of `request`, under the lock. Returns { outcome, position?, holder?, promoted? }:
 *   held      this session already held it
 *   took      this session holds it now (no claim check applies)
 *   check     this session reserved it (status granted) and must pass the claim check
 *   queued    another live session holds it, or is ahead in line; `position` is 1-based
 * `promoted` is a session other than this one that this step made holder (it is to be notified).
 */
function decideRequest(res, sid, ctx, needsCheck) {
  const { promoted } = promote(res, ctx.now, ctx.deps, needsCheck)
  const out = { promoted: promoted && promoted.sessionId !== sid ? promoted : null }
  if (res.holder?.sessionId === sid) {
    res.holder.lastWrite = ctx.now
    out.outcome = res.holder.status === 'granted' ? 'check' : promoted?.sessionId === sid ? 'took' : 'held'
    return out
  }
  if (!res.holder) {
    // Free with nobody (live) waiting: take it.
    res.holder = { ...newEntry(sid, ctx), status: needsCheck ? 'granted' : 'held' }
    out.outcome = needsCheck ? 'check' : 'took'
    return out
  }
  const i = res.queue.findIndex((e) => e.sessionId === sid)
  if (i >= 0) res.queue[i].lastWrite = ctx.now
  else {
    if (res.queue.length >= MAX_QUEUE) throw refuse(`${res.key} already has ${MAX_QUEUE} sessions waiting`)
    res.queue.push(newEntry(sid, ctx))
  }
  out.outcome = 'queued'
  out.position = position(res, sid)
  out.holder = res.holder
  return out
}

/**
 * `request <key>`: hold the resource, or join its queue. Runs the claim check (outside the lock) when
 * this session is about to hold it. ctx: { home, now, deps, self(), name(id), checks, env?, notify(promoted, key)? }.
 * Returns { action: 'held'|'already held'|'queued'|'would hold'|'would queue'|'would check', key, position?, holder?, check? }.
 * Throws a refusal when the check fails (the reservation is then given up and the next waiter promoted).
 */
export async function requestResource(key, sid, ctx, { dryRun = false } = {}) {
  key = cleanResourceKey(key)
  const check = checkFor(ctx.checks, key)
  const needsCheck = Boolean(check?.on.includes('claim'))
  if (dryRun) {
    const res = readResource(ctx.home, key) || { v: 1, key, holder: null, queue: [] }
    const d = decideRequest(res, sid, ctx, needsCheck)
    if (d.outcome === 'queued') return { action: 'would queue', key, position: d.position, holder: d.holder }
    if (d.outcome === 'held') return { action: 'already held', key }
    if (d.outcome === 'took') return { action: 'would hold', key }
    return { action: 'would check', key, check: check.command[0] }
  }
  const d = withResource(ctx.home, key, (res, out) => Object.assign(out, decideRequest(res, sid, ctx, needsCheck)) && res)
  if (d.promoted) await ctx.notify?.(d.promoted, key)
  if (d.outcome === 'queued') return { action: 'queued', key, position: d.position, holder: d.holder }
  if (d.outcome === 'held') return { action: 'already held', key }
  if (d.outcome === 'took') return { action: 'held', key }

  const r = await runCheck(check, { key, action: 'claim', sessionId: sid, env: ctx.env })
  const at = ctx.now
  const done = withResource(ctx.home, key, (res, out) => {
    const mine = res.holder?.sessionId === sid
    res.lastCheck = { action: 'claim', ok: r.ok, sessionId: sid, message: r.message, at }
    if (!mine) {
      out.lost = true
      return res
    }
    if (r.ok) {
      res.holder = { ...res.holder, status: 'held', lastWrite: at }
      return res
    }
    res.holder = null
    const p = promote(res, at, ctx.deps, needsCheck)
    out.promoted = p.promoted
    return res
  })
  if (done.promoted) await ctx.notify?.(done.promoted, key)
  if (done.lost) throw refuse(`${key} was taken from this session while its check ran (it was released or abandoned); request it again`)
  if (!r.ok) throw refuse(`${key}: claim check failed, not taken: ${r.message || 'no output'}`)
  return { action: 'held', key, check: r.ran ? r.message || 'passed' : '' }
}

/**
 * `release <key>`: give it up (running the release check first; a failure keeps it held) or leave its
 * queue. The next live waiter becomes holder and is notified. Returns { action: 'released'|'left queue'|'nothing'|'would ...', key, next? }.
 */
export async function releaseResource(key, sid, ctx, { dryRun = false } = {}) {
  key = cleanResourceKey(key)
  const check = checkFor(ctx.checks, key)
  const needsCheck = Boolean(check?.on.includes('claim'))
  const cur = readResource(ctx.home, key)
  const holds = cur?.holder?.sessionId === sid
  const waits = cur ? position(cur, sid) : 0
  if (!holds && !waits) return { action: 'nothing', key }
  if (!holds) {
    if (dryRun) return { action: 'would leave queue', key, position: waits }
    withResource(ctx.home, key, (res) => {
      res.queue = res.queue.filter((e) => e.sessionId !== sid)
      return res
    })
    return { action: 'left queue', key }
  }
  if (dryRun) return { action: 'would release', key, check: check?.on.includes('release') ? check.command[0] : '' }
  const r = await runCheck(check, { key, action: 'release', sessionId: sid, env: ctx.env })
  const at = ctx.now
  const done = withResource(ctx.home, key, (res, out) => {
    if (r.ran) res.lastCheck = { action: 'release', ok: r.ok, sessionId: sid, message: r.message, at }
    if (res.holder?.sessionId !== sid) {
      out.gone = true
      return res
    }
    if (!r.ok) return res
    res.holder = null
    const p = promote(res, at, ctx.deps, needsCheck)
    out.promoted = p.promoted
    return res
  })
  if (done.gone) return { action: 'nothing', key }
  if (!r.ok) throw refuse(`${key}: release check failed, still held by this session: ${r.message || 'no output'}`)
  if (done.promoted) await ctx.notify?.(done.promoted, key)
  return { action: 'released', key, next: done.promoted || null }
}

// --- views (server, roster, CLI) ---

/** A resource as the readers show it: who holds it (live or not), the live queue in order, who is next. */
export function resourceView({ id, res }, now, deps = realDeps, names = {}) {
  const nm = (e) => names[e.sessionId] || e.name || e.sessionId.slice(0, 8)
  const holder = res.holder
    ? { sessionId: res.holder.sessionId, name: nm(res.holder), since: res.holder.since, lastWrite: res.holder.lastWrite, status: res.holder.status, live: entryLive(res.holder, now, deps), stale: now - res.holder.lastWrite > STALE_MS }
    : null
  const queue = res.queue.map((e) => ({ sessionId: e.sessionId, name: nm(e), since: e.since, live: entryLive(e, now, deps) }))
  const waiting = queue.filter((e) => e.live)
  return {
    id,
    key: res.key,
    holder,
    queue: waiting.map((e, i) => ({ ...e, position: i + 1 })),
    // Nobody live holds it but someone live waits: free for the head of the queue, who takes it on its next request.
    free: (!holder || !holder.live) && waiting.length > 0,
    ...(res.lastCheck ? { lastCheck: res.lastCheck } : {}),
  }
}

/**
 * The resources a project declares in ~/.zarvis/resources.json, so they show (as free) even when nobody
 * holds or waits for them: `"resources": ["staging:api", { "key": "qa:db", "note": "shared QA database" }]`.
 * Never throws; a bad entry or file is skipped (requests still read the file strictly, through readChecks).
 */
export function readDeclared(home = zarvisHome()) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(resourcesConfigFile(home), 'utf8'))
  } catch {
    return []
  }
  const out = new Map()
  for (const e of Array.isArray(raw?.resources) ? raw.resources.slice(0, MAX_RESOURCES) : []) {
    const key = typeof e === 'string' ? e : e && typeof e === 'object' ? e.key : ''
    try {
      const k = cleanResourceKey(key)
      if (!out.has(k)) out.set(k, { key: k, note: e && typeof e === 'object' ? str(e.note, 200).trim() : '' })
    } catch {
      /* not a valid key: skipped */
    }
  }
  return [...out.values()]
}

/**
 * Every resource view: those someone live holds or waits for (newest activity first), then the declared
 * ones nobody holds (by key, holder null). Declared resources carry `declared: true` and their `note`.
 */
export function resourceViews(home, now, deps = realDeps, names = {}, declared = readDeclared(home)) {
  const notes = new Map(declared.map((d) => [d.key, d.note]))
  const active = readResources(home)
    .map((e) => resourceView(e, now, deps, names))
    .filter((v) => v.holder?.live || v.queue.length)
    .sort((a, b) => Math.max(b.holder?.lastWrite || 0, ...b.queue.map((q) => q.since)) - Math.max(a.holder?.lastWrite || 0, ...a.queue.map((q) => q.since)))
    .map((v) => (notes.has(v.key) ? { ...v, declared: true, note: notes.get(v.key) } : v))
  const seen = new Set(active.map((v) => v.key))
  const idle = declared
    .filter((d) => !seen.has(d.key))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((d) => ({ id: resourceId(d.key), key: d.key, holder: null, queue: [], free: false, declared: true, note: d.note }))
  return [...active, ...idle]
}

/** Notification record for the session that is now at the front: it holds the resource, or it may take it. */
export function readyNotification(key, entry, { free = false, now = Date.now() } = {}) {
  const who = entry.name || `session ${entry.sessionId.slice(0, 8)}`
  return {
    at: now,
    kind: 'resource_ready',
    sessionId: entry.sessionId,
    sessionName: who,
    title: free ? `${who}: ${key} is free` : `${who}: ${key} is yours`,
    detail: free
      ? `The holder of ${key} is gone; run request ${key} to take it`
      : entry.status === 'granted'
        ? `Next in line for ${key}; run request ${key} to run its check and confirm`
        : `Next in line: ${key} is now held by this session`,
    dedupeKey: `resource_ready:${key}:${entry.sessionId}:${free ? 'free:' : ''}${entry.since}`,
  }
}

/** Notifications for views whose holder is gone while someone live waits (the server adds these each tick; deduplicated). */
export function freeNotifications(views, now = Date.now()) {
  return views.filter((v) => v.free && v.queue[0]).map((v) => readyNotification(v.key, { ...v.queue[0], since: v.holder?.since || 0 }, { free: true, now }))
}
