#!/usr/bin/env node
// Zarvis: the local server. It serves the dashboard in public/, pushes the Claude Code and Antigravity sessions
// that need attention, and runs the dashboard's actions (open, rename, classify, park and so on). Loopback only.
// Zero dependencies.
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMarkers, hookStatus, WORKING_DIR, ZARVIS_HOME } from './lib/markers.mjs'
import { roleMarker, rolePrompt, isNewSessionRole, NO_ROLE } from './lib/roles.mjs'
import { readAllTasks } from './lib/tasks.mjs'
import { readAllLinks, readLinks, openPlan, modeFor } from './lib/links.mjs'
import { createScmObserver } from './lib/scm.mjs'
import { readAllReports } from './lib/reports.mjs'
import { ackEntry } from './lib/review.mjs'
import { readJobs } from './lib/schedule.mjs'
import { scheduleView } from './lib/schedule-view.mjs'
import { renderRoster } from './lib/roster.mjs'
import { promptsOf } from './lib/prompts.mjs'
import { scanDesktopRecords, scanAntigravitySessions } from './lib/sessions.mjs'
import { newSessionLink, DEFAULT_MAX_AGE_MS, DEFAULT_WORKING_MAX_AGE_MS } from './lib/queue.mjs'
import { readCues, findCue } from './lib/cues.mjs'
import { buildHandoffPrompt, buildReviewPrompt, buildCuePrompt, resolveHandoffFolder, resolveReviewFolder, resolveCueFolder, prInfoOf } from './lib/handoff.mjs'
import { withHolderLinks, sessionNames } from './lib/lookup.mjs'
import { buildRows, buildTree, findInTree, handoffTarget, transcriptFor } from './lib/tree.mjs'
import { appVersion } from './lib/version.mjs'
import { coalesce } from './lib/coalesce.mjs'
import { DRY_OPEN, openUrl, openPath, openNewSession, openAntigravitySession } from './lib/open.mjs'
import { roleRegistry } from './lib/registry.mjs'
import { readState, setOverlay, setRole, parkSession, unparkSession, setDone, setAcked } from './lib/state.mjs'
import { readClaims, claimView } from './lib/claims.mjs'
import { cachedProbes } from './lib/probes.mjs'
import { resourceViews, freeNotifications } from './lib/resources.mjs'
import { readEvents, appendEvent, buildEvent, scmTransitionEvent } from './lib/events.mjs'
import { visibleRows, resumedParks } from './lib/lifecycle.mjs'
import { readTags } from './lib/project-tags.mjs'
import { createUsageScanner } from './lib/usage.mjs'
import { costsReport } from './lib/costs-cli.mjs'
import { liveDeps } from './lib/world.mjs'
import { writeAtomic } from './lib/files.mjs'
import { normalizeRange, normalizeProvider } from './lib/costs.mjs'
import { inspectWorkspace, invalidateWorkspace, isGitStatusEnabled, gitFor, liveBranch } from './lib/git-status.mjs'
import {
  readNotifications,
  appendNotifications,
  markNotificationsRead,
  clearNotifications,
  unreadCount,
  notifyBlockedAfterSec,
  diffActionableNotifications,
  sendOsNotification,
} from './lib/notifications.mjs'
import { resolvedBlockedIds, confirmMisses } from './lib/notification-resolve.mjs'

// 0 asks the OS for a free port (tests do); PORT is then filled in once the server listens.
let PORT = process.env.ZARVIS_PORT === '0' ? 0 : Number(process.env.ZARVIS_PORT) || 5274
const HOST = '127.0.0.1' // loopback only, by design
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')
const MAX_AGE_MS = (Number(process.env.ZARVIS_MAX_AGE_HOURS) || DEFAULT_MAX_AGE_MS / 3600000) * 3600000
const WORKING_MAX_AGE_MS = (Number(process.env.ZARVIS_WORKING_MAX_AGE_MIN) || DEFAULT_WORKING_MAX_AGE_MS / 60000) * 60000
const ROW_LIMITS = { home: ZARVIS_HOME, maxAgeMs: MAX_AGE_MS, workingMaxAgeMs: WORKING_MAX_AGE_MS }
const OS_NOTIFICATIONS = process.env.ZARVIS_OS_NOTIFICATIONS === '1'
const KEYSTROKES_ALLOWED = process.env.ZARVIS_KEYSTROKES === '1' || process.env.ZARVIS_MAC_AUTOMATION === '1' || process.argv.includes('--keystrokes')
const KEYSTROKES_FORBIDDEN = process.env.ZARVIS_KEYSTROKES === '0' || process.env.ZARVIS_MAC_AUTOMATION === '0'

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }

/** Host stops DNS rebinding; Origin (required on POST) stops cross-site requests. */
const allowedHosts = () => new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`])
function requestAllowed(req) {
  const hosts = allowedHosts()
  if (!hosts.has(String(req.headers.host || '').toLowerCase())) return false
  const origin = req.headers.origin
  if (req.method === 'POST') {
    if (!origin) return false
    try {
      if (!hosts.has(new URL(origin).host.toLowerCase())) return false
    } catch {
      return false
    }
    return /^application\/json\b/i.test(req.headers['content-type'] || '')
  }
  if (origin && origin !== 'null') {
    try {
      return hosts.has(new URL(origin).host.toLowerCase())
    } catch {
      return false
    }
  }
  return true
}

/** Read desktop session records and state together when markers are not needed. */
async function readDesktopAndState() {
  const [{ records, deleted }, state] = await Promise.all([scanDesktopRecords(), readState()])
  return { records, deleted, state }
}

/** One consistent read of the filesystem sources: a world (lib/tree.mjs). */
async function readWorldSnapshot() {
  const [markers, working, { records, deleted, state }, tasks, tags, links, reports] = await Promise.all([
    readMarkers(),
    readMarkers(WORKING_DIR),
    readDesktopAndState(),
    readAllTasks(ZARVIS_HOME),
    readTags(ZARVIS_HOME),
    readAllLinks(ZARVIS_HOME), // posted with `npm run link` / `npm run report`; re-validated on read
    readAllReports(ZARVIS_HOME),
  ])
  return { markers, working, records, deleted, state, tasks, tags, links, reports, roles: await roleRegistry(state), scmCache: scmObserver.getCache() }
}

// The last scan's world with its rows, claims and resources: the stream, /api/tree and roster.md all show this one.
let world = null
const latest = async () => (world || (await tick()), world)
/** A scan that starts after this call, for a request that acts on what it reads. */
const refreshed = async () => (await tick(), world)
const treeOf = (w) => (w.tree ||= buildTree(w, w.rows, { home: ZARVIS_HOME }))

// --- git workspace telemetry: cached read-only probes refreshed asynchronously off the 1s tick() loop ---
const claimLastWrite = new Map() // root -> lastWrite seen, to invalidate cached git status when a claim advances

async function refreshGitTelemetry() {
  const state = await readState()
  if (!isGitStatusEnabled(state)) return
  const roots = new Set()
  for (const { claim } of readClaims()) {
    if (claim?.root) roots.add(claim.root)
  }
  for (const r of lastQueue) {
    if (r.role !== 'manager' && r.cwd) roots.add(r.cwd)
  }
  await Promise.all([...roots].map((root) => inspectWorkspace(root, { state }).catch(() => null)))
}

// --- checkout claims: read-only; the hook and the claims CLI write them ---
const claimProbes = cachedProbes()

/** Every claim as the UI shows it: holder and sharer names are the app's current titles (or hand-set names) when known. */
async function currentClaims(snapshot) {
  const entries = readClaims()
  if (!entries.length) return []
  const { records, deleted, state } = snapshot ?? (await readDesktopAndState())
  const names = sessionNames(records, state)
  const now = Date.now()
  for (const e of entries) {
    const prev = claimLastWrite.get(e.claim.root)
    if (prev !== undefined && e.claim.holder.lastWrite > prev) {
      invalidateWorkspace(e.claim.root)
      inspectWorkspace(e.claim.root, { state }).catch(() => {})
    }
    claimLastWrite.set(e.claim.root, e.claim.holder.lastWrite)
  }
  const views = entries
    .map((e) => {
      const v = claimView(e, now, claimProbes, names)
      if (!fs.existsSync(v.root)) return { ...v, gone: true, live: false }
      const git = gitFor(v.root, state)
      if (!git) return v
      // A branch-labelled claim keeps the branch it was taken on until its holder writes again; show the current one.
      const cur = liveBranch(git)
      return cur && cur !== v.branch ? { ...v, git, branch: cur, ...(v.labelKind === 'branch' ? { label: cur } : {}) } : { ...v, git }
    })
    .sort((a, b) => b.holder.lastWrite - a.holder.lastWrite)
  return withHolderLinks(views, records, deleted)
}

// --- resource locks: read-only here; the resource CLI writes them ---
/** Every resource someone live holds or waits for, with the app's current names for holder and waiters. */
async function currentResources(snapshot) {
  const { records, state } = snapshot ?? (await readDesktopAndState())
  return resourceViews(ZARVIS_HOME, Date.now(), claimProbes, sessionNames(records, state))
}

const EVENTS_SHOWN = 30 // pushed events sent to the browser (it keeps up to 40 and scrolls through them)

/** The newest pushed events (oldest first), each with the display name of its session when that is known. */
async function currentEvents(snapshot) {
  const events = readEvents(ZARVIS_HOME, EVENTS_SHOWN)
  if (!events.some((e) => e.sessionId)) return events
  const { records, state } = snapshot ?? (await readDesktopAndState())
  const names = sessionNames(records, state)
  return events.map((e) => (names[e.sessionId] ? { ...e, name: names[e.sessionId] } : e))
}

/** `folder` if it is an absolute path to a directory still on this machine, else ''. */
async function usableFolder(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) return ''
  try {
    return (await fsp.stat(folder)).isDirectory() ? folder : ''
  } catch {
    return ''
  }
}

const MAX_BODY = 16 * 1024

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      // The rest is read and dropped: cutting the connection would lose the 413 on its way back.
      if (size > MAX_BODY) reject(Object.assign(new Error('body too large'), { status: 413 }))
      else chunks.push(c)
    })
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch {
        return reject(Object.assign(new Error('request body is not valid JSON'), { status: 400 }))
      }
      // Every handler reads named fields, so `null`, a bare value or an array is the caller's mistake, not a crash.
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reject(Object.assign(new Error('request body must be a JSON object'), { status: 400 }))
      resolve(body)
    })
    req.on('error', reject)
  })
}

/** The body of a request that acts on one session. Without this, a missing id would be saved as `"undefined"`. */
async function readSessionJson(req) {
  const body = await readJson(req)
  if (typeof body.sessionId !== 'string' || !body.sessionId) throw Object.assign(new Error('sessionId is required'), { status: 400 })
  return body
}

// --- the roster file: the index of active managers, for the interface (managers run `roster -- mine`) ---
const ROSTER_FILE = path.join(ZARVIS_HOME, 'roster.md')
// How a new manager runs the roster CLI for its own view (`mine`): this clone's script, by absolute path.
const ROSTER_CMD = `node "${path.join(path.dirname(fileURLToPath(import.meta.url)), 'scripts', 'roster.mjs')}"`
let lastRoster = ''
const writeRoster = coalesce(async () => {
  if (scanError) return // the file keeps the last good roster; the failure is logged once, by the scan
  const w = await latest()
  const text = renderRoster(await treeOf(w), w.claims, Date.now(), w.resources)
  if (text === lastRoster) return
  await writeAtomic(ROSTER_FILE, text)
  lastRoster = text
})

// --- costs: computed on demand from the transcripts, never in the 1s push loop. One scanner keeps a per-file cache
// (path + mtime + size, read incrementally), so only the first pass over a big history is slow; the server starts it in
// the background at boot and a request that arrives mid-scan gets the partial numbers (`scanning`) after a short wait.
const usageScanner = createUsageScanner()
const COSTS_WAIT_MS = 1500
async function costs(range, project, provider = 'all') {
  const pass = usageScanner.refresh().catch((e) => console.error('costs scan failed:', e.message))
  await Promise.race([pass, new Promise((r) => setTimeout(r, COSTS_WAIT_MS))])
  return costsReport({ scanner: usageScanner, world: await liveDeps(), home: ZARVIS_HOME, range, project, provider, wait: false })
}

// No page may frame the dashboard: a click on a hidden frame would act on the user's sessions.
const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }
const send = (res, code, body, type = 'application/json') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...SECURITY_HEADERS })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}

const scmObserver = createScmObserver({
  home: ZARVIS_HOME,
  readLinksFn: readAllLinks,
  readStateFn: () => readState(),
  onTransition: async (t) => {
    const ev = scmTransitionEvent(t)
    if (ev) await appendEvent(ZARVIS_HOME, ev)
  },
})

// --- live updates: poll the marker dir once a second, push only on change ---
const clients = new Set()
let lastSig = ''
let lastQueue = []
let lastAllRows = null
let lastAllRowsAt = 0 // when lastAllRows was scanned: a ready row missing from it is news only if it went idle since
let lastHook = { status: 'absent', lastAt: 0 }
let lastClaims = []
let lastResources = []
let lastEvents = []
let lastVersion = ''
let scanError = ''
let lastUnreadNotifications = 0
let missedBlocks = new Map() // blocked alerts that looked over in the last scan (lib/notification-resolve.mjs)
let lastNewestNotificationId = ''
const payload = () => ({
  now: Date.now(),
  queue: lastQueue,
  hook: lastHook,
  claims: lastClaims,
  resources: lastResources,
  events: lastEvents,
  version: lastVersion,
  unreadNotifications: lastUnreadNotifications,
  newestNotificationId: lastNewestNotificationId,
  ...(scanError ? { scanError } : {}),
})
const currentSig = () => JSON.stringify([lastQueue.map(({ waitMs, ...r }) => r), lastHook, lastClaims, lastResources, lastEvents, lastVersion, lastUnreadNotifications, lastNewestNotificationId, scanError])
function syncNotificationMeta(list) {
  lastUnreadNotifications = unreadCount(list)
  lastNewestNotificationId = list[0]?.id || ''
}
function pushIfChanged() {
  const sig = currentSig()
  if (sig === lastSig) return
  lastSig = sig
  for (const c of clients) c.write(`data: ${JSON.stringify(payload())}\n\n`)
}
/**
 * While a scan fails, what the page shows is the last one that worked (nothing at all at startup), so the reason goes
 * out with it. Logged when it changes, not every second.
 */
function setScanError(message) {
  if (message === scanError) return
  console.error(message ? `scan failed: ${message}` : 'scan recovered')
  scanError = message
  pushIfChanged()
}
/** A parked session that got a new prompt is working again: unpark it, with a ticker line saying why. */
async function unparkResumed(snap) {
  const { state, working } = snap
  const turnStart = new Map(working.map((m) => [m.sessionId, m.at]))
  for (const id of resumedParks(state, working)) {
    const after = await unparkSession(id, undefined, { before: turnStart.get(id) })
    snap.state = after
    if (!after.parked[id]) await appendEvent(ZARVIS_HOME, buildEvent({ text: 'unparked: new prompt', kind: 'info', sessionId: id })).catch(() => {})
  }
}

const tick = coalesce(() =>
  scan().catch((e) => {
    setScanError(e.message)
    throw e
  }),
)
const tickAndLog = () => tick().catch(() => {}) // setScanError has said why

async function scan() {
  const scanStart = Date.now() // before the markers are read: a marker written after this shows up next scan as new
  const snap = await readWorldSnapshot()
  await unparkResumed(snap).catch((e) => console.error('auto-unpark failed:', e.message))
  const [rows, version, claims, resources, events] = await Promise.all([
    buildRows(snap, ROW_LIMITS),
    appVersion(PUBLIC),
    currentClaims(snap),
    currentResources(snap),
    currentEvents(snap),
  ])
  world = { ...snap, rows, claims, resources }
  const now = Date.now()
  const candidates = [
    ...diffActionableNotifications({
      prevRows: lastAllRows,
      prevAt: lastAllRowsAt,
      nextRows: rows,
      now,
      blockedAfterSec: notifyBlockedAfterSec(snap.state),
    }),
    // A resource whose holder is gone while someone waits: tell the head of the queue it may take it.
    ...freeNotifications(resources, now),
  ]
  // `current`: these are all the conditions that hold now, so a cleared alert stays cleared only while its own does.
  const appended = await appendNotifications(ZARVIS_HOME, candidates, { now, current: true }).catch(() => null)
  let notifs = appended?.notifications ?? (await readNotifications(ZARVIS_HOME))
  if (appended?.added.length && OS_NOTIFICATIONS && clients.size === 0) {
    for (const item of appended.added.slice(0, 3)) sendOsNotification(item).catch(() => {})
  }
  const over = resolvedBlockedIds(notifs, { rows, markers: snap.markers, before: scanStart })
  const { confirmed: resolved, next } = confirmMisses(missedBlocks, over, { startedAt: scanStart, now: Date.now() })
  missedBlocks = next
  if (resolved.length) {
    const res = await markNotificationsRead(ZARVIS_HOME, { ids: resolved }).catch(() => null)
    if (res) notifs = res.notifications
  }
  lastAllRows = rows
  lastAllRowsAt = scanStart
  lastQueue = visibleRows(rows)
  lastVersion = version
  lastHook = hookStatus([...snap.markers, ...snap.working])
  lastClaims = claims
  lastResources = resources
  lastEvents = events
  syncNotificationMeta(notifs)
  setScanError('')
  pushIfChanged()
}

/** After a change made here: the stream and roster.md show it before the request is answered. */
async function refreshAll() {
  await tickAndLog()
  await writeRoster().catch((e) => console.error('roster failed:', e.message))
}

const server = http.createServer(async (req, res) => {
  if (!requestAllowed(req)) return send(res, 403, { error: 'forbidden' })
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    return send(res, 400, { error: 'bad request URL' }) // `//` and friends: parsed outside this, one request would end the process
  }
  try {
    if (req.method === 'GET' && url.pathname === '/api/queue') {
      await tickAndLog()
      return send(res, 200, payload())
    }
    // /api/events is the live stream for an EventSource (Accept: text/event-stream) and the pushed events as JSON for anything else.
    if (req.method === 'GET' && url.pathname === '/api/events' && !/text\/event-stream/.test(req.headers.accept || '')) {
      return send(res, 200, { now: Date.now(), events: await currentEvents() })
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write(`data: ${JSON.stringify(payload())}\n\n`)
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/open') {
      const { sessionId, keystrokes: clientKeystrokes } = await readSessionJson(req)
      // The link is rebuilt server-side from the queue; the client never supplies a URL.
      const w = await refreshed()
      const row = w.rows.find((r) => r.sessionId === sessionId) || findInTree(await treeOf(w), sessionId)
      if (!row) return send(res, 404, { error: 'not in queue' })
      if (!row.link) return send(res, 409, { error: 'terminal session: no desktop app session to open' })
      const isAgy = row.runtime === 'antigravity'
      const allowKeystrokes = !KEYSTROKES_FORBIDDEN && (KEYSTROKES_ALLOWED || Boolean(clientKeystrokes))
      let searchRes = { ok: true, keystrokesUsed: false, keystrokeFailed: false }
      if (isAgy) {
        const title = (row.title || row.name || row.sessionId || '').replace(/\r?\n/g, ' ').trim()
        searchRes = await openAntigravitySession(title, row.folder, allowKeystrokes)
      } else {
        await openUrl(row.link)
      }
      return send(res, 200, {
        ok: true,
        url: row.link,
        runtime: row.runtime || (isAgy ? 'antigravity' : 'claude'),
        name: row.name || row.title || '',
        keystrokesUsed: searchRes.keystrokesUsed,
        keystrokeFailed: searchRes.keystrokeFailed,
        dryRun: DRY_OPEN,
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/schedule') {
      const [{ records, deleted }, antigravity, state] = await Promise.all([scanDesktopRecords(), scanAntigravitySessions(), readState()])
      const ctx = { records, deleted, antigravity, state, roles: await roleRegistry(state) }
      return send(res, 200, await scheduleView(ZARVIS_HOME, { span: Number(url.searchParams.get('span')), light: url.searchParams.get('light') === '1', ctx }))
    }
    if (req.method === 'POST' && url.pathname === '/api/open-link') {
      // Only a file: link this session (or this schedule) really posted, and only an existing path; nothing the client names is opened as given.
      const { sessionId, schedule, url: link, reveal } = await readJson(req)
      if (!schedule && (typeof sessionId !== 'string' || !sessionId)) return send(res, 400, { error: 'sessionId is required' })
      const known = schedule ? (await readJobs(ZARVIS_HOME)).some((j) => j.name === schedule && j.link === link) : (await readLinks(ZARVIS_HOME, sessionId)).some((l) => l.url === link)
      const plan = known ? openPlan(link) : null
      if (!plan) return send(res, 404, { error: 'not a file link of that session' })
      const real = await fsp.realpath(plan.path).catch(() => '')
      if (!real) return send(res, 404, { error: 'file not found' })
      // A symlink named report.html could point at a script: the real target must be a plain document too. Shift-click always shows it in the file manager.
      const mode = reveal === true || plan.mode !== 'open' || modeFor(real) !== 'open' ? 'reveal' : 'open'
      await openPath(real, mode)
      return send(res, 200, { ok: true, mode, dryRun: DRY_OPEN })
    }
    if (req.method === 'POST' && url.pathname === '/api/new') {
      const { sessionId, role, parent, runtime = 'claude', keystrokes: clientKeystrokes } = await readJson(req)
      if (!isNewSessionRole(role)) return send(res, 400, { error: 'unknown role' })
      const rt = runtime === 'antigravity' ? 'antigravity' : 'claude'
      // A new session in the selected row's repo, or a plain new session with nothing selected.
      // As with open, the folder comes from the queue on this side; the client never sends a path,
      // and the prompt is only ever a role tag built here from a validated role.
      const row = sessionId ? (await refreshed()).rows.find((r) => r.sessionId === sessionId) : null
      const folder = await usableFolder(row?.folder)
      const marker = roleMarker(role, parent)
      // Managers and the interface also get one line saying where to learn the job; only the tag is parsed.
      const prompt = rolePrompt(role, parent, ROSTER_FILE, ROSTER_CMD)
      const link = newSessionLink(folder, prompt, rt)
      const allowKeystrokes = !KEYSTROKES_FORBIDDEN && (KEYSTROKES_ALLOWED || Boolean(clientKeystrokes))
      const openResult = await openNewSession(link, rt, folder, prompt, allowKeystrokes)
      return send(res, 200, {
        ok: true,
        url: link,
        folder,
        marker,
        prompt,
        runtime: rt,
        keystrokesUsed: openResult?.keystrokesUsed || false,
        keystrokeFailed: openResult?.keystrokeFailed || false,
        dryRun: DRY_OPEN,
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/cues') {
      const project = url.searchParams.get('project') || ''
      return send(res, 200, { cues: await readCues(ZARVIS_HOME, project ? { project } : undefined) })
    }
    if (req.method === 'POST' && url.pathname === '/api/handoff') {
      const { mode, sessionId, runtime = 'claude', cueName, keystrokes: clientKeystrokes } = await readJson(req)
      if (!['handoff', 'review', 'cue'].includes(mode)) return send(res, 400, { error: 'unknown handoff mode' })
      if (runtime !== 'claude' && runtime !== 'antigravity') return send(res, 400, { error: 'unknown runtime' })
      if ((mode === 'handoff' || mode === 'review') && (!sessionId || typeof sessionId !== 'string')) {
        return send(res, 400, { error: 'sessionId is required' })
      }
      const w = sessionId ? await refreshed() : null
      const target = w && typeof sessionId === 'string' ? await handoffTarget(w, w.rows, sessionId) : null
      if (sessionId && !target) return send(res, 404, { error: 'session not found' })

      let folder = ''
      let prompt = ''
      if (mode === 'handoff') {
        folder = await resolveHandoffFolder(target, usableFolder)
        prompt = buildHandoffPrompt(target, { rosterFile: ROSTER_FILE, rosterCmd: ROSTER_CMD })
      } else if (mode === 'review') {
        const { primaryPr } = prInfoOf(target)
        if (!target.branch && !primaryPr) return send(res, 400, { error: 'session has no branch or linked PR/MR to review' })
        folder = await resolveReviewFolder(target, usableFolder)
        prompt = buildReviewPrompt(target)
      } else {
        if (!cueName || typeof cueName !== 'string') return send(res, 400, { error: 'cueName is required' })
        const cues = await readCues(ZARVIS_HOME)
        const cue = findCue(cues, cueName, target?.project || '')
        if (!cue) return send(res, 404, { error: `cue not found: ${cueName}` })
        folder = target ? await resolveCueFolder(target, cue, usableFolder) : ''
        prompt = buildCuePrompt(cue, target || {})
      }

      const link = newSessionLink(folder, prompt, runtime)
      const allowKeystrokes = !KEYSTROKES_FORBIDDEN && (KEYSTROKES_ALLOWED || Boolean(clientKeystrokes))
      const openResult = await openNewSession(link, runtime, folder, prompt, allowKeystrokes)
      return send(res, 200, {
        ok: true,
        mode,
        url: link,
        folder,
        prompt,
        runtime,
        keystrokesUsed: openResult?.keystrokesUsed || false,
        keystrokeFailed: openResult?.keystrokeFailed || false,
        dryRun: DRY_OPEN,
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/costs') return send(res, 200, await costs(normalizeRange(url.searchParams.get('range')), url.searchParams.get('project') || '', normalizeProvider(url.searchParams.get('provider'))))
    if (req.method === 'GET' && url.pathname === '/api/version') return send(res, 200, { version: await appVersion(PUBLIC) })
    if (req.method === 'GET' && url.pathname === '/api/claims') return send(res, 200, { now: Date.now(), claims: await currentClaims(), resources: await currentResources() })
    if (req.method === 'GET' && url.pathname === '/api/resources') return send(res, 200, { now: Date.now(), resources: await currentResources() })
    if (req.method === 'GET' && url.pathname === '/api/notifications') {
      const notifications = await readNotifications(ZARVIS_HOME)
      syncNotificationMeta(notifications)
      return send(res, 200, { now: Date.now(), notifications, unreadCount: unreadCount(notifications) })
    }
    if (req.method === 'POST' && url.pathname === '/api/notifications/read') {
      const body = await readJson(req)
      const result = await markNotificationsRead(ZARVIS_HOME, { ids: body?.ids, all: Boolean(body?.all) })
      syncNotificationMeta(result.notifications)
      pushIfChanged()
      return send(res, 200, { ok: true, notifications: result.notifications, unreadCount: result.unreadCount })
    }
    if (req.method === 'POST' && url.pathname === '/api/notifications/clear') {
      const body = await readJson(req)
      const result = await clearNotifications(ZARVIS_HOME, { id: body?.id, all: Boolean(body?.all) })
      syncNotificationMeta(result.notifications)
      pushIfChanged()
      return send(res, 200, { ok: true, notifications: result.notifications, unreadCount: result.unreadCount })
    }
    // What each listed session was asked and last said, for the palette's content search. Fetched when the palette opens, not pushed live.
    if (req.method === 'GET' && url.pathname === '/api/prompts') {
      const out = {}
      const { records, deleted } = await scanDesktopRecords()
      const cutoff = Date.now() - 30 * 24 * 3600 * 1000
      const wanted = records.filter((r) => r.cliSessionId && !deleted.has(r.sessionId) && (Number(r.lastActivityAt) || Number(r.createdAt) || 0) > cutoff)
      await Promise.all(wanted.map(async (r) => {
        const t = await promptsOf(await transcriptFor(r.cliSessionId))
        if (t.prompt || t.reply) out[r.cliSessionId] = t
      }))
      return send(res, 200, out)
    }
    if (req.method === 'GET' && url.pathname === '/api/tree') {
      const tree = await treeOf(await latest())
      return send(res, 200, scanError ? { ...tree, scanError } : tree)
    }
    if (req.method === 'POST' && url.pathname === '/api/classify') {
      const { sessionId, role, parent } = await readSessionJson(req)
      await setRole(sessionId, role || NO_ROLE, parent || '') // empty = the `x` key: explicitly no role
      await refreshAll()
      return send(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/api/rename') {
      const { sessionId, name } = await readSessionJson(req)
      await setOverlay(sessionId, name)
      await tickAndLog()
      return send(res, 200, { ok: true })
    }
    if (req.method === 'POST' && ['/api/park', '/api/unpark', '/api/done'].includes(url.pathname)) {
      const body = await readSessionJson(req)
      if (url.pathname === '/api/park') await parkSession(body.sessionId, body)
      else if (url.pathname === '/api/unpark') await unparkSession(body.sessionId)
      else await setDone(body.sessionId, body.done !== false)
      await refreshAll()
      return send(res, 200, { ok: true })
    }
    // "I've seen it" on a Ready for review card (`ack: false` takes it back). The server decides what may be
    // acknowledged; `resultAt` is the result the client was showing, so one that finished since is never hidden.
    if (req.method === 'POST' && url.pathname === '/api/ack') {
      const { sessionId, ack, resultAt } = await readSessionJson(req)
      if (ack === false) await setAcked(sessionId, null)
      else {
        const row = (await refreshed()).rows.find((r) => r.sessionId === sessionId)
        if (!row) return send(res, 404, { error: 'not in queue' })
        if (!row.readyForReview && !row.acknowledged) return send(res, 409, { error: 'only a session ready for review can be acknowledged' })
        if (resultAt !== undefined && resultAt !== row.resultAt) return send(res, 409, { error: 'it has a newer result: look again' })
        await setAcked(sessionId, ackEntry(row))
      }
      await refreshAll()
      return send(res, 200, { ok: true })
    }
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
      const file = path.join(PUBLIC, rel)
      if (path.dirname(file) !== PUBLIC || !TYPES[path.extname(file)]) return send(res, 404, { error: 'not found' })
      return send(res, 200, await fsp.readFile(file), TYPES[path.extname(file)])
    }
    send(res, 404, { error: 'not found' })
  } catch (e) {
    send(res, e.status || (e.code === 'ENOENT' ? 404 : 500), { error: e.code === 'ENOENT' ? 'not found' : String(e.message) })
  }
})

await scmObserver.init().catch(() => {})
await tickAndLog()
refreshGitTelemetry().catch(() => {})
setInterval(tickAndLog, 1000).unref?.()
setInterval(() => refreshGitTelemetry().catch((e) => console.error('git telemetry failed:', e.message)), 20_000).unref?.()
setInterval(() => writeRoster().catch((e) => console.error('roster failed:', e.message)), 5000).unref?.()
setInterval(() => { for (const c of clients) c.write(': hb\n\n') }, 15000).unref?.()
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Zarvis: port ${PORT} is already in use. Is Zarvis already running? Set ZARVIS_PORT to use another.` : `Zarvis: ${e.message}`)
  process.exit(1)
})
server.listen(PORT, HOST, () => {
  PORT = server.address().port
  console.log(`Zarvis → http://${HOST}:${PORT}${DRY_OPEN ? '  (dry-open)' : ''}${KEYSTROKES_ALLOWED ? '  (keystrokes-enabled)' : ''}`)
  // Started only once the port is ours, so a second copy exits without having begun them.
  scmObserver.start()
  writeRoster().catch(() => {})
  if (process.env.ZARVIS_COSTS_WARM !== '0') usageScanner.refresh().catch(() => {}) // warm the cache so the first Costs view is quick
})
