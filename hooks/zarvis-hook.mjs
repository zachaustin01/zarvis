#!/usr/bin/env node
/**
 * Claude Code hook for Zarvis. Not run by the server: point your settings.json at it
 * (see README). `set` marks the session blocked; the other modes track whether it is working.
 *
 *   PermissionRequest                        -> `set`    blocked marker, at once, with tool and input
 *   Notification (matcher permission_prompt) -> `set`    blocked marker (the same prompt, ~6 s later)
 *   UserPromptSubmit                         -> `start`  working marker, clock restarts; a prompt from the user also
 *                                                       restarts `promptAt` and clears the last report (one the app injects,
 *                                                       such as a <task-notification>, keeps both)
 *   PreToolUse / PermissionDenied            -> `resume` blocked marker off, working on
 *   PostToolUse                              -> `work`   working marker refreshed (clock kept), blocked marker off if this is the
 *                                                       call that was waiting; a successful `git push` /
 *                                                       `gh pr create` also appends a ticker event (see autoEvents); SendUserFile / Artifact
 *                                                       publish pin a link chip (see autoLinks)
 *   Stop / SessionStart                      -> `idle`   blocked marker off, working marker says idle; but if the turn
 *                                                       ended on a question for the user (see askedQuestion), a blocked
 *                                                       marker with kind "question" is written instead. The idle marker
 *                                                       keeps the turn's wrap_up recap and last text (lib/review.mjs),
 *                                                       and `resultAt`, when that turn finished (see resultStamp)
 *   SessionEnd                               -> `done`   both markers off (and the background-task and link files); an idle
 *                                                       worker keeps its idle marker, report and links (not on /clear)
 *   SubagentStop                             -> `agentstop` blocked marker off if that subagent owned it
 *   PreToolUse (second entry, timeout 5)     -> `guard`  claim the checkout a write / git command touches, or ASK when another live session holds it
 *   PostToolUse (second entry, timeout 5)    -> `guardpost` an allowed ask joins the claim's sharers
 *   (SessionEnd `done` also releases the session's checkout claims; see lib/claims.mjs)
 *
 * Background tasks (lib/tasks.mjs): Stop's `background_tasks` list is written to ~/.zarvis/tasks/<session>.json (a launch
 * seen on PostToolUse is added in between, TaskStop removes); tasks that vanished become a ticker event. No new hook events.
 *
 * Subagents: their tool events and permission prompts carry the PARENT's session_id plus `agent_id`.
 * The parent is the visible session, so a subagent's prompt blocks the parent. But an event from a
 * subagent never clears a marker it did not write (parallel agents, or a main-thread prompt), never
 * writes idle, and a Stop/idle from the parent leaves a subagent's prompt standing (it is still pending).
 *
 * `start` also registers a role when the session's FIRST prompt begins with `[zarvis: role=manager]`
 * (or interface / worker, optionally `parent=<session id>`); the same text elsewhere is ignored.
 *
 * Reads the hook payload (JSON) from stdin. Writes ONLY under ~/.zarvis/blocked/, working/, roles/, tasks/, links/ and claims/ (plus one line in events.jsonl after a push, and a chip in links/ after SendUserFile or an Artifact publish).
 * The transcript is read (never written) to find which tool is waiting, because the
 * Notification payload only carries a sentence like "Claude needs your permission to use Bash".
 * Never throws and never prints: a hook must not disturb the session.
 */
import path from 'node:path'
import {
  GUARD_TIMEOUT_MS,
  getHome,
  isSafeId,
  readTail,
  readJson,
  writeAtomic,
  clearMarker,
  readStdinJson,
  stripLeadingSystemReminders,
  stripLeadingPasteWrapper,
  stripLeadingBackground,
  stripScheduledTaskWrapper,
  parseScheduledTask,
  writeScheduledRun,
  parseRoleTag,
  claimFirstPrompt,
  writeRoleTag,
  checkWorkerContextWarn,
  buildClaimsContext,
  runAutoEvents,
  runAutoLinks,
} from '../lib/hook-common.mjs'

/** One-line summary of a tool_use input. */
export function summarizeInput(name, input) {
  if (!input || typeof input !== 'object') return ''
  if (name === 'AskUserQuestion' && Array.isArray(input.questions)) {
    return input.questions
      .map((q) => [q?.question, ...(Array.isArray(q?.options) ? q.options.map((o) => `  • ${o?.label}`) : [])].join('\n'))
      .join('\n\n')
      .slice(0, 1500)
  }
  const pick = input.command ?? input.file_path ?? input.path ?? input.url ?? input.pattern ?? input.description
  if (typeof pick === 'string') return pick.slice(0, 1000)
  try {
    return JSON.stringify(input).slice(0, 1000)
  } catch {
    return ''
  }
}

/** The last tool_use in a transcript tail that has no tool_result after it. */
export function pendingTool(tailText) {
  const lines = tailText.split('\n')
  const answered = new Set()
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue // partial first line of the tail, or junk
    }
    const content = r?.message?.content
    if (!Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j--) {
      const p = content[j]
      if (p?.type === 'tool_result' && p.tool_use_id) answered.add(p.tool_use_id)
      if (p?.type === 'tool_use' && !answered.has(p.id)) {
        return { tool: String(p.name || ''), command: summarizeInput(p.name, p.input) }
      }
    }
  }
  return { tool: '', command: '' }
}

const WRAP_UP = 'mcp__ccd_turn__wrap_up'

/**
 * Whether a transcript record starts a turn: a user record with text, so not a bare tool_result. The app marks what it
 * injects `isMeta`, which starts no turn, except a message from another session (`origin.kind: "peer"`): that one gives
 * this session new work. Task notifications and app events are not `isMeta`, so they count like a typed prompt.
 */
export function startsTurn(r) {
  if (r?.type !== 'user' || (r.isMeta && r.origin?.kind !== 'peer')) return false
  const content = r.message?.content
  if (typeof content === 'string') return Boolean(content.trim())
  return Array.isArray(content) && content.some((p) => p?.type === 'text' && String(p.text ?? '').trim())
}

/**
 * The question the final turn ended with, or null. Walks the transcript tail backwards to the last
 * tool_use of the turn: it counts only when that is the desktop app's wrap_up with a non-empty `ask`
 * (a recap alone asks nothing) or AskUserQuestion that nothing has answered. A record that starts a
 * turn (see startsTurn) ends the search, so an older wrap_up or question never counts. Subagent (sidechain) records are ignored.
 */
export function askedQuestion(tailText) {
  const lines = String(tailText).split('\n')
  const answered = new Set()
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue // partial first line of the tail, or a half-written last line
    }
    if (!r || typeof r !== 'object' || r.isSidechain) continue
    const content = r.message?.content
    if (r.type === 'user') {
      if (startsTurn(r)) return null // the user, or another session, replied
      if (Array.isArray(content)) for (const p of content) if (p?.type === 'tool_result' && p.tool_use_id) answered.add(p.tool_use_id)
      continue
    }
    if (r.type !== 'assistant' || !Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j--) {
      const p = content[j]
      if (p?.type !== 'tool_use') continue
      if (p.name === WRAP_UP) {
        const ask = typeof p.input?.ask === 'string' ? p.input.ask.trim() : ''
        return ask ? { tool: p.name, ask: ask.slice(0, 1500) } : null
      }
      if (p.name === 'AskUserQuestion' && !answered.has(p.id)) {
        const text = summarizeInput(p.name, p.input)
        return text ? { tool: p.name, ask: text } : null
      }
      return null // the turn's last tool call was something else
    }
  }
  return null
}

/** Last assistant text message in the current turn from a Claude transcript tail, or ''. */
export function lastAssistantText(tailText) {
  const lines = String(tailText).split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isSidechain) continue
    const content = r.message?.content
    if (r.type === 'user') {
      if (startsTurn(r)) return ''
      continue
    }
    if (r.type !== 'assistant') continue
    if (typeof content === 'string' && content.trim()) return content
    if (Array.isArray(content)) {
      const text = content
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim()
      if (text) return text
    }
  }
  return ''
}

/**
 * The recap of the desktop app's wrap_up in the current turn, or ''. Walks back to the start of the turn
 * like lastAssistantText; the newest wrap_up of the turn wins. Subagent (sidechain) records are ignored.
 */
export function wrapUpRecap(tailText) {
  const lines = String(tailText).split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (!r || typeof r !== 'object' || r.isSidechain) continue
    const content = r.message?.content
    if (r.type === 'user') {
      if (startsTurn(r)) return ''
      continue
    }
    if (r.type !== 'assistant' || !Array.isArray(content)) continue
    for (let j = content.length - 1; j >= 0; j--) {
      const p = content[j]
      if (p?.type === 'tool_use' && p.name === WRAP_UP && typeof p.input?.recap === 'string' && p.input.recap.trim()) return p.input.recap.trim()
    }
  }
  return ''
}

const SUMMARY_MAX = 300
/** One line of at most SUMMARY_MAX characters: what a card shows. */
export const summaryLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, SUMMARY_MAX)

/** What a finished turn said, for the card: { recap, lastText }, each one line. Exported for tests. */
export function turnSummary(tailText) {
  return { recap: summaryLine(wrapUpRecap(tailText)), lastText: summaryLine(lastAssistantText(tailText)) }
}

// Prompts the app or a tool injects, not the user: a background task finishing, a linked session's note, a CI event.
// A turn they start is a follow-up the user did not ask for, so it keeps the report and the user-prompt time.
// A <cross-session-message> (a manager answering the worker's question, or passing on review feedback) is not one of
// them: it gives the worker new work, so the result after it is a new review period, with a notification of its own.
const AUTOMATED_PROMPT = /^\s*<(task-notification|side-sessions-event|ci-monitor-event)\b/

/** Whether a UserPromptSubmit payload was injected by the app (a task notification and the like), not typed by the user. */
export function isAutomatedPrompt(payload) {
  return AUTOMATED_PROMPT.test(stripLeadingSystemReminders(typeof payload?.prompt === 'string' ? payload.prompt : ''))
}

/** The blocked marker for a session whose turn ended waiting on the user's answer. Exported for tests. */
export function buildQuestionMarker(payload, q, now = Date.now()) {
  return {
    sessionId: payload.session_id,
    kind: 'question',
    at: now,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    message: 'Waiting for your answer',
    tool: '',
    command: q.ask,
    transcriptPath: typeof payload.transcript_path === 'string' ? payload.transcript_path : '',
  }
}

/** Whether this PostToolUse payload is the tool call the blocked marker was waiting on. */
function ranBlockedCall(blocked, payload) {
  return Boolean(blocked?.tool) && blocked.tool === payload.tool_name && blocked.command === summarizeInput(blocked.tool, payload.tool_input)
}

/** Build the marker for a Notification payload. Exported for tests. */
export async function buildMarker(payload, now = Date.now()) {
  let tool = typeof payload.tool_name === 'string' ? payload.tool_name : ''
  let command = ''
  if (payload.tool_input) command = summarizeInput(tool, payload.tool_input)
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id.slice(0, 100) : ''
  if (!command && typeof payload.transcript_path === 'string') {
    try {
      // transcript_path is always the session's; a subagent's own tool calls live beside it.
      const file = agentId && isSafeId(agentId.replace(/^agent-/, '')) ? agentTranscript(payload.transcript_path, agentId) : payload.transcript_path
      const p = pendingTool(await readTail(file))
      tool = tool || p.tool
      command = p.command
    } catch {
      /* transcript unreadable: the message text still says what happened */
    }
  }
  if (!tool && typeof payload.message === 'string') {
    tool = /use (\S+)/.exec(payload.message)?.[1] || ''
  }
  return {
    sessionId: payload.session_id,
    at: now,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    message: typeof payload.message === 'string' ? payload.message.slice(0, 2000) : '',
    tool,
    command,
    transcriptPath: typeof payload.transcript_path === 'string' ? payload.transcript_path : '',
    ...(agentId ? { agentId, agentType: typeof payload.agent_type === 'string' ? payload.agent_type.slice(0, 100) : '' } : {}),
  }
}

/** Where a subagent's transcript lives: `<session>/subagents/agent-<id>.jsonl` beside the session's. */
export function agentTranscript(transcriptPath, agentId) {
  return path.join(transcriptPath.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId.replace(/^agent-/, '')}.jsonl`)
}

/**
 * Merge a Notification into the marker a PermissionRequest already wrote for the same prompt: the
 * request carried the tool, input and agent; the notification only has a sentence and the session's
 * transcript (whose pending tool is the parent's Agent call, not the subagent's command).
 */
export function mergeNotification(prev, next) {
  if (!prev || !prev.tool || !prev.command || next.agentId) return next
  return { ...next, tool: prev.tool, command: prev.command, ...(prev.agentId ? { agentId: prev.agentId, agentType: prev.agentType || '' } : {}) }
}

/**
 * The working marker for a payload. `prev` keeps the turn's start time across refreshes, and `promptAt` (when the
 * user last sent a prompt) across every state. `extra` adds fields: the idle marker's recap and last text.
 */
export function buildWorking(payload, prev, now = Date.now(), state = 'working', extra = {}) {
  const at = Number(prev?.at)
  // The clock carries over only while the state does: working -> working keeps the turn start.
  const keep = Number.isFinite(at) && at > 0 && (prev?.state ?? 'working') === state
  const promptAt = Number(prev?.promptAt)
  return {
    sessionId: payload.session_id,
    state,
    at: keep ? at : now,
    seen: now,
    cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
    transcriptPath: typeof payload.transcript_path === 'string' ? payload.transcript_path : '',
    ...(Number.isFinite(promptAt) && promptAt > 0 ? { promptAt } : {}),
    ...extra,
  }
}

/**
 * Which finished result an idle marker holds (lib/review.mjs, acknowledge). Every Stop is a new one, so it gets a new
 * `resultAt`. A SessionStart finishes nothing: it keeps the idle marker's stamp, or says `noResult` when there is none
 * to keep (the app had shut the session down, or it was mid-turn). Exported for tests.
 */
export function resultStamp(payload, prev, now = Date.now()) {
  if (payload.hook_event_name !== 'SessionStart') return { resultAt: now }
  if (prev?.state !== 'idle') return { noResult: true }
  if (prev.noResult) return { noResult: true }
  const at = prev.resultAt || prev.at // a marker an older hook wrote has only its own time
  return at ? { resultAt: at } : {}
}

/**
 * The role tag for a UserPromptSubmit payload, or null. Exported for tests. Only a tag at the very
 * start of the user's own text counts (leading whitespace allowed), as `rolePrompt` generates it; a
 * brief or conversation that merely mentions the tag mid-text must not register a role. Leading
 * `<system-reminder>` blocks are skipped first: the desktop app puts one before the user's text in a
 * session started without a project folder. A leading `<pasted_content id="...">` wrapper is skipped too:
 * the desktop app adds it when the whole first message was pasted. A scheduled task's run arrives in a
 * `<scheduled-task>` envelope; there the task file's own text must start with the tag (see
 * `stripScheduledTaskWrapper`). A session started from another one puts a background section before the
 * brief; there the brief must start with the tag (see `stripLeadingBackground`). The caller also checks that this is the session's first prompt.
 */
export function buildRoleTag(payload, now = Date.now()) {
  const prompt = stripScheduledTaskWrapper(stripLeadingBackground(stripLeadingPasteWrapper(stripLeadingSystemReminders(payload.prompt))))
  const tag = parseRoleTag(prompt, payload.session_id, now)
  // A worker briefed `Reporting: manager needed` reports to its manager, not the user: never ready for review.
  if (tag?.role === 'worker' && MANAGER_NEEDED_RE.test(prompt)) tag.reporting = 'manager'
  return tag
}

const MANAGER_NEEDED_RE = /^[\s>*_-]*Reporting:[\s*_]*manager needed\b/im

const WORKER_TAG_RE = /\[zarvis:\s*role=worker\b/i
const CLAUDE_SPAWN_CMD_RE =
  /(?:claude:\/\/code\/new|(?:^|[;&|()\n]\s*)(?:(?:env|nohup|exec|command)\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*|(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+)?(?:['"](?:[^'"]*\/)?claude['"]|(?:[^\s;|&()'"]*\/)?claude)(?:\s|$))/

function decodePercent(text) {
  return String(text || '')
    .replace(/\+/g, ' ')
    .replace(/%[0-9A-Fa-f]{2}/g, (m) => {
      try {
        return decodeURIComponent(m)
      } catch {
        return m
      }
    })
}

/**
 * Whether a main-session tool payload spawns a Zarvis worker carrying `[zarvis: role=worker...]`.
 * Used on PreToolUse (`resume`) and PostToolUse (`work`) to auto-promote an untagged session to
 * `manager` (`writeRoleTag` uses `wx`, so an existing role tag is never overwritten).
 */
export function spawnsWorker(payload) {
  if (!payload || typeof payload !== 'object' || payload.agent_id) return false
  const tool = typeof payload.tool_name === 'string' ? payload.tool_name : ''
  const input = payload.tool_input
  if (!tool || !input || typeof input !== 'object') return false
  if (tool === 'Agent' || tool === 'Task') {
    return WORKER_TAG_RE.test(String(input.prompt || '')) || WORKER_TAG_RE.test(String(input.description || ''))
  }
  if (/^(?:mcp__[A-Za-z0-9_-]+__)?(?:start|create|spawn)_session$/i.test(tool)) {
    const text = [input.prompt, input.initial_prompt, input.message, input.description].filter((v) => typeof v === 'string').join('\n')
    return WORKER_TAG_RE.test(text)
  }
  if (tool === 'Bash') {
    const cmd = typeof input.command === 'string' ? input.command : ''
    if (!cmd || !CLAUDE_SPAWN_CMD_RE.test(cmd)) return false
    return WORKER_TAG_RE.test(cmd) || WORKER_TAG_RE.test(decodePercent(cmd))
  }
  return false
}

/**
 * The claim guard: prints at most one `ask` decision, never a deny. Any error or the self-timeout prints
 * nothing and exits 0, which changes nothing about the tool call.
 */
async function guardMode(mode, payload, home) {
  const claims = await import('../lib/claims.mjs')
  const ctx = buildClaimsContext(claims, home)
  if (mode === 'guardpost') return claims.guardPost(payload, ctx)
  const out = claims.guard(payload, ctx)
  if (out) process.stdout.write(JSON.stringify(out))
}

let guardTimer = null

async function main() {
  const mode = process.argv[2]
  const guarding = mode === 'guard' || mode === 'guardpost'
  if (guarding) guardTimer = setTimeout(() => process.exit(0), GUARD_TIMEOUT_MS)
  const payload = await readStdinJson()
  if (!payload) return
  const id = payload?.session_id
  if (!isSafeId(id)) return
  const home = getHome()
  const file = path.join(home, 'blocked', `${id}.json`)
  const workFile = path.join(home, 'working', `${id}.json`)
  const rolesDir = path.join(home, 'roles')
  const agentId = typeof payload.agent_id === 'string' ? payload.agent_id : ''
  if (guarding) {
    try {
      await guardMode(mode, payload, home)
    } catch {
      /* a failed guard must not disturb the session */
    }
    return
  }
  if (mode === 'set') {
    const next = await buildMarker(payload)
    const prev = await readJson(file)
    await writeAtomic(file, payload.hook_event_name === 'Notification' ? mergeNotification(prev, next) : next)
  } else if (mode === 'agentstop') {
    // A subagent finished: if its own prompt is the pending one, that prompt is gone.
    if (agentId && (await readJson(file))?.agentId === agentId) await clearMarker(file)
  } else if (mode === 'clear') {
    await clearMarker(file)
  } else if (mode === 'done') {
    // The app ends an idle session's process after a while, and that fires SessionEnd too. A finished worker keeps its
    // idle marker, report and links, so it stays in Ready for review (lib/review.mjs, up to 7 days) until it is
    // parked, marked done, archived or deleted. `/clear` replaces the session, so that one clears as before.
    const idle = await readJson(workFile)
    const keep = payload.reason !== 'clear' && !agentId && idle?.state === 'idle' && (await isWorker(home, id))
    // `ended` keeps the roster honest: listed, but its process is gone. The next hook event writes a fresh marker.
    if (keep) await writeAtomic(workFile, { ...idle, ended: true })
    await Promise.all([
      clearMarker(file),
      keep ? null : clearMarker(workFile),
      clearMarker(path.join(home, 'tasks', `${id}.json`)),
      keep ? null : clearMarker(path.join(home, 'links', `${id}.json`)),
      keep ? null : clearMarker(path.join(home, 'reports', `${id}.json`)),
    ])
    try {
      ;(await import('../lib/claims.mjs')).releaseSession(home, id)
    } catch {
      /* the claims are best effort; they also expire */
    }
    try {
      await (await import('../lib/schedule.mjs')).cleanupSessionSchedules(home, id)
    } catch {
      /* schedules cleanup is best effort */
    }
  } else if (mode === 'idle') {
    if (agentId) return // a subagent's lifecycle event says nothing about the visible session
    // Compaction starts the "session" again in the middle of a turn: nothing has started or finished.
    if (payload.hook_event_name === 'SessionStart' && payload.source === 'compact') return
    let tail = null
    if (typeof payload.transcript_path === 'string' && payload.hook_event_name !== 'SessionStart') {
      try {
        tail = await readTail(payload.transcript_path)
      } catch {
        /* transcript missing or unreadable: plain idle */
      }
    }
    // A turn can end while a background subagent still waits on a prompt: that prompt stands.
    if (!(await readJson(file))?.agentId) {
      const q = tail ? askedQuestion(tail) : null
      if (q) await writeAtomic(file, buildQuestionMarker(payload, q))
      else await clearMarker(file)
    }
    if (tail && payload.hook_event_name !== 'SessionStart') {
      try {
        const { readReport, parseStructuredReport, writeReport } = await import('../lib/reports.mjs')
        if (!(await readReport(home, id))) {
          const parsed = parseStructuredReport(lastAssistantText(tail))
          if (parsed) await writeReport(home, id, parsed)
        }
      } catch {
        /* report extraction is best effort */
      }
    }
    // The card's summary when there is no report (lib/review.mjs). SessionStart reads no transcript: keep what the
    // last Stop found.
    const prevWork = await readJson(workFile)
    const summary = tail ? turnSummary(tail) : prevWork?.state === 'idle' ? { recap: prevWork.recap || '', lastText: prevWork.lastText || '' } : {}
    const extra = Object.fromEntries(Object.entries(summary).filter(([, v]) => v))
    Object.assign(extra, resultStamp(payload, prevWork))
    await writeAtomic(workFile, buildWorking(payload, prevWork ? { promptAt: prevWork.promptAt } : null, Date.now(), 'idle', extra))
    await backgroundTasks('idle', payload, home)
    if (payload.hook_event_name !== 'SessionStart') await checkWorkerContextWarn({ sessionId: id, transcriptPath: payload.transcript_path, home })
  } else if (mode === 'start' || mode === 'resume' || mode === 'work') {
    let prev = mode !== 'start' ? await readJson(workFile) : null
    if (mode === 'start') {
      // A prompt the app injected (a background task finished) is not the user acting: the report from the
      // finished turn stays, and so does the time the user last prompted (it dedupes review notifications).
      const automated = isAutomatedPrompt(payload)
      const before = await readJson(workFile)
      prev = { state: 'start', promptAt: automated ? before?.promptAt : Date.now() } // a new turn: the clock restarts
      if (!automated) await clearMarker(path.join(home, 'reports', `${id}.json`))
      // "First prompt" = we are the first `start` to claim the `<id>.first` sentinel (wx write).
      // The working marker can't tell us: SessionStart's idle writes one before any prompt, and
      // idle/work/resume rewrite it. The sentinel is not .json, so the server's role reader skips it.
      const first = await claimFirstPrompt(rolesDir, id)
      const tag = first ? buildRoleTag(payload) : null
      await writeRoleTag(rolesDir, id, tag)
      // A scheduled task's run is recorded with its task name, tag or no tag: the roster groups runs by
      // task and attaches them to their project's live manager (lib/roles.mjs).
      if (first && !agentId) await writeScheduledRun(path.join(home, 'runs'), id, parseScheduledTask(payload.prompt))
    } else if (!agentId && spawnsWorker(payload)) {
      await writeRoleTag(rolesDir, id, { sessionId: id, role: 'manager', parent: '', at: Date.now() })
    }
    // Another agent's tool call must not clear a prompt it did not raise; the raising agent's own
    // next event (it got its answer) does, and so does a new prompt. After a tool ran (`work`), only
    // the very call that was waiting counts: parallel calls finish while another still waits.
    const blocked = await readJson(file)
    const sameAgent = (blocked?.agentId || '') === agentId
    if (mode === 'work' ? sameAgent && ranBlockedCall(blocked, payload) : mode === 'start' || !blocked || sameAgent) await clearMarker(file)
    await writeAtomic(workFile, buildWorking(payload, prev))
    if (mode === 'work') {
      await runAutoEvents(payload, home)
      await runAutoLinks(payload, home)
      await autoSchedulesClaude(payload, home)
      if (!agentId && /^(Bash|Monitor|Agent|Task|TaskStop|KillShell)$/.test(payload.tool_name || '')) await backgroundTasks('work', payload, home)
      if (!agentId) await checkWorkerContextWarn({ sessionId: id, transcriptPath: payload.transcript_path, home })
    }
  }
}

/**
 * Whether the session is a worker, as the role registry sees it: a role set by hand in state.json wins over the tag the
 * hook found in the first prompt. Unreadable files mean no. Exported for tests.
 */
export async function isWorker(home, id) {
  const byHand = (await readJson(path.join(home, 'state.json')))?.roles?.[id]
  if (byHand && typeof byHand === 'object') return byHand.role === 'worker'
  return (await readJson(path.join(home, 'roles', `${id}.json`)))?.role === 'worker'
}

/** Auto-schedules logger for Claude Code `CronCreate` / `CronDelete` calls. Best-effort, never throws. */
export async function autoSchedulesClaude(payload, home = getHome()) {
  try {
    const tool = payload?.tool_name
    if (tool !== 'CronCreate' && tool !== 'CronDelete') return
    const { autoSchedulesEnabled, upsertAutoJob, removeAutoJob } = await import('../lib/schedule.mjs')
    if (!autoSchedulesEnabled(home)) return
    const input = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {}
    if (tool === 'CronCreate') {
      const cron = typeof input.cron === 'string' ? input.cron.trim() : ''
      if (!cron) return
      const resp = payload.tool_response
      const respId = (resp && typeof resp === 'object' && (resp.id || resp.job_id || resp.taskId)) || (typeof resp === 'string' ? (/\bid[:=\s"]+([A-Za-z0-9_-]+)/i.exec(resp)?.[1] || '') : '')
      const externalId = typeof respId === 'string' ? respId.trim() : ''
      const prompt = String(input.prompt || input.name || '').replace(/\s+/g, ' ').trim()
      const name = String(input.name || prompt).replace(/\s+/g, ' ').trim().slice(0, 60) || 'Claude cron'
      const note = prompt.slice(0, 200).trim()
      await upsertAutoJob(home, { name, cron, note, externalId, source: 'claude', owner: { session: payload.session_id, app: '' } })
    } else {
      const externalId = String(input.id || input.job_id || '').trim()
      if (externalId) await removeAutoJob(home, { externalId, source: 'claude' })
    }
  } catch { /* best effort */ }
}

/**
 * Background tasks (lib/tasks.mjs): launches and TaskStop on PostToolUse, the authoritative `background_tasks` list on Stop.
 * Whatever just ended becomes one ticker event. Fail-silent: tasks are decoration, never worth disturbing the session.
 */
async function backgroundTasks(mode, payload, home) {
  try {
    const tasks = await import('../lib/tasks.mjs')
    const finished = await tasks.trackTasks(mode, payload, home)
    const text = tasks.finishedText(finished)
    if (text) {
      const events = await import('../lib/events.mjs')
      if (events.autoEventsEnabled(home)) await events.appendEvent(home, events.buildEvent({ kind: 'done', text, sessionId: payload.session_id }))
    }
  } catch {
    /* ignore */
  }
}

// Only run when executed directly, so tests can import the helpers.
if (process.argv[1]?.endsWith('zarvis-hook.mjs')) {
  main().catch(() => {}).finally(() => clearTimeout(guardTimer))
}
