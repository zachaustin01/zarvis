// Configured is not firing: is Claude Code actually running the Zarvis hooks? Shared by `npm run doctor`
// (a warning) and `npm run setup -- --mode auto` (a reason to pick plugin mode when no policy file explains it).
//
// The symptom: Claude transcripts are being written, but no Claude hook marker appears. Sessions that ended clear
// their markers (SessionEnd -> done), so only a session whose transcript moved in the last few minutes counts, and
// only when no Claude signal at all arrived for a while.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { readMarkers, hookStatus } from './markers.mjs'

export const CLAUDE_SILENT_MS = 30 * 60 * 1000
export const CLAUDE_ACTIVE_MS = 10 * 60 * 1000

/** Claude Code transcripts (top-level <project>/<sessionId>.jsonl) written within `windowMs`: [{ sessionId, mtime }]. */
export async function recentClaudeTranscripts(projectsDir, now, windowMs = CLAUDE_ACTIVE_MS) {
  const out = []
  const projects = await fsp.readdir(projectsDir, { withFileTypes: true }).catch(() => [])
  for (const p of projects) {
    if (!p.isDirectory()) continue
    const dir = path.join(projectsDir, p.name)
    const files = await fsp.readdir(dir).catch(() => [])
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue
      const st = await fsp.stat(path.join(dir, f)).catch(() => null)
      if (st && now - st.mtimeMs <= windowMs) out.push({ sessionId: f.slice(0, -'.jsonl'.length), mtime: st.mtimeMs })
    }
  }
  return out
}

/**
 * { silent, active, unmarked, claudeLast } from the hook markers and the transcripts. `markers` defaults to the
 * blocked/ and working/ markers under `zarvisHome`. `silent` is true when some recently active Claude session has
 * no marker and no Claude signal arrived within CLAUDE_SILENT_MS.
 */
export async function claudeHookFiring({ projectsDir, zarvisHome, markers, now = Date.now() }) {
  const all = markers ?? [...(await readMarkers(path.join(zarvisHome, 'blocked'))), ...(await readMarkers(path.join(zarvisHome, 'working')))]
  const claudeLast = hookStatus(all.filter((m) => (m.runtime || 'claude') === 'claude'), now).lastAt
  const active = await recentClaudeTranscripts(projectsDir, now)
  const marked = new Set(all.map((m) => m.sessionId))
  const unmarked = active.filter((t) => !marked.has(t.sessionId))
  return { silent: unmarked.length > 0 && (!claudeLast || now - claudeLast > CLAUDE_SILENT_MS), active, unmarked, claudeLast }
}
