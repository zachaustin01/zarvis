// The park CLI's logic: managers park, unpark or mark done their own finished workers (or themselves once
// every worker of their own is parked, done or archived), and workers may park or mark done themselves after
// user review. A parent that is not a manager (a worker, or an unclassified session) may park or mark done its
// own direct child workers once they are finished, e.g. Antigravity one-shot subagents (#42). Tracks Claude Code and Antigravity sessions in Zarvis's own store via lib/state.mjs, so the
// running server picks the change up on its next tick. Never writes to Claude's or Antigravity's files.
//
//   park <sessionId> --by <managerOrSelf> --reason "..." [--note "..."] [--wake YYYY-MM-DD] [--force] [--dry-run]
//   unpark <sessionId> --by <managerOrSelf> [--dry-run]
//   done <sessionId> --by <managerOrSelf> [--force] [--dry-run]
//   undone <sessionId> --by <managerOrSelf> [--dry-run]
//   done-children --by <managerId> [--force] [--dry-run]
//   list [--by <sessionId>]
import path from 'node:path'
import { SAFE_ID, readMarkers, BLOCKED_DIR, WORKING_DIR, ZARVIS_HOME } from './markers.mjs'
import { classify } from './roles.mjs'
import { cwdsOf, projectResolver } from './lookup.mjs'
import { readTags } from './project-tags.mjs'
import { readState, parkSession, unparkSession, setDone, cleanPark, STATE_FILE } from './state.mjs'
import { DEFAULT_MAX_AGE_MS, DEFAULT_WORKING_MAX_AGE_MS } from './queue.mjs'
import { scanDesktopRecords, scanAntigravitySessions } from './sessions.mjs'
import { readJsonStrict } from './store.mjs'
import { roleRegistry } from './registry.mjs'
import { readClaims, holderLive, shortPath, realDeps as claimRealDeps, STALE_MS } from './claims.mjs'
import { inspectWorkspace, formatGitSummary, isGitStatusEnabled } from './git-status.mjs'

const USAGE = 'usage: npm run park -- park|unpark|done|undone|done-children|list ... (park <id> --by <manager|self> --reason "..." [--note ".."] [--wake YYYY-MM-DD|pr] [--force] [--dry-run] | unpark <id> --by <manager|self> [--dry-run] | done <id> --by <manager|self> [--force] [--dry-run] | undone <id> --by <manager|self> [--dry-run] | done-children --by <manager> [--force] [--dry-run] | list [--by <id>])'

const refuse = (msg) => Object.assign(new Error(msg), { refusal: true })
const FLAGS = { '--by': 'by', '--reason': 'reason', '--note': 'note', '--wake': 'wake' }

export function parseArgs(argv) {
  const out = { cmd: argv[0], id: '', by: '', reason: '', note: '', wake: '', force: false, dryRun: false }
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (FLAGS[a]) {
      if (i + 1 >= rest.length) throw refuse(`${a} needs a value`)
      out[FLAGS[a]] = rest[++i]
    } else if (a === '--force') out.force = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a.startsWith('--')) throw refuse(`unknown option ${a}`)
    else if (!out.id) out.id = a
    else throw refuse(`unexpected argument ${a}`)
  }
  return out
}

/** The real world: desktop records, Antigravity sessions, the role registry, the hook markers. Tests pass their own. */
export async function liveDeps() {
  const [{ records }, sessions, state] = await Promise.all([scanDesktopRecords(), scanAntigravitySessions(), readState()])
  return { records, sessions, roles: await roleRegistry(state), projectTags: await readTags(ZARVIS_HOME), blocked: await readMarkers(BLOCKED_DIR), working: await readMarkers(WORKING_DIR) }
}

/** A node by CLI/Antigravity id or the app's `local_…` id. */
export function find(nodes, id) {
  if (!id) return undefined
  if (nodes.has(id)) return nodes.get(id)
  return [...nodes.values()].find((n) => n.desktopSessionId && n.desktopSessionId === id)
}

const label = (n) => `“${n.title}” (${n.sessionId})`

/**
 * A parent that is not a manager (an unclassified session, or a worker) and `target` is one of its own direct
 * child workers. Antigravity tags every plain `invoke_subagent` child as a worker of whoever spawned it, and a
 * one-shot child never runs again to park itself, so its parent is the only live session that can (#42).
 */
export function isParentRoute(by, target) {
  return (by.role === 'worker' || by.role === 'unclassified') && target.role === 'worker' && target.sessionId !== by.sessionId && target.managerId === by.sessionId
}

/**
 * Throws a refusal unless `target` is a worker of the manager `by`, `by` itself (manager or worker), or a direct
 * child worker of a non-manager parent `by` (`parent: true`; finished children only). Returns both nodes, `self` and `parent`.
 */
function authorize(nodes, id, byId) {
  if (!SAFE_ID.test(byId || '')) throw refuse('--by must be your own session id (see the roster)')
  if (!SAFE_ID.test(id || '')) throw refuse('bad session id')
  const by = find(nodes, byId)
  if (!by) throw refuse(`--by ${byId} is not a live session Zarvis knows`)
  const target = find(nodes, id)
  if (by.role !== 'manager' && by.role !== 'worker' && !(target && isParentRoute(by, target))) throw refuse(`--by ${label(by)} is a ${by.role}, not a manager or worker`)
  if (!target) throw refuse(`${id} is not a live session Zarvis knows`)
  if (target.role === 'interface') throw refuse(`${label(target)} is the interface session; it is never parked`)
  if (target.sessionId === by.sessionId) return { by, target, self: true, parent: false }
  if (isParentRoute(by, target)) return { by, target, self: false, parent: true }
  if (by.role === 'worker') throw refuse(`--by ${label(by)} is a worker; a worker may only act on itself or its own finished subagents, not ${label(target)}`)
  if (target.role === 'manager') throw refuse(`${label(target)} is another manager; a manager parks only its own workers and itself`)
  if (target.role !== 'worker' || target.managerId !== by.sessionId) throw refuse(`${label(target)} is not a worker of ${label(by)}`)
  return { by, target, self: false, parent: false }
}

/** A manager's workers that are still open: live (not archived) and neither parked nor done. */
export function openWorkers(nodes, managerId, state) {
  return [...nodes.values()].filter((n) => n.role === 'worker' && n.managerId === managerId && !state.parked?.[n.sessionId] && !state.done?.[n.sessionId])
}

/** 'blocked' | 'working' | '' from the hook markers, ignoring ones too old to trust (as the queue does). */
function activity(id, { blocked = [], working = [] }, now) {
  if (blocked.some((m) => m.sessionId === id && now - m.at <= DEFAULT_MAX_AGE_MS)) return 'blocked'
  if (working.some((m) => m.sessionId === id && m.state === 'working' && now - m.seen <= DEFAULT_WORKING_MAX_AGE_MS)) return 'working'
  return ''
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10)

/** Inspect live or recent (< STALE_MS) worktree claims held by `sessionId`. */
async function heldWorktrees(sessionId, { home, state, now, gitProbe, claimProbes }) {
  if (!isGitStatusEnabled(state)) return []
  const held = readClaims(home).filter(
    ({ claim }) => claim.holder.sessionId === sessionId && (holderLive(claim, now, claimProbes) || now - claim.holder.lastWrite <= STALE_MS),
  )
  if (!held.length) return []
  const out = []
  for (const { claim } of held) {
    const git = await gitProbe(claim.root, { force: true, state }).catch(() => null)
    if (git) out.push({ root: claim.root, git })
  }
  return out
}

/** Run one command. Returns the process exit code; prints one result line (or one refusal line). */
export async function runPark(argv, { deps, stateFile = STATE_FILE, home = path.dirname(stateFile), gitProbe = inspectWorkspace, claimProbes = claimRealDeps, now = Date.now(), log = console.log, err = console.error } = {}) {
  try {
    const a = parseArgs(argv)
    if (!['park', 'unpark', 'done', 'undone', 'done-children', 'list'].includes(a.cmd)) {
      throw Object.assign(refuse(`unknown command ${a.cmd || '(none)'}`), { usage: true })
    }
    const world = deps || (await liveDeps())
    const cwds = { ...cwdsOf(world.blocked), ...cwdsOf(world.working) }
    const nodes = classify({ records: world.records, sessions: world.sessions || [], roles: world.roles, cwds, projectOf: projectResolver(world.projectTags || {}) })
    await readJsonStrict(stateFile) // readState treats a corrupt file as empty, which would report "nothing parked"
    const state = await readState(stateFile)

    if (a.cmd === 'list') {
      if (a.id) throw refuse(`unexpected argument ${a.id}`)
      if (a.by && !SAFE_ID.test(a.by)) throw refuse('bad --by id')
      const byId = a.by ? find(nodes, a.by)?.sessionId || a.by : ''
      const rows = Object.entries(state.parked)
        .map(([id, p]) => ({ id, p, n: nodes.get(id) }))
        .filter(({ id, p, n }) => !byId || p.parkedBy === byId || n?.managerId === byId || id === byId)
        .sort((x, y) => y.p.parkedAt - x.p.parkedAt)
      // An id Zarvis no longer knows may still be on old entries; one that matches nothing is a mistake, not an empty list.
      if (a.by && !rows.length && !find(nodes, a.by)) throw refuse(`--by ${a.by} is not a live session Zarvis knows`)
      if (!rows.length) log('nothing parked')
      for (const { id, p, n } of rows) {
        const who = p.parkedBy ? `by ${nodes.get(p.parkedBy)?.title || p.parkedBy}` : 'by hand'
        const wake = p.wake ? (p.wake.type === 'pr' ? ' · wakes on PR/MR' : ` · wakes ${p.wake.value}`) : ''
        const note = p.handoffNote ? ` · note: ${p.handoffNote.split('\n')[0]}` : ''
        log(`${id}  ${n?.title || '(not live)'}  parked ${day(p.parkedAt)} ${who} — ${p.reason}${wake}${note}`)
      }
      return 0
    }

    if (a.cmd === 'done-children') {
      if (a.id) throw refuse(`unexpected argument ${a.id}`)
      if (!SAFE_ID.test(a.by || '')) throw refuse('--by must be your own session id (see the roster)')
      const by = find(nodes, a.by)
      if (!by) throw refuse(`--by ${a.by} is not a live session Zarvis knows`)
      // A non-manager parent (worker or unclassified) may mark its own finished subagents done too (#42).
      const parentRoute = by.role === 'worker' || by.role === 'unclassified'
      if (by.role !== 'manager' && !parentRoute) throw refuse(`--by ${label(by)} is a ${by.role}, not a manager`)
      const children = [...nodes.values()].filter((n) => n.role === 'worker' && n.managerId === by.sessionId && n.sessionId !== by.sessionId && !state.done?.[n.sessionId])
      if (!children.length) {
        log('no open workers to mark done')
        return 0
      }
      const busyChildren = children.map((c) => ({ c, busy: activity(c.sessionId, world, now) })).filter((x) => x.busy)
      if (busyChildren.length && (parentRoute || !a.force)) {
        const more = parentRoute ? `; ${label(by)} is not a manager, so it may only act on finished subagents` : ' (or pass --force)'
        throw refuse(`${label(by)} still has ${busyChildren.length} busy worker${busyChildren.length > 1 ? 's' : ''} (${busyChildren.map(({ c, busy }) => `${label(c)} is ${busy}`).join(', ')}); mark them done when idle${more}`)
      }
      if (!a.force) {
        const dirty = []
        for (const c of children) {
          for (const w of await heldWorktrees(c.sessionId, { home, state, now, gitProbe, claimProbes })) {
            if (w.git.dirty) dirty.push({ c, ...w })
          }
        }
        if (dirty.length) {
          throw refuse(`${label(by)} has ${dirty.length} worker${dirty.length > 1 ? 's' : ''} with dirty worktrees (${dirty.map(({ c, root, git }) => `${label(c)} at ${shortPath(root)}: ${formatGitSummary(git)}`).join(', ')}); commit, stash, or pass --force`)
        }
      }
      if (!a.dryRun) {
        for (const c of children) await setDone(c.sessionId, true, stateFile)
      }
      log(`${a.dryRun ? 'would mark' : 'marked'} ${children.length} worker${children.length > 1 ? 's' : ''} done (${children.map(label).join(', ')})`)
      return 0
    }

    const { by, target, self, parent } = authorize(nodes, a.id, a.by)
    // A non-manager parent acts on finished subagents only: --force does not override a busy child.
    const busyNote = (verb) => parent ? `; ${label(by)} is not a manager, so it may only ${verb} finished subagents` : ' (or pass --force)'
    if (a.cmd === 'unpark') {
      if (!state.parked[target.sessionId]) {
        log(`${label(target)} is not parked`)
        return 0
      }
      if (!a.dryRun) await unparkSession(target.sessionId, stateFile)
      log(`${a.dryRun ? 'would unpark' : 'unparked'} ${label(target)}`)
      return 0
    }

    if (a.cmd === 'undone') {
      if (!state.done[target.sessionId]) {
        log(`${label(target)} is not marked done`)
        return 0
      }
      if (!a.dryRun) await setDone(target.sessionId, false, stateFile)
      log(`${a.dryRun ? 'would unmark done' : 'unmarked done'} ${label(target)}`)
      return 0
    }

    if (a.cmd === 'done') {
      if (self && target.role === 'manager') {
        const open = openWorkers(nodes, target.sessionId, state)
        if (open.length && !a.force) throw refuse(`${label(target)} still has ${open.length} open worker${open.length > 1 ? 's' : ''} (${open.map(label).join(', ')}); park or finish them first (or pass --force)`)
      }
      const busy = self ? '' : activity(target.sessionId, world, now)
      if (busy && (parent || !a.force)) throw refuse(`${label(target)} is ${busy}; mark it done when it is idle${busyNote('mark done')}`)
      if (!a.force) {
        const dirty = (await heldWorktrees(target.sessionId, { home, state, now, gitProbe, claimProbes })).filter((w) => w.git.dirty)
        if (dirty.length) {
          const w = dirty[0]
          throw refuse(`${label(target)} holds dirty worktree ${shortPath(w.root)} (${formatGitSummary(w.git)}); commit, stash, or pass --force`)
        }
      }
      if (!a.dryRun) await setDone(target.sessionId, true, stateFile)
      log(`${a.dryRun ? 'would mark done' : 'marked done'} ${label(target)}`)
      return 0
    }

    if (!a.reason.trim()) throw refuse('--reason is required')
    if (self) {
      if (target.role === 'manager') {
        // A manager parks itself only once nothing of its own is still open: its workers report to it.
        const open = openWorkers(nodes, target.sessionId, state)
        if (open.length && !a.force) throw refuse(`${label(target)} still has ${open.length} open worker${open.length > 1 ? 's' : ''} (${open.map(label).join(', ')}); park or finish them first (or pass --force)`)
      }
      if (!a.note.trim()) throw refuse('--note is required when parking yourself (branches or PRs, what was verified, what to do on reopening)')
    }
    // Parking yourself always happens mid-turn, so your own working marker is not a reason to refuse.
    const busy = self ? '' : activity(target.sessionId, world, now)
    if (busy && (parent || !a.force)) throw refuse(`${label(target)} is ${busy}; park it when it is idle${busyNote('park')}`)
    const again = Boolean(state.parked[target.sessionId])
    const wake = !a.wake ? null : a.wake === 'pr' ? { type: 'pr' } : { type: 'date', value: a.wake }
    const fields = { reason: a.reason, wake, handoffNote: a.note, parkedBy: by.sessionId }
    cleanPark(fields, now) // same validation as the real write, so a dry run refuses what a real run would
    if (a.dryRun) {
      log(`would ${again ? 're-park' : 'park'} ${label(target)}: ${a.reason}`)
      return 0
    }
    await parkSession(target.sessionId, fields, stateFile, now)
    log(`${again ? 're-parked' : 'parked'} ${label(target)}: ${a.reason}`)
    for (const w of await heldWorktrees(target.sessionId, { home, state, now, gitProbe, claimProbes })) {
      if (w.git.dirty || w.git.ahead > 0) err(`park: warning: ${label(target)} holds ${shortPath(w.root)} (${formatGitSummary(w.git)})`)
    }
    return 0
  } catch (e) {
    err(`park: ${e.message}`)
    if (e.usage) err(USAGE)
    return e.refusal || e.status === 400 ? 1 : 2
  }
}
