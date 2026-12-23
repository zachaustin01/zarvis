// Blocked markers: ~/.zarvis/blocked/<sessionId>.json, written by hooks/zarvis-hook.mjs.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { SAFE_ID, zarvisHome } from './files.mjs'

export { SAFE_ID }
export const ZARVIS_HOME = zarvisHome()
export const BLOCKED_DIR = path.join(ZARVIS_HOME, 'blocked')
export const WORKING_DIR = path.join(ZARVIS_HOME, 'working')
export const ROLES_DIR = path.join(ZARVIS_HOME, 'roles') // role tags the hook found in a starting prompt
export const RUNS_DIR = path.join(ZARVIS_HOME, 'runs') // scheduled task runs the hook found in a starting prompt

// The marker shapes both hooks write. `session` is { sessionId, cwd, transcriptPath }.

/** A working or idle marker. The clock (`at`) carries over only while the state does; `promptAt` across every state. */
export function stateMarker(session, prev, now, state, extra = {}) {
  const at = Number(prev?.at)
  const keep = Number.isFinite(at) && at > 0 && (prev?.state ?? 'working') === state
  const promptAt = Number(prev?.promptAt)
  return { ...session, state, at: keep ? at : now, seen: now, ...(Number.isFinite(promptAt) && promptAt > 0 ? { promptAt } : {}), ...extra }
}

/** The blocked marker for a turn that ended waiting on the user's answer. */
export const questionMarker = (session, { tool = '', ask = '' }, now) => ({ ...session, kind: 'question', at: now, message: 'Waiting for your answer', tool, command: ask })

const str = (v, max = 2000) => (typeof v === 'string' ? v.slice(0, max) : '')

/** Validate one parsed marker. Returns a clean object or null. */
export function parseMarker(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (!SAFE_ID.test(raw.sessionId || '')) return null
  const at = Number(raw.at)
  if (!Number.isFinite(at) || at <= 0) return null
  const seen = Number(raw.seen)
  return {
    sessionId: raw.sessionId,
    at,
    kind: raw.kind === 'question' ? 'question' : 'permission',
    state: raw.state === 'idle' ? 'idle' : 'working',
    seen: Number.isFinite(seen) && seen > 0 ? seen : at, // working markers: last hook activity
    cwd: str(raw.cwd, 1000),
    message: str(raw.message),
    tool: str(raw.tool, 100),
    command: str(raw.command),
    transcriptPath: str(raw.transcriptPath, 1000),
    runtime: raw.runtime === 'antigravity' || String(raw.transcriptPath || '').includes('antigravity') ? 'antigravity' : 'claude',
    agentId: str(raw.agentId, 100),
    agentType: str(raw.agentType, 100),
    // Working markers of a finished turn (lib/review.mjs): the wrap_up recap, the last assistant text, and when the
    // user last sent a prompt (kept across turns a background task notification starts).
    recap: str(raw.recap, 300),
    lastText: str(raw.lastText, 300),
    ended: raw.ended === true, // SessionEnd kept a finished worker's idle marker: listed, but not running
    promptAt: Number.isFinite(Number(raw.promptAt)) && Number(raw.promptAt) > 0 ? Number(raw.promptAt) : 0,
    // When the finished turn ended, and whether no turn has finished for this marker (hooks/zarvis-hook.mjs resultStamp).
    resultAt: Number.isFinite(Number(raw.resultAt)) && Number(raw.resultAt) > 0 ? Number(raw.resultAt) : 0,
    noResult: raw.noResult === true,
  }
}

/** Read every marker in `dir`; unreadable or malformed files are skipped. */
export async function readMarkers(dir = BLOCKED_DIR) {
  let names = []
  try {
    names = await fsp.readdir(dir)
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    try {
      const m = parseMarker(JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')))
      if (m && `${m.sessionId}.json` === n) out.push(m)
    } catch {
      /* mid-write or junk */
    }
  }
  return out
}

export const HOOK_STALE_MS = 10 * 60 * 1000

/**
 * Is the hook writing? Judged only from the markers on disk: `live` when the newest hook activity
 * (a working marker's `seen`, a blocked marker's `at`) is within `staleMs`, `stale` when it is older,
 * `absent` when there are no markers at all (the hook never ran, or every session ended: not
 * distinguishable from here, so the UI says so rather than guessing).
 */
export function hookStatus(markers, now = Date.now(), staleMs = HOOK_STALE_MS) {
  let last = 0
  for (const m of markers) last = Math.max(last, m.seen || 0, m.at || 0)
  if (!last) return { status: 'absent', lastAt: 0 }
  return { status: now - last <= staleMs ? 'live' : 'stale', lastAt: last }
}
