// Turn blocked markers + the app's session records into the ordered attention queue.
//
// Working and idle sessions (hook-tracked, same resolution) follow the blocked ones, never twice.
//
// Leaf-only rule: the queue is built from markers, and a marker exists only for the session
// that is itself sitting at a permission prompt. A parent waiting on a blocked child has no
// marker, so it never appears (no rollup at MVP).
import fs from 'node:fs'
import path from 'node:path'
import { PINNED_ROLES } from './roles.mjs'
import { liveTasks } from './tasks.mjs'
import { DESKTOP_ID, UUID, findTranscript, transcriptMeta, gitBranchOf, findAntigravityTitle } from './sessions.mjs'

export const DEFAULT_MAX_AGE_MS = 12 * 60 * 60 * 1000
// A working session refreshes its marker on every tool call; one quiet this long was most likely
// interrupted (Esc fires no Stop hook), so it drops out.
export const DEFAULT_WORKING_MAX_AGE_MS = 30 * 60 * 1000
const WORKTREE = /[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/
const SIBLING_WORKTREE = /^(.*[\\/])?([^\\/]+)-worktrees[\\/]([^\\/]+)(?:[\\/].*)?$/
const AGY_WORKTREE = /[\\/]\.gemini[\\/]antigravity[\\/]worktrees[\\/]([^\\/]+)[\\/]([^\\/]+)(?:[\\/].*)?$/
const GIT_WORKTREE_DIR = /^(.*)[\\/]\.git[\\/]worktrees[\\/]([^\\/]+)[\\/]?$/
const TICKET = /\b[A-Z][A-Z0-9]+-\d+\b/

/** The ticket id (ABC-123) a branch or worktree name carries, or ''. */
export const initiativeOf = (branch, worktree) => TICKET.exec(branch || '')?.[0] || TICKET.exec(worktree || '')?.[0] || ''

const isArchived = (r) => r.isArchived === true || r.isArchived === 'True'

function linkedWorktreeOf(cwd) {
  if (!cwd || typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null
  let p = path.resolve(cwd)
  for (;;) {
    try {
      const dotGit = path.join(p, '.git')
      if (fs.statSync(dotGit).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
        if (m) {
          const gitDir = path.resolve(p, m[1].trim())
          const wt = GIT_WORKTREE_DIR.exec(gitDir)
          if (wt && wt[1]) return { root: wt[1], worktree: wt[2] }
        }
      }
      return null
    } catch {
      /* no .git at p: walk up */
    }
    const up = path.dirname(p)
    if (up === p) return null
    p = up
  }
}

/** Extract { coordinatorId, worktree } from an Antigravity swarm/shared worktree path, or null. */
export function agyWorktreeOf(cwd) {
  const m = typeof cwd === 'string' ? AGY_WORKTREE.exec(cwd) : null
  return m ? { coordinatorId: m[1], worktree: m[2] } : null
}

/**
 * Split a git worktree path (linked `.git` file -> `<repo>/.git/worktrees/<name>`,
 * `/repo/.claude/worktrees/<name>`, `<parent>/<repo>-worktrees/<name>`, or deleted
 * `~/.gemini/antigravity/worktrees/<id>/<name>`) into repo root and worktree name.
 */
export function splitWorktree(cwd) {
  if (!cwd || typeof cwd !== 'string') return { root: '', worktree: '' }
  const linked = linkedWorktreeOf(cwd)
  if (linked) return linked
  const m = WORKTREE.exec(cwd)
  if (m) return { root: cwd.slice(0, m.index), worktree: m[1] }
  const sib = SIBLING_WORKTREE.exec(cwd)
  if (sib) return { root: `${(sib[1] || '').replace(/([\\/])[\\/]+$/, '$1')}${sib[2]}`, worktree: sib[3] }
  const agy = agyWorktreeOf(cwd)
  if (agy) return { root: '', worktree: agy.worktree }
  return { root: cwd, worktree: '' }
}

// The app parks a session that starts with no folder in <app data>/scratch-workspaces/<id>.
const SCRATCH = /(?:^|[\\/])scratch-workspaces(?:[\\/]|$)/

/** Whether a path is (or is inside) one of the app's throwaway scratch workspaces. */
export const isScratch = (p) => SCRATCH.test(p || '')

/**
 * The project folder for a session: the repo it was opened from (`originCwd`, which a worktree
 * session keeps pointing at the repo) unless that is a scratch workspace the session has since left,
 * else the repo root of its current cwd.
 */
export function projectPathOf(cwd, originCwd = '') {
  return (originCwd && !isScratch(originCwd) ? originCwd : splitWorktree(cwd).root) || cwd || ''
}

const baseName = (p) => (p.includes('\\') && !p.includes('/') ? path.win32.basename(p) : path.basename(p))

/**
 * Derived project bucket name for a session: `'scratch'` when its project path is a scratch
 * workspace, else the folder basename (or `''` when empty).
 */
export function projectNameOf(cwd, originCwd = '') {
  const p = projectPathOf(cwd, originCwd)
  if (!p) return ''
  return isScratch(p) ? 'scratch' : baseName(p) || ''
}

/** The claude:// deep link that navigates the desktop app to a session it already has. */
export function deepLinkFor(desktopSessionId) {
  return DESKTOP_ID.test(desktopSessionId || '') ? `claude://claude.ai/epitaxy/${desktopSessionId}` : ''
}

/**
 * Deep link that opens a brand new session in Claude Code or Antigravity.
 * With a folder the session starts in it; without one the app opens a new session and lets you pick.
 * `prompt` goes in as `q` query parameter.
 */
export function newSessionLink(folder, prompt = '', runtime = 'claude') {
  if (runtime === 'antigravity') {
    const q = new URLSearchParams({ ...(folder ? { path: folder } : {}), ...(prompt ? { q: prompt } : {}) })
    return q.size ? `antigravity://new?${q}` : 'antigravity://new'
  }
  const q = new URLSearchParams({ ...(folder ? { folder } : {}), ...(prompt ? { q: prompt } : {}) })
  return q.size ? `claude://code/new?${q}` : 'claude://code/new'
}

/** Pick the best desktop record for a CLI session id (twins: prefer titled, non-archived). */
export function pickRecord(records, sessionId) {
  const matches = records.filter((r) => r.cliSessionId === sessionId)
  matches.sort((a, b) => Number(Boolean(b.title)) - Number(Boolean(a.title)) || Number(isArchived(a)) - Number(isArchived(b)))
  return matches[0] || null
}

/** Running background tasks for a row: { count, items: every live task as { kind, label, startedAt } }. */
export function taskSummary(list, now = Date.now()) {
  const live = liveTasks(Array.isArray(list) ? list : [], now)
  return { count: live.length, items: live.map((t) => ({ kind: t.kind, label: t.label, startedAt: t.startedAt })) }
}

const realDeps = { findTranscript, transcriptMeta, gitBranchOf, findAntigravityTitle }

/**
 * @returns rows ordered blocked (longest wait first), working (longest running first), then idle
 * (most recently finished first). Each row:
 *   { sessionId, desktopSessionId, link, folder, project, initiative, branch, worktree, title,
 *     overlay, name, prompt, tool, command, since, waitMs, state }
 */
export async function buildQueue({ markers, working = [], tasks = {}, records, deleted = new Set(), overlays = {}, now = Date.now(), maxAgeMs = DEFAULT_MAX_AGE_MS, workingMaxAgeMs = DEFAULT_WORKING_MAX_AGE_MS, idleMaxAgeMs = maxAgeMs, deps = realDeps }) {
  const rows = []
  const blockedIds = new Set(markers.map((m) => m.sessionId))
  const tagged = [
    ...markers.map((m) => ({ m, state: 'blocked' })),
    ...working.filter((m) => !blockedIds.has(m.sessionId)).map((m) => ({ m, state: m.state })),
  ]
  for (const { m, state } of tagged) {
    // Stale: the clearing hooks never ran. An idle marker may live longer (`idleMaxAgeMs`): past `maxAgeMs` its row is
    // marked `aged`, and the caller decides who keeps it (lib/review.mjs keepsAgedIdle: finished workers).
    const age = now - (state === 'working' ? m.seen : m.at)
    if (age > (state === 'working' ? workingMaxAgeMs : state === 'idle' ? Math.max(maxAgeMs, idleMaxAgeMs) : maxAgeMs)) continue
    const aged = state === 'idle' && age > maxAgeMs
    if (deleted.has(m.sessionId)) continue
    const rec = pickRecord(records, m.sessionId)
    if (rec && isArchived(rec)) continue

    let tr = null
    if (!rec || !rec.title || !rec.branch) {
      tr = UUID.test(m.sessionId) ? await deps.findTranscript(m.sessionId, undefined, m.transcriptPath) : null
    }
    if (!rec && !tr) continue // no record and no transcript: the session no longer exists

    const meta = tr ? await deps.transcriptMeta(tr.file, m.sessionId) : { cwd: '', gitBranch: '', title: '', spawnedFrom: '' }
    // The hook marker's cwd is refreshed on every tool call; the record's is set once, so a session
    // that moved out of its scratch workspace only shows the move in the marker.
    const cwd = m.cwd || rec?.cwd || meta.cwd || ''
    const { worktree: wtFromPath } = splitWorktree(cwd)
    const projectPath = projectPathOf(cwd, rec?.originCwd)
    const worktree = rec?.worktreeName || wtFromPath
    const branch = rec?.branch || meta.gitBranch || (cwd ? await deps.gitBranchOf(cwd) : '')
    const isAgy = m.runtime === 'antigravity' || (!rec && Boolean(m.transcriptPath?.includes('antigravity') || tr?.file?.includes('antigravity')))
    const agyTitle = isAgy && deps.findAntigravityTitle ? await deps.findAntigravityTitle(m.sessionId, tr?.file || m.transcriptPath) : ''
    const title = rec?.title || agyTitle || meta.title || 'Untitled session'
    const desktopSessionId = rec?.sessionId || ''
    const overlay = overlays[m.sessionId]?.name || ''
    const ticket = initiativeOf(branch, worktree)
    const link = deepLinkFor(desktopSessionId) || (isAgy ? `antigravity://conversation/${m.sessionId}` : '')

    // A turn that ended with background work still in flight (a shell, a monitor, a subagent) is still
    // running a task: show it as working, from the oldest live task, not as idle.
    const taskInfo = taskSummary(tasks[m.sessionId], now)
    const busy = state === 'idle' && taskInfo.count > 0
    const since = busy ? Math.min(m.at, ...taskInfo.items.map((t) => t.startedAt).filter((t) => t > 0)) : m.at

    rows.push({
      sessionId: m.sessionId,
      desktopSessionId,
      runtime: isAgy ? 'antigravity' : 'claude',
      spawnedFrom: meta.spawnedFrom || '',
      link,
      // The repo itself, not the session's worktree: where a new session for it should start.
      cwd,
      folder: projectPath,
      project: (isScratch(projectPath) ? 'scratch' : baseName(projectPath)) || 'unknown',
      initiative: ticket,
      branch,
      worktree,
      title,
      overlay,
      name: overlay || title,
      prompt: m.message,
      tool: m.tool,
      command: m.command,
      transcript: m.transcriptPath || '', // server-side only: allRows turns it into `ctx` and drops it
      state: busy ? 'working' : state,
      ...(busy ? { workingVia: 'tasks' } : {}),
      tasks: taskInfo,
      // What the finished turn said (lib/review.mjs picks the card summary), and when the user last prompted it.
      ...(state === 'idle' && (m.recap || m.lastText) ? { recap: m.recap || '', lastText: m.lastText || '' } : {}),
      ...(m.promptAt ? { promptAt: m.promptAt } : {}),
      ...(aged ? { aged: true } : {}),
      ...(m.ended && state === 'idle' ? { ended: true } : {}),
      // Which finished result this is, for acknowledge (lib/review.mjs). Markers without a stamp use their own time.
      ...(state === 'idle' ? { resultAt: m.resultAt || m.at, ...(m.noResult ? { noResult: true } : {}) } : {}),
      kind: state === 'blocked' ? m.kind || 'permission' : '',
      since,
      waitMs: Math.max(0, now - since),
    })
  }
  const rank = { blocked: 0, working: 1, idle: 2 }
  // Idle sessions list the most recently finished first; the others longest-waiting first.
  rows.sort((a, b) => rank[a.state] - rank[b.state] || (a.state === 'idle' ? b.since - a.since : a.since - b.since) || a.sessionId.localeCompare(b.sessionId))
  return rows
}

/**
 * Annotate queue rows with their role and roll blocked workers up into their manager: a manager
 * with a blocked worker is `waiting_on_child` (listed after the blocked rows, linking to the child),
 * never a second "needs you" for the same prompt. `nodes` is the result of roles.classify().
 */
export function applyRoles(rows, nodes) {
  const blockedUnder = new Map()
  for (const r of rows) {
    const mgr = nodes.get(r.sessionId)?.managerId
    if (r.state === 'blocked' && mgr) blockedUnder.set(mgr, [...(blockedUnder.get(mgr) || []), r])
  }
  const out = rows.map((r) => {
    const n = nodes.get(r.sessionId)
    const kids = blockedUnder.get(r.sessionId) || []
    const row = { ...r, role: n?.role || 'unclassified', suggested: n?.suggested || '', warnings: n?.warnings || [] }
    // The worker's manager, so the queue can say who a worker reports to and keep siblings together.
    const mgr = n?.managerId ? nodes.get(n.managerId) : null
    if (mgr) Object.assign(row, { managerId: n.managerId, managerName: rows.find((x) => x.sessionId === n.managerId)?.name || mgr.title || '' })
    if (kids.length && r.state !== 'blocked') {
      Object.assign(row, { state: 'waiting_on_child', blockedChildren: kids.map((k) => ({ sessionId: k.sessionId, name: k.name })), prompt: `${kids.length} worker${kids.length > 1 ? 's' : ''} blocked` })
    }
    return row
  })
  const rank = { blocked: 0, waiting_on_child: 1, working: 2, idle: 3 }
  return out.sort((a, b) => rank[a.state] - rank[b.state] || out.indexOf(a) - out.indexOf(b))
}

/**
 * A manager whose own turn is over (idle, or no signal because the app shut its process down) while at
 * least one of its workers is working is still running its task through them: it shows as working
 * (`workingVia: 'workers'`), timed from the longest-running worker. A blocked worker still wins
 * (waiting_on_child, from applyRoles), and so does the manager's own working or blocked state. Run on the
 * combined applyRoles + pinnedRows rows: a worker row carries `managerId`.
 */
export function rollUpWorking(rows) {
  const busyUnder = new Map()
  for (const r of rows) if (r.state === 'working' && r.managerId) busyUnder.set(r.managerId, [...(busyUnder.get(r.managerId) || []), r])
  return rows.map((r) => {
    const kids = busyUnder.get(r.sessionId)
    if (r.role !== 'manager' || !kids || (r.state !== 'idle' && r.state !== 'unknown')) return r
    const since = Math.min(...kids.map((k) => k.since).filter((t) => Number.isFinite(t) && t > 0))
    return {
      ...r,
      state: 'working',
      ownState: r.state, // its own hook signal, so "running" stays honest (lookup.runningOf)
      workingVia: 'workers',
      workingChildren: kids.map((k) => ({ sessionId: k.sessionId, name: k.name })),
      prompt: `${kids.length} worker${kids.length > 1 ? 's' : ''} working`,
      since: Number.isFinite(since) ? since : r.since,
    }
  })
}

/**
 * Rows for pinned-role sessions (PINNED_ROLES: interface and manager) that have no hook signal. The app
 * shuts an idle session's process down, which clears its markers, and these must not vanish from the
 * queue for that: they stay, with state `unknown` ("no signal", never a guessed idle) until a live
 * marker takes over. Archived sessions are not classified at all, so they never get here; parked and
 * done ones are dropped by the usual lifecycle filters because the row is annotated like any other.
 * Workers are deliberately not pinned. `nodes` is classify()'s result, `rows` the real rows (a session
 * that has one is left alone, and a live manager still rolls up its workers' blocked state in applyRoles).
 */
export function pinnedRows(nodes, records, rows, { overlays = {}, now = Date.now() } = {}) {
  const have = new Set(rows.map((r) => r.sessionId))
  const out = []
  for (const n of nodes.values()) {
    if (!PINNED_ROLES.includes(n.role) || have.has(n.sessionId)) continue
    const rec = pickRecord(records, n.sessionId)
    if (!rec) {
      if (n.runtime !== 'antigravity') continue
    } else if (isArchived(rec)) {
      continue
    }
    const isAgy = n.runtime === 'antigravity'
    const cwd = n.cwd || rec?.cwd || ''
    const { worktree: wtFromPath } = splitWorktree(cwd)
    const projectPath = projectPathOf(cwd, rec?.originCwd)
    const worktree = rec?.worktreeName || wtFromPath
    const branch = rec?.branch || ''
    const since = Number(rec?.lastActivityAt) || Number(rec?.createdAt) || now
    const title = rec?.title || n.title || 'Untitled session'
    const overlay = overlays[n.sessionId]?.name || ''
    out.push({
      sessionId: n.sessionId,
      desktopSessionId: rec?.sessionId || '',
      runtime: isAgy ? 'antigravity' : 'claude',
      link: isAgy ? `antigravity://conversation/${n.sessionId}` : deepLinkFor(rec?.sessionId),
      cwd,
      folder: projectPath,
      project: (isScratch(projectPath) ? 'scratch' : baseName(projectPath)) || 'unknown',
      initiative: initiativeOf(branch, worktree),
      branch,
      worktree,
      title,
      overlay,
      name: overlay || title,
      prompt: 'No signal — no hook has reported from this session (it may be idle or closed)',
      tool: '',
      command: '',
      state: 'unknown',
      kind: '',
      since,
      waitMs: Math.max(0, now - since),
      role: n.role,
      suggested: '',
      warnings: n.warnings || [],
    })
  }
  return out
}
