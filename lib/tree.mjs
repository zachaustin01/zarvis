// What the server builds from one read of the sources (a `world`): the rows behind the queue, the role tree, and
// the facts a handoff needs. The server reads; nothing here writes.
//
// A world is { markers, working, records, deleted, state, tasks, roles, tags, links, reports, scmCache }.
import { classify, childrenOf, foldScheduledRuns } from './roles.mjs'
import { annotateReview } from './review.mjs'
import { visibleInterfaces } from './roster.mjs'
import { gitBranchOf, findTranscript } from './sessions.mjs'
import { deepLinkFor, splitWorktree, projectPathOf, projectNameOf, initiativeOf, pickRecord } from './queue.mjs'
import { collectRows, cwdsOf, enrichAgyMeta, nameFn, agyParentProject, projectResolver } from './lookup.mjs'
import { contextOf, contextWindow, workerWarnTokens, applyWorkerWarn } from './context.mjs'
import { loadPricing } from './pricing.mjs'
import { turnOf, wakeOf } from './wake.mjs'
import { prSummariesForLinks } from './scm.mjs'
import { lifecycleOf, archivedParked, isWakeReady } from './lifecycle.mjs'
import { resolveProject } from './project-tags.mjs'
import { gitFor, liveBranch } from './git-status.mjs'

const transcriptFiles = new Map() // CLI session id -> transcript path, for rows with no hook-reported path
const transcriptMisses = new Map() // CLI session id -> when no transcript was found; looked for again after MISS_MS
const MISS_MS = 30_000
export async function transcriptFor(sessionId) {
  if (transcriptFiles.has(sessionId)) return transcriptFiles.get(sessionId)
  if (Date.now() - (transcriptMisses.get(sessionId) || 0) < MISS_MS) return ''
  const file = (await findTranscript(sessionId))?.file || ''
  const known = file ? transcriptFiles : transcriptMisses
  if (known.size > 2000) known.clear()
  known.set(sessionId, file || Date.now()) // a miss is kept only briefly: the file may appear later
  return file
}

/** Every hook-signalled session with its lifecycle facts; parked and done ones included. */
export async function buildRows(world, { home, maxAgeMs, workingMaxAgeMs }) {
  const { markers, working, tasks, records, deleted, state, roles, tags, links, reports, scmCache } = world
  const { rows } = await collectRows({ markers, working, tasks, records, deleted, state, roles, projectTags: tags, maxAgeMs, workingMaxAgeMs })
  // Approximate context use per row, from the transcript tail (cached by mtime and size). Server-side only:
  // the file path never reaches the browser, and a session with no usage yet gets no `ctx` at all.
  const win = contextWindow()
  const workerWarn = workerWarnTokens(home)
  const now = Date.now()
  const { prices } = await loadPricing(home)
  // Ready for review is decided here, once (lib/review.mjs): the queue, roster.md, the roster CLI and notifications read it.
  const out = await Promise.all(
    rows.map(async ({ transcript, ...r }) => {
      const file = transcript || (await transcriptFor(r.sessionId))
      const rawCtx = await contextOf(file, win)
      const wake = await wakeOf(file, { turn: turnOf(r), runtime: r.runtime, now, prices })
      const ctx = r.role === 'worker' ? applyWorkerWarn(rawCtx, workerWarn) : rawCtx
      const git = r.role !== 'manager' ? gitFor(r.cwd, state) : null
      const pr = prSummariesForLinks(links[r.sessionId] || [], scmCache)
      const wakeReady = r.wakeReady || isWakeReady(r.parked, now, pr)
      const branch = liveBranch(git) || r.branch
      return { ...r, branch, ...(ctx ? { ctx } : {}), wake, links: links[r.sessionId] || [], pr, wakeReady, report: reports[r.sessionId] || null, ...(git ? { git } : {}) }
    }),
  )
  return annotateReview(out, { roles, acked: state.acked })
}

/** classify() over the records and the rows: the role tree's nodes, and the cwd resolved for each session. */
function nodesOf({ markers, working, records, roles, tags }, rows) {
  const cwds = { ...cwdsOf(markers), ...cwdsOf(working), ...cwdsOf(rows) }
  const agyMeta = enrichAgyMeta({ records, roles, sessions: rows, cwds })
  return { nodes: classify({ records, roles, cwds, sessions: rows, agyMeta, projectOf: projectResolver(tags) }), cwds }
}

const RECENT_MS = 7 * 24 * 3600 * 1000
const STATE_RANK = { blocked: 0, waiting_on_child: 1, working: 2, idle: 3 }

/** The role tree: the interface pinned, managers with their workers, then everything unclassified. */
export async function buildTree(world, rows, { home } = {}) {
  const { records, state, roles, links, reports, tags, scmCache } = world
  const { nodes } = nodesOf(world, rows)
  const rowOf = new Map(rows.map((r) => [r.sessionId, r]))
  const projectOf = (n, derived) => {
    const { project, source } = resolveProject(n.sessionId, { managerId: n.managerId, derived, tags })
    return { project, projectSource: source }
  }
  const kids = childrenOf(nodes)
  const now = Date.now()
  const recent = new Map(records.map((r) => [r.cliSessionId, Number(r.lastActivityAt) || Number(r.createdAt) || (r.sessionId ? now : 0)]))
  // Branch for every session, not just ones with a hook signal: the record's, else the checkout's HEAD.
  const recOf = new Map(records.map((r) => [r.cliSessionId, r]))
  const branchOf = new Map(
    await Promise.all([...nodes.values()].map(async (n) => [n.sessionId, recOf.get(n.sessionId)?.branch || (n.cwd ? await gitBranchOf(n.cwd) : '')])),
  )
  // What a live node and an archived parked one have in common.
  const shared = (n) => {
    const pr = prSummariesForLinks(links[n.sessionId] || [], scmCache)
    const overlay = state.overlays[n.sessionId]?.name || ''
    return {
      overlay,
      name: overlay || n.title,
      links: links[n.sessionId] || [],
      pr,
      report: reports[n.sessionId] || null,
      ...lifecycleOf(state, n.sessionId, now, nameFn(nodes, state), pr),
    }
  }
  // Context size and wake verdict for sessions with no hook signal: the ones a user comes back to days later.
  const win = contextWindow()
  const { prices } = await loadPricing(home)
  const quiet = new Map(
    await Promise.all(
      [...nodes.values()]
        .filter((n) => !rowOf.has(n.sessionId) && !state.done?.[n.sessionId])
        .map(async (n) => {
          const file = await transcriptFor(n.sessionId)
          return [n.sessionId, { ctx: await contextOf(file, win), wake: await wakeOf(file, { runtime: n.runtime, now, prices }) }]
        }),
    ),
  )
  const linkOf = (n) => (n.runtime === 'antigravity' ? `antigravity://conversation/${n.sessionId}` : deepLinkFor(n.desktopSessionId))
  const view = (n) => {
    const row = rowOf.get(n.sessionId)
    const worktree = row?.worktree || recOf.get(n.sessionId)?.worktreeName || splitWorktree(n.cwd).worktree
    const git = n.role !== 'manager' ? (row?.git ?? gitFor(n.cwd, state)) : null
    const branch = liveBranch(git) || row?.branch || branchOf.get(n.sessionId) || ''
    return {
      sessionId: n.sessionId,
      desktopSessionId: n.desktopSessionId,
      branch,
      worktree,
      initiative: row?.initiative ?? initiativeOf(branch, worktree),
      runtime: row?.runtime ?? n.runtime ?? (recOf.has(n.sessionId) ? 'claude' : (String(n.cwd || '').includes('antigravity') ? 'antigravity' : 'claude')),
      link: row?.link ?? linkOf(n),
      title: n.title,
      role: n.role,
      suggested: n.suggested,
      warnings: n.warnings,
      state: row?.state ?? 'unknown', // no hook signal: never guess
      lastActivityAt: row?.since || recent.get(n.sessionId) || 0, // the app's last-activity time; shown on "no signal" rows and used to sort
      kind: row?.kind ?? '',
      ctx: row?.ctx ?? quiet.get(n.sessionId)?.ctx ?? null,
      wake: row?.wake ?? quiet.get(n.sessionId)?.wake ?? null,
      readyForReview: Boolean(row?.readyForReview),
      reviewSummary: row?.reviewSummary || '',
      acknowledged: Boolean(row?.acknowledged),
      resultAt: row?.resultAt || 0,
      tasks: row?.tasks ?? { count: 0, items: [] },
      blockedChildren: row?.blockedChildren ?? [],
      task: n.task || '',
      runAt: n.runAt || 0,
      ...(git ? { git } : {}),
      ...projectOf(n, row?.folderProject || agyParentProject({ sessionId: n.sessionId, cwd: n.cwd }, nodes, rowOf) || projectNameOf(n.cwd, recOf.get(n.sessionId)?.originCwd)),
      ...shared(n),
    }
  }
  const byState = (a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0) || a.name.localeCompare(b.name)
  const all = [...nodes.values()]
  const managers = all
    .filter((n) => n.role === 'manager')
    .map((n) => ({ ...view(n), children: foldScheduledRuns((kids.get(n.sessionId) || []).map(view).sort(byState)) }))
    .sort(byState)
  // Anything with a hook signal, plus recent activity, so old sessions don't swamp the bucket.
  const unclassified = foldScheduledRuns(
    all
      .filter((n) => n.role === 'unclassified' && (rowOf.has(n.sessionId) || now - (recent.get(n.sessionId) || 0) < RECENT_MS))
      .map(view)
      .sort(byState),
  )
  const orphans = foldScheduledRuns(all.filter((n) => n.role === 'worker' && !kids.get(n.managerId)?.includes(n)).map(view).sort(byState))
  // Parked sessions whose app record is archived: shown only in the Parked view (and the roster), never in the tree or queue.
  const archived = archivedParked(records, state, roles).map((n) => {
    const worktree = splitWorktree(n.cwd).worktree
    return {
      ...n,
      worktree,
      initiative: initiativeOf(n.branch, worktree),
      runtime: n.runtime || 'claude',
      link: linkOf(n),
      suggested: '',
      warnings: [],
      state: 'unknown',
      kind: '',
      blockedChildren: [],
      ...projectOf(n, projectNameOf(n.cwd, n.originCwd)),
      ...shared(n),
    }
  })
  const interfaces = visibleInterfaces(all.filter((n) => n.role === 'interface').map(view))
  if (interfaces.length <= 1) {
    for (const i of interfaces) i.warnings = i.warnings.filter((w) => w !== 'more than one interface session')
  }
  return { interface: interfaces, managers, orphans, unclassified, archived }
}

/** A tree node by CLI session id, for sessions that have no queue row. */
export function findInTree(t, sessionId) {
  const flat = [...t.interface, ...t.managers.flatMap((m) => [m, ...m.children]), ...t.orphans, ...t.unclassified, ...t.archived]
  // Earlier runs of a scheduled task are folded into its newest run's card, not listed on their own.
  return flat.find((n) => n.sessionId === sessionId) || flat.flatMap((n) => n.earlierRuns || []).find((n) => n.sessionId === sessionId)
}

/** Full server-side metadata for a session id (for handoff, review or cue launch), or null. */
export async function handoffTarget(world, rows, sessionId) {
  const { records, state, roles, links, tags, reports = {} } = world
  const { nodes } = nodesOf(world, rows)
  const row = rows.find((r) => r.sessionId === sessionId)
  const node = nodes.get(sessionId)
  const archived = archivedParked(records, state, roles).find((n) => n.sessionId === sessionId)
  if (!row && !node && !archived) return null

  const rec = pickRecord(records, sessionId)
  const cwd = row?.cwd || node?.cwd || archived?.cwd || ''
  const originCwd = rec?.originCwd || archived?.originCwd || ''
  const folder = row?.folder || projectPathOf(cwd, originCwd)
  const branch = row?.branch || rec?.branch || archived?.branch || (cwd ? await gitBranchOf(cwd) : '')
  const worktree = row?.worktree || rec?.worktreeName || splitWorktree(cwd).worktree
  const role = row?.role || node?.role || archived?.role || ''
  const managerId = node?.managerId || ''
  const derivedProject = row?.folderProject || projectNameOf(cwd, originCwd)
  const { project } = resolveProject(sessionId, { managerId, derived: derivedProject, tags })
  return {
    sessionId,
    role,
    managerId,
    cwd,
    folder,
    branch,
    worktree,
    project: row?.project || project || derivedProject || 'unknown',
    initiative: row?.initiative ?? initiativeOf(branch, worktree),
    links: row?.links || links[sessionId] || [],
    parked: row?.parked || state.parked[sessionId] || null,
    report: reports[sessionId] || null,
  }
}
