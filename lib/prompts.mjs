// What a session was asked to do and what it last said, from its transcript: the text the session
// search matches on top of names and branches. Read-only, head and tail only, cached by path + mtime + size.
// Never throws; a missing or unreadable transcript is just empty text.
import fsp from 'node:fs/promises'
import { stripLeadingSystemReminders } from './hook-common.mjs'
import { findTranscript, UUID } from './sessions.mjs'

export const HEAD_BYTES = 256 * 1024
export const TAIL_BYTES = 256 * 1024
export const MAX_CHARS = 1200

const squash = (s) => s.replace(/\s+/g, ' ').trim()

/** Plain text of a message `content` (a string, or an array of blocks: only `text` blocks count). */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

// The app's note inside a pasted or link-filled message (a handoff's) comes before the user's own text.
const PASTE_OPEN = /^\s*<pasted_content\b[^>]*>/
function dropPastedReminder(text) {
  const open = PASTE_OPEN.exec(text)?.[0]
  return open ? `${open}\n${stripLeadingSystemReminders(text.slice(open.length))}` : text
}

// Machine-added user turns (IDE context, command echoes, hook output) are not the user's request.
const SYSTEM_TURN = /^<(system-reminder|command-|local-command|ide_|user-prompt-submit-hook|task-notification)/
const SWARM_ASSIGNMENT_PROMPT_RE =
  /You have just started\.\s*Your assignment \(recorded on the board as #\d+ for (@[A-Za-z0-9_.-]+)\):\s*([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i
const SUBAGENT_PROMPT_RE =
  /\[Message\][^\n]*\bsender=([A-Za-z0-9_-]{8,80})\b[^\n]*\scontent=([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/i

/** The first real user prompt in a transcript head (JSONL text), or ''. Skips sidechains, tool results and system-added turns. */
export function firstPrompt(headText) {
  for (const l of headText.split('\n')) {
    let r
    try {
      r = JSON.parse(l)
    } catch {
      continue
    }
    if (!r || typeof r !== 'object') continue
    if ((r.type === 'USER_INPUT' || r.source === 'USER_EXPLICIT') && typeof r.content === 'string') {
      const raw = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(r.content)?.[1] ?? r.content
      const t = squash(raw)
      if (t && !SYSTEM_TURN.test(t)) return t.slice(0, MAX_CHARS)
      continue
    }
    if (r.type === 'SYSTEM_MESSAGE' && typeof r.content === 'string') {
      const sw = SWARM_ASSIGNMENT_PROMPT_RE.exec(r.content)
      if (sw) {
        const brief = squash(sw[2])
        return (brief || sw[1]).slice(0, MAX_CHARS)
      }
      if (!r.content.includes('[swarm] new board message')) {
        const sub = SUBAGENT_PROMPT_RE.exec(r.content)
        if (sub) {
          const prompt = squash(sub[2])
          if (prompt && !SYSTEM_TURN.test(prompt)) return prompt.slice(0, MAX_CHARS)
        }
      }
      continue
    }
    if (r.type !== 'user' || r.isSidechain || r.isMeta || r.toolUseResult) continue
    const t = squash(dropPastedReminder(textOf(r.message?.content)))
    if (t && !SYSTEM_TURN.test(t)) return t.slice(0, MAX_CHARS)
  }
  return ''
}

/** The last assistant text in a transcript tail (JSONL text), or ''. Skips sidechains, synthetic records and tool-only turns. */
export function lastReply(tailText) {
  const lines = tailText.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let r
    try {
      r = JSON.parse(lines[i])
    } catch {
      continue // the partial first line of a tail, or junk
    }
    if (!r || typeof r !== 'object') continue
    if (r.type === 'PLANNER_RESPONSE' && typeof r.content === 'string') {
      const t = squash(r.content)
      if (t) return t.slice(0, MAX_CHARS)
      continue
    }
    if (r.type !== 'assistant' || r.isSidechain || r.message?.model === '<synthetic>') continue
    const t = squash(textOf(r.message?.content))
    if (t) return t.slice(0, MAX_CHARS)
  }
  return ''
}

const cache = new Map() // file -> { key, text }

async function readRange(fh, pos, len) {
  const buf = Buffer.alloc(len)
  const { bytesRead } = await fh.read(buf, 0, len, pos)
  return buf.toString('utf8', 0, bytesRead)
}

/** { prompt, reply } for a transcript file (cached by mtime + size). Both '' when there is nothing to read. */
export async function promptsOf(file) {
  const empty = { prompt: '', reply: '' }
  if (!file || typeof file !== 'string') return empty
  try {
    const st = await fsp.stat(file)
    const key = `${st.mtimeMs}:${st.size}`
    const hit = cache.get(file)
    if (hit && hit.key === key) return hit.text
    const fh = await fsp.open(file, 'r')
    let text
    try {
      const head = await readRange(fh, 0, Math.min(st.size, HEAD_BYTES))
      const prompt = firstPrompt(head.slice(0, head.lastIndexOf('\n') + 1) || head)
      const tailLen = Math.min(st.size, TAIL_BYTES)
      const reply = lastReply(await readRange(fh, st.size - tailLen, tailLen))
      text = { prompt, reply }
    } finally {
      await fh.close()
    }
    if (cache.size > 2000) cache.clear()
    cache.set(file, { key, text })
    return text
  } catch {
    return empty
  }
}

/** { prompt, reply } for a CLI session id: finds its transcript first. */
export async function promptsForSession(sessionId, find = findTranscript) {
  if (!UUID.test(String(sessionId))) return { prompt: '', reply: '' }
  return promptsOf((await find(sessionId))?.file)
}
