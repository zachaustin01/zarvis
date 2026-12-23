/**
 * Shared fail-safe utilities for Zarvis lifecycle hooks (Claude Code and Antigravity).
 * Must never throw unexpectedly or write to stdout/stderr on its own.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

export const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/
export const TAIL_BYTES = 256 * 1024
export const HEAD_BYTES = 32 * 1024
export const GUARD_TIMEOUT_MS = 400

/** Resolve ZARVIS_HOME dynamically so in-process tests can override it. */
export function getHome() {
  return process.env.ZARVIS_HOME || path.join(os.homedir(), '.zarvis')
}

/** Validate a session or agent ID before using it in file paths. */
export function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID.test(id)
}

/** Read up to `maxBytes` from the tail of a file as UTF-8. */
export async function readTail(file, maxBytes = TAIL_BYTES) {
  const fh = await fsp.open(file, 'r')
  try {
    const { size } = await fh.stat()
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

/** Read up to `maxBytes` from the head of a file as UTF-8. */
export async function readHead(file, maxBytes = HEAD_BYTES) {
  const fh = await fsp.open(file, 'r')
  try {
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    await fh.close()
  }
}

/** Read and parse a JSON marker file, returning null on missing or malformed input. */
export async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

/** Atomically write a JSON marker file via a PID-scoped temp file and rename. */
export async function writeAtomic(file, marker) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await fsp.writeFile(tmp, JSON.stringify(marker))
  await fsp.rename(tmp, file)
}

/** Remove a marker file if present; never throws if missing. */
export async function clearMarker(file) {
  await fsp.rm(file, { force: true })
}

const SUMMARY_MAX = 300
/** One line of at most SUMMARY_MAX characters: what a card shows. */
export const summaryLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, SUMMARY_MAX)

/** Read and parse JSON from stdin (or a stream), returning null on invalid JSON. */
export async function readStdinJson(stream = process.stdin) {
  const chunks = []
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

const ROLE_TAG_START_RE =
  /^\s*\[zarvis:\s*role=(interface|manager|worker)(?:\s+parent=([A-Za-z0-9_-]{8,80}))?\s*\]/i
const ROLE_TAG_MULTILINE_RE =
  /(?:^|\n)\s*(?:@[A-Za-z0-9_.-]+\s+)*\[zarvis:\s*role=(interface|manager|worker)(?:\s+parent=([A-Za-z0-9_-]{8,80}))?\s*\]/i

/** Strip leading `<system-reminder>` blocks injected before the user's text. */
export function stripLeadingSystemReminders(text) {
  return typeof text === 'string' ? text.replace(/^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/, '') : ''
}

/**
 * Strip a leading `<pasted_content id="...">` opening tag. The desktop app wraps text the user pasted
 * as the whole message in that block, so a pasted role prompt starts with the tag, not the role marker.
 */
export function stripLeadingPasteWrapper(text) {
  return typeof text === 'string' ? text.replace(/^\s*<pasted_content(?:\s+id="[^"]*")?\s*>/, '') : ''
}

const BACKGROUND_RE = /^\s*Background \(from the session that started this one\):[ \t]*\r?\n/

/**
 * A session started from another one gets `Background (from the session that started this one):`, the
 * background, then a `Task:` line and the brief. Returns the brief, so its role tag counts as the start of
 * the prompt. Only a prompt that opens with that header is touched. The separator is a `Task:` line after a
 * blank line, outside code fences, with a role tag at the start of the next text: the background is free
 * text and may hold `Task:` lines or quote a tag. If two such places name different roles or parents, one
 * of them is a quote and there is no telling which, so the text comes back unchanged (no tag is read).
 */
export function stripLeadingBackground(text) {
  if (typeof text !== 'string') return ''
  if (!BACKGROUND_RE.test(text)) return text
  const lines = text.split(/\r?\n/)
  const briefs = []
  const tags = new Set()
  let fenced = false
  for (let i = 1; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced
    if (fenced || lines[i].trimEnd() !== 'Task:' || lines[i - 1].trim()) continue
    const brief = lines.slice(i + 1).join('\n').replace(/^(?:[ \t]*\n)+/, '')
    const m = brief.startsWith('[') && ROLE_TAG_START_RE.exec(brief)
    if (!m) continue
    briefs.push(brief)
    tags.add(`${m[1].toLowerCase()} ${m[2] || ''}`)
  }
  return tags.size === 1 ? briefs[0] : text
}

const SCHEDULED_TASK_RE =
  /^\s*<scheduled-task\s+name="([^"<>]{1,64})"\s+file="([^"<>]{1,512}[\\/]SKILL\.md)"((?:\s+[A-Za-z_-]+="[^"<>]*")*)\s*>\n([\s\S]*)\n<\/scheduled-task>\s*$/
const SKILL_MAX_BYTES = 256 * 1024

/**
 * A Claude Code scheduled task's run: the app wraps the task's prompt in
 * `<scheduled-task name="..." file=".../SKILL.md">`, after any leading `<system-reminder>` blocks.
 * Returns { task, file, run, inner } (`run` is the optional run id attribute, `inner` the envelope's
 * text), or null for any other prompt. Only the envelope's attributes are read, never the app's
 * preamble inside it, whose wording changes between runs started by the schedule or by hand.
 */
export function parseScheduledTask(text) {
  const m = SCHEDULED_TASK_RE.exec(stripLeadingSystemReminders(text))
  if (!m) return null
  return { task: m[1], file: m[2], run: /\brun="([^"<>]*)"/.exec(m[3])?.[1] || '', inner: m[4] }
}

function readSkillFile(file) {
  if (fs.statSync(file).size > SKILL_MAX_BYTES) return ''
  return fs.readFileSync(file, 'utf8')
}

/**
 * Unwrap a scheduled task's envelope (see `parseScheduledTask`) to the task's own text, so a role tag
 * on the task's first line counts as the start of the prompt. The app puts its own preamble (and
 * sometimes a run history) before the task text, so rather than matching that, this reads the task
 * file the envelope names, drops its frontmatter, and returns that body when the envelope ends with
 * it. Anything else (no envelope, an unreadable file, a body the envelope does not end with) comes
 * back unchanged, so no role tag is read from it.
 */
export function stripScheduledTaskWrapper(text, readFile = readSkillFile) {
  if (typeof text !== 'string') return ''
  const st = parseScheduledTask(text)
  if (!st) return text
  let body
  try {
    body = String(readFile(st.file) || '')
      .replace(/\r\n/g, '\n')
      .replace(/^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/, '')
      .trim()
  } catch {
    return text
  }
  return body && st.inner.trimEnd().endsWith(body) ? body : text
}

/** Record a scheduled task's run as `<runsDir>/<id>.json` ({ sessionId, task, run, at }); first write wins. */
export async function writeScheduledRun(runsDir, id, st, now = Date.now()) {
  if (!st?.task || !isSafeId(id)) return
  await fsp.mkdir(runsDir, { recursive: true })
  try {
    await fsp.writeFile(path.join(runsDir, `${id}.json`), JSON.stringify({ sessionId: id, task: st.task, run: st.run || '', at: now }), { flag: 'wx' })
  } catch {
    /* already recorded */
  }
}

/**
 * Parse a `[zarvis: role=...]` tag from prompt text.
 * By default only matches at the very start of the text; `multiline: true` also allows
 * line-start tags and leading `@mention` prefixes (used by Antigravity swarm/board prompts).
 */
export function parseRoleTag(text, sessionId, now = Date.now(), { multiline = false } = {}) {
  const re = multiline ? ROLE_TAG_MULTILINE_RE : ROLE_TAG_START_RE
  const m = re.exec(text)
  return m ? { sessionId, role: m[1].toLowerCase(), parent: m[2] || '', at: now } : null
}

/**
 * Atomically claim the first-prompt sentinel (`<id>.first`) in `rolesDir`.
 * Returns true only for the first caller that creates the sentinel.
 */
export async function claimFirstPrompt(rolesDir, id) {
  await fsp.mkdir(rolesDir, { recursive: true })
  try {
    await fsp.writeFile(path.join(rolesDir, `${id}.first`), '', { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

/** Write `<id>.json` in `rolesDir` with `wx` so the first role tag wins; ignores existing/errors. */
export async function writeRoleTag(rolesDir, id, tag) {
  if (!tag) return
  await fsp.mkdir(rolesDir, { recursive: true })
  try {
    await fsp.writeFile(path.join(rolesDir, `${id}.json`), JSON.stringify(tag), { flag: 'wx' })
  } catch {
    /* already tagged: the first marker wins */
  }
}

/**
 * Emit at most one `warn` ticker event per worker session when its transcript context reaches
 * `workerWarnTokens(home, env)` (default 200k; 0 disables). Fail-silent: never disturbs the session.
 */
export async function checkWorkerContextWarn({
  sessionId,
  transcriptPath,
  home = getHome(),
  env = process.env,
  now = Date.now(),
} = {}) {
  try {
    if (!isSafeId(sessionId) || typeof transcriptPath !== 'string' || !transcriptPath) return false
    const { workerWarnTokens, contextTokens, compactTokens } = await import('./context.mjs')
    const threshold = workerWarnTokens(home, env)
    if (!(threshold > 0)) return false

    const state = await readJson(path.join(home, 'state.json'))
    const stateRole = state?.roles?.[sessionId]?.role
    let role = typeof stateRole === 'string' && stateRole ? stateRole : ''
    if (!role) {
      const tag = await readJson(path.join(home, 'roles', `${sessionId}.json`))
      role = typeof tag?.role === 'string' ? tag.role : ''
    }
    if (role !== 'worker') return false

    const events = await import('./events.mjs')
    if (!events.autoEventsEnabled(home, env)) return false

    const rolesDir = path.join(home, 'roles')
    const sentinel = path.join(rolesDir, `${sessionId}.ctxwarn`)
    try {
      await fsp.access(sentinel)
      return false
    } catch {
      /* not warned yet */
    }

    const tokens = await contextTokens(transcriptPath)
    if (!Number.isFinite(tokens) || tokens < threshold) return false

    await fsp.mkdir(rolesDir, { recursive: true })
    try {
      await fsp.writeFile(sentinel, '', { flag: 'wx' })
    } catch {
      return false
    }

    const text = `context at ${compactTokens(tokens)} tokens (past ${compactTokens(threshold)}) — consider handing off before idle`
    await events.appendEvent(home, events.buildEvent({ kind: 'warn', text, sessionId }, now))
    return true
  } catch {
    return false
  }
}

/** Build the standard context object passed to `lib/claims.mjs` guard functions. */
export function buildClaimsContext(claims, home = getHome()) {
  return {
    home,
    now: Date.now(),
    deps: claims.realDeps,
    self: () => claims.sessionProcess({}),
    name: (sid) => claims.sessionName(sid),
  }
}

/**
 * Append a ticker event for a successful `git push`, PR or MR creation in a Bash call.
 * Fail-silent: never disturbs the session.
 */
export async function runAutoEvents(payload, home = getHome()) {
  const command = payload?.tool_name === 'Bash' && typeof payload?.tool_input?.command === 'string' ? payload.tool_input.command : ''
  if (!/\b(push|pr|mr)\b|merge_requests/.test(command)) return
  try {
    await (await import('./events.mjs')).logAutoEvents(payload, home)
  } catch {
    /* an event is only a log: never disturb the session */
  }
}

const AUTO_LINK_TOOLS = new Set([
  'SendUserFile',
  'Artifact',
  'Bash',
  'run_command',
  'Write',
  'write_file',
  'edit_file',
])

/**
 * Pin a link chip for SendUserFile, Artifact publish, PR/MR creation, HTML report, or user-facing artifact tool calls.
 * Fail-silent: never disturbs the session.
 */
export async function runAutoLinks(payload, home = getHome()) {
  const name = payload?.tool_name || ''
  if (!AUTO_LINK_TOOLS.has(name)) return
  const input = payload?.tool_input
  if (name === 'Bash' || name === 'run_command') {
    const cmd = input?.command ?? input?.CommandLine
    if (typeof cmd !== 'string' || !/\b(gh|glab)\b|merge_requests/.test(cmd)) return
  } else if (name === 'Write') {
    const f = input?.file_path ?? input?.Path ?? input?.path
    if (typeof f !== 'string' || !/\.html?$/i.test(f)) return
  } else if (name === 'write_file') {
    const f = input?.Path ?? input?.path ?? input?.file_path
    const meta = input?.ArtifactMetadata ?? input?.artifactMetadata
    const userFacing = Boolean(meta && typeof meta === 'object' && (meta.UserFacing === true || meta.userFacing === true))
    if (!userFacing && (typeof f !== 'string' || !/\.html?$/i.test(f))) return
  } else if (name === 'edit_file') {
    const meta = input?.ArtifactMetadata ?? input?.artifactMetadata
    const userFacing = Boolean(meta && typeof meta === 'object' && (meta.UserFacing === true || meta.userFacing === true))
    if (!userFacing) return
  }
  try {
    await (await import('./links.mjs')).logAutoLinks(payload, home)
  } catch {
    /* ignore */
  }
}
