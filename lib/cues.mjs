// Project Cues: lightweight prompt-only templates stored in ~/.zarvis/cues.json.
// Global or scoped to a project name; capped at MAX_CUES (40) and MAX_CUE_PROMPT (2000) chars.
// Never executed as shell commands by Zarvis.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { zarvisHome } from './claims.mjs'
import { withLock, writeAtomic, readJsonStrict } from './store.mjs'

export const MAX_CUES = 40
export const MAX_CUE_PROMPT = 2000
export const MAX_CUE_NAME = 80
export const MAX_CUE_PROJECT = 80
export const CUE_ROLES = new Set(['', 'worker', 'manager'])
export const CUE_PLACEHOLDERS = new Set(['project', 'branch', 'worktree', 'initiative', 'pr', 'parent', 'handoff'])

export const cuesFile = (home = zarvisHome()) => path.join(home, 'cues.json')

// eslint-disable-next-line no-control-regex
const CTRL_INLINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
// eslint-disable-next-line no-control-regex
const CTRL_MULTILINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g

function cleanInline(raw, max) {
  return String(raw ?? '').replace(CTRL_INLINE, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim()
}

function cleanPrompt(raw, max = MAX_CUE_PROMPT) {
  return String(raw ?? '').replace(CTRL_MULTILINE, '').trim().slice(0, max).trim()
}

export function parseCue(raw) {
  if (!raw || typeof raw !== 'object') return null
  const name = cleanInline(raw.name, MAX_CUE_NAME)
  const prompt = cleanPrompt(raw.prompt, MAX_CUE_PROMPT)
  if (!name || !prompt) return null
  const project = cleanInline(raw.project || '', MAX_CUE_PROJECT)
  const role = CUE_ROLES.has(raw.role) ? raw.role : ''
  const createdAt = Number(raw.createdAt) || 0
  const updatedAt = Number(raw.updatedAt) || createdAt || 0
  return { name, project, role, prompt, createdAt, updatedAt }
}

const cuesOf = (raw) => (Array.isArray(raw) ? raw : Array.isArray(raw?.cues) ? raw.cues : []).map(parseCue).filter(Boolean).slice(0, MAX_CUES)

/** Read all cues from `<home>/cues.json`. Never throws on missing or corrupt files. */
export async function readCues(home = zarvisHome(), { project } = {}) {
  let list = []
  try {
    list = cuesOf(JSON.parse(await fsp.readFile(cuesFile(home), 'utf8')))
  } catch {
    return []
  }
  if (typeof project === 'string' && project.trim()) {
    const p = project.trim().toLowerCase()
    return list
      .filter((c) => !c.project || c.project.toLowerCase() === p)
      .sort((a, b) => Number(Boolean(b.project)) - Number(Boolean(a.project)))
  }
  return list
}

/** Run `fn(cues, write)` under the file's lock. Throws rather than overwrite a corrupt file. */
function update(home, fn) {
  const file = cuesFile(home)
  const write = (cues) => writeAtomic(file, JSON.stringify({ cues: cues.slice(0, MAX_CUES) }, null, 2) + '\n')
  return withLock(file, async () => fn(cuesOf(await readJsonStrict(file)), write))
}

/** Find a cue by name, preferring a project-scoped match over a global cue. */
export function findCue(cues, name, project = '') {
  const target = cleanInline(name, MAX_CUE_NAME).toLowerCase()
  if (!target) return null
  const proj = cleanInline(project, MAX_CUE_PROJECT).toLowerCase()
  if (proj) {
    const scoped = cues.find((c) => c.name.toLowerCase() === target && c.project.toLowerCase() === proj)
    if (scoped) return scoped
  }
  return cues.find((c) => c.name.toLowerCase() === target && !c.project) || cues.find((c) => c.name.toLowerCase() === target) || null
}

/** Add or update a cue in `<home>/cues.json`. */
export async function addCue(home = zarvisHome(), { name, project = '', role = '', prompt } = {}, now = Date.now()) {
  const cleanName = cleanInline(name, MAX_CUE_NAME)
  if (!cleanName) throw Object.assign(new Error('cue name is required'), { refusal: true })
  const cleanProj = cleanInline(project, MAX_CUE_PROJECT)
  const cleanRole = String(role || '').trim()
  if (!CUE_ROLES.has(cleanRole)) throw Object.assign(new Error('role must be worker or manager'), { refusal: true })
  const rawPrompt = String(prompt ?? '').replace(CTRL_MULTILINE, '').trim()
  if (!rawPrompt) throw Object.assign(new Error('cue prompt is required'), { refusal: true })
  if (rawPrompt.length > MAX_CUE_PROMPT) {
    throw Object.assign(new Error(`cue prompt exceeds ${MAX_CUE_PROMPT} characters (${rawPrompt.length})`), { refusal: true })
  }

  return update(home, async (cues, write) => {
    const idx = cues.findIndex((c) => c.name.toLowerCase() === cleanName.toLowerCase() && c.project.toLowerCase() === cleanProj.toLowerCase())
    if (idx < 0 && cues.length >= MAX_CUES) {
      throw Object.assign(new Error(`maximum of ${MAX_CUES} cues reached`), { refusal: true })
    }
    const prev = idx >= 0 ? cues[idx] : null
    const entry = {
      name: cleanName,
      project: cleanProj,
      role: cleanRole,
      prompt: rawPrompt,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    }
    if (idx >= 0) cues[idx] = entry
    else cues.push(entry)
    await write(cues)
    return entry
  })
}

/** Remove a cue by name (and optional project scope). Returns the removed cue or null. */
export async function removeCue(home = zarvisHome(), name, { project = '' } = {}) {
  const target = cleanInline(name, MAX_CUE_NAME).toLowerCase()
  if (!target) return null
  const proj = cleanInline(project, MAX_CUE_PROJECT).toLowerCase()
  if (!fs.existsSync(cuesFile(home))) return null
  return update(home, async (cues, write) => {
    const idx = cues.findIndex((c) => c.name.toLowerCase() === target && c.project.toLowerCase() === proj)
    if (idx < 0) return null
    const [removed] = cues.splice(idx, 1)
    await write(cues)
    return removed
  })
}

/**
 * Single-pass placeholder interpolation from trusted Zarvis session metadata.
 * Unknown placeholders are left literal.
 */
export function interpolateCue(template, vars = {}) {
  return String(template ?? '').replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    if (!CUE_PLACEHOLDERS.has(key)) return match
    return String(vars[key] ?? '')
  })
}
