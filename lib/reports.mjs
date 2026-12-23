// Structured worker reports: ~/.zarvis/reports/<sessionId>.json, written by `npm run report` (lib/reports-cli.mjs)
// or auto-extracted on Stop from the worker's structured closing block. Validated on write AND on read;
// a corrupt or missing file just yields null.
import fsp from 'node:fs/promises'
import path from 'node:path'
import { SAFE_ID } from './markers.mjs'

export const VALID_STATUSES = new Set(['ready_for_review', 'checkpoint', 'stuck'])
export const MAX_DONE = 240
export const MAX_BRANCH = 160
export const MAX_COMMIT = 140
export const MAX_COMMITS = 20
export const MAX_FIELD = 600

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g

/** Collapse whitespace and strip control characters to a single line capped at `max`. */
export function cleanLine(raw, max = MAX_DONE) {
  return String(raw ?? '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

/** Normalize a multi-word field (verified / unverified / openItems), keeping single spaces. */
export function cleanField(raw, max = MAX_FIELD) {
  return String(raw ?? '').replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

/** Normalize commits into an array of short single-line strings. */
export function cleanCommits(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/\r?\n|(?<=^|[^a-zA-Z0-9]),\s*/).map((s) => s.replace(/^[-*]\s+/, ''))
      : []
  const out = []
  for (const item of list) {
    const line = cleanLine(item, MAX_COMMIT)
    if (line) out.push(line)
    if (out.length >= MAX_COMMITS) break
  }
  return out
}

/** Validate and normalize a report object, or return null if invalid. */
export function parseReport(raw, expectedId = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const hasRawId = raw.sessionId !== undefined && raw.sessionId !== null && raw.sessionId !== ''
  const sessionId = hasRawId ? (typeof raw.sessionId === 'string' ? raw.sessionId : '') : expectedId
  if (!SAFE_ID.test(sessionId || '')) return null
  if (expectedId && sessionId !== expectedId) return null
  const status = typeof raw.status === 'string' ? raw.status.trim() : ''
  if (!VALID_STATUSES.has(status)) return null
  const done = cleanLine(raw.done, MAX_DONE)
  if (!done) return null
  const atNum = Number(raw.at)
  const at = Number.isFinite(atNum) && atNum > 0 ? Math.floor(atNum) : Date.now()
  return {
    sessionId,
    status,
    done,
    branch: cleanLine(raw.branch, MAX_BRANCH),
    commits: cleanCommits(raw.commits),
    verified: cleanField(raw.verified, MAX_FIELD),
    unverified: cleanField(raw.unverified, MAX_FIELD),
    openItems: cleanField(raw.openItems, MAX_FIELD),
    at,
    ...(raw.auto === true ? { auto: true } : {}), // extracted on Stop: a later turn's block replaces it
  }
}

export const reportsFile = (home, id) => path.join(home, 'reports', `${id}.json`)

/** Read one session's report, or null when missing/corrupt/invalid. Never throws. */
export async function readReport(home, id) {
  if (!SAFE_ID.test(id || '')) return null
  try {
    const raw = JSON.parse(await fsp.readFile(reportsFile(home, id), 'utf8'))
    return parseReport(raw, id)
  } catch {
    return null
  }
}

/** Read every session's valid report: { [sessionId]: report }. Never throws. */
export async function readAllReports(home) {
  let names = []
  try {
    names = await fsp.readdir(path.join(home, 'reports'))
  } catch {
    return {}
  }
  const out = {}
  for (const n of names) {
    if (!n.endsWith('.json')) continue
    const id = n.slice(0, -5)
    if (!SAFE_ID.test(id)) continue
    const rep = await readReport(home, id)
    if (rep) out[id] = rep
  }
  return out
}

/** Atomically validate and write ~/.zarvis/reports/<sessionId>.json. Throws with `.refusal` on invalid input. */
export async function writeReport(home, id, data, now = Date.now()) {
  if (!SAFE_ID.test(id || '')) throw Object.assign(new Error('bad session id'), { refusal: true })
  const report = parseReport({ ...data, sessionId: id, at: data?.at ?? now }, id)
  if (!report) {
    throw Object.assign(new Error('invalid report: requires valid status and non-empty summary'), { refusal: true })
  }
  const file = reportsFile(home, id)
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(report))
  await fsp.rename(tmp, file)
  return report
}

/** Store the report found in a turn's closing text. One the session wrote itself (`npm run report`) always wins. */
export async function writeExtractedReport(home, id, text) {
  const parsed = parseStructuredReport(text)
  if (!parsed) return
  const prev = await readReport(home, id)
  if (!prev || prev.auto) await writeReport(home, id, { ...parsed, auto: true })
}

/** Remove a session's report file (turn start or SessionEnd). Never throws. */
export async function clearReport(home, id) {
  if (!SAFE_ID.test(id || '')) return
  try {
    await fsp.rm(reportsFile(home, id), { force: true })
  } catch {
    /* ignore */
  }
}

const FIELD_HEADER_RE = /^\s*(?:[-*]\s+)?(?:\*\*|__)?(Done|Branch|Commits|Verified|Only checked in code|Open items)(?:\*\*|__)?\s*:\s*(.*)$/i
const FIELD_MAP = {
  done: 'done',
  branch: 'branch',
  commits: 'commits',
  verified: 'verified',
  'only checked in code': 'unverified',
  'open items': 'openItems',
}

/**
 * Pure parser for the `zarvis-worker` structured closing block:
 *   Done: / Branch: / Commits: / Verified: / Only checked in code: / Open items:
 * Matches when `Done:` (non-empty) plus at least one other recognized field appear.
 * Returns `{ status: 'ready_for_review', done, branch, commits, verified, unverified, openItems }` or null.
 */
export function parseStructuredReport(text) {
  if (typeof text !== 'string' || !text.trim()) return null
  const lines = text.split(/\r?\n/)
  const seen = new Set()
  const buf = { done: '', branch: '', commits: [], verified: '', unverified: '', openItems: '' }
  let current = ''

  const appendText = (key, val) => {
    const clean = val.replace(/^\*\*|\*\*$/g, '').trim()
    if (!clean) return
    if (key === 'commits') {
      const item = clean.replace(/^[-*]\s+/, '').trim()
      if (item) buf.commits.push(item)
    } else if (key === 'done' || key === 'branch') {
      if (!buf[key]) buf[key] = clean
    } else {
      buf[key] = buf[key] ? `${buf[key]} ${clean}` : clean
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (/^```/.test(trimmed)) {
      current = ''
      continue
    }
    const m = FIELD_HEADER_RE.exec(rawLine)
    if (m) {
      const key = FIELD_MAP[m[1].toLowerCase()]
      seen.add(key)
      current = key
      const inline = m[2].replace(/^(?:\*\*|__)\s*/, '').trim()
      appendText(key, inline)
      continue
    }
    if (!trimmed) {
      current = ''
      continue
    }
    if (current) appendText(current, trimmed)
  }

  const done = cleanLine(buf.done, MAX_DONE)
  if (!seen.has('done') || !done || seen.size < 2) return null

  return {
    status: 'ready_for_review',
    done,
    branch: cleanLine(buf.branch, MAX_BRANCH),
    commits: cleanCommits(buf.commits),
    verified: cleanField(buf.verified, MAX_FIELD),
    unverified: cleanField(buf.unverified, MAX_FIELD),
    openItems: cleanField(buf.openItems, MAX_FIELD),
  }
}
