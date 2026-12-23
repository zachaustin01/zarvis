// Read-only view of the Claude desktop app's session records and CLI transcripts.
import fsp from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { findAntigravityTitle, getAntigravityTranscriptCandidates } from './antigravity.mjs'
import { UUID } from './text.mjs'

export * from './antigravity.mjs'
export { UUID }

const HOME = os.homedir()

export const DESKTOP_ID = /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Electron userData of the desktop app; differs per OS (same candidates Bot Crossing uses). */
function desktopDataDir() {
  if (process.platform === 'win32') {
    const roaming = path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Claude')
    return roaming
  }
  if (process.platform === 'linux') return path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, '.config'), 'Claude')
  const support = path.join(HOME, 'Library', 'Application Support')
  const candidates = [path.join(support, 'Claude-3p'), path.join(support, 'Claude')]
  return candidates.find((d) => existsSync(path.join(d, 'claude-code-sessions'))) || candidates[1]
}

export const DESKTOP_SESSIONS = process.env.ZARVIS_DESKTOP_SESSIONS || path.join(desktopDataDir(), 'claude-code-sessions')
export const CLI_PROJECTS = process.env.ZARVIS_CLI_PROJECTS || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects')

/** Whether the desktop app archived this record. It has written the flag as a boolean and as a string. */
export const isArchived = (r) => r.isArchived === true || r.isArchived === 'True'

const dirs = async (d) => {
  try {
    return (await fsp.readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name))
  } catch {
    return []
  }
}

/** Desktop records (account/org/local_*.json) plus ids the app has deleted. Cached by mtime. */
const recordCache = new Map()
export async function scanDesktopRecords(root = DESKTOP_SESSIONS) {
  const records = []
  const deleted = new Set()
  for (const account of await dirs(root)) {
    for (const org of await dirs(account)) {
      let names = []
      try {
        names = await fsp.readdir(org)
      } catch {
        continue
      }
      for (const n of names) {
        const del = /^deleted_(.+)$/.exec(n)
        if (del) {
          deleted.add(del[1])
          continue
        }
        if (!n.startsWith('local_') || !n.endsWith('.json')) continue
        const file = path.join(org, n)
        try {
          const st = await fsp.stat(file)
          const hit = recordCache.get(file)
          if (hit && hit.mtime === st.mtimeMs) {
            records.push(hit.rec)
            continue
          }
          const rec = JSON.parse(await fsp.readFile(file, 'utf8'))
          recordCache.set(file, { mtime: st.mtimeMs, rec })
          records.push(rec)
        } catch {
          /* mid-write */
        }
      }
    }
  }
  return { records, deleted }
}

/** Find transcript for a session across Claude and Antigravity locations. */
export async function findTranscript(sessionId, root = CLI_PROJECTS, candidatePath = '') {
  if (!UUID.test(sessionId)) return null
  if (candidatePath) {
    try {
      const st = await fsp.stat(candidatePath)
      return { file: candidatePath, mtime: st.mtimeMs }
    } catch {
      /* candidate not found */
    }
  }
  for (const d of await dirs(root)) {
    const f = path.join(d, `${sessionId}.jsonl`)
    try {
      const st = await fsp.stat(f)
      return { file: f, mtime: st.mtimeMs }
    } catch {
      /* not here */
    }
  }
  for (const f of getAntigravityTranscriptCandidates(sessionId)) {
    try {
      const st = await fsp.stat(f)
      return { file: f, mtime: st.mtimeMs }
    } catch {
      /* not here */
    }
  }
  return null
}

/** cwd, git branch, title-ish string, and swarm spawnedFrom from the head of a transcript. */
export async function transcriptMeta(file, sessionId = '') {
  let sid = sessionId
  if (!sid && typeof file === 'string') {
    const m = /[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[/\\]/i.exec(file)
    if (m) sid = m[1]
  }
  const agyTitle = sid ? await findAntigravityTitle(sid, file) : ''
  const head = await headMeta(file)
  return { ...head, title: agyTitle || head.title }
}

const headCache = new Map() // file -> { key: 'mtime:size', meta }

/** What the transcript's own head says, cached by mtime + size; all empty when unreadable. */
async function headMeta(file) {
  const meta = { cwd: '', gitBranch: '', title: '', spawnedFrom: '' }
  let fh
  try {
    const st = await fsp.stat(file)
    const key = `${st.mtimeMs}:${st.size}`
    const hit = headCache.get(file)
    if (hit?.key === key) return hit.meta
    fh = await fsp.open(file, 'r')
    const buf = Buffer.alloc(128 * 1024)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const rawLines = buf.toString('utf8', 0, bytesRead).split('\n')
    const lines = bytesRead === buf.length || rawLines[rawLines.length - 1] === '' ? rawLines.slice(0, -1) : rawLines
    for (const l of lines) {
      let r
      try {
        r = JSON.parse(l)
      } catch {
        continue
      }
      if (!meta.cwd && (r.cwd || r.workspacePaths?.[0])) meta.cwd = r.cwd || r.workspacePaths[0]
      if (!meta.gitBranch && r.gitBranch && r.gitBranch !== 'HEAD') meta.gitBranch = r.gitBranch
      if (!meta.title) meta.title = r.customTitle || r.aiTitle || (r.type === 'summary' && r.summary) || ''
      if (!meta.title && r.type === 'user' && typeof r.message?.content === 'string' && !r.message.content.startsWith('<')) {
        meta.title = r.message.content.replace(/\s+/g, ' ').slice(0, 80)
      }
      if (!meta.title && (r.type === 'USER_INPUT' || r.source === 'USER_EXPLICIT') && typeof r.content === 'string') {
        const text = r.content.replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>[\s\S]*/i, '$1').replace(/\s+/g, ' ').trim()
        if (text && !text.startsWith('<')) {
          meta.title = text.slice(0, 80)
        }
      }
      if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
        const sw = /\bsender=([A-Za-z0-9_-]{8,80})\b[\s\S]*?You have just started\.\s*Your assignment \(recorded on the board as #\d+ for (@[A-Za-z0-9_.-]+)\):\s*([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(r.content)
        if (sw) {
          if (!meta.spawnedFrom) meta.spawnedFrom = sw[1]
          if (!meta.title) {
            const brief = sw[3].replace(/\s+/g, ' ').trim()
            meta.title = (brief ? `${sw[2]}: ${brief}` : sw[2]).slice(0, 80)
          }
        } else if (!r.content.includes('[swarm] new board message')) {
          const sub = /\[Message\][^\n]*\bsender=([A-Za-z0-9_-]{8,80})\b[^\n]*\scontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(r.content)
          if (sub) {
            if (!meta.spawnedFrom) meta.spawnedFrom = sub[1]
            if (!meta.title) {
              const body = sub[2].trim()
              const firstLine = body.split('\n')[0].replace(/\s+/g, ' ').trim()
              if (firstLine && !firstLine.startsWith('<')) {
                meta.title = firstLine.slice(0, 80)
              }
            }
          }
        }
      }
    }
    if (headCache.size > 2000) headCache.clear()
    headCache.set(file, { key, meta })
  } catch {
    /* unreadable */
  } finally {
    await fh?.close()
  }
  return meta
}

/** Current branch of a checkout by reading .git/HEAD (handles worktree `.git` files). */
export async function gitBranchOf(cwd) {
  try {
    let gitDir = path.join(cwd, '.git')
    const st = await fsp.stat(gitDir)
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(await fsp.readFile(gitDir, 'utf8'))
      if (!m) return ''
      gitDir = path.resolve(cwd, m[1].trim())
    }
    const head = (await fsp.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
    return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] || ''
  } catch {
    return ''
  }
}
