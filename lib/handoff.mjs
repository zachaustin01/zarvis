// Pure prompt and folder builders for Fresh-context Handoff (H), Cross-harness Review (R),
// and Project Cues. Never mutates files, never executes commands, and keeps prompts bounded.
import { roleMarker, MANAGER_SKILL, WORKER_SKILL, INTERFACE_SKILL, managerRosterHint, interfaceRosterHint } from './roles.mjs'
import { interpolateCue } from './cues.mjs'

export const MAX_HANDOFF_PROMPT = 2000

const PR_URL_RE = /\/(?:pull|merge_requests)\/\d+/i
const PR_LABEL_RE = /^(?:PR|MR)\b/i

/** Extract linked PR/MR URLs and any concise derived PR status from a session row. */
export function prInfoOf(row) {
  const links = Array.isArray(row?.links) ? row.links : []
  const prLinks = links.filter((l) => l?.url && /^https?:\/\//i.test(l.url) && (PR_URL_RE.test(l.url) || PR_LABEL_RE.test(l.label || '')))
  const prUrls = prLinks.map((l) => l.url)
  const primaryPr = prUrls[0] || ''
  const firstPr = Array.isArray(row?.pr) ? row.pr[0] : row?.pr
  const rawStatus = row?.prStatus || firstPr?.status || firstPr?.state || ''
  const prStatus = String(rawStatus || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  return { prUrls, primaryPr, prStatus }
}

/** Extract structured report text if present on a row. */
export function reportTextOf(row) {
  const r = row?.report
  if (!r) return ''
  if (typeof r === 'string') return r.trim()
  if (typeof r === 'object') return String(r.done || r.summary || r.text || r.handoffNote || '').trim()
  return ''
}

/** What a handoff carries of a saved report: the summary, then what is still open or unverified. */
function handoffReportOf(row) {
  const done = reportTextOf(row)
  if (!done) return ''
  const { openItems = '', unverified = '' } = row.report
  return [done, openItems && `Open items: ${openItems}`, unverified && `Only checked in code: ${unverified}`].filter(Boolean).join('\n')
}

function truncateText(text, max) {
  const s = String(text || '').trim()
  if (max <= 0) return ''
  if (s.length <= max) return s
  return max > 1 ? `${s.slice(0, max - 1).trimEnd()}…` : s.slice(0, max)
}

/**
 * Resolve target working directory for a handoff or cue launch.
 * Workers in a live worktree launch inside that worktree (`row.cwd`), falling back to `row.folder`.
 * Manager rotations (and non-workers) launch in `row.folder`.
 */
export async function resolveHandoffFolder(row, usableFolderFn) {
  if (!row) return ''
  if (row.role === 'worker') {
    const wt = await usableFolderFn(row.cwd)
    if (wt) return wt
  }
  return await usableFolderFn(row.folder)
}

/** Resolve target working directory for an independent read-only review (always repo root). */
export async function resolveReviewFolder(row, usableFolderFn) {
  if (!row) return ''
  return await usableFolderFn(row.folder)
}

/** Resolve target working directory for a Project Cue launch. */
export async function resolveCueFolder(row, cue, usableFolderFn) {
  if (!row) return ''
  const effectiveRole = cue?.role || row.role
  if (effectiveRole === 'worker') {
    const wt = await usableFolderFn(row.cwd)
    if (wt) return wt
  }
  return await usableFolderFn(row.folder)
}

/**
 * Build a concise, bounded fresh-context handoff prompt from trusted session metadata.
 * Preserves `[zarvis: role=worker parent=<managerId>]` or `[zarvis: role=manager]`.
 */
export function buildHandoffPrompt(row, { parent = '', rosterFile = '~/.zarvis/roster.md', rosterCmd = 'npm run roster --', maxChars = MAX_HANDOFF_PROMPT } = {}) {
  if (!row) return ''
  const role = row.role || ''
  const effectiveParent = parent || row.managerId || ''
  const marker = roleMarker(role, effectiveParent)
  const skillHint =
    role === 'manager'
      ? `Use the ${MANAGER_SKILL} skill. ${managerRosterHint(rosterCmd)}`
      : role === 'interface'
      ? `Use the ${INTERFACE_SKILL} skill. ${interfaceRosterHint(rosterFile)}`
      : role === 'worker'
      ? `Use the ${WORKER_SKILL} skill.`
      : ''

  const { prUrls, prStatus } = prInfoOf(row)
  const metaLines = []
  if (row.branch) metaLines.push(`Branch: ${row.branch}`)
  if (row.cwd && (row.worktree || row.cwd !== row.folder)) metaLines.push(`Worktree: ${row.cwd}`)
  else if (row.worktree) metaLines.push(`Worktree: ${row.worktree}`)
  if (prUrls.length) metaLines.push(`Linked PR/MR: ${prUrls.join(', ')}${prStatus ? ` (${prStatus})` : ''}`)

  const note = (row.parked?.handoffNote || handoffReportOf(row)).trim()
  const fallbackRef = `Previous session: ${row.sessionId}${row.branch ? ` on branch ${row.branch}` : ''}`
  const verifyLine = 'First inspect `git status` and `git log -n 5` to verify the actual workspace state; treat this handoff as context, not proof.'

  const header = [marker, skillHint].filter(Boolean).join(' ')
  const prefix = [header, ...metaLines].filter(Boolean).join('\n')
  const suffix = verifyLine

  const overhead = prefix.length + suffix.length + 4 // newlines
  const noteBudget = Math.max(80, maxChars - overhead)
  const contextBody = note ? `Handoff context:\n${truncateText(note, noteBudget - 17)}` : fallbackRef

  return [prefix, contextBody, suffix].filter(Boolean).join('\n\n').slice(0, maxChars)
}

/**
 * Build a concise, bounded read-only review prompt for cross-harness review (`R`).
 */
export function buildReviewPrompt(row, { baseBranch = '', maxChars = MAX_HANDOFF_PROMPT } = {}) {
  if (!row) return ''
  const { prUrls, prStatus } = prInfoOf(row)
  const base = baseBranch || row.baseBranch || 'main'
  const lines = [
    'Perform a read-only code review of this worker branch. Do NOT edit files, switch branches, or make commits.',
  ]
  if (row.branch) lines.push(`Branch: ${row.branch}`)
  if (row.cwd && (row.worktree || row.cwd !== row.folder)) lines.push(`Worktree: ${row.cwd}`)
  else if (row.worktree) lines.push(`Worktree: ${row.worktree}`)
  lines.push(`Base diff target: ${base} (e.g. \`git diff ${base}...${row.branch || 'HEAD'}\` and \`git log ${base}..${row.branch || 'HEAD'}\`)`)
  if (prUrls.length) lines.push(`Linked PR/MR: ${prUrls.join(', ')}${prStatus ? ` (${prStatus})` : ''}`)
  lines.push('Inspect the diff, tests, and edge cases, and report any bugs, regressions, or missing checks.')
  return lines.join('\n').slice(0, maxChars)
}

/**
 * Build a prefilled prompt for a Project Cue using safe server-side placeholder interpolation.
 */
export function buildCuePrompt(cue, row = {}, { parent = '', maxChars = MAX_HANDOFF_PROMPT } = {}) {
  if (!cue?.prompt) return ''
  const effectiveParent = parent || row?.managerId || ''
  const marker = cue.role ? roleMarker(cue.role, cue.role === 'worker' ? effectiveParent : '') : ''
  const { primaryPr } = prInfoOf(row)
  const body = interpolateCue(cue.prompt, {
    project: row?.project || '',
    branch: row?.branch || '',
    worktree: row?.cwd || row?.worktree || '',
    initiative: row?.initiative || '',
    pr: primaryPr,
    parent: effectiveParent,
    handoff: row?.parked?.handoffNote || reportTextOf(row) || '',
  })
  return [marker, body].filter(Boolean).join(' ').slice(0, maxChars)
}
