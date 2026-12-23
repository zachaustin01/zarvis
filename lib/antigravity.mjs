// Antigravity's files under ~/.gemini (and ANTIGRAVITY_HOME), read-only: transcripts, titles, workspace
// directories, models and subagent roots. lib/sessions.mjs re-exports all of it.
import fsp from 'node:fs/promises'
import fs, { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { UUID } from './text.mjs'

/** The three Antigravity apps' data directories. */
export const GEMINI_DIRS = ['antigravity', 'antigravity-cli', 'antigravity-ide'].map((app) => path.join(os.homedir(), '.gemini', app))

/** Every data directory to look in: ANTIGRAVITY_HOME first when set. */
const dataDirs = () => [...(process.env.ANTIGRAVITY_HOME ? [process.env.ANTIGRAVITY_HOME] : []), ...GEMINI_DIRS]

/** Where `parts` may be, the directory a hook-reported `.../brain/...` path points into first. */
function candidatesFor(candidatePath, ...parts) {
  const brainIdx = candidatePath ? candidatePath.search(/[/\\]brain[/\\]/) : -1
  return [...(brainIdx !== -1 ? [candidatePath.slice(0, brainIdx)] : []), ...dataDirs()].map((dir) => path.join(dir, ...parts))
}

/** Parse title from Antigravity session annotation file (.pbtxt). */
export function parsePbtxtTitle(content) {
  if (typeof content !== 'string') return ''
  const m = /title\s*:\s*"((?:[^"\\]|\\.)*)"/s.exec(content)
  if (!m) return ''
  try {
    return JSON.parse(`"${m[1]}"`).trim()
  } catch {
    return m[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
  }
}

/** Extract map of sessionId -> workspace directory from Antigravity protobuf summary store buffer. */
function extractAntigravityCwdsFromBuffer(buf) {
  const out = new Map()
  if (!buf || !buf.length) return out
  const text = buf.toString('latin1')
  const re = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/gi
  let m
  while ((m = re.exec(text)) !== null) {
    const sid = m[1].toLowerCase()
    const idx = m.index + m[0].length
    if (idx < buf.length) {
      const len = buf[idx]
      if (len > 7 && idx + 1 + len <= buf.length) {
        const uri = buf.toString('utf8', idx + 1, idx + 1 + len)
        if (uri.startsWith('file://')) {
          out.set(sid, uri.slice(7))
        }
      }
    }
  }
  return out
}

/** Synchronous lookup of Antigravity session working directories. */
export function readAntigravityCwdsSync() {
  for (const dir of GEMINI_DIRS) {
    const f = path.join(dir, 'agyhub_summaries_proto.pb')
    try {
      if (fs.existsSync(f)) {
        return extractAntigravityCwdsFromBuffer(fs.readFileSync(f))
      }
    } catch {
      /* not found or unreadable */
    }
  }
  return new Map()
}

let DatabaseSync = null
try {
  const mod = await import('node:sqlite')
  DatabaseSync = mod.DatabaseSync
} catch {
  /* node:sqlite unavailable in this environment */
}

/** Extract model id from Antigravity SQLite gen_metadata row. */
export function extractModelFromGenMetadata(raw) {
  if (!raw) return null
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  // Field 19 (str): model id in generation proto (key: (19 << 3) | 2 = 154 = 0x9a 0x01)
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] === 0x9a && buf[i + 1] === 0x01) {
      let len = buf[i + 2]
      let offset = i + 3
      if (len > 0 && offset + len <= buf.length) {
        const id = buf.toString('utf8', offset, offset + len)
        if (/^[a-zA-Z0-9_.-]+$/.test(id)) return id
      }
    }
  }
  // Field 21 (str): UI display name, e.g. "Gemini 4 Argon (High)" (key: (21 << 3) | 2 = 170 = 0xaa 0x01)
  for (let i = 0; i < buf.length - 2; i++) {
    if (buf[i] === 0xaa && buf[i + 1] === 0x01) {
      let len = buf[i + 2]
      let offset = i + 3
      if (len > 0 && offset + len <= buf.length) {
        const name = buf.toString('utf8', offset, offset + len)
        if (name) {
          const m = name.match(/Gemini\s+(\d+(?:\.\d+)?)\s+([A-Za-z]+)/i)
          if (m) return `gemini-${m[1]}-${m[2].toLowerCase()}`
        }
      }
    }
  }
  return null
}

/** Candidates for Antigravity SQLite conversation database for a given session. */
export function getAntigravityDbCandidates(sessionId, candidatePath = '') {
  if (!sessionId || typeof sessionId !== 'string') return []
  return candidatesFor(candidatePath, 'conversations', `${sessionId}.db`)
}

/** Synchronously read selected model for an Antigravity session from its SQLite store. */
export function readAntigravitySessionModel(sessionId, candidatePath = '') {
  if (!DatabaseSync || !sessionId) return null
  for (const dbPath of getAntigravityDbCandidates(sessionId, candidatePath)) {
    try {
      if (!existsSync(dbPath)) continue
      const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
      try {
        const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC LIMIT 1').get()
        if (row?.data) {
          const m = extractModelFromGenMetadata(row.data)
          if (m) return m
        }
      } finally {
        db.close()
      }
    } catch {
      /* corrupt, locked, or unreadable db: check next candidate */
    }
  }
  return null
}

const ROOT_CASCADE_KEY = Buffer.from('root_cascade_id')

/**
 * The `root_cascade_id` an Antigravity gen_metadata row carries (a subagent's root conversation), or null.
 * It is a map entry in field 1.20: `0a 0f "root_cascade_id" 12 <len> <uuid>`.
 */
export function extractRootCascadeId(raw) {
  if (!raw) return null
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  let i = buf.indexOf(ROOT_CASCADE_KEY)
  while (i >= 2) {
    const v = i + ROOT_CASCADE_KEY.length
    if (buf[i - 2] === 0x0a && buf[i - 1] === ROOT_CASCADE_KEY.length && buf[v] === 0x12) {
      const len = buf[v + 1]
      if (len && v + 2 + len <= buf.length) {
        const id = buf.toString('utf8', v + 2, v + 2 + len)
        if (UUID.test(id)) return id.toLowerCase()
      }
    }
    i = buf.indexOf(ROOT_CASCADE_KEY, i + 1)
  }
  return null
}

const rootCascadeCache = new Map() // db path -> { mtime, root }

/**
 * The root conversation an Antigravity session was spawned under (`invoke_subagent`), or null for a top-level
 * session (no root, or the root is itself). Cached per db file by mtime, so rescans do not reopen SQLite.
 */
export function readAntigravityRootCascadeId(sessionId, candidatePath = '') {
  if (!DatabaseSync || !sessionId) return null
  for (const dbPath of getAntigravityDbCandidates(sessionId, candidatePath)) {
    let mtime
    try {
      mtime = fs.statSync(dbPath).mtimeMs
    } catch {
      continue
    }
    const hit = rootCascadeCache.get(dbPath)
    let root = hit && hit.mtime === mtime ? hit.root : undefined
    // A root never changes once written: a positive hit is kept whatever the mtime.
    if (root === undefined && hit?.root) root = hit.root
    if (root === undefined) {
      root = null
      try {
        const db = new DatabaseSync(dbPath, { open: true, readOnly: true })
        try {
          const row = db.prepare('SELECT data FROM gen_metadata ORDER BY idx ASC LIMIT 1').get()
          if (row?.data) root = extractRootCascadeId(row.data)
        } finally {
          db.close()
        }
      } catch {
        /* corrupt, locked, or unreadable db: retried when its mtime changes */
      }
      rootCascadeCache.set(dbPath, { mtime, root })
    }
    return root && root !== sessionId.toLowerCase() ? root : null
  }
  return null
}

/** Candidates for Antigravity annotations file for a given session. */
function getAntigravityCandidatePaths(sessionId, candidatePath = '') {
  if (!sessionId || typeof sessionId !== 'string') return []
  return candidatesFor(candidatePath, 'annotations', `${sessionId}.pbtxt`)
}

/** Candidate transcript paths for an Antigravity session. */
export function getAntigravityTranscriptCandidates(sessionId, candidatePath = '') {
  if (!sessionId || typeof sessionId !== 'string') return []
  const own = candidatePath && candidatePath.endsWith('.jsonl') && !/[/\\]brain[/\\]/.test(candidatePath) ? [candidatePath] : []
  return [...own, ...candidatesFor(candidatePath, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')]
}

/** Synchronous check if an Antigravity transcript exists. */
export function hasAntigravityTranscriptSync(sessionId, candidatePath = '') {
  for (const f of getAntigravityTranscriptCandidates(sessionId, candidatePath)) {
    try {
      if (fs.existsSync(f)) return f
    } catch {
      /* ignore */
    }
  }
  return ''
}

/** Extract title from the head bytes of an Antigravity transcript buffer/string. */
export function extractAntigravityTitleFromHead(rawText) {
  if (!rawText || typeof rawText !== 'string') return ''
  const lines = rawText.split('\n')
  for (const l of lines) {
    if (!l.trim()) continue
    let r
    try {
      r = JSON.parse(l)
    } catch {
      continue
    }
    if (r.customTitle || r.aiTitle || (r.type === 'summary' && r.summary)) {
      return (r.customTitle || r.aiTitle || r.summary).slice(0, 80)
    }
    if (r.type === 'user' && typeof r.message?.content === 'string' && !r.message.content.startsWith('<')) {
      return r.message.content.replace(/\s+/g, ' ').trim().slice(0, 80)
    }
    if ((r.type === 'USER_INPUT' || r.source === 'USER_EXPLICIT') && typeof r.content === 'string') {
      const text = r.content.replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>[\s\S]*/i, '$1').replace(/\s+/g, ' ').trim()
      if (text && !text.startsWith('<')) return text.slice(0, 80)
    }
    if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      const sw = /\bsender=([A-Za-z0-9_-]{8,80})\b[\s\S]*?You have just started\.\s*Your assignment \(recorded on the board as #\d+ for (@[A-Za-z0-9_.-]+)\):\s*([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(r.content)
      if (sw) {
        const brief = sw[3].replace(/\s+/g, ' ').trim()
        return (brief ? `${sw[2]}: ${brief}` : sw[2]).slice(0, 80)
      }
      if (!r.content.includes('[swarm] new board message')) {
        const sub = /\[Message\][^\n]*\bsender=([A-Za-z0-9_-]{8,80})\b[^\n]*\scontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i.exec(r.content)
        if (sub) {
          const body = sub[2].trim()
          const firstLine = body.split('\n')[0].replace(/\s+/g, ' ').trim()
          if (firstLine && !firstLine.startsWith('<')) return firstLine.slice(0, 80)
        }
      }
    }
  }
  return ''
}

/** Synchronous lookup for Antigravity transcript title. */
export function findAntigravityTranscriptTitleSync(sessionId, candidatePath = '') {
  for (const f of getAntigravityTranscriptCandidates(sessionId, candidatePath)) {
    try {
      if (fs.existsSync(f)) {
        let fd
        try {
          fd = fs.openSync(f, 'r')
          const buf = Buffer.alloc(128 * 1024)
          const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0)
          const text = buf.toString('utf8', 0, bytesRead)
          const title = extractAntigravityTitleFromHead(text)
          if (title) return title
        } finally {
          if (fd !== undefined) try { fs.closeSync(fd) } catch {}
        }
      }
    } catch {
      /* ignore */
    }
  }
  return ''
}

/** Synchronous lookup for Antigravity session title from annotations. */
export function findAntigravityTitleSync(sessionId, candidatePath = '') {
  for (const f of getAntigravityCandidatePaths(sessionId, candidatePath)) {
    try {
      if (fs.existsSync(f)) {
        const title = parsePbtxtTitle(fs.readFileSync(f, 'utf8'))
        if (title) return title
      }
    } catch {
      /* not found or unreadable */
    }
  }
  return ''
}

/** Async lookup for Antigravity session title from annotations. */
export async function findAntigravityTitle(sessionId, candidatePath = '') {
  for (const f of getAntigravityCandidatePaths(sessionId, candidatePath)) {
    try {
      const content = await fsp.readFile(f, 'utf8')
      const title = parsePbtxtTitle(content)
      if (title) return title
    } catch {
      /* not found or unreadable */
    }
  }
  return ''
}

/** All brain candidate directories for Antigravity. */
export const getAntigravityBrainRoots = () => dataDirs().map((dir) => path.join(dir, 'brain'))

/** Scan all Antigravity sessions on disk across brain roots. */
export async function scanAntigravitySessions() {
  const roots = getAntigravityBrainRoots()
  const agyCwds = readAntigravityCwdsSync()
  const sessions = []
  const seen = new Set()
  for (const root of roots) {
    let ids
    try {
      ids = await fsp.readdir(root)
    } catch {
      continue
    }
    for (const id of ids) {
      if (!UUID.test(id) || seen.has(id)) continue
      const trFile = path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = await fsp.stat(trFile)
        seen.add(id)
        let title = findAntigravityTitleSync(id)
        if (!title) {
          title = findAntigravityTranscriptTitleSync(id, trFile)
        }
        sessions.push({
          sessionId: id,
          title: title || 'Antigravity session',
          cwd: agyCwds.get(id.toLowerCase()) || '',
          lastActivityAt: st.mtimeMs,
          runtime: 'antigravity',
          transcriptPath: trFile,
        })
      } catch {
        /* no transcript */
      }
    }
  }
  return sessions
}
