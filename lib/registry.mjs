// The role registry as the server and the park CLI both see it: tags the hook found in a starting
// prompt, overridden by hand-set ones in state.json.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { ROLES_DIR, RUNS_DIR } from './markers.mjs'
import { ROLES } from './roles.mjs'
import { isSafeId, readJsonSync } from './files.mjs'

/**
 * One session's registry entry without listing anything (sync, for the hooks and the claim guard): a role set by
 * hand in state.json wins over the tag the hook recorded in roles/. Unreadable files read as none.
 */
function roleEntry(home, sessionId) {
  const byHand = readJsonSync(path.join(home, 'state.json'))?.roles?.[sessionId]
  return byHand && typeof byHand === 'object' ? byHand : readJsonSync(path.join(home, 'roles', `${sessionId}.json`))
}

/** 'interface' | 'manager' | 'worker' | '' (also for a hand-set 'none'). */
export function roleOf(home, sessionId) {
  const role = isSafeId(sessionId) ? roleEntry(home, sessionId)?.role : ''
  return ROLES.includes(role) ? role : ''
}

/** The session's own manager, or ''. */
export function managerOf(home, sessionId) {
  const parent = roleEntry(home, sessionId)?.parent
  return isSafeId(parent) && parent !== sessionId ? parent : ''
}

/**
 * Role tags: ones the hook found in a starting prompt, overridden by hand-set ones. A scheduled task's run
 * also carries `task` and `runAt` (see readScheduledRuns), whatever its role; an untagged run has role ''. A worker
 * briefed `Reporting: manager needed` carries `reporting: 'manager'` (lib/review.mjs: never ready for the user's review).
 */
export async function roleRegistry(state, runsDir = RUNS_DIR) {
  const tags = {}
  for (const t of await readRoleTags()) tags[t.sessionId] = { role: t.role, parent: t.parent, ...(t.reporting === 'manager' ? { reporting: 'manager' } : {}) }
  const out = { ...tags, ...state.roles }
  for (const r of await readScheduledRuns(runsDir)) out[r.sessionId] = { role: '', parent: '', ...out[r.sessionId], task: r.task, runAt: r.at }
  return out
}

/** Scheduled task runs the hook recorded: [{ sessionId, task, run, at }]. */
export async function readScheduledRuns(runsDir = RUNS_DIR) {
  let names = []
  try {
    names = await fsp.readdir(runsDir)
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    try {
      const r = JSON.parse(await fsp.readFile(path.join(runsDir, n), 'utf8'))
      if (typeof r.task === 'string' && r.task && `${r.sessionId}.json` === n) out.push({ ...r, at: Number(r.at) || 0 })
    } catch {
      /* mid-write or junk */
    }
  }
  return out
}

export async function readRoleTags() {
  let names = []
  try {
    names = await fsp.readdir(ROLES_DIR)
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    try {
      const t = JSON.parse(await fsp.readFile(path.join(ROLES_DIR, n), 'utf8'))
      if (ROLES.includes(t.role) && `${t.sessionId}.json` === n) out.push(t)
    } catch {
      /* mid-write or junk */
    }
  }
  return out
}
