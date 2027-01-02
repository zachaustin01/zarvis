'use strict'
// Command palette: pure logic only (scoring, command registry, filtering). The DOM and the actions live in app.js.

/**
 * Fuzzy-match one query token against a text: every character of the token must appear in order.
 * Returns { score, idx } (idx = matched character positions, for highlighting) or null.
 * Rewards a prefix, word starts and consecutive runs; a contiguous substring beats a scattered match.
 */
export function fuzzy(token, text, { contiguous = false } = {}) {
  const q = token.toLowerCase()
  const t = String(text ?? '').toLowerCase()
  if (!q) return { score: 0, idx: [] }
  if (!t) return null
  const at = t.indexOf(q)
  if (at >= 0) {
    const idx = Array.from({ length: q.length }, (_, i) => at + i)
    const wordStart = at === 0 || /[^a-z0-9]/.test(t[at - 1])
    return { score: 100 + q.length * 10 + (at === 0 ? 60 : wordStart ? 40 : 0) - Math.min(at, 30) - Math.min(t.length - q.length, 40) / 4, idx }
  }
  if (contiguous) return null // prose: a scattered match across a paragraph means nothing
  const idx = []
  let score = 0
  let run = 0
  let from = 0
  for (const ch of q) {
    const i = t.indexOf(ch, from)
    if (i < 0) return null
    const consecutive = idx.length && i === idx[idx.length - 1] + 1
    run = consecutive ? run + 1 : 0
    score += 8 + run * 6 + (i === 0 || /[^a-z0-9]/.test(t[i - 1]) ? 14 : 0) - Math.min(i - from, 6)
    idx.push(i)
    from = i + 1
  }
  return { score, idx }
}

const tokens = (q) => q.trim().split(/\s+/).filter(Boolean)

/** `>` commands only, `@` sessions only, `#` projects only (the g picker); anything else searches both. */
export function parseMode(raw) {
  const s = String(raw ?? '')
  if (s.startsWith('>')) return { mode: 'commands', text: s.slice(1) }
  if (s.startsWith('@')) return { mode: 'sessions', text: s.slice(1) }
  if (s.startsWith('#')) return { mode: 'projects', text: s.slice(1) }
  return { mode: 'all', text: s }
}

const hostOf = (url) => {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

const SESSION_FIELDS = (r, stateLabel) => [
  [r.name, 1, false, 'name'],
  [r.title && r.title !== r.name ? r.title : '', 0.8, false, 'title'],
  [r.project, 0.7, false, 'project'],
  [r.branch || r.worktree, 0.7, false, 'branch'],
  [r.role, 0.6, false, 'role'],
  [stateLabel, 0.6, false, 'state'],
  // a parked session is found by why it was parked and by its handoff note, so it can be brought back
  [r.parked?.reason, 0.7, false, 'notes'],
  [r.parked?.handoffNote, 0.5, false, 'notes'],
  [r.parked?.parkedByName, 0.4, false, 'notes'],
  // a session is found by the dashboard / page / PR it linked
  // what it was asked to do and what it last said: whole-word-ish substring matches only, and tokens under 3 characters skip them
  [r.prompt, 0.35, true, 'prompt'],
  [r.reply, 0.25, true, 'reply'],
  ...(Array.isArray(r.links) ? r.links.flatMap((l) => [[l?.label, 0.6, false, 'links'], [hostOf(l?.url), 0.5, false, 'links']]) : []),
]

/** Score a session row against the query: every token must hit some field. Returns { score, idx, branchOnly } (idx into the name) or null. */
export function scoreSession(q, r, stateLabel = r.state, options = {}) {
  const ts = tokens(q)
  if (!ts.length) return { score: 0, idx: [], branchOnly: false }
  const allowed = options.fields ? new Set(options.fields) : null
  const fields = SESSION_FIELDS(r, stateLabel).filter((f) => !allowed || allowed.has(f[3]))
  let score = 0
  let branchMatched = false
  let nonBranchMatched = false
  for (const t of ts) {
    let best = null
    let bestField = null
    for (const [text, w, prose, fieldKey] of fields) {
      if (prose && t.length < 3) continue
      const m = text && fuzzy(t, text, prose ? { contiguous: true } : undefined)
      if (m && (!best || m.score * w > best)) {
        best = m.score * w
        bestField = fieldKey
      }
    }
    if (best === null) return null
    score += best
    if (bestField === 'branch') branchMatched = true
    else if (bestField) nonBranchMatched = true
  }
  const branchOnly = branchMatched && !nonBranchMatched
  if (branchOnly && options.penalizeBranch) {
    score *= 0.15
  }
  const nm = fuzzy(ts.join(' '), r.name)
  return { score, idx: nm ? nm.idx : [], branchOnly }
}

/** Score a schedule ({ name, desc, cron, note, source, owner }) by name, cron words, owner session and note. */
export function scoreSchedule(q, j) {
  const ts = tokens(q)
  if (!ts.length) return { score: 0, idx: [] }
  const fields = [[j.name, 1], [j.desc, 0.8], [j.cron, 0.6], [j.owner?.name, 0.8], [j.note, 0.5], [j.source, 0.3], ['schedule', 0.3]]
  let score = 0
  for (const t of ts) {
    let best = null
    for (const [text, w] of fields) {
      const m = text && fuzzy(t, text)
      if (m && (!best || m.score * w > best)) best = m.score * w
    }
    if (best === null) return null
    score += best
  }
  const nm = fuzzy(ts.join(' '), j.name)
  return { score, idx: nm ? nm.idx : [] }
}

export function scoreCommand(q, c) {
  const ts = tokens(q)
  if (!ts.length) return { score: 0, idx: [] }
  let score = 0
  for (const t of ts) {
    const m = fuzzy(t, c.label)
    const g = fuzzy(t, `${c.group} ${c.label} ${c.words || ''}`)
    const best = m ? m.score : g ? g.score * 0.7 : null
    if (best === null) return null
    score += best
  }
  const nm = fuzzy(ts.join(' '), c.label)
  return { score, idx: nm ? nm.idx : [] }
}

/**
 * Every existing key action, one entry per way to run it. `key` is the hint shown beside it.
 * app.js maps each id to the same function the key handler calls (a test keeps the two in step).
 */
export const COMMANDS = [
  { id: 'view-queue', group: 'View', label: 'Attention queue', key: 'q', words: '1 home' },
  { id: 'view-tree', group: 'View', label: 'Role tree', key: 't', words: '2 roles' },
  { id: 'view-parked', group: 'View', label: 'Parked view', key: 'p', words: '3' },
  { id: 'view-schedule', group: 'View', label: 'Schedule: upcoming runs', key: 's', words: '4 cron timeline jobs' },
  { id: 'schedule-wider', group: 'View', label: 'Schedule: wider window (3h 12h 24h 7d)', key: '-', words: 'zoom out' },
  { id: 'schedule-narrower', group: 'View', label: 'Schedule: narrower window', key: '=', words: 'zoom in' },
  { id: 'view-costs', group: 'View', label: 'Costs: tokens and estimated cost by project', key: '$', words: 'money dollars spend usage tokens price' },
  { id: 'costs-by-manager', group: 'View', label: 'Costs: by manager (manager plus all its workers)', key: 'v', words: 'money spend group rollup workers' },
  { id: 'costs-by-project', group: 'View', label: 'Costs: by project', key: 'v', words: 'money spend group' },
  { id: 'costs-today', group: 'View', label: 'Costs: today', key: '', words: 'money spend range' },
  { id: 'costs-7d', group: 'View', label: 'Costs: last 7 days', key: '', words: 'money spend range week' },
  { id: 'costs-30d', group: 'View', label: 'Costs: last 30 days', key: '', words: 'money spend range month' },
  { id: 'costs-all', group: 'View', label: 'Costs: all time', key: '', words: 'money spend range' },
  { id: 'costs-provider-all', group: 'View', label: 'Costs: all providers (Anthropic + GCP)', key: '', words: 'provider filter all gcp anthropic claude gemini' },
  { id: 'costs-provider-anthropic', group: 'View', label: 'Costs: Anthropic only', key: '', words: 'provider filter anthropic claude' },
  { id: 'costs-provider-gcp', group: 'View', label: 'Costs: GCP / Antigravity only', key: '', words: 'provider filter gcp gemini antigravity' },
  { id: 'view-next', group: 'View', label: 'Next view', key: 'Tab', words: 'cycle' },
  { id: 'view-prev', group: 'View', label: 'Previous view', key: 'Shift+Tab', words: 'cycle back' },
  { id: 'search', group: 'View', label: 'Search Roles or Parked', key: '/', words: 'find filter' },
  { id: 'project-pick', group: 'Filter', label: 'Pick a project filter', key: 'g', words: 'project filter jump choose' },
  { id: 'project-toggle', group: 'Filter', label: 'Project: All, or back to the last projects', key: 'G', words: 'project filter clear all back' },
  { id: 'project-next', group: 'Filter', label: 'Next project filter (A to Z)', key: '', words: 'project cycle' },
  { id: 'project-prev', group: 'Filter', label: 'Previous project filter (Z to A)', key: '', words: 'project cycle' },
  { id: 'project-all', group: 'Filter', label: 'Project: All', key: '', words: 'clear every all projects' },
  { id: 'role-manager', group: 'Filter', label: 'Queue: managers only', key: 'm', words: 'role filter' },
  { id: 'role-worker', group: 'Filter', label: 'Queue: workers only', key: 'w', words: 'role filter' },
  { id: 'harness-claude', group: 'Filter', label: 'Queue: Claude Code only', key: '', words: 'harness runtime claude filter' },
  { id: 'harness-antigravity', group: 'Filter', label: 'Queue: Antigravity only', key: '', words: 'harness runtime antigravity agy filter' },
  { id: 'harness-cycle', group: 'Filter', label: 'Queue: cycle harness filter (All / Claude / Antigravity)', key: 'h', words: 'harness runtime claude antigravity filter' },
  { id: 'toggle-subagents', group: 'Filter', label: 'Queue: show or hide sub-agents', key: 'v', words: 'subagent swarm antigravity hide filter' },
  { id: 'clear-filters', group: 'Filter', label: 'Queue: clear all filters', key: '0', words: 'reset all project role harness subagent' },
  { id: 'toggle-parked', group: 'Filter', label: 'Roles: show or hide parked', key: 'v' },
  { id: 'toggle-done', group: 'Filter', label: 'Roles: show or hide done (last 7 days)', key: 'D', words: 'finished completed' },
  { id: 'open', group: 'Session', label: 'Open selected in Claude', key: 'Enter' },
  { id: 'open-worker', group: 'Session', label: 'Open the blocked worker of the selected manager', key: 'Shift+Enter', words: 'jump child' },
  { id: 'interface', group: 'Session', label: 'Jump to the interface session', key: 'i' },
  { id: 'rename', group: 'Session', label: 'Rename selected', key: 'r' },
  { id: 'park', group: 'Session', label: 'Park selected (unparks if parked)', key: 'P' },
  { id: 'unpark', group: 'Session', label: 'Unpark selected', key: 'u' },
  { id: 'done', group: 'Session', label: 'Mark selected done (or bring it back)', key: 'd' },
  { id: 'ack', group: 'Session', label: 'Acknowledge selected (Ready for review to Idle)', key: 'y', words: 'seen reviewed dismiss' },
  { id: 'undo', group: 'Session', label: 'Undo last park, unpark, done or acknowledge', key: 'z' },
  { id: 'attach', group: 'Session', label: 'Attach workers to manager / assign selected worker to a manager', key: 'a' },
  { id: 'handoff-claude', group: 'Session', label: 'Hand off selected to fresh session (Claude)', key: 'H c', words: 'handoff rotate fresh context claude' },
  { id: 'handoff-agy', group: 'Session', label: 'Hand off selected to fresh session (Antigravity)', key: 'H a', words: 'handoff rotate fresh context antigravity' },
  { id: 'review-claude', group: 'Session', label: 'Review worker branch in fresh session (Claude)', key: 'R c', words: 'review cross-harness branch pr claude' },
  { id: 'review-agy', group: 'Session', label: 'Review worker branch in fresh session (Antigravity)', key: 'R a', words: 'review cross-harness branch pr antigravity' },
  { id: 'new-interface', group: 'New', label: 'New session: interface (Claude)', key: 'n i c', words: 'interface claude' },
  { id: 'new-interface-agy', group: 'New', label: 'New session: interface (Antigravity)', key: 'n i a', words: 'interface antigravity' },
  { id: 'new-manager', group: 'New', label: 'New session: manager (Claude)', key: 'n m c', words: 'manager claude' },
  { id: 'new-manager-agy', group: 'New', label: 'New session: manager (Antigravity)', key: 'n m a', words: 'manager antigravity' },
  { id: 'new-worker', group: 'New', label: 'New session: worker (Claude)', key: 'n w c', words: 'worker claude' },
  { id: 'new-worker-agy', group: 'New', label: 'New session: worker (Antigravity)', key: 'n w a', words: 'worker antigravity' },
  { id: 'new-plain', group: 'New', label: 'New session: plain (Claude)', key: 'n p c', words: 'plain claude' },
  { id: 'new-plain-agy', group: 'New', label: 'New session: plain (Antigravity)', key: 'n p a', words: 'plain antigravity' },
  { id: 'classify-interface', group: 'Classify', label: 'Classify selected: interface', key: 'c i' },
  { id: 'classify-manager', group: 'Classify', label: 'Classify selected: manager', key: 'c m' },
  { id: 'classify-worker', group: 'Classify', label: 'Classify selected: worker', key: 'c w' },
  { id: 'classify-clear', group: 'Classify', label: 'Classify selected: clear', key: 'c x' },
  { id: 'classify-group', group: 'Classify', label: 'Roles: make every unclassified a worker', key: 'C' },
  { id: 'rail', group: 'Screen', label: 'Toggle project rail', key: 'b' },
  { id: 'theme-next', group: 'Screen', label: 'Theme: next', key: 'T', words: 'theme colors colours skin appearance cycle' },
  { id: 'theme-hud', group: 'Screen', label: 'Theme: HUD (default)', key: '', words: 'colors skin appearance original' },
  { id: 'theme-synthwave', group: 'Screen', label: 'Theme: Synthwave', key: '', words: 'colors skin appearance neon' },
  { id: 'theme-blueprint', group: 'Screen', label: 'Theme: Blueprint', key: '', words: 'colors skin appearance drafting' },
  { id: 'theme-core', group: 'Screen', label: 'Theme: Assistant core', key: '', words: 'colors skin appearance jarvis gold rings' },
  { id: 'queue-lanes', group: 'Screen', label: 'Queue: three lanes or the single list', key: 'l', words: 'lanes columns board kanban layout list needs working idle' },
  { id: 'queue-scroll', group: 'Screen', label: 'Queue lanes: scroll or turn pages', key: '', words: 'lanes scrolling paging feature flag' },
  { id: 'ticker', group: 'Screen', label: 'Toggle event ticker', key: 'e' },
  { id: 'events', group: 'Screen', label: 'Open event list', key: 'E', words: 'events recent history' },
  { id: 'notifications', group: 'Screen', label: 'Toggle notification center', key: 'N', words: 'notifications alerts bell desktop' },
  { id: 'toggle-keystrokes', group: 'Screen', label: 'Antigravity: toggle auto-open keystrokes (macOS)', key: '', words: 'antigravity keystrokes automation mac applescript opt-in' },
  { id: 'help', group: 'Screen', label: 'Key sheet', key: '?', words: 'help keys' },
  { id: 'update', group: 'Screen', label: 'Update app: check for a new version, hard refresh', key: '', words: 'update refresh reload version upgrade' },
]

/** The registry plus one "Project: X" command per project chip, and any Project Cues. */
export function buildCommands(projects = [], cues = []) {
  const hasAll = (c) => c.id !== 'project-all' || projects.length > 0
  const cueCmds = (Array.isArray(cues) ? cues : []).map((c) => ({
    id: `cue:${c.name}`,
    group: 'Cue',
    label: `Cue: ${c.name}${c.project ? ` (${c.project})` : ''}`,
    key: '',
    words: `cue template ${c.project || ''} ${c.role || ''}`.trim(),
    cue: c,
  }))
  return [...COMMANDS.filter(hasAll), ...projects.map((p) => ({ id: `project:${p}`, group: 'Filter', label: `Project: ${p}`, key: '', words: 'filter' })), ...cueCmds]
}

/**
 * The palette's result list. `sessions` are rows ({ sessionId, name, project, … }); `commands` from buildCommands.
 * Entries are { key, type, label, idx, score, ref }; `key` is stable across live updates ('s:<id>' / 'c:<id>' / 'sc:<name>').
 * `schedules` (jobs with name, desc, cron, owner) are found by a plain query, after sessions and commands when there is none; `>` and `@` leave them out.
 * No query: sessions in the given order, then commands.
 */
export function search(raw, sessions, commands, { stateLabel = (r) => r.state, limit = 60, schedules = [] } = {}) {
  const { mode, text } = parseMode(raw)
  const out = []
  if (mode === 'projects') {
    // The g picker: All first, then the projects in name order; a query narrows them by name.
    commands.filter((c) => c.id === 'project-all' || c.id.startsWith('project:')).forEach((c, i) => {
      const m = c.id === 'project-all' ? scoreCommand(text, c) : fuzzy(text.trim(), c.id.slice(8))
      if (m) out.push({ key: `c:${c.id}`, type: 'command', label: c.id === 'project-all' ? 'All projects' : c.id.slice(8), idx: c.id === 'project-all' ? [] : m.idx, score: m.score, order: i, ref: c })
    })
    const blank = !text.trim()
    return out.sort((a, b) => (blank ? a.order - b.order : b.score - a.score || a.order - b.order)).slice(0, limit)
  }
  if (mode !== 'commands') {
    sessions.forEach((r, i) => {
      const m = scoreSession(text, r, stateLabel(r))
      if (m) out.push({ key: `s:${r.sessionId}`, type: 'session', label: r.name, idx: m.idx, score: m.score + 0.5, order: i, ref: r })
    })
  }
  if (mode !== 'sessions') {
    commands.forEach((c, i) => {
      const m = scoreCommand(text, c)
      if (m) out.push({ key: `c:${c.id}`, type: 'command', label: c.label, idx: m.idx, score: m.score, order: 1e6 + i, ref: c })
    })
  }
  if (mode === 'all') {
    schedules.forEach((j, i) => {
      const m = scoreSchedule(text, j)
      if (m) out.push({ key: `sc:${j.name}`, type: 'schedule', label: j.name, idx: m.idx, score: m.score, order: 2e6 + i, ref: j })
    })
  }
  const empty = !text.trim()
  out.sort((a, b) => (empty ? a.order - b.order : b.score - a.score || a.order - b.order))
  return out.slice(0, limit)
}

/** Keep the highlight on the same entry across a live update; otherwise clamp to the list. */
export function keepHighlight(entries, key, idx = 0) {
  if (!entries.length) return { key: '', idx: 0 }
  const at = entries.findIndex((e) => e.key === key)
  const i = at >= 0 ? at : Math.min(Math.max(idx, 0), entries.length - 1)
  return { key: entries[i].key, idx: i }
}

/** Step the highlight, stopping at the ends. */
export function stepHighlight(entries, idx, d) {
  return entries.length ? Math.min(entries.length - 1, Math.max(0, idx + d)) : 0
}
