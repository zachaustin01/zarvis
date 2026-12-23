// The session a schedule is tied to (`npm run schedule add … --by <id>`): its name, role and whether it still exists,
// for the Schedule view, and a job list grouped by owner for the roster. Read-only joins over the desktop records.
import { classify } from './roles.mjs'
import { isArchived } from './sessions.mjs'
import { describeCron } from './cron.mjs'
import { jobScheduleRuns } from './schedule.mjs'
const short = (id) => String(id).slice(0, 8)

const classified = new WeakMap() // ctx -> classify() of it: one schedule view asks about every job's owner
function nodesOf(ctx, sessions) {
  let nodes = classified.get(ctx)
  if (!nodes) classified.set(ctx, (nodes = classify({ records: ctx.records || [], sessions, roles: ctx.roles || {} })))
  return nodes
}

/**
 * { session, app, name, role, gone } for a job's owner, or null for an unowned job. `ctx` is
 * { records, deleted, antigravity, state, roles }. `gone` is true when neither the desktop app nor Antigravity has
 * a live record for it any more (deleted or archived). Name: overlay, else the app/Antigravity title, else a short id.
 * Without a ctx the owner is shown as known (not gone) under its short id.
 */
export function ownerInfo(owner, ctx) {
  if (!owner) return null
  const { session = '', app = '' } = owner
  if (!ctx) return { session, app, name: short(session || app), role: '', gone: false }
  const mine = (ctx.records || []).filter((r) => (session && r.cliSessionId === session) || (app && r.sessionId === app))
  const live = mine.find((r) => !isArchived(r) && !ctx.deleted?.has(r.sessionId))
  const rec = live || mine[0]
  const agyList = ctx.antigravity || ctx.sessions || []
  const agy = !live && session ? agyList.find((s) => s.sessionId === session) : null
  const isLive = Boolean(live || agy)
  const id = session || rec?.cliSessionId || ''
  const node = id && isLive ? nodesOf(ctx, agyList).get(id) : null
  const name = (id && ctx.state?.overlays?.[id]?.name) || rec?.title || agy?.title || short(id || app)
  return { session: id, app: app || rec?.sessionId || '', name, role: node?.role || '', gone: !isLive }
}

/** Jobs grouped by the CLI session id of their owner: { [sessionId]: [{ name, cron, desc, note, next }] }. */
export function schedulesBySession(jobs, now = Date.now()) {
  const out = {}
  for (const j of jobs) {
    const id = j.owner?.session
    if (!id) continue
    const { expired, next } = jobScheduleRuns(j, { now, light: true })
    if (expired) continue
    ;(out[id] ||= []).push({ name: j.name, cron: j.cron, desc: describeCron(j.cron), note: j.note, next })
  }
  return out
}
