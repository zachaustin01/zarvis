// Role classification: every session is the interface, a project manager, or a worker.
// The tree is logical (the tool's registry), not the app's spawn links; `spawnedFrom` is one input.
// Pure: takes desktop records and the registry, returns nodes. Invariants warn, never block.

export const ROLES = ['interface', 'manager', 'worker']
/** Roles that always keep a queue row, even with no live process (see queue.pinnedRows). One place to change it. */
export const PINNED_ROLES = ['interface', 'manager']
/** Registry value meaning "deliberately no role": beats a hook tag and spawn inference. */
export const NO_ROLE = 'none'

/** Whether `role` may start a new session: a real role, or empty for a plain one. */
export const isNewSessionRole = (role) => !role || ROLES.includes(role)

/** The tag a new session's first prompt carries; the hook reads it. Empty when `role` is not one. */
export function roleMarker(role, parent = '') {
  if (!ROLES.includes(role)) return ''
  return role === 'worker' && /^[A-Za-z0-9_-]{8,80}$/.test(parent) ? `[zarvis: role=worker parent=${parent}]` : `[zarvis: role=${role}]`
}

/** The skills the interface, manager and worker sessions load; `npm run setup` installs them. */
export const INTERFACE_SKILL = 'zarvis-interface'
export const MANAGER_SKILL = 'zarvis-manager'
export const WORKER_SKILL = 'zarvis-worker'

/** Where a manager finds its own workers: its view from the roster CLI, never the whole roster file. */
export const managerRosterHint = (rosterCmd = 'npm run roster --') => `Your workers, checkouts and locks: \`${rosterCmd} mine --by <your session id>\`.`
/** Where the interface finds the managers: the roster index. */
export const interfaceRosterHint = (rosterFile = '~/.zarvis/roster.md') => `The roster index is ${rosterFile}.`

/**
 * A new session's whole first prompt: the role tag, plus for each role one line
 * saying where to learn the job. Built only from a validated role; the client never sends text.
 * `rosterCmd` is how to run scripts/roster.mjs (the server passes its own absolute path).
 */
export function rolePrompt(role, parent = '', rosterFile = '~/.zarvis/roster.md', rosterCmd = 'npm run roster --') {
  const marker = roleMarker(role, parent)
  if (marker && role === 'manager') return `${marker} Use the ${MANAGER_SKILL} skill (installed by npm run setup) for your role. ${managerRosterHint(rosterCmd)}`
  if (marker && role === 'interface') return `${marker} Use the ${INTERFACE_SKILL} skill (installed by npm run setup) for your role. ${interfaceRosterHint(rosterFile)}`
  if (marker && role === 'worker') return `${marker} Use the ${WORKER_SKILL} skill (installed by npm run setup) for your role.`
  return marker
}

const isArchived = (r) => r.isArchived === true || r.isArchived === 'True'

/**
 * Classify the live (non-archived) records.
 *   roles:   { [cliSessionId]: { role, parent? } }   explicit tags, manual ones already merged over hook ones
 *   cwds:    { [cliSessionId]: cwd }   fresher working directories (from hook markers) that beat the record's
 *   agyMeta: optional Map or { [sessionId]: { isAgy?, runtime?, title?, cwd? } } pre-enriched Antigravity metadata
 * Order per the spec: explicit tag, then spawned by a manager -> worker, then a session that has
 * spawned children is only *suggested* as a manager; the rest is unclassified.
 *   projectOf: (node) => project name, used only to attach scheduled task runs (see attachScheduledRuns)
 * A role entry may carry `task` (and `runAt`): the session is a run of that Claude Code scheduled task.
 * Each node: { sessionId, desktopSessionId, title, cwd, role, source, suggested, managerId, warnings }
 * where `sessionId` is the CLI id (the key hooks, markers and overlays use).
 */
export function classify({ records = [], roles = {}, cwds = {}, sessions = [], agyMeta = null, projectOf = () => '' }) {
  const live = records.filter((r) => r.cliSessionId && !isArchived(r))
  const archivedIds = new Set(records.filter((r) => r.cliSessionId && isArchived(r)).map((r) => r.cliSessionId))
  const byDesktop = new Map(live.map((r) => [r.sessionId, r]))
  const nodes = new Map()

  for (const r of live) {
    const tag = roles[r.cliSessionId]
    nodes.set(r.cliSessionId, {
      sessionId: r.cliSessionId,
      desktopSessionId: r.sessionId,
      runtime: 'claude',
      title: r.title || 'Untitled session',
      cwd: cwds[r.cliSessionId] || r.cwd || '',
      role: ROLES.includes(tag?.role) ? tag.role : 'unclassified',
      source: ROLES.includes(tag?.role) ? 'tag' : tag?.role === NO_ROLE ? 'cleared' : 'none',
      suggested: '',
      managerId: ROLES.includes(tag?.role) && tag.parent && tag.parent !== r.cliSessionId ? tag.parent : '',
      warnings: [],
    })
  }

  for (const s of sessions) {
    if (!s?.sessionId || nodes.has(s.sessionId) || archivedIds.has(s.sessionId)) continue
    const tag = roles[s.sessionId]
    const isAgy = s.runtime === 'antigravity' || Boolean(s.transcriptPath?.includes('antigravity') || s.transcript?.includes('antigravity'))
    nodes.set(s.sessionId, {
      sessionId: s.sessionId,
      desktopSessionId: s.desktopSessionId || '',
      runtime: isAgy ? 'antigravity' : (s.runtime || 'claude'),
      title: s.title || s.name || 'Untitled session',
      cwd: cwds[s.sessionId] || s.cwd || '',
      role: ROLES.includes(tag?.role) ? tag.role : 'unclassified',
      source: ROLES.includes(tag?.role) ? 'tag' : tag?.role === NO_ROLE ? 'cleared' : 'none',
      suggested: '',
      managerId: ROLES.includes(tag?.role) && tag.parent && tag.parent !== s.sessionId ? tag.parent : '',
      warnings: [],
    })
  }

  for (const [id, tag] of Object.entries(roles)) {
    if (!id || nodes.has(id) || archivedIds.has(id) || !tag?.role) continue // a run record alone is no session
    const meta = agyMeta instanceof Map ? agyMeta.get(id) : agyMeta?.[id]
    const isAgy = Boolean(meta?.isAgy || meta?.runtime === 'antigravity')
    nodes.set(id, {
      sessionId: id,
      desktopSessionId: '',
      runtime: isAgy ? 'antigravity' : (meta?.runtime || 'claude'),
      title: meta?.title || 'Untitled session',
      cwd: cwds[id] || meta?.cwd || '',
      role: ROLES.includes(tag?.role) ? tag.role : 'unclassified',
      source: ROLES.includes(tag?.role) ? 'tag' : tag?.role === NO_ROLE ? 'cleared' : 'none',
      suggested: '',
      managerId: ROLES.includes(tag?.role) && tag.parent && tag.parent !== id ? tag.parent : '',
      warnings: [],
    })
  }

  // The app's spawn parent, ignoring the interface (rule 6: only manager -> worker is nesting).
  const spawnParent = (r) => {
    const p = byDesktop.get(r.spawnedFrom?.sessionId)
    const pn = p && nodes.get(p.cliSessionId)
    return pn && pn.role !== 'interface' ? pn : null
  }
  const sessionSpawnParent = (s) => {
    const pid = typeof s?.spawnedFrom === 'string' ? s.spawnedFrom : s?.spawnedFrom?.sessionId
    if (!pid || pid === s?.sessionId) return null
    const pn = nodes.get(pid) || (byDesktop.get(pid) && nodes.get(byDesktop.get(pid).cliSessionId))
    return pn && pn.role !== 'interface' ? pn : null
  }
  const spawnParentOf = new Map()
  const spawnedChildren = new Map()
  for (const r of live) {
    const p = spawnParent(r)
    if (p) {
      spawnParentOf.set(r.cliSessionId, p)
      spawnedChildren.set(p.sessionId, (spawnedChildren.get(p.sessionId) || 0) + 1)
    }
  }
  for (const s of sessions) {
    if (!s?.sessionId || archivedIds.has(s.sessionId)) continue
    const p = sessionSpawnParent(s)
    if (!p) continue
    if (!spawnParentOf.has(s.sessionId)) spawnParentOf.set(s.sessionId, p)
    if (!byDesktop.has(s.desktopSessionId)) {
      spawnedChildren.set(p.sessionId, (spawnedChildren.get(p.sessionId) || 0) + 1)
    }
  }

  // Auto-promote an unclassified session (unless explicitly cleared) when a live child explicitly
  // tagged `role=worker` names it as parent or was spawned from it.
  for (const child of nodes.values()) {
    if (child.role !== 'worker' || child.source !== 'tag') continue
    if (child.managerId && !nodes.has(child.managerId) && byDesktop.has(child.managerId)) {
      child.managerId = byDesktop.get(child.managerId).cliSessionId
    }
    const p = child.managerId ? nodes.get(child.managerId) : spawnParentOf.get(child.sessionId)
    if (!p) continue
    if (p.role === 'unclassified' && p.source !== 'cleared') {
      Object.assign(p, { role: 'manager', source: 'spawn', suggested: '' })
    }
    if (!child.managerId && p.role === 'manager') {
      child.managerId = p.sessionId
    }
  }

  const applySpawn = (n, p) => {
    if (!n || n.source === 'cleared') return // `x`: no role, whatever the spawn links say
    if (n.role !== 'unclassified') {
      if (n.role === 'worker' && !n.managerId && p?.role === 'manager') {
        n.managerId = p.sessionId
      }
      return
    }
    if (p?.role === 'manager') {
      Object.assign(n, { role: 'worker', source: 'spawn', managerId: p.sessionId })
    } else if (spawnedChildren.get(n.sessionId)) {
      n.suggested = 'manager'
    }
  }

  for (const r of live) {
    applySpawn(nodes.get(r.cliSessionId), spawnParent(r))
  }
  for (const s of sessions) {
    if (!s?.sessionId || archivedIds.has(s.sessionId)) continue
    applySpawn(nodes.get(s.sessionId), sessionSpawnParent(s))
  }

  attachScheduledRuns(nodes, roles, records, projectOf)

  const interfaces = [...nodes.values()].filter((n) => n.role === 'interface')
  for (const n of nodes.values()) {
    if (n.role === 'interface' && interfaces.length > 1) n.warnings.push('more than one interface session')
    if (n.role === 'manager' && n.managerId) n.warnings.push('a manager has no manager')
    if (n.role === 'worker' && n.managerId && nodes.get(n.managerId)?.role !== 'manager') n.warnings.push('worker is attached to something that is not a manager')
    if (n.role === 'worker' && [...nodes.values()].some((c) => c.managerId === n.sessionId)) n.warnings.push('a worker has children')
  }
  return nodes
}

/**
 * Scheduled task runs (a role entry with `task`): each fire is a new session, so a parent fixed in the task
 * file goes stale once that manager is gone. A run keeps a parent that is a live manager; otherwise it is
 * attached to the live manager of its own project (the most recently active one when there are several)
 * and becomes its worker. A run whose role was cleared by hand, or that is tagged interface or manager,
 * is left alone, and one with no manager for its project stays as it is (unclassified, or an orphan).
 */
function attachScheduledRuns(nodes, roles, records, projectOf) {
  const activity = new Map(records.map((r) => [r.cliSessionId, Number(r.lastActivityAt) || Number(r.createdAt) || 0]))
  const managers = [...nodes.values()].filter((n) => n.role === 'manager')
  for (const n of nodes.values()) {
    const entry = roles[n.sessionId]
    if (!entry?.task) continue
    n.task = entry.task
    n.runAt = Number(entry.runAt) || 0
    if (n.source === 'cleared' || (n.role !== 'worker' && n.role !== 'unclassified')) continue
    if (n.managerId && nodes.get(n.managerId)?.role === 'manager') continue
    const project = projectOf(n)
    if (!project) continue
    const pick = managers
      .filter((m) => m.sessionId !== n.sessionId && projectOf(m) === project)
      .sort((a, b) => (activity.get(b.sessionId) || 0) - (activity.get(a.sessionId) || 0))[0]
    if (pick) Object.assign(n, { role: 'worker', source: n.role === 'worker' ? n.source : 'schedule', managerId: pick.sessionId })
  }
}

/**
 * Fold earlier runs of the same scheduled task into the newest one, so a daily task is one card, not a new
 * one every day. `rows` are tree views with `task`, `runAt` and `state`. A run that is blocked, working or
 * parked stays its own row; the rest are listed on the newest run as `earlierRuns`
 * ([{ sessionId, name, link, runAt, done }], newest first). Returns the rows left, order kept.
 */
export function foldScheduledRuns(rows) {
  const newest = new Map()
  for (const r of rows) if (r.task && !(newest.get(r.task)?.runAt >= r.runAt)) newest.set(r.task, r)
  const out = []
  for (const r of rows) {
    const head = r.task ? newest.get(r.task) : null
    if (!head || head === r || r.parked || ['blocked', 'working', 'waiting_on_child'].includes(r.state)) {
      out.push(r)
      continue
    }
    head.earlierRuns = [...(head.earlierRuns || []), { sessionId: r.sessionId, name: r.name, link: r.link || '', runAt: r.runAt || 0, done: r.report?.done || '' }]
    head.earlierRuns.sort((a, b) => b.runAt - a.runAt)
  }
  return out
}

/** Workers directly under each manager: Map<managerId, node[]>. */
export function childrenOf(nodes) {
  const out = new Map()
  for (const n of nodes.values()) {
    if (n.role === 'worker' && n.managerId && nodes.get(n.managerId)?.role === 'manager') {
      if (!out.has(n.managerId)) out.set(n.managerId, [])
      out.get(n.managerId).push(n)
    }
  }
  return out
}
