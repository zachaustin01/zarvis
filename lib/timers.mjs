// Claude Code timers: tool calls that wake the session once, at a time known when they are made. The hook puts them on
// the Schedule view as one-shot jobs (lib/schedule.mjs), which expire when they fire.
//
//   CronCreate, recurring: false   fires at the next match of its cron, then deletes itself
//   ScheduleWakeup                 one per session: a new one replaces the last, `stop: true` cancels it
//   Bash, run_in_background        only a bare `sleep N`, optionally followed by echo / printf / true / `:`. With real work
//                                  after the sleep, or a sleep inside a loop, it is a background task and not a timer
import { cronAt, cleanCron, nextRuns } from './cron.mjs'
import { launchOf } from './tasks.mjs'
import { oneLine } from './text.mjs'

/** Shorter sleeps are over before anyone could read them on a schedule that counts in minutes. */
export const MIN_SLEEP_SEC = 60
/** Longer ones only keep something alive (`sleep 9999999`). */
export const MAX_SLEEP_SEC = 7 * 24 * 3600

const UNIT = { s: 1, m: 60, h: 3600, d: 86400 }
const AFTER = /^(?:(?:echo|printf)(?:\s[^|&<>`()]*)?|true|:)?$/

/** Seconds a command sleeps when that is all it does, else 0. */
export function sleepSeconds(command) {
  if (typeof command !== 'string' || command.length > 2000) return 0
  // Quoted text is only a message, unless it runs a command itself.
  const bare = command.replace(/'[^']*'|"(?:[^"\\`$]|\\[^]|\$(?!\())*"/g, 'Q')
  const [first, ...rest] = bare.split(/&&|[;\n]/).map((s) => s.trim())
  const [name, ...args] = first.split(/\s+/)
  if (name !== 'sleep' || !args.length || !rest.every((s) => AFTER.test(s))) return 0
  let sec = 0
  for (const a of args) {
    const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(a)
    if (!m) return 0
    sec += Number(m[1]) * UNIT[m[2] || 's']
  }
  return sec
}

/** The schedule entry of a session's one pending ScheduleWakeup. */
export const wakeupId = (sessionId) => `${sessionId}/wakeup`

const oneShot = (fireAt, fields) => ({ cron: cronAt(fireAt), oneShot: true, expiresAt: fireAt, maxIterations: 1, ...fields })

/** The one-shot fields of a CronCreate call, or {} for a recurring one. */
export function cronOneShot(input, now = Date.now()) {
  if (input?.recurring !== false && input?.recurring !== 'false') return {}
  const cron = cleanCron(input.cron)
  const fireAt = cron ? nextRuns(cron, now, 1)[0] : 0
  return fireAt ? { oneShot: true, expiresAt: fireAt, maxIterations: 1 } : {}
}

/** The job for a ScheduleWakeup call, or null when it left nothing pending (`stop`, or the call was refused). */
export function wakeupJob(payload, now = Date.now()) {
  const input = payload?.tool_input || {}
  const resp = payload?.tool_response
  if (input.stop === true || typeof resp === 'string') return null
  // The harness clamps and rounds the delay: its own time wins over ours.
  const fireAt = resp && 'scheduledFor' in resp ? Number(resp.scheduledFor) : now + Number(input.delaySeconds) * 1000
  if (!(fireAt > now)) return null
  const prompt = oneLine(input.prompt, 200)
  const reason = oneLine(input.reason, 200)
  return oneShot(fireAt, {
    name: reason.slice(0, 60).trim() || 'Wake-up',
    note: prompt && !prompt.startsWith('<<') ? prompt : reason, // `<<autonomous-loop-dynamic>>` says nothing
    externalId: wakeupId(payload.session_id),
  })
}

/** The job for a background `sleep` that is only a timer, or null. Its id is the background task's (lib/tasks.mjs). */
export function sleepJob(payload, now = Date.now()) {
  if (payload?.tool_name !== 'Bash') return null
  const task = launchOf(payload, now)
  const sec = task ? sleepSeconds(payload.tool_input.command) : 0
  if (sec < MIN_SLEEP_SEC || sec > MAX_SLEEP_SEC) return null
  return oneShot(now + sec * 1000, {
    name: oneLine(payload.tool_input.description, 60).trim() || 'Wake-up timer',
    note: oneLine(payload.tool_input.command, 200),
    externalId: task.id,
  })
}
