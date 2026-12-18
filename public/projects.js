// Pure project grouping / filtering for the front end (also imported by the tests).
// A "row" is a queue row or a tree node: { project, role, state, parked, children? }.

const needsYou = (r) => r.state === 'blocked' && !r.parked

/** Projects present, with counts from `rows` (hook-signalled sessions) and any extra names (counts 0). */
export function projectsOf(rows, extraNames = []) {
  const map = new Map()
  const get = (p) => map.get(p) || map.set(p, { project: p, blocked: 0, working: 0, total: 0 }).get(p)
  for (const r of rows) {
    if (!r.project || r.role === 'interface') continue // the interface belongs to no project filter
    const e = get(r.project)
    e.total++
    if (needsYou(r)) e.blocked++
    else if (r.state === 'working') e.working++
  }
  for (const n of extraNames) if (n) get(n)
  return [...map.values()].sort((a, b) => a.project.localeCompare(b.project))
}

/** Queue role filters: managers or workers only ('' = every role). */
export const ROLE_FILTERS = ['manager', 'worker']

/** Pressing a role key again turns its filter off; a different one switches to it. */
export const toggleRole = (current, role) => (ROLE_FILTERS.includes(role) && role !== current ? role : '')

/** `role` as a stored filter value: anything unknown means no filter. */
export const resolveRole = (v) => (ROLE_FILTERS.includes(v) ? v : '')

/** Queue harness filters: Claude Code or Antigravity only ('' = every harness). */
export const HARNESS_FILTERS = ['claude', 'antigravity']

/** Pressing a harness chip again turns its filter off; a different one switches to it. */
export const toggleHarness = (current, harness) => (HARNESS_FILTERS.includes(harness) && harness !== current ? harness : '')

/** `harness` as a stored filter value: anything unknown means no filter. */
export const resolveHarness = (v) => (HARNESS_FILTERS.includes(v) ? v : '')

/** Effective harness for a row ('antigravity' | 'claude'). */
export const harnessOf = (r) => (r.runtime === 'antigravity' || (!r.desktopSessionId && Boolean(r.transcriptPath?.includes('antigravity') || r.transcript?.includes('antigravity'))) ? 'antigravity' : 'claude')

const isSubagent = (r) => Boolean(r.spawnedFrom)

/**
 * A project filter as a list of names. The filter is a set of projects ([] = all); a single name or '' is
 * accepted too (the older one-project filter), so every function below takes either.
 */
export const asProjects = (p) => (Array.isArray(p) ? p.filter(Boolean) : p ? [p] : [])

/** Whether `name` passes the project filter `projects` (an empty filter passes everything). */
export const inProjects = (projects, name) => {
  const sel = asProjects(projects)
  return !sel.length || sel.includes(name)
}

/** Click a project with Shift / Cmd / Ctrl: add it to the filter, or take it out. Kept in A to Z order. */
export function toggleProject(projects, name) {
  const sel = asProjects(projects)
  return (sel.includes(name) ? sel.filter((p) => p !== name) : [...sel, name]).sort((a, b) => a.localeCompare(b))
}

/** The stored filter: a JSON list of names, or the plain name an older version stored. Anything else is All. */
export function parseProjects(v) {
  if (!v) return []
  if (v.startsWith('[')) {
    try {
      const a = JSON.parse(v)
      return Array.isArray(a) ? [...new Set(a.filter((x) => typeof x === 'string' && x))] : []
    } catch {
      return []
    }
  }
  return [v]
}

const shown = (r, project, role, hideSubagents = false, harness = '') =>
  r.role === 'interface' || (inProjects(project, r.project) && (!role || r.role === role) && (!hideSubagents || !isSubagent(r)) && (!harness || harnessOf(r) === harness))

/** Rows in `project` (a list of names, or one; empty = all), with `role` ('' = any), optionally hiding sub-agents and filtering by `harness`; the interface session is always kept. */
export const filterRows = (rows, project, role = '', hideSubagents = false, harness = '') =>
  (asProjects(project).length || role || hideSubagents || harness ? rows.filter((r) => shown(r, project, role, hideSubagents, harness)) : rows)

/** Blocked sessions the filters hide: never hide them silently. */
export const hiddenBlocked = (rows, project, role = '', hideSubagents = false, harness = '') =>
  (asProjects(project).length || role || hideSubagents || harness ? rows.filter((r) => !shown(r, project, role, hideSubagents, harness) && needsYou(r)).length : 0)

/** The tree restricted to `project` (a list of names, or one): a manager stays when it or any worker is in it. */
export function filterTreeByProject(t, project) {
  const sel = asProjects(project)
  if (!sel.length) return t
  const hit = (n) => sel.includes(n.project)
  return {
    interface: t.interface,
    managers: t.managers.filter((m) => hit(m) || m.children.some(hit)).map((m) => ({ ...m, children: m.children.filter((c) => hit(c) || hit(m)) })),
    orphans: t.orphans.filter(hit),
    unclassified: t.unclassified.filter(hit),
    archived: (t.archived || []).filter(hit),
  }
}

/** Next filter value cycling All -> each project -> All. An unknown `current`, or several projects, counts as All. */
export function cycleProject(names, current, dir = 1) {
  const sel = asProjects(current)
  const list = ['', ...names]
  const i = Math.max(0, list.indexOf(sel.length === 1 ? sel[0] : ''))
  return list[(i + dir + list.length) % list.length]
}

/** A stable hue (0-359) per project name, for its colour tag. */
export function projectHue(name) {
  let h = 0
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h % 360
}

/**
 * The projects that are alive: a queue row that is not parked, or a tree node with a hook signal that is
 * not parked, not done and not archived. A project whose only sessions are parked or archived is not alive,
 * so it drops out of the chips and the rail until a session there starts again (the Parked view still lists
 * its sessions). Sessions the hook never saw, and the interface, keep nothing alive, so the set is the same
 * whichever view was opened.
 */
export function liveProjectNames(rows, nodes = []) {
  const names = new Set()
  for (const r of rows) if (r.project && r.role !== 'interface' && !r.parked) names.add(r.project)
  for (const n of nodes) {
    if (n.project && n.role !== 'interface' && !n.parked && !n.done && !n.archived && n.state && n.state !== 'unknown') names.add(n.project)
  }
  return names
}

/** The chip set: the live projects, with counts from the rows. */
export function chipProjects(rows, nodes = []) {
  const live = liveProjectNames(rows, nodes)
  return projectsOf(rows.filter((r) => !r.parked), [...live]).filter((c) => live.has(c.project))
}

/** The remembered projects that have a chip (none left = All). Callers drop remembered ones that fail this. */
export const resolveProjects = (remembered, chips) => asProjects(remembered).filter((p) => chips.some((c) => c.project === p))

/** Parked (not done) sessions the project filter hides. */
export const hiddenParked = (nodes, project) => (asProjects(project).length ? nodes.filter((n) => n.parked && !n.done && n.role !== 'interface' && !inProjects(project, n.project)).length : 0)

/** "just now", "5m ago", "2h ago", "3d ago". */
export function ago(ms, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - ms) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const nodesOf = (t) => [...t.interface, ...t.managers.flatMap((m) => [m, ...m.children]), ...t.orphans, ...t.unclassified]

/**
 * The role tree without parked sessions, plus how many that hid. A manager stays when it is not parked
 * or still has an unparked worker (so a manager whose workers are all parked keeps its row); the
 * interface is never hidden.
 */
export function hideParked(t) {
  const keep = (n) => !n.parked
  const out = {
    interface: t.interface,
    managers: t.managers.map((m) => ({ ...m, children: m.children.filter(keep) })).filter((m) => keep(m) || m.children.length),
    orphans: t.orphans.filter(keep),
    unclassified: t.unclassified.filter(keep),
  }
  const count = (x) => nodesOf(x).filter((n) => n.parked && !n.done).length
  return { tree: out, hidden: count(t) - count(out) }
}

/** How far back the Roles page's "done shown" reaches: sessions marked done and last active within this. */
export const DONE_RECENT_MS = 7 * 24 * 3600 * 1000

/**
 * The role tree without done sessions, or (show) without only the old ones: a done session last active more
 * than `recentMs` ago stays hidden either way (a search still finds it). A done manager stays while it has a
 * worker left. `hidden` counts the recent done sessions left out, which is what showing them would add.
 */
export function hideDone(t, { show = false, now = Date.now(), recentMs = DONE_RECENT_MS } = {}) {
  const recent = (n) => now - (Number(n.lastActivityAt) || 0) <= recentMs
  const keep = (n) => !n.done || (show && recent(n))
  const out = {
    ...t,
    interface: t.interface.filter(keep),
    managers: t.managers.map((m) => ({ ...m, children: m.children.filter(keep) })).filter((m) => keep(m) || m.children.length),
    orphans: t.orphans.filter(keep),
    unclassified: t.unclassified.filter(keep),
  }
  const count = (x) => nodesOf(x).filter((n) => n.done && recent(n)).length
  return { tree: out, hidden: count(t) - count(out) }
}

/** The views Tab cycles, in order. */
export const VIEWS = ['queue', 'tree', 'parked', 'schedule', 'costs']

/** The next (dir 1) or previous (dir -1) view, looping. An unknown `current` starts from the first. */
export const nextView = (current, dir = 1) => VIEWS[(Math.max(0, VIEWS.indexOf(current)) + dir + VIEWS.length) % VIEWS.length]
